// A clip an app asks for, as if the streamer had typed `!clip`: the live check, the announcement, the
// result the app gets, and answering before the clip is readable. The rest is in `clipRun.ts`.
import { createLogger } from '../shared/logger';
import { getClipConfigForStreamer, isKeyApprovedForGuild } from '../db';
import type { StreamerClipConfig } from '../db';
import {
  createClip, resolveWithin, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';
import { getStreams, type TwitchStream } from '../twitch/twitchApi';
import { normalizeTwitchChannelName } from '../twitch/twitchChannelName';
import { fireAndForget } from './commandUtils';
import {
  claimClipSlot, finishClip, getClipRuntime, getClipToken, releaseClipSlot, reportClipFailure,
  sendBestEffort, type ClipJob, type ClipRuntime, type CreatedClip,
} from './clipRun';

const log = createLogger('Clip');

/** How long the API route waits to learn whether the stream is live before going on without knowing. */
const LIVE_LOOKUP_TIMEOUT_MS = 3_000;

/** Outcome of {@link executeClipForApi}. */
export type ApiClipResult = 'ok' | 'offline' | 'rate_limited' | 'not_authorised' | 'busy' | 'failed';

/** The streamer whose channel an app is clipping. */
export interface ApiClipStreamer {
  /** `streamer.id`. */
  id: number;
  /** Twitch login of the channel. */
  twitch_name: string;
  /** Twitch user ID of the channel, or null when not known. */
  twitch_user_id: string | null;
}

/** What an API clip's checks work from. */
interface ApiClipRequest {
  streamer: ApiClipStreamer;
  broadcasterId: string;
  keyId: number;
}

/** An API clip that passed its checks, ready for Twitch to create. */
interface PreparedApiClip {
  job: ClipJob;
  broadcasterId: string;
  token: string;
  /** Whether the live lookup confirmed the stream, so the announcement can go out before the clip is made. */
  confirmedLive: boolean;
}

/** A clip Twitch accepted for an app, still to be waited for. */
interface StartedApiClip {
  job: ClipJob;
  clip: CreatedClip;
}

/**
 * Asks Twitch whether the channel is live. A lookup that fails or is too slow is not an answer:
 * Create Clip refuses an offline channel itself.
 * @param channel - Twitch channel login, used in the log line.
 * @param broadcasterId - Twitch user ID of the channel.
 * @returns The live stream (empty array when offline), or null when Twitch didn't say.
 */
async function lookUpLive(channel: string, broadcasterId: string): Promise<TwitchStream[] | null> {
  try {
    return await resolveWithin(getStreams([broadcasterId]), LIVE_LOOKUP_TIMEOUT_MS);
  } catch (err) {
    log.warn(`[Twitch] !clip in ${channel}: could not check whether the stream is live:`, err);
    return null;
  }
}

/**
 * Reads where the clip may be posted in Discord. The key needs approval in the streamer's own server to
 * post there; being approved elsewhere is not enough. The clip and chat messages don't depend on it.
 * @param streamer - The channel's streamer.
 * @param keyId - Id of the calling API key.
 * @returns The guild's settings, or null when nothing may be posted.
 */
async function readDiscordTarget(streamer: ApiClipStreamer, keyId: number): Promise<StreamerClipConfig | null> {
  const config = await getClipConfigForStreamer(streamer.id);
  if (!config?.discord_channel_id) return config;
  try {
    if (await isKeyApprovedForGuild(keyId, config.guild_id)) return config;
    log.warn(`[Twitch] !clip for streamer ${streamer.id}: API key ${keyId} is not approved for guild ${config.guild_id}, not posting to Discord`);
  } catch (err) {
    // Only the Discord post depends on the approval: never post without it, but still make the clip.
    log.error(`[Twitch] !clip for streamer ${streamer.id}: could not check API key ${keyId}'s approval, not posting to Discord:`, err);
  }
  return null;
}

/**
 * Tells whether the connected Twitch account is known to be another channel than the streamer's login,
 * which a login changed without reconnecting leaves behind. Clipping it would announce in one channel
 * and clip another.
 * @param channel - Normalised Twitch channel login.
 * @param actualId - Twitch user ID the login is known to have, if any.
 * @param storedId - Twitch user ID of the connected account.
 * @returns True (already logged) when they differ.
 */
function isOtherAccount(channel: string, actualId: string | undefined, storedId: string): boolean {
  if (actualId === undefined || actualId === storedId) return false;
  log.warn(`[Twitch] !clip in ${channel}: the connected Twitch account is a different channel, no clip made; update the streamer's Twitch name or reconnect Twitch`);
  return true;
}

/**
 * Runs the checks an API clip passes before anything is said in chat. Nothing here posts to chat.
 * @param runtime - Chat runtime the clip will be announced with.
 * @param channel - Normalised Twitch channel login.
 * @param request - The channel's streamer, its Twitch user ID and the calling key.
 * @returns The prepared clip, or why there is none.
 */
async function prepareApiClip(
  runtime: ClipRuntime,
  channel: string,
  { streamer, broadcasterId, keyId }: ApiClipRequest,
): Promise<PreparedApiClip | 'offline' | 'not_authorised'> {
  if (isOtherAccount(channel, runtime.getLoginUserIds().get(channel), broadcasterId)) return 'not_authorised';
  const config = await readDiscordTarget(streamer, keyId);
  const token = await getClipToken(channel, broadcasterId);
  if (!token) return 'not_authorised';
  const streams = await lookUpLive(channel, broadcasterId);
  if (streams?.length === 0) {
    log.info(`[Twitch] !clip in ${channel}: channel is offline, no clip made`);
    return 'offline';
  }
  // For a channel the bot isn't in, the live stream's login is what shows a changed login.
  if (streams && streams[0]?.user_login.toLowerCase() !== channel) {
    log.warn(`[Twitch] !clip in ${channel}: the live stream belongs to another channel, no clip made; update the streamer's Twitch name or reconnect Twitch`);
    return 'not_authorised';
  }
  const viewer = streams?.[0]?.user_name || streamer.twitch_name;
  return { job: { runtime, channel, viewer, config }, broadcasterId, token, confirmedLive: streams !== null };
}

/**
 * Names the result an app is given for a failed Create Clip call.
 * @param err - What the call threw.
 * @returns The result.
 */
function apiFailureResult(err: unknown): ApiClipResult {
  if (err instanceof ClipOfflineError) return 'offline';
  if (err instanceof ClipRateLimitError) return 'rate_limited';
  return err instanceof ClipMissingScopeError ? 'not_authorised' : 'failed';
}

/**
 * Announces a prepared clip and asks Twitch to create it. The announcement is not awaited.
 * @param prepared - The clip that passed its checks.
 * @returns The accepted clip, or why there is none (chat has been told, where `!clip` would tell it).
 */
async function createApiClip(prepared: PreparedApiClip): Promise<StartedApiClip | ApiClipResult> {
  const { job, broadcasterId, token, confirmedLive } = prepared;
  /** Posts the line that stands in for the `!clip` message. */
  const announce = (): void => {
    void sendBestEffort(job.runtime, job.channel, `${job.viewer} has requested a clip`, 'the announcement');
  };
  try {
    if (confirmedLive) announce();
    const clipId = await createClip(broadcasterId, token);
    if (!confirmedLive) announce();
    return { job, clip: { clipId, token } };
  } catch (err) {
    reportClipFailure(job, err);
    return apiFailureResult(err);
  }
}

/**
 * Checks an API clip and creates it. Never rejects, so the caller always gets to release the slot.
 * @param runtime - Chat runtime the clip will be announced with.
 * @param channel - Normalised Twitch channel login.
 * @param request - The channel's streamer, its Twitch user ID and the calling key.
 * @returns The accepted clip, or why there is none.
 */
async function startApiClip(
  runtime: ClipRuntime,
  channel: string,
  request: ApiClipRequest,
): Promise<StartedApiClip | ApiClipResult> {
  try {
    const prepared = await prepareApiClip(runtime, channel, request);
    return typeof prepared === 'string' ? prepared : await createApiClip(prepared);
  } catch (err) {
    log.error(`[Twitch] !clip failed in ${channel}:`, err);
    return 'failed';
  }
}

/**
 * Makes a clip for an app, as if the streamer had typed `!clip` in their own chat: same cooldowns,
 * in-flight guard, replies and Discord post, with an announcement in place of the chat message. The
 * guild switching `!clip` off, or limiting its role, does not apply. An offline channel gets nothing
 * in chat or Discord. Discord is only posted to when the key is approved for the streamer's server.
 * @param streamer - The key owner's streamer record.
 * @param keyId - Id of the calling API key.
 * @returns As soon as Twitch accepts the clip (`ok`) or it is refused; the link follows in chat later.
 */
export async function executeClipForApi(streamer: ApiClipStreamer, keyId: number): Promise<ApiClipResult> {
  const runtime = getClipRuntime();
  const channel = normalizeTwitchChannelName(streamer.twitch_name);
  const broadcasterId = streamer.twitch_user_id;
  if (!runtime || !channel) return 'failed';
  if (!broadcasterId) return 'not_authorised';
  // The broadcaster's Twitch user ID is what chat keys their viewer cooldown on.
  if (!claimClipSlot(channel, streamer.id, broadcasterId)) return 'busy';

  const started = await startApiClip(runtime, channel, { streamer, broadcasterId, keyId });
  if (typeof started === 'string') {
    releaseClipSlot(channel);
    return started;
  }
  fireAndForget(finishClip(started.job, started.clip).finally(() => releaseClipSlot(channel)), 'Clip error', log);
  return 'ok';
}
