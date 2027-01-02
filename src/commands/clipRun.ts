// What every clip goes through, whichever way it was asked for (`clipHandler.ts` for `!clip` in chat,
// `clipApi.ts` for an app): one clip per channel, the streamer's token, the wait for the clip,
// the chat replies and the Discord post.
import { createLogger } from '../shared/logger';
import { escapeMarkdown } from '@discordjs/formatters';
import { getStreamerByTwitchUserId } from '../db';
import type { StreamerClipConfig } from '../db';
import { sendDiscordChannelMessage } from '../discord/discordApi';
import { getValidToken } from '../twitch/twitchUserTokens';
import {
  waitForClip, resolveWithin, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';
import { fireAndForget } from './commandUtils';
import { createRuntimeRegistry } from '../shared/runtimeRegistry';
import type { TwitchSendRuntime } from './twitchRuntime';
import { createCooldownGate } from './cooldownGate';
import { createPerViewerCooldown } from './perViewerCooldown';

const log = createLogger('Clip');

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

/** How long a failure reply may take to send. It goes out after the poll has used its minute, so it must not hold the channel's in-flight guard on a chat connection that has hung. */
const FAILURE_REPLY_TIMEOUT_MS = 5_000;

const channelCooldown = createCooldownGate(CHANNEL_COOLDOWN_MS);
const viewerCooldown = createPerViewerCooldown();
const inFlightChannels = new Set<string>();

/**
 * Builds the channel cooldown and in-flight key.
 * @param channel - Twitch channel login.
 * @returns The key.
 */
function slotKey(channel: string): string {
  return `twitch:${channel}`;
}

/**
 * Tells whether a request is blocked by the in-flight guard or either cooldown, without claiming anything.
 * @param channel - Twitch channel login.
 * @param streamerId - Internal streamer record ID the viewer cooldown is scoped to.
 * @param viewerId - Twitch user ID of the viewer asking for the clip.
 * @returns True when the request must be dropped.
 */
export function isClipThrottled(channel: string, streamerId: number, viewerId: string): boolean {
  const key = slotKey(channel);
  return inFlightChannels.has(key)
    || channelCooldown.isCoolingDown(key)
    || viewerCooldown.getRemainingSeconds(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS) > 0;
}

/**
 * Checks the in-flight guard and both cooldowns, and only when all allow the attempt claims the
 * channel and viewer cooldowns and marks the channel as running, so a request one of them stops costs
 * nothing. A caller that gets true must call {@link releaseClipSlot} when its clip is done with.
 * @param channel - Twitch channel login.
 * @param streamerId - Internal streamer record ID the viewer cooldown is scoped to.
 * @param viewerId - Twitch user ID of the viewer asking for the clip.
 * @returns True when the attempt may proceed, false when it must be dropped.
 */
export function claimClipSlot(channel: string, streamerId: number, viewerId: string): boolean {
  if (isClipThrottled(channel, streamerId, viewerId)) return false;
  const key = slotKey(channel);
  channelCooldown.tryClaim(key);
  chargeViewer(streamerId, viewerId);
  inFlightChannels.add(key);
  return true;
}

/**
 * Marks the channel's clip as finished. The cooldowns stay claimed.
 * @param channel - Twitch channel login.
 */
export function releaseClipSlot(channel: string): void {
  inFlightChannels.delete(slotKey(channel));
}

/**
 * Claims only the viewer's own cooldown, without touching the channel's.
 * @param streamerId - Internal streamer record ID the viewer cooldown is scoped to.
 * @param viewerId - Twitch user ID of the viewer.
 */
export function chargeViewer(streamerId: number, viewerId: string): void {
  viewerCooldown.tryClaim(streamerId, viewerId, VIEWER_COOLDOWN_SECONDS);
}

// ─── Twitch runtime (registered from index.ts before startTwitchBot) ─────────

/** What a clip needs from the Twitch chat client. */
export interface ClipRuntime extends TwitchSendRuntime {
  /** Channel login → Twitch user ID of the channels the bot is in. */
  getLoginUserIds: () => ReadonlyMap<string, string>;
}

const clipRuntime = createRuntimeRegistry<ClipRuntime>();

/**
 * Stores the Twitch chat runtime used to send clip messages. Call once from index.ts when the Twitch runtimes are registered.
 * @param runtime - Twitch runtime whose `send` posts chat messages.
 */
export function registerClipRuntime(runtime: ClipRuntime): void {
  clipRuntime.register(runtime);
}

/**
 * Reads the registered chat runtime.
 * @returns The runtime, or null before registration.
 */
export function getClipRuntime(): ClipRuntime | null {
  return clipRuntime.get();
}

// ─── The clip ─────────────────────────────────────────────────────────────────

/** One admitted clip: where it is announced, who it is for and where it is posted. */
export interface ClipJob {
  runtime: ClipRuntime;
  /** Twitch channel login (also the send target). */
  channel: string;
  /** Name of the person who asked, used in replies and the Discord post. */
  viewer: string;
  /** The guild's clip settings, or null when there is nowhere to post in Discord. */
  config: StreamerClipConfig | null;
}

/** A clip Twitch has accepted, and the token to look it up with. */
export interface CreatedClip {
  clipId: string;
  token: string;
}

/**
 * Gets the streamer's stored OAuth token for the channel, refreshing it if needed.
 * @param channel - Twitch channel login, used in the log line.
 * @param broadcasterId - Twitch user ID of the channel.
 * @returns The token, or null (already logged) if the streamer has no usable one.
 */
export async function getClipToken(channel: string, broadcasterId: string): Promise<string | null> {
  const streamer = await getStreamerByTwitchUserId(broadcasterId);
  const token = streamer ? await getValidToken(streamer) : null;
  if (!token) log.warn(`[Twitch] !clip in ${channel}: no connected streamer token, skipping`);
  return token;
}

/**
 * Waits for an accepted clip to be readable.
 * @param channel - Twitch channel login, used in log lines.
 * @param clip - The accepted clip.
 * @returns The clip's public URL, or null (already logged) if it never became readable or looking it up failed.
 */
async function awaitClipUrl(channel: string, { clipId, token }: CreatedClip): Promise<string | null> {
  try {
    const url = await waitForClip(clipId, token);
    if (!url) log.warn(`[Twitch] !clip in ${channel}: clip ${clipId} did not become readable in time`);
    return url;
  } catch (err) {
    log.error(`[Twitch] !clip failed in ${channel}:`, err);
    return null;
  }
}

/**
 * Logs why a clip attempt failed, at a level that fits the cause. Never touches chat.
 * @param channel - Twitch channel the attempt was made in.
 * @param err - What the clip attempt threw.
 */
function logClipFailure(channel: string, err: unknown): void {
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
 * Picks what to tell the viewer about a failed clip attempt.
 * @param err - What the attempt threw.
 * @returns The reply text (without the `@name`), or null when the failure stays silent in chat (the channel being offline).
 */
function failureReply(err: unknown): string | null {
  if (err instanceof ClipOfflineError) return null;
  if (err instanceof ClipRateLimitError) return CLIP_RATE_LIMITED_REPLY;
  return CLIP_CREATE_FAILED_REPLY;
}

/**
 * Sends a message nothing waits on (a failure reply or the API route's announcement), giving up on it
 * after {@link FAILURE_REPLY_TIMEOUT_MS}. A failed or stalled send is logged, never thrown, so it is
 * safe to run without awaiting.
 * @param runtime - Chat runtime used to send the message.
 * @param channel - Twitch channel login.
 * @param text - The full message.
 * @param what - What the message is, for log lines.
 */
export async function sendBestEffort(runtime: ClipRuntime, channel: string, text: string, what: string): Promise<void> {
  try {
    const sent = await resolveWithin(runtime.send(channel, text), FAILURE_REPLY_TIMEOUT_MS);
    if (sent === null) log.warn(`[Twitch] !clip in ${channel}: ${what} took over ${FAILURE_REPLY_TIMEOUT_MS / 1000}s to send, giving up on it`);
  } catch (err) {
    log.warn(`[Twitch] !clip in ${channel}: could not send ${what}:`, err);
  }
}

/**
 * Logs why making a clip failed and tells the viewer in chat (one short message, no extra Twitch
 * calls, so the cooldowns the attempt already claimed still bound how often it repeats). The reply is
 * sent without being awaited, so it can never hold the in-flight guard past the poll's deadline.
 * @param job - The clip that failed.
 * @param err - What the attempt threw.
 */
export function reportClipFailure({ runtime, channel, viewer }: ClipJob, err: unknown): void {
  logClipFailure(channel, err);
  const reply = failureReply(err);
  if (reply) void sendBestEffort(runtime, channel, `@${viewer} ${reply}`, 'the failure reply');
}

/**
 * Posts a created clip to the guild's chosen Discord channel as plain text. Mentions are
 * disabled by the sender, and the names are escaped so they can't format the message.
 *
 * @param config - The guild's settings; nothing is posted when null or without a channel.
 * @param post - The channel login, the requesting viewer's name and the clip URL.
 * @returns Resolves once the post was tried; never rejects.
 */
async function postClipToDiscord(
  config: StreamerClipConfig | null,
  post: { channel: string; viewer: string; url: string },
): Promise<void> {
  if (!config?.discord_channel_id) return;
  const text = `New clip of ${escapeMarkdown(post.channel)}, requested by ${escapeMarkdown(post.viewer)}: ${post.url}`;
  await sendDiscordChannelMessage(config.guild_id, config.discord_channel_id, text);
}

/**
 * Waits for an accepted clip, then posts its link to Discord and chat. A clip that never becomes
 * readable gets a failure reply and no Discord post. Never rejects.
 * @param job - The admitted clip.
 * @param clip - The clip Twitch accepted.
 * @returns Resolves once the link (or failure reply) has been dealt with.
 */
export async function finishClip(job: ClipJob, clip: CreatedClip): Promise<void> {
  const { runtime, channel, viewer, config } = job;
  const url = await awaitClipUrl(channel, clip);
  if (!url) {
    void sendBestEffort(runtime, channel, `@${viewer} ${CLIP_NOT_READABLE_REPLY}`, 'the failure reply');
    return;
  }
  try {
    // Posted before the chat reply and not awaited: neither side waits on, or fails because of, the other.
    fireAndForget(postClipToDiscord(config, { channel, viewer, url }), 'Clip Discord post error', log);
    await runtime.send(channel, `@${viewer} clip created: ${url}`);
    log.info(`[Twitch] Sent !clip in ${channel} for ${viewer} — ${url}`);
  } catch (err) {
    logClipFailure(channel, err);
  }
}
