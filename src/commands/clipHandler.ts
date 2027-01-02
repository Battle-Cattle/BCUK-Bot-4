// `!clip` in Twitch chat: who may use it. What happens to an admitted clip is in `clipRun.ts`.
import { createLogger } from '../shared/logger';
import { getClipConfigForStreamer } from '../db';
import type { StreamerClipConfig } from '../db';
import { createClip } from '../twitch/twitchClips';
import { resolveCommand } from './commandUtils';
import { hasRequiredRole } from './advancedCommands/advancedCommandGates';
import type { ChatRoleInfo } from './advancedCommands/advancedCommandGates';
import {
  chargeViewer, claimClipSlot, finishClip, getClipRuntime, getClipToken, isClipThrottled,
  releaseClipSlot, reportClipFailure, type ClipJob,
} from './clipRun';

const log = createLogger('Clip');

const CLIP_COMMAND = '!clip';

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
    chargeViewer(streamerId, caller.id);
    return null;
  }
  return config;
}

/**
 * Decides whether a `!clip` request may run, and if so claims its slot. A request the in-memory
 * guards already stop never reads the settings. The settings read awaits, so the slot is claimed
 * afterwards: a concurrent request may have taken it meanwhile.
 *
 * @param request - The chat message and who sent it.
 * @param streamerId - Internal streamer record ID of the channel.
 * @returns The guild's settings when the request may run (its slot is now claimed); null when it must be dropped.
 */
async function admitClip(request: ClipRequest, streamerId: number): Promise<StreamerClipConfig | null> {
  const { channel, caller, roles } = request;
  if (isClipThrottled(channel, streamerId, caller.id)) return null;
  const config = await resolveClipAccess(channel, streamerId, caller, roles);
  return config && claimClipSlot(channel, streamerId, caller.id) ? config : null;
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
  const runtime = getClipRuntime();
  if (!runtime || !broadcasterId || streamerId === null) {
    log.warn(`[Twitch] !clip in ${channel} skipped: ${describeMissingPrerequisite(!!runtime, broadcasterId, streamerId)}`);
    return;
  }

  const config = await admitClip(request, streamerId);
  if (!config) return;

  const job: ClipJob = { runtime, channel, viewer: caller.name, config };
  try {
    const token = await getClipToken(channel, broadcasterId);
    if (!token) return;
    await finishClip(job, { clipId: await createClip(broadcasterId, token), token });
  } catch (err) {
    reportClipFailure(job, err);
  } finally {
    releaseClipSlot(channel);
  }
}
