// Twitch user-OAuth token handling for broadcasters who connected their channel: code exchange,
// refresh, validation, and `getValidToken` (refresh-if-near-expiry + persist). Used by EventSub,
// channel-point rewards, overlays, pricing and chat commands alike — not EventSub-specific.
import { createLogger } from '../shared/logger';
import { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET } from '../shared/config';
import { twitchFetch } from './twitchApi';
import { assertHelixOk } from './helixErrors';
import type { DbStreamerEventSub } from '../db';
import { saveStreamerToken, clearStreamerTokenIfRefreshToken, getStreamerById } from '../db';
import { createMutationQueue } from '../shared/mutationQueue';

const log = createLogger('TwitchToken');
const TOKEN_BUFFER_MS = 5 * 60 * 1000;
/** Serialises token refreshes per streamer id: Twitch rotates refresh tokens, so a second concurrent refresh with the same token fails. */
const refreshQueue = createMutationQueue();

/**
 * Whether a streamer's access token is expired or within {@link TOKEN_BUFFER_MS} of expiring.
 * @param streamer - The streamer row.
 * @returns True when the token should be refreshed before use.
 */
function tokenNeedsRefresh(streamer: DbStreamerEventSub): boolean {
  // eventsub_token_expiry is BIGINT epoch ms — safe to coerce, won't exceed MAX_SAFE_INTEGER until year 275760.
  return streamer.eventsub_token_expiry != null
    && Date.now() > Number(streamer.eventsub_token_expiry) - TOKEN_BUFFER_MS;
}

/**
 * Names a streamer in a log line.
 * @param streamer - The streamer row.
 * @returns Their Twitch login, or `unknown` when none is stored.
 */
function streamerLabel(streamer: DbStreamerEventSub): string {
  return streamer.twitch_name ?? 'unknown';
}

/**
 * Runs a change to a streamer's stored token after any refresh under way, so a refresh that finishes late can't write
 * the old token back over a disconnect or a new connection. `change` must not call {@link getValidToken}.
 * @param streamerId - The streamer's `streamer.id`.
 * @param change - The write to make.
 * @returns What the change returned.
 */
export function withTokenLock<T>(streamerId: number, change: () => Promise<T>): Promise<T> {
  return refreshQueue.run(String(streamerId), change);
}

/**
 * Returns a usable EventSub access token for `streamer`. Returns null if no access token is
 * stored; otherwise, refreshes it if it is expired or within {@link TOKEN_BUFFER_MS} of expiring.
 * Persists a successful refresh to the DB via `saveStreamerToken`.
 * @param streamer Streamer row carrying the current EventSub token/refresh-token pair.
 * @returns A valid access token, or null if none is available (no token stored, or refresh failed/impossible).
 */
export async function getValidToken(streamer: DbStreamerEventSub): Promise<string | null> {
  if (!streamer.eventsub_access_token) return null;
  if (!tokenNeedsRefresh(streamer)) return streamer.eventsub_access_token;
  return refreshQueue.run(String(streamer.id), () => refreshLocked(streamer));
}

/**
 * Refreshes a streamer's token while holding that streamer's refresh slot. Re-reads the row first,
 * so a caller that waited behind another refresh (or holds a stale snapshot) uses the token the
 * first one saved instead of replaying an already-rotated refresh token.
 * @param snapshot - The caller's (possibly stale) streamer row; used if the row no longer exists.
 * @returns A valid access token, or null if none is available, the row could not be re-read or it now holds a different Twitch account.
 */
async function refreshLocked(snapshot: DbStreamerEventSub): Promise<string | null> {
  let streamer: DbStreamerEventSub;
  try {
    streamer = (await getStreamerById(snapshot.id)) ?? snapshot;
  } catch (err) {
    // Don't refresh from a possibly stale snapshot (its refresh token may already be rotated), and
    // don't reject: callers like the EventSub bulk setup treat a rejection as failing every streamer.
    log.error(`Could not re-read ${streamerLabel(snapshot)} before refreshing the token — transient error, will retry on next reload:`, err);
    return null;
  }
  // The row now belongs to a different Twitch account (an admin switched it and the new one connected):
  // callers pair the returned token with the snapshot's identity, so don't hand them another account's token.
  const identityChanged = streamer.twitch_user_id !== snapshot.twitch_user_id;
  if (identityChanged) log.warn(`Twitch account changed for ${streamerLabel(snapshot)} since the caller read it — not returning the new account's token.`);
  if (!streamer.eventsub_access_token || identityChanged) return null;
  if (!tokenNeedsRefresh(streamer)) return streamer.eventsub_access_token;

  if (!streamer.eventsub_refresh_token || !streamer.twitch_user_id) {
    if (!streamer.eventsub_refresh_token) {
      log.warn(`No refresh token for ${streamerLabel(streamer)}`);
    } else {
      // Should not happen: eventsub_access_token and twitch_user_id are only ever written/cleared
      // together (see saveStreamerToken/clearStreamerToken). Treat as a permanent failure rather
      // than asserting non-null and letting mysql2 reject `undefined` as a bind parameter, which
      // would otherwise be misclassified below as a transient error that never self-heals.
      log.error(`Token refresh for ${streamerLabel(streamer)} has an access token but no twitch_user_id — refusing to save; re-authorization required.`);
    }
    return null;
  }

  return refreshAndSaveToken(streamer, streamer.eventsub_refresh_token, streamer.twitch_user_id);
}

/**
 * Exchanges `refreshToken` for a fresh EventSub token via Twitch and persists it to `streamer`'s
 * row. On an unrecoverable auth failure (400/401), clears the stored token instead.
 * @param streamer - Streamer row to refresh/persist the token for.
 * @param refreshToken - The current refresh token to exchange.
 * @param twitchUserId - The streamer's Twitch user ID, persisted alongside the new token.
 * @returns The refreshed access token, or null if the refresh failed.
 */
