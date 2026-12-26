import { createHash } from 'node:crypto';
import { createLogger } from '../../shared/logger';
import { createEventSubSubscription, deleteEventSubSubscription } from './twitchApiEventSub';
import { TwitchAuthError } from '../twitchUserTokens';
import type { SubSpec } from './twitchEventSubSubscriptionGroups';

// Creating (or keeping) one EventSub subscription for one spec, and the auth-failure skip list
// that stops a token missing a scope from re-trying the same create every pass. Used by
// twitchEventSubSubscriptions.ts, which decides which specs a streamer wants.

const log = createLogger('EventSub');

// Tracks "login:type:tokenHash" triples that failed with 401 or 403 — skipped until bot restarts or
// token changes. Hashed rather than storing the raw access token: the key only needs to change
// when the token does (so a refreshed token naturally computes a different key and retries),
// not to retain the token's actual value in process memory for the (unbounded, until
// clearAuthFailedSubs runs) lifetime of this Set.
const authFailedSubs = new Set<string>();

/**
 * Derives the skip-key's token component without retaining the raw access token.
 * @param token - The streamer's Twitch user access token.
 * @returns The token's SHA-256 digest as hex.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Returns true if any subscription for the given login has previously failed with a 401 or 403 (a `TwitchAuthError`).
 * @param login - Streamer's Twitch login, as used in the skip key.
 * @returns True if at least one auth-failed skip key exists for that login.
 */
export function hasAuthFailedSubs(login: string): boolean {
  const prefix = `${login}:`;
  for (const key of authFailedSubs) if (key.startsWith(prefix)) return true;
  return false;
}

/**
 * Clears all auth-failed subscription records for the given login.
 * @param login - Streamer's Twitch login whose skip keys (for every type and token) are removed.
 */
export function clearAuthFailedSubs(login: string): void {
  const prefix = `${login}:`;
  for (const key of authFailedSubs) if (key.startsWith(prefix)) authFailedSubs.delete(key);
}

/** True if `a` and `b` describe the same condition, treating a missing key and an empty-string
 *  value as equal — Twitch's list response can echo a spec's unused optional condition keys back
 *  as `""` (e.g. `reward_id`, `from_broadcaster_user_id`), which must not stop an existing
 *  subscription from matching (the create would then 409 against it). Any key with a non-empty
 *  value on either side must match exactly, so a same-type subscription with a genuinely different
 *  condition (e.g. a leftover from an older API version whose condition shape has since changed)
 *  is still told apart from the one this spec wants.
 *  @param a - One EventSub condition object (e.g. from the list response).
 *  @param b - The other condition object (e.g. the spec's wanted condition).
 *  @returns True if every key's value matches, with missing and `""` treated as equal. */
export function conditionsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? '') !== (b[key] ?? '')) return false;
  }
  return true;
}

/**
 * Ensures a single subscription type is live on the given session: keeps an existing
 * subscription that's already bound to `sessionId` *and* `enabled` — a subscription can be bound
 * to the live session yet not `enabled` (e.g. `authorization_revoked`, `notification_failures_exceeded`),
 * in which case it isn't actually receiving notifications and must not be counted as live — deletes
 * one that's stale (bound to a different session, or not enabled) before recreating it, or creates
 * fresh if none exists. Logs the deletion at WARN when it's still bound to the live session (a
 * genuine anomaly), or at DEBUG when it's bound to a different session (routine post-reconnect
 * cleanup, counted in the pass's summary line).
 * @returns The create outcome (see {@link subscribe}; an existing live subscription counts as
 *   `live`, `kept`, with its id), whether a stale `existing` subscription is now gone (`deleted`) — `false` on a failed delete
 *   attempt, so the caller knows not to treat that id as already gone (it must remain eligible for
 *   {@link deleteStaleSubscriptions} to retry in the same round) — and whether this call is what
 *   removed it (`replaced`, false if it was already gone).
 * @param sessionId - ID of the live EventSub WebSocket session the subscription must be bound to.
 * @param spec - The subscription type, version and condition wanted.
 * @param token - Streamer's user access token used for the delete and create calls.
 * @param name - Streamer's Twitch login, used in logs and the auth-failure skip key.
 * @param existing - The streamer's current subscription matching this spec, or undefined if none was listed.
 */
