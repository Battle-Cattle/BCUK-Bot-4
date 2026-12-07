import { createLogger } from '../shared/logger';
import { getStreamerByTwitchUserId } from '../db';
import { getValidToken } from '../twitch/twitchUserTokens';
import {
  createClip, waitForClip, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';
import { markClipScopeMissing, clearClipScopeMissing, getClipScopeSequence } from '../twitch/clipScopeFlag';
import { resolveCommand } from './commandUtils';
import { createRuntimeRegistry } from '../shared/runtimeRegistry';
import type { TwitchSendRuntime } from './twitchRuntime';
import { createCooldownGate } from './cooldownGate';
import { createPerViewerCooldown } from './perViewerCooldown';

const log = createLogger('Clip');

const CLIP_COMMAND = '!clip';

// ─── Cooldowns and in-flight guard ────────────────────────────────────────────
//
// Any chat member can run `!clip`, and each run creates a clip on the streamer's account and
// spends Twitch's clip quota, so it's throttled per channel and per viewer. A failed attempt
// counts against both, so repeating `!clip` in an offline channel doesn't keep calling Twitch.
// A run can outlast the channel cooldown (token refresh, create and the 15s poll), so a second
// request for the same channel while one is running is also ignored.

const CHANNEL_COOLDOWN_MS = 30_000;
const VIEWER_COOLDOWN_SECONDS = 120;

const channelCooldown = createCooldownGate(CHANNEL_COOLDOWN_MS);
const viewerCooldown = createPerViewerCooldown();
const inFlightChannels = new Set<string>();

// ─── Twitch runtime (registered from index.ts before startTwitchBot) ─────────

type ClipRuntime = TwitchSendRuntime;

const clipRuntime = createRuntimeRegistry<ClipRuntime>();

/**
 * Stores the Twitch chat runtime used to send `!clip` replies. Call once from index.ts when the Twitch runtimes are registered.
 * @param runtime - Twitch runtime whose `send` posts chat messages.
 */
export function registerClipRuntime(runtime: ClipRuntime): void {
  clipRuntime.register(runtime);
}

// ─── Execute ──────────────────────────────────────────────────────────────────

/** Everything `executeClipForTwitch` needs to know about one chat message. */
export interface ClipRequest {
  /** Twitch channel the command was sent in (also the send target). */
  channel: string;
  /** Raw chat message text. */
  rawMessage: string;
  /** Twitch user ID of the channel, or null if Twurple didn't supply one. */
  broadcasterId: string | null;
  /** The channel's `streamer.id`, or null if the channel has no streamer record. */
  streamerId: number | null;
  /** The command invoker's Twitch user ID (cooldown key) and display name (reply). */
  caller: { id: string; name: string };
  /** Already-parsed command token from the caller's single `extractCommand` call, or omit to parse `rawMessage` here. */
  command?: string | null;
}

/**
 * Logs why a clip attempt failed, at a level that fits the cause, and flags the streamer for a
 * Twitch reconnect when their token was refused. Never touches chat: failures are silent there.
 * @param channel - Twitch channel the attempt was made in.
 * @param streamerId - The channel's `streamer.id`, used to flag a missing scope.
 * @param err - What the clip attempt threw.
 */
function logClipFailure(channel: string, streamerId: number, err: unknown): void {
  if (err instanceof ClipOfflineError) {
    log.info(`[Twitch] !clip in ${channel}: channel is offline, no clip made`);
  } else if (err instanceof ClipMissingScopeError) {
    log.warn(`[Twitch] !clip in ${channel}: Twitch refused the clip request (${err.status}); ${err.status === 401 ? 'the streamer needs to reconnect Twitch (missing clips:edit scope?)' : 'the channel may restrict who can clip'}`);
  } else if (err instanceof ClipRateLimitError) {
    log.warn(`[Twitch] !clip in ${channel}: Twitch rate limit hit`);
  } else {
    log.error(`[Twitch] !clip failed in ${channel}:`, err);
  }
}

/**
 * Calls Create Clip and, when Twitch answers 401 (the token needs reconnecting), flags the token's owner before rethrowing.
 * A 403 is not flagged: it can mean the channel restricts who may clip, which reconnecting won't fix.
 * @param broadcasterId - Twitch user ID of the channel to clip.
 * @param token - The streamer's access token.
 * @param ownerId - `streamer.id` of the token's owner.
 * @param sequence - The owner's scope-flag clear counter noted before the streamer and token were looked up, so a refusal that raced a reconnect is ignored.
 * @returns The new clip's ID.
 * @throws {ClipOfflineError} If the channel isn't live.
 * @throws {ClipMissingScopeError} If Twitch refused the token.
 * @throws {ClipRateLimitError} If Twitch rate-limited the request.
 */
async function createClipFlaggingRefusal(broadcasterId: string, token: string, ownerId: number, sequence: number): Promise<string> {
  try {
    return await createClip(broadcasterId, token);
  } catch (err) {
    if (err instanceof ClipMissingScopeError && err.status === 401) markClipScopeMissing(ownerId, sequence);
    throw err;
  }
}

/**
 * Creates a clip of the channel with the streamer's stored OAuth token and waits for it to be readable.
 * @param channel - Twitch channel login, used in log lines.
 * @param broadcasterId - Twitch user ID of the channel.
 * @param streamerId - `streamer.id` that dispatch resolved for the channel, used to note the scope-flag counter before the token lookup.
 * @returns The clip's public URL, or null if the streamer has no usable token or the clip never appeared.
 * @throws {ClipOfflineError} If the channel isn't live.
 * @throws {ClipMissingScopeError} If Twitch refused the streamer's token.
 * @throws {ClipRateLimitError} If Twitch rate-limited the request.
 */
async function makeClipUrl(channel: string, broadcasterId: string, streamerId: number): Promise<string | null> {
  const dispatchSequence = getClipScopeSequence(streamerId); // before the lookup: a reconnect after this point makes a later 401 stale
  const streamer = await getStreamerByTwitchUserId(broadcasterId);
  const token = streamer ? await getValidToken(streamer) : null;
  if (!token) {
    log.warn(`[Twitch] !clip in ${channel}: no connected streamer token, skipping`);
    return null;
  }

  // The scope flag belongs to whoever owns the token that is used, not to the record dispatch resolved separately.
  const ownerId = streamer!.id; // non-null: a token only exists when the lookup above found the streamer
  // Normally the owner is the streamer dispatch resolved; if the two records differ, fall back to the owner's current counter.
  const ownerSequence = ownerId === streamerId ? dispatchSequence : getClipScopeSequence(ownerId);
  const clipId = await createClipFlaggingRefusal(broadcasterId, token, ownerId, ownerSequence);
  clearClipScopeMissing(ownerId);
  const url = await waitForClip(clipId, token);
  if (!url) log.warn(`[Twitch] !clip in ${channel}: clip ${clipId} did not become readable in time`);
  return url;
}

/**
 * Says which prerequisite a `!clip` request lacked, for the log line of a skipped request.
 * @param hasRuntime - Whether a chat runtime is registered.
 * @param broadcasterId - Twitch user ID of the channel, or null when unknown.
 * @param streamerId - Internal streamer record ID, or null when the channel has none.
 * @returns A short description of the first missing prerequisite.
 */
function describeMissingPrerequisite(hasRuntime: boolean, broadcasterId: string | null, streamerId: number | null): string {
  if (!hasRuntime) return 'no chat runtime registered';
  if (!broadcasterId) return 'unknown broadcaster ID';
  return streamerId === null ? 'no linked streamer record' : 'unknown reason';
}

/**
 * Checks the in-flight guard and both cooldowns, and only when all allow the attempt claims the
 * channel and viewer cooldowns, so a request one of them stops costs nothing.
 *
 * @param key - Channel cooldown and in-flight key (`twitch:<channel>`).
 * @param streamerId - Internal streamer record ID the viewer cooldown is scoped to.
 * @param viewerId - Twitch user ID of the viewer asking for the clip.
 * @returns True when the attempt may proceed (and the cooldowns are now claimed), false when it must be dropped.
 */
function claimClipSlot(key: string, streamerId: number, viewerId: string): boolean {
  if (inFlightChannels.has(key) || channelCooldown.isCoolingDown(key)) return false;
  if (viewerCooldown.getRemainingSeconds(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS) > 0) return false;
  channelCooldown.tryClaim(key);
  viewerCooldown.tryClaim(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS);
  return true;
}

/**
 * Handle a `!clip` command in Twitch chat: clips the live stream with the streamer's token and
 * replies with the link. Any chat member may use it; throttled per channel (30s) and per viewer
 * (2 min), and only one clip runs per channel at a time. Only a success sends anything to chat:
 * every failure (offline, missing scope, rate limit, timeout, no token) is logged and the attempt
 * still counts against the cooldowns. No-ops for other commands, when no runtime is registered,
 * and when the broadcaster ID or streamer record is unknown (without using any cooldown).
 * Failures are logged, not thrown.
 *
 * @param request - The chat message and who sent it; see {@link ClipRequest}.
 * @returns Resolves once the reply (or no-op) has completed.
 */
export async function executeClipForTwitch(request: ClipRequest): Promise<void> {
  const { channel, rawMessage, broadcasterId, streamerId, caller, command } = request;
  if (resolveCommand(rawMessage, command) !== CLIP_COMMAND) return;
  const runtime = clipRuntime.get();
  if (!runtime || !broadcasterId || streamerId === null) {
    log.warn(`[Twitch] !clip in ${channel} skipped: ${describeMissingPrerequisite(!!runtime, broadcasterId, streamerId)}`);
    return;
  }

  const key = `twitch:${channel}`;
  if (!claimClipSlot(key, streamerId, caller.id)) return;

  inFlightChannels.add(key);
  try {
    const url = await makeClipUrl(channel, broadcasterId, streamerId);
    if (!url) return;
    await runtime.send(channel, `@${caller.name} clip created: ${url}`);
    log.info(`[Twitch] Sent !clip in ${channel} for ${caller.name} — ${url}`);
  } catch (err) {
    logClipFailure(channel, streamerId, err);
  } finally {
    inFlightChannels.delete(key);
  }
}
