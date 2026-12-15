import { sleep } from '../shared/sleep';
import { assertHelixOk } from './helixErrors';
import { authHeaders, twitchFetch } from './twitchApi';

/** Thrown by {@link createClip} when Twitch refuses because the channel is not live (404). */
export class ClipOfflineError extends Error {
  /** Creates the error with its fixed message. */
  constructor() {
    super('[TwitchAPI] createClip failed: channel is offline');
    this.name = 'ClipOfflineError';
  }
}

/**
 * Thrown by {@link createClip} on a 401/403: the stored streamer token lacks `clips:edit`
 * (tokens connected before the scope was added) or is otherwise not allowed to clip. A 401 is a
 * missing scope or invalid token (reconnecting fixes it); a 403 can also mean the channel limits
 * who may clip, which reconnecting does not fix.
 */
export class ClipMissingScopeError extends Error {
  /**
   * Creates the error.
   * @param status HTTP status Twitch returned (401 or 403).
   */
  constructor(readonly status: number) {
    super(`[TwitchAPI] createClip failed: ${status} (token missing clips:edit scope or not authorised)`);
    this.name = 'ClipMissingScopeError';
  }
}

/** Thrown by {@link createClip} and {@link getClip} on a 429: Twitch's rate limit or clip quota is used up. */
export class ClipRateLimitError extends Error {
  /**
   * Creates the error.
   * @param label Name of the failing call, used in the message.
   */
  constructor(label: string) {
    super(`[TwitchAPI] ${label} failed: rate limited (429)`);
    this.name = 'ClipRateLimitError';
  }
}

/** A clip as returned by Twitch's Get Clips endpoint (only the fields the bot uses). */
export interface TwitchClip {
  id: string;
  url: string;
}

/**
 * How long a new clip gets to become readable before {@link waitForClip} gives up. Twitch can take
 * most of a minute to process a clip, and discards one that never finishes, so the warning for a
 * clip that is still missing at this point stays.
 */
const CLIP_POLL_TIMEOUT_MS = 60_000;

/** Waits before the first polls, in order: quick at first, since most clips are readable within seconds. */
const CLIP_POLL_RAMP_MS = [1_000, 2_000, 3_000, 5_000, 5_000, 7_000];

/** Wait before every later poll: the backoff stops growing here, which keeps a full run to about 9 lookups. */
const CLIP_POLL_MAX_INTERVAL_MS = 10_000;

/**
 * Creates a clip of the broadcaster's live stream via Helix Create Clip. Not retried: the call
 * is not idempotent, so a retry could create a second clip and burn quota.
 * @param broadcasterId Twitch user ID of the channel to clip.
 * @param userToken Broadcaster OAuth user token with the `clips:edit` scope.
 * @returns The new clip's ID (the clip may not be readable yet; see {@link waitForClip}).
 * @throws {ClipOfflineError} On 404, the channel is not live.
 * @throws {ClipMissingScopeError} On 401/403, the token lacks `clips:edit`.
 * @throws {ClipRateLimitError} On 429.
 * @throws If Twitch returns any other non-OK status or no clip ID.
 */
export async function createClip(broadcasterId: string, userToken: string): Promise<string> {
  const res = await twitchFetch(
    `https://api.twitch.tv/helix/clips?broadcaster_id=${encodeURIComponent(broadcasterId)}`,
    { method: 'POST', headers: authHeaders(userToken) },
  );
  if (res.status === 404) throw new ClipOfflineError();
  if (res.status === 401 || res.status === 403) throw new ClipMissingScopeError(res.status);
  if (res.status === 429) throw new ClipRateLimitError('createClip');
  assertHelixOk(res, 'createClip');
  const data = await res.json() as { data: { id: string }[] };
  const id = data.data[0]?.id;
  if (!id) throw new Error('[TwitchAPI] createClip returned no clip id');
  return id;
}

/**
 * Looks up a clip via Helix Get Clips. A single request with no retry, since callers poll.
 * @param clipId Twitch clip ID returned by {@link createClip}.
 * @param userToken Broadcaster OAuth user token.
 * @returns The clip, or null while Twitch has not made it readable yet.
 * @throws {ClipRateLimitError} On 429.
 * @throws If Twitch returns any other non-OK status.
 */
export async function getClip(clipId: string, userToken: string): Promise<TwitchClip | null> {
  const res = await twitchFetch(
    `https://api.twitch.tv/helix/clips?id=${encodeURIComponent(clipId)}`,
    { headers: authHeaders(userToken) },
  );
  if (res.status === 429) throw new ClipRateLimitError('getClip');
  assertHelixOk(res, 'getClip');
  const data = await res.json() as { data: TwitchClip[] };
  return data.data[0] ?? null;
}

/**
 * Resolves with `promise`'s result, or with `null` if it has not settled after `ms`. The
 * abandoned promise is left running (fetch has its own timeout) but its rejection is swallowed.
 * @param promise The operation to bound.
 * @param ms Milliseconds to wait before giving up.
 * @returns The promise's result, or null on timeout.
 */
export async function resolveWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One poll of {@link getClip} bounded by `remaining` ms. A 429 counts as "not readable yet", so
 * the next poll (if the deadline allows) tries again.
 * @param clipId Twitch clip ID.
 * @param userToken Broadcaster OAuth user token.
 * @param remaining Milliseconds left before the overall deadline.
 * @returns The clip, or null if not readable yet, rate limited, or out of time.
 * @throws If Twitch returns a non-OK status other than 429.
 */
async function lookupOrNull(clipId: string, userToken: string, remaining: number): Promise<TwitchClip | null> {
  try {
    return await resolveWithin(getClip(clipId, userToken), remaining);
  } catch (err) {
    if (err instanceof ClipRateLimitError) return null;
    throw err;
  }
}

/**
 * How long to wait before the poll with this (zero-based) number: the backoff ramp, then the longest step.
 * @param attempt Zero-based number of the poll about to run.
 * @returns Milliseconds to sleep first.
 */
function pollIntervalMs(attempt: number): number {
  return CLIP_POLL_RAMP_MS[attempt] ?? CLIP_POLL_MAX_INTERVAL_MS;
}

/**
 * Polls {@link getClip} with a growing wait (1s, 2s, 3s, 5s, 5s, 7s, then 10s) until the clip is
 * readable, giving up once 60 seconds have elapsed (Twitch discards a clip that never becomes
 * readable). The sleep and each lookup are capped at the time remaining, so the call never returns
 * later than the deadline and never starts a lookup at it. A 429 on a poll is treated as not ready
 * yet. Lookups are single requests with no retry, so a lookup abandoned at the deadline cannot
 * fire again afterwards.
 * @param clipId Twitch clip ID returned by {@link createClip}.
 * @param userToken Broadcaster OAuth user token.
 * @returns The clip's public URL, or null if it never appeared in time.
 * @throws If a poll gets a non-OK response other than 429 from Twitch before the deadline.
 */
export async function waitForClip(clipId: string, userToken: string): Promise<string | null> {
  const deadline = Date.now() + CLIP_POLL_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    const untilDeadline = deadline - Date.now();
    if (untilDeadline <= 0) return null;
    await sleep(Math.min(pollIntervalMs(attempt), untilDeadline));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const clip = await lookupOrNull(clipId, userToken, remaining);
    if (clip) return clip.url;
  }
}