export async function ensureSubscription(
  sessionId: string, spec: SubSpec, token: string, name: string,
  existing: { id: string; sessionId?: string; status?: string } | undefined,
): Promise<{ result: SubscribeAttempt; deleted: boolean; replaced: boolean }> {
  if (existing?.sessionId === sessionId && existing.status === 'enabled') {
    return { result: { kind: 'live', id: existing.id, how: 'kept' }, deleted: false, replaced: false };
  }
  let deleted = false;
  let replaced = false;
  if (existing) {
    if (existing.sessionId === sessionId) {
      // WARN: still bound to the *live* session yet not enabled (e.g. `authorization_revoked`,
      // `notification_failures_exceeded`) — a genuine anomaly, not something a reconnect explains.
      log.warn(`Deleting ${spec.type} subscription (${existing.id}) for ${name} — bound to the live session but not enabled (status=${existing.status})`);
    } else {
      // DEBUG, not WARN: every non-graceful reconnect (see forceReconnect in
      // twitchEventSubConnection.ts) starts a brand-new session, so *all* of the previous
      // session's subscriptions are legitimately "stale" here — this fires routinely on every
      // such reconnect, not just on an actual anomaly.
      log.debug(`Deleting stale ${spec.type} subscription (${existing.id}) for ${name} — bound to a different session (status=${existing.status})`);
    }
    try {
      replaced = await deleteEventSubSubscription(existing.id, token);
      deleted = true;
    } catch (err) {
      log.error(`Failed to delete stale ${spec.type} subscription for ${name}:`, err);
    }
  }
  const result = await subscribe(sessionId, spec, token, name);
  return { result, deleted, replaced };
}

/** Result of one subscription create attempt: `live` (created — with its id — or already
 *  existing per a 409, with `id: null` since Twitch doesn't return it), `auth` (auth/scope failure,
 *  or skipped because this token+type already auth-failed), or `transient` (any other failure).
 *  A `live` result's `how` says whether it was `created`, `kept` (already on this session) or
 *  `existed` (409). */
export type SubscribeAttempt =
  | { kind: 'live'; id: string | null; how: 'created' | 'kept' | 'existed' }
  | { kind: 'auth' }
  | { kind: 'transient' };

/** Creates a single EventSub subscription and classifies the outcome (see {@link SubscribeAttempt}).
 *  A 409 Conflict (`createEventSubSubscription` returns null) means an identical subscription
 *  already exists, so it counts as live — but with no id, so {@link deleteStaleSubscriptions} won't
 *  prune other same-type subscriptions on its account (it can't tell which one is the live one).
 *  Callers use a non-null id to identify "the subscription created this round" when pruning.
 *  @param sessionId - ID of the EventSub WebSocket session to bind the subscription to.
 *  @param spec - The subscription type, version and condition to create.
 *  @param token - Streamer's user access token for the create call.
 *  @param login - Streamer's Twitch login, used in logs and the auth-failure skip key.
 *  @returns `live` with the new id (`created`, or `existed` with a null id on 409), `auth` on a scope/auth failure or a skipped
 *    known auth failure, or `transient` on any other error. */
async function subscribe(sessionId: string, spec: SubSpec, token: string, login: string): Promise<SubscribeAttempt> {
  const skipKey = `${login}:${spec.type}:${hashToken(token)}`;
  if (authFailedSubs.has(skipKey)) return { kind: 'auth' };
  try {
    const id = await createEventSubSubscription(spec.type, spec.version, spec.condition, sessionId, token);
    authFailedSubs.delete(skipKey);
    if (id !== null) {
      log.debug(`Subscribed to ${spec.type} for ${login}`);
      return { kind: 'live', id, how: 'created' };
    }
    log.debug(`${spec.type} for ${login} already exists (409) — treating as live`);
    return { kind: 'live', id, how: 'existed' };
  } catch (err) {
    if (err instanceof TwitchAuthError) {
      authFailedSubs.add(skipKey);
      log.warn(`Skipping ${spec.type} for ${login} — authorization missing, user must reconnect Twitch`);
      return { kind: 'auth' };
    }
    log.error(`Failed to subscribe to ${spec.type} for ${login}:`, err);
    return { kind: 'transient' };
  }
}
