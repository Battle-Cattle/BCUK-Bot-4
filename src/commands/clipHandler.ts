import { createLogger } from '../shared/logger';
import { escapeMarkdown } from '@discordjs/formatters';
import { getStreamerByTwitchUserId, getClipConfigForStreamer } from '../db';
import type { StreamerClipConfig } from '../db';
import { sendDiscordChannelMessage } from '../discord/discordApi';
import { getValidToken } from '../twitch/twitchUserTokens';
import {
  createClip, waitForClip, resolveWithin, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';
import { resolveCommand, fireAndForget } from './commandUtils';
import { hasRequiredRole } from './advancedCommands/advancedCommandGates';
import type { ChatRoleInfo } from './advancedCommands/advancedCommandGates';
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
// A run can outlast the channel cooldown (token refresh, create and a poll of up to a minute), so a second
// request for the same channel while one is running is also ignored.

const CHANNEL_COOLDOWN_MS = 30_000;
const VIEWER_COOLDOWN_SECONDS = 120;

/**
 * What a viewer is told, after their `@name`, when their `!clip` failed in a way they can't see. A
 * channel that is offline, and a streamer with no connected token, get no reply on purpose: the
 * first is expected, and the second is a setup problem for the streamer, not something to tell viewers.
 */
export const CLIP_NOT_READABLE_REPLY = "sorry, couldn't get that clip, try again in a moment";
export const CLIP_RATE_LIMITED_REPLY = 'Twitch is limiting clips right now, try again shortly';
export const CLIP_CREATE_FAILED_REPLY = "sorry, couldn't create that clip";

/** Thrown when a clip was created but never became readable (or looking it up failed), so the viewer can be told. */
class ClipNotReadableError extends Error {
  /**
   * @param clipId - Twitch ID of the clip that was created but could not be read.
   */
  constructor(clipId: string) {
    super(`clip ${clipId} was created but could not be read`);
    this.name = 'ClipNotReadableError';
  }
}

/** How long a failure reply may take to send. It goes out after the poll has used its minute, so it must not hold the channel's in-flight guard on a chat connection that has hung. */
const FAILURE_REPLY_TIMEOUT_MS = 5_000;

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
  /** The caller's chat badges, checked against the guild's minimum role for `!clip`. */
  roles: ChatRoleInfo;
  /** Already-parsed command token from the caller's single `extractCommand` call, or omit to parse `rawMessage` here. */
  command?: string | null;
}

/**
 * Logs why a clip attempt failed, at a level that fits the cause. Never touches chat.
 * @param channel - Twitch channel the attempt was made in.
 * @param err - What the clip attempt threw.
 */