async function refreshAndSaveToken(
  streamer: DbStreamerEventSub,
  refreshToken: string,
  twitchUserId: string,
): Promise<string | null> {
  try {
    const tokens = await refreshUserToken(refreshToken);
    const expiryMs = tokens.expires_in != null ? Date.now() + tokens.expires_in * 1000 - 60_000 : null;
    await saveStreamerToken(streamer.id, {
      twitchUserId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiryMs,
      scopes: tokens.scope, // undefined when the response lists none: keep what is stored
    });
    log.info(`Token refreshed for ${streamerLabel(streamer)}`);
    return tokens.access_token;
  } catch (err) {
    if (err instanceof TwitchAuthError) {
      await clearIfStillCurrent(streamer, refreshToken, err);
    } else {
      log.error(`Token refresh failed for ${streamerLabel(streamer)} — transient error, will retry on next reload:`, err);
    }
    return null;
  }
}

/**
 * Clears a streamer's token after an unrecoverable refresh failure, unless the stored refresh
 * token has changed since the failed attempt (a reconnect or another refresh saved a newer one).
 * The check and the clear are one atomic DB statement, so a save landing in between is kept.
 * @param streamer - Streamer row whose refresh failed.
 * @param failedRefreshToken - The refresh token Twitch rejected.
 * @param err - The auth error Twitch returned.
 */
async function clearIfStillCurrent(streamer: DbStreamerEventSub, failedRefreshToken: string, err: TwitchAuthError): Promise<void> {
  if (!(await clearStreamerTokenIfRefreshToken(streamer.id, failedRefreshToken))) {
    log.warn(`Token refresh failed for ${streamerLabel(streamer)}, but a newer token is stored (or none) — keeping it:`, err);
    return;
  }
  log.error(`Token refresh failed for ${streamerLabel(streamer)} — re-authorization required:`, err);
}

/** Thrown when Twitch returns 400/401 — indicates invalid or expired credentials that require re-authorization. */
export class TwitchAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TwitchAuthError';
  }
}

export interface OAuthTokens {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  /** Scopes Twitch granted, when the token response lists them. */
  scope?: string[];
}

/**
 * POSTs a form-encoded request to Twitch's OAuth token endpoint and returns the parsed tokens.
 * Shared by `exchangeCode` and `refreshUserToken`, which only differ in the grant-type-specific
 * params they send — `client_id`/`client_secret` are added here for both.
 * @param grantParams - Grant-type-specific form params (e.g. `code`/`redirect_uri`, or `refresh_token`).
 * @param label - Human-readable label used in the thrown error message on failure.
 * @returns The parsed OAuth tokens.
 * @throws {TwitchAuthError} If Twitch returns 400 or 401 (invalid/expired code or refresh token).
 * @throws If Twitch returns any other non-OK status.
 */
async function postTokenRequest(grantParams: Record<string, string>, label: string): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    client_id: TWITCH_CLIENT_ID,
    client_secret: TWITCH_CLIENT_SECRET,
    ...grantParams,
  });
  const res = await twitchFetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (res.status === 400 || res.status === 401) throw new TwitchAuthError(`[TwitchAPI] ${label}: invalid/expired credentials (${res.status})`);
  assertHelixOk(res, label);
  const tokens = await res.json() as OAuthTokens;
  // Twitch documents `scope` as an array; anything else is treated as absent so it can never break saving the token.
  return { ...tokens, scope: Array.isArray(tokens.scope) ? tokens.scope : undefined };
}

/**
 * Exchanges an authorization code from Twitch's OAuth redirect for an access/refresh token pair.
 * @param code - Authorization code received from Twitch's OAuth redirect.
 * @param redirectUri - The exact redirect URI used in the authorization request (must match).
 * @returns The issued OAuth tokens.
 * @throws {TwitchAuthError} If Twitch returns 400 or 401 (invalid/expired code).
 * @throws If Twitch returns any other non-OK status.
 */
export async function exchangeCode(code: string, redirectUri: string): Promise<OAuthTokens> {
  return postTokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri }, 'exchangeCode');
}

/**
 * Exchanges a stored refresh token for a fresh access/refresh token pair.
 * @param refreshToken - The previously-issued refresh token.
 * @returns The refreshed OAuth tokens.
 * @throws {TwitchAuthError} If Twitch returns 400 or 401 (invalid/expired refresh token).
 * @throws If Twitch returns any other non-OK status.
 */
export async function refreshUserToken(refreshToken: string): Promise<OAuthTokens> {
  return postTokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'refreshUserToken');
}

/**
 * Validates a user access token and returns the owning user's ID, login and granted scopes, or null if invalid.
 * @param accessToken - Twitch user OAuth access token to validate.
 * @returns The token owner's Twitch user ID and login and the scopes it holds (null when the response lists none), or null if Twitch rejects it (400/401).
 * @throws If Twitch returns any other non-OK status.
 */
export async function getUserFromToken(accessToken: string): Promise<{ id: string; login: string; scopes: string[] | null } | null> {
  const res = await twitchFetch('https://id.twitch.tv/oauth2/validate', {
    headers: { Authorization: `OAuth ${accessToken}` },
  });
  if (res.status === 401 || res.status === 400) return null;
  assertHelixOk(res, 'getUserFromToken');
  const data = await res.json() as { user_id: string; login: string; scopes?: string[] };
  return { id: data.user_id, login: data.login, scopes: Array.isArray(data.scopes) ? data.scopes : null };
}
