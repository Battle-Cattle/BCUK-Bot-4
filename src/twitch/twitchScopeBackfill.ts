// Learns which OAuth scopes a stored broadcaster token holds when the connect flow didn't record
// them (#1333): tokens saved before `streamer.eventsub_token_scopes` existed. Two paths share
// `ensureStreamerScopes`: a boot pass over every streamer with a token and unknown scopes, and a
// lazy check when a streamer's own dashboard or settings page loads. A token Twitch rejects is
// left exactly as it is (no clear, no prompt): the reconnect prompt only ever follows scopes
// Twitch actually reported.
import { createLogger } from '../shared/logger';
import { getStreamersWithUnknownScopes, saveStreamerScopesIfUnknown } from '../db';
import type { DbStreamerEventSub } from '../db';
import { getUserFromToken, getValidToken } from './twitchUserTokens';
import { describeMissingScopes, missingScopes } from './twitchScopes';

const log = createLogger('TwitchScopes');

/** How long a page load waits for a scope check before it renders without a prompt. */
const LAZY_TIMEOUT_MS = 1500;
/** Minimum gap between two Twitch checks for the same streamer, so repeated page loads don't hammer Twitch. */
const RETRY_MS = 10 * 60 * 1000;
/** Tokens this close to expiring are left to the refresh path (which records scopes itself). Matches `getValidToken`. */
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

const inFlight = new Map<number, Promise<string[] | null>>();
const lastAttempt = new Map<number, number>();

/** Options for {@link ensureStreamerScopes}. */
interface EnsureOptions {
  /** Whether an expired token may be refreshed to validate it. The boot pass never refreshes, so it can't race EventSub's own refresh of the same token. */
  allowRefresh: boolean;
}

/**
 * Picks the access token to validate, or null when none should be used now.
 * @param streamer - Streamer row with the stored token.
 * @param allowRefresh - Whether an expired token may be refreshed.
 * @returns An access token, or null when there is none or it is expired and refreshing isn't allowed.
 */
async function tokenToValidate(streamer: DbStreamerEventSub, allowRefresh: boolean): Promise<string | null> {
  if (allowRefresh) return getValidToken(streamer);
  const expiry = streamer.eventsub_token_expiry;
  // eventsub_token_expiry is BIGINT epoch ms — safe to coerce.
  if (expiry != null && Date.now() > Number(expiry) - EXPIRY_BUFFER_MS) return null;
  return streamer.eventsub_access_token;
}

/**
 * Asks Twitch which scopes the streamer's stored token holds and saves them if still unknown.
 * @param streamer - Streamer row whose scopes are unknown.
 * @param allowRefresh - Whether an expired token may be refreshed to validate it.
 * @returns The scopes Twitch reported, or null when the token can't be checked or Twitch lists none.
 */
async function validateAndSave(streamer: DbStreamerEventSub, allowRefresh: boolean): Promise<string[] | null> {
  try {
    const token = await tokenToValidate(streamer, allowRefresh);
    if (!token) return null;
    const validated = await getUserFromToken(token);
    if (!validated?.scopes) return null;
    await saveStreamerScopesIfUnknown(streamer.id, validated.scopes);
    return validated.scopes;
  } catch (err) {
    log.warn(`Scope check failed for ${streamer.twitch_name ?? 'unknown'}:`, err);
    return null;
  }
}

/**
 * Tells whether Twitch was asked about this streamer's token within {@link RETRY_MS}.
 * @param streamerId - `streamer.id` of the streamer.
 * @returns True while the retry window is still open.
 */
function attemptedRecently(streamerId: number): boolean {
  const last = lastAttempt.get(streamerId);
  return last !== undefined && Date.now() - last < RETRY_MS;
}

/**
 * Returns a streamer's stored token scopes, asking Twitch once if they are not known yet. Never
 * throws. Concurrent calls for one streamer share a single request, and a streamer Twitch couldn't
 * answer for isn't asked again for {@link RETRY_MS}.
 * @param streamer - Streamer row, as read from the DB.
 * @param options - See {@link EnsureOptions}.
 * @returns The token's scopes, or null when they are still unknown.
 */
export function ensureStreamerScopes(streamer: DbStreamerEventSub, options: EnsureOptions): Promise<string[] | null> {
  if (streamer.eventsub_token_scopes !== null) return Promise.resolve(streamer.eventsub_token_scopes);
  const pending = inFlight.get(streamer.id); // checked before the retry window: a running attempt opened it
  if (pending) return pending;
  if (!streamer.eventsub_access_token || attemptedRecently(streamer.id)) return Promise.resolve(null);

  lastAttempt.set(streamer.id, Date.now());
  const attempt = validateAndSave(streamer, options.allowRefresh).finally(() => inFlight.delete(streamer.id));
  inFlight.set(streamer.id, attempt);
  return attempt;
}

/**
 * Boot pass: validates every stored token whose scopes are unknown, one at a time. Meant to run
 * fire-and-forget with its rejection logged, so a Twitch outage never delays startup. Streamers
 * it can't validate are checked lazily when their own page loads.
 * @returns A promise that settles once every streamer has been tried.
 */
export async function backfillStreamerScopes(): Promise<void> {
  const streamers = await getStreamersWithUnknownScopes();
  let saved = 0;
  for (const streamer of streamers) {
    if (await ensureStreamerScopes(streamer, { allowRefresh: false })) saved++;
  }
  log.info(`Scope backfill: ${saved} of ${streamers.length} stored token(s) validated`);
}

/**
 * Lists the features a streamer's stored token can't use because a required scope is missing, for
 * the reconnect prompt. Checks Twitch lazily when the scopes are unknown, but gives up after
 * {@link LAZY_TIMEOUT_MS} so a slow Twitch never holds up a page; the result then lands in the
 * DB for the next load.
 * @param streamer - The viewing streamer's row.
 * @returns Labels of what the missing scopes switch off; empty when nothing is missing or the scopes are unknown.
 */
export async function missingScopeLabels(streamer: DbStreamerEventSub): Promise<string[]> {
  if (!streamer.eventsub_access_token) return [];
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LAZY_TIMEOUT_MS); });
  try {
    const scopes = await Promise.race([ensureStreamerScopes(streamer, { allowRefresh: true }), timeout]);
    return describeMissingScopes(missingScopes(scopes));
  } finally {
    clearTimeout(timer);
  }
}