function logClipFailure(channel: string, err: unknown): void {
  if (err instanceof ClipNotReadableError) {
    return; // already logged where it was thrown, with the clip ID
  }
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
 * Creates a clip of the channel with the streamer's stored OAuth token and waits for it to be readable.
 * @param channel - Twitch channel login, used in log lines.
 * @param broadcasterId - Twitch user ID of the channel.
 * @returns The clip's public URL, or null if the streamer has no usable token.
 * @throws {ClipOfflineError} If the channel isn't live.
 * @throws {ClipMissingScopeError} If Twitch refused the streamer's token.
 * @throws {ClipRateLimitError} If Twitch rate-limited the request.
 * @throws {ClipNotReadableError} If the clip was created but never became readable, or looking it up failed.
 */
async function makeClipUrl(channel: string, broadcasterId: string): Promise<string | null> {
  const streamer = await getStreamerByTwitchUserId(broadcasterId);
  const token = streamer ? await getValidToken(streamer) : null;
  if (!token) {
    log.warn(`[Twitch] !clip in ${channel}: no connected streamer token, skipping`);
    return null;
  }

  const clipId = await createClip(broadcasterId, token);
  let url: string | null;
  try {
    url = await waitForClip(clipId, token);
  } catch (err) {
    log.error(`[Twitch] !clip failed in ${channel}:`, err);
    throw new ClipNotReadableError(clipId);
  }
  if (!url) {
    log.warn(`[Twitch] !clip in ${channel}: clip ${clipId} did not become readable in time`);
    throw new ClipNotReadableError(clipId);
  }
  return url;
}

/**
 * Picks what to tell the viewer about a failed clip attempt.
 * @param err - What the attempt threw.
 * @returns The reply text (without the `@name`), or null when the failure stays silent in chat (the channel being offline).
 */
function failureReply(err: unknown): string | null {
  if (err instanceof ClipOfflineError) return null;
  if (err instanceof ClipRateLimitError) return CLIP_RATE_LIMITED_REPLY;
  if (err instanceof ClipNotReadableError) return CLIP_NOT_READABLE_REPLY;
  return CLIP_CREATE_FAILED_REPLY;
}

/**
 * Sends a failure reply, giving up on it after {@link FAILURE_REPLY_TIMEOUT_MS}. A failed or stalled
 * send is logged, never thrown, so it is safe to run without awaiting.
 * @param runtime - Chat runtime used to send the reply.
 * @param channel - Twitch channel login.
 * @param text - The full message, including the `@name`.
 */
async function sendFailureReply(runtime: ClipRuntime, channel: string, text: string): Promise<void> {
  try {
    const sent = await resolveWithin(runtime.send(channel, text), FAILURE_REPLY_TIMEOUT_MS);
    if (sent === null) log.warn(`[Twitch] !clip in ${channel}: the failure reply took over ${FAILURE_REPLY_TIMEOUT_MS / 1000}s to send, giving up on it`);
  } catch (err) {
    log.warn(`[Twitch] !clip in ${channel}: could not send the failure reply:`, err);
  }
}

/**
 * Makes the clip, and when that fails logs why and tells the viewer in chat (one short message, no
 * extra Twitch calls, so the cooldowns the attempt already claimed still bound how often it repeats).
 * The reply is sent without being awaited, so it can never hold the in-flight guard past the poll's deadline;
 * a failed or stalled send (given up after 5s) is logged, never thrown, and nothing is posted to Discord.
 * @param runtime - Chat runtime used to send the failure reply.
 * @param channel - Twitch channel login.
 * @param broadcasterId - Twitch user ID of the channel.
 * @param viewer - Display name of the viewer who asked, for the reply.
 * @returns The clip's public URL, or null when there is none (the failure was logged and, where it should be, replied to).
 */
async function clipUrlOrReply(runtime: ClipRuntime, channel: string, broadcasterId: string, viewer: string): Promise<string | null> {
  try {
    return await makeClipUrl(channel, broadcasterId);
  } catch (err) {
    logClipFailure(channel, err);
    const reply = failureReply(err);
    if (reply) void sendFailureReply(runtime, channel, `@${viewer} ${reply}`);
    return null;
  }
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
 * Tells whether a request is blocked by the in-flight guard or either cooldown, without claiming anything.
 *
 * @param key - Channel cooldown and in-flight key (`twitch:<channel>`).
 * @param streamerId - Internal streamer record ID the viewer cooldown is scoped to.
 * @param viewerId - Twitch user ID of the viewer asking for the clip.
 * @returns True when the request must be dropped.
 */
function isThrottled(key: string, streamerId: number, viewerId: string): boolean {
  return inFlightChannels.has(key)
    || channelCooldown.isCoolingDown(key)
    || viewerCooldown.getRemainingSeconds(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS) > 0;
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
  if (isThrottled(key, streamerId, viewerId)) return false;
  channelCooldown.tryClaim(key);
  viewerCooldown.tryClaim(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS);
  return true;
}

/**
 * Reads the guild's `!clip` settings and checks that the caller may use the command. A viewer the
 * role setting turns away claims only their own cooldown, which keeps them from querying the
 * settings on every message without touching the channel's cooldown.
 *
 * @param channel - Twitch channel the command was sent in, for log lines.
 * @param streamerId - Internal streamer record ID of the channel.
 * @param caller - The command invoker's Twitch user ID.
 * @param roles - The caller's chat badges.
 * @returns The guild's settings when the caller may proceed; null when `!clip` is disabled, the
 *   caller's role is too low, or the settings couldn't be read (the command then fails closed).
 */
async function resolveClipAccess(
  channel: string,
  streamerId: number,
  caller: { id: string },
  roles: ChatRoleInfo,
): Promise<StreamerClipConfig | null> {
  let config: StreamerClipConfig | null;
  try {
    config = await getClipConfigForStreamer(streamerId);
  } catch (err) {
    log.error(`[Twitch] !clip in ${channel}: could not read the clip settings, ignoring the command:`, err);
    return null;
  }
  if (!config?.enabled) return null;
  if (!hasRequiredRole(config.min_role, roles)) {
    viewerCooldown.tryClaim(streamerId, caller.id, VIEWER_COOLDOWN_SECONDS);
    return null;
  }
  return config;
}

/**
 * Posts a created clip to the guild's chosen Discord channel as plain text. Mentions are
 * disabled by the sender, and the names are escaped so they can't format the message.
 *
 * @param config - The guild's settings; nothing is posted without a channel.
 * @param post - The channel login, the requesting viewer's name and the clip URL.
 * @returns Resolves once the post was tried; never rejects.
 */
async function postClipToDiscord(
  config: StreamerClipConfig,
  post: { channel: string; viewer: string; url: string },
): Promise<void> {
  if (!config.discord_channel_id) return;
  const text = `New clip of ${escapeMarkdown(post.channel)}, requested by ${escapeMarkdown(post.viewer)}: ${post.url}`;
  await sendDiscordChannelMessage(config.guild_id, config.discord_channel_id, text);
}

/**
 * Decides whether a `!clip` request may run, and if so claims its slot. A request the in-memory
 * guards already stop never reads the settings. The settings read awaits, so the slot is claimed
 * again afterwards: a concurrent request may have taken it meanwhile.
 *
 * @param key - Channel cooldown and in-flight key (`twitch:<channel>`).
 * @param request - The chat message and who sent it, with its streamer ID known.
 * @param streamerId - Internal streamer record ID of the channel.
 * @returns The guild's settings when the request may run (its cooldowns are now claimed); null when it must be dropped.
 */
async function admitClip(key: string, request: ClipRequest, streamerId: number): Promise<StreamerClipConfig | null> {
  const { channel, caller, roles } = request;
  if (isThrottled(key, streamerId, caller.id)) return null;
  const config = await resolveClipAccess(channel, streamerId, caller, roles);
  return config && claimClipSlot(key, streamerId, caller.id) ? config : null;
}

/**
 * Handle a `!clip` command in Twitch chat: clips the live stream with the streamer's token and
 * replies with the link. Which chat members may use it is the guild's setting (everyone unless a
 * manager narrowed it; the broadcaster always may), and a guild can switch it off or have each
 * created clip posted to a Discord channel too. A disabled command or a turned-away viewer gets
 * no reply and costs the channel nothing. Throttled per channel (30s) and per viewer
 * (2 min), and only one clip runs per channel at a time. A success sends the link; a failure the
 * viewer can't see (the clip never became readable, Twitch rate-limited the request, Create Clip
 * failed or was refused) sends one short reply naming them, and posts nothing to Discord. A channel
 * that is offline and a streamer with no connected token stay silent. Every failure is logged and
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
  const config = await admitClip(key, request, streamerId);
  if (!config) return;

  // admitClip claimed the channel cooldown synchronously, so a request arriving before this mark is throttled.
  inFlightChannels.add(key);
  try {
    const url = await clipUrlOrReply(runtime, channel, broadcasterId, caller.name);
    if (!url) return;
    // Posted before the chat reply and not awaited: neither side waits on, or fails because of, the other.
    fireAndForget(postClipToDiscord(config, { channel, viewer: caller.name, url }), 'Clip Discord post error', log);
    await runtime.send(channel, `@${caller.name} clip created: ${url}`);
    log.info(`[Twitch] Sent !clip in ${channel} for ${caller.name} — ${url}`);
  } catch (err) {
    logClipFailure(channel, err);
  } finally {
    inFlightChannels.delete(key);
  }
}
