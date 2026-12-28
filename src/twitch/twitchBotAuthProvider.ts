import { RefreshingAuthProvider, type AccessToken } from '@twurple/auth';
import { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, PUBLIC_URL } from '../shared/config';
import { sendOwnerAlert } from '../discord/ownerAlerts';
import { createLogger } from '../shared/logger';
import {
  saveBotChatTokenIfOwnedBy,
  clearBotChatTokenIfOwnedBy,
  getBotChatToken,
  DEFAULT_REFRESH_FAILURE_BACKOFF_MS,
  DEFAULT_REFRESH_FAILURE_MAX_BACKOFF_MS,
  type BotChatToken,
} from '../db';
import { sleep } from '../shared/sleep';
import { backoffDelayMs } from '../shared/backoff';

const log = createLogger('Twitch');

/** Where the owner can (re)connect the bot's own Twitch chat account (see issue #550). */
export const BOT_AUTH_CONNECT_URL = `${PUBLIC_URL}/admin/bot-auth`;

/**
 * How many reconnect attempts {@link rebuildAfterTransientRefreshFailure}'s retry loop makes
 * before it gives up and alerts the owner instead. Bounds a genuinely still-expired/unreachable
 * stored token from retrying forever: every attempt in that loop is a real `restart()` call, so
 * without a cap a persistent failure would keep rebuilding indefinitely.
 */
const MAX_TRANSIENT_REBUILD_ATTEMPTS = 5;

/**
 * Connections currently running their own {@link rebuildAfterTransientRefreshFailure} retry loop.
 * Guards against a second, competing loop: rebuilding calls `restart()`, which builds a *new*
 * provider from the same still-bad stored token, and that new provider's own first token fetch can
 * re-emit `onRefreshFailure` for the same `connectionId` while the original loop is still running
 * (mid-backoff or mid-`restart()`). Without this guard that re-emission would start a second,
 * independent loop racing the first one instead of being a no-op — the original loop already owns
 * driving the next attempt regardless of *why* `restart()` failed (see this function's doc).
 */
const transientRebuildInFlight = new Set<number>();

/**
 * Clears tracked in-flight transient-rebuild state. For tests only: this state is intentionally
 * module-level (it must survive a rebuild replacing the whole provider instance), so without this,
 * independent test cases that reuse the same `connectionId` would otherwise leak into each other.
 * @internal
 */
export function __resetTransientRebuildStateForTests(): void {
  transientRebuildInFlight.clear();
}

/**
 * Whether a `RefreshingAuthProvider` refresh-failure error indicates the refresh token itself
 * is invalid/revoked, as opposed to a transient failure (network error, timeout, 5xx) or some
 * other client-configuration/request error (including a missing/malformed refresh token, which
 * mentions "refresh token" but isn't evidence the stored one is bad) that a later retry could
 * still recover from. A 400 or 401 status alone isn't enough — Twitch returns the same statuses
 * for an invalid client secret or a malformed request — so this also parses the response body
 * and requires its message to both mention the refresh token *and* say it's invalid/revoked
 * (Twitch's documented example: `{"message": "Invalid refresh token"}`), not just mention it.
 * Duck-typed on `statusCode`/`body` rather than an `instanceof` check against `@twurple/api-call`'s
 * `HttpStatusCodeError` — that package is only a transitive dependency of `@twurple/auth`, not
 * one we declare directly.
 * @param error - The error `onRefreshFailure` was called with.
 * @returns True if this looks like a genuinely invalid/revoked refresh token.
 */
function isInvalidRefreshTokenError(error: Error): boolean {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (statusCode !== 400 && statusCode !== 401) return false;

  const rawBody = (error as { body?: unknown }).body;
  if (typeof rawBody !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    const message = parsed && typeof parsed === 'object' && 'message' in parsed ? (parsed as { message?: unknown }).message : undefined;
    if (typeof message !== 'string') return false;
    const lower = message.toLowerCase();
    return lower.includes('refresh token') && (lower.includes('invalid') || lower.includes('revoked'));
  } catch {
    return false;
  }
}

/**
 * Recovers from a transient (non-invalid-token) refresh failure by rebuilding the chat connection
 * from the still-stored, still-valid token, via `restart` (`twitchBot.ts`'s `restartTwitchBot`,
 * passed in rather than imported directly to avoid a circular import between the two modules).
 * This exists because `RefreshingAuthProvider` permanently caches a refresh failure per user for
 * the life of the provider instance and never retries it on its own — see
 * {@link buildBotAuthProvider}'s doc for why merely leaving the old provider in place would
 * silently and permanently break chat auth for a blip that Twitch itself has already recovered
 * from. Building a *new* provider (via `startTwitchBot()` reading the same, unchanged,
 * still-stored token) starts with a clean failure cache, so a later refresh can actually be
 * attempted again instead of requiring a manual process restart.
 *
 * Owns its own bounded, backed-off retry loop rather than relying on being re-invoked from
 * outside — a rebuild isn't guaranteed to fix anything (an ongoing outage, or a failure this
 * module misclassified as transient), and `restart()` can fail for reasons that have nothing to do
 * with the refresh token (e.g. a plain connect timeout), so nothing would necessarily call this
 * function again on its own. (One case *does* call it again on its own: if the stored token really
 * is still bad, the rebuilt `ChatClient`'s own first token fetch fails too, which
 * `RefreshingAuthProvider` reports by re-emitting `onRefreshFailure` on the *new* provider. The
 * `transientRebuildInFlight` guard makes that a no-op instead of a second, competing loop — this
 * loop already owns retrying regardless.) Backs off exponentially between attempts, gives up and
 * alerts the owner once after `MAX_TRANSIENT_REBUILD_ATTEMPTS`, and re-checks before every attempt
 * (skipping the wait if none has elapsed yet) whether a newer connection has since been saved (e.g.
 * the owner reconnected via `/admin/bot-auth`), abandoning immediately since retrying a superseded
 * connection is pointless. A failed re-read of the stored token (a DB blip) counts as a failed
 * attempt and backs off like any other, so recovery isn't silently abandoned.
 * @param userId - The Twitch user ID `onRefreshFailure` fired for, for logging only.
 * @param connectionId - The `connection_id` this provider was built for, for detecting
 *   supersession and for the in-flight guard described above.
 * @param restart - `restartTwitchBot`, injected by the caller.
 */
async function rebuildAfterTransientRefreshFailure(userId: string, connectionId: number, restart: () => Promise<void>): Promise<void> {
  if (transientRebuildInFlight.has(connectionId)) return; // an active retry loop for this connection already owns this
  transientRebuildInFlight.add(connectionId);
  try {
    for (let attempt = 1; attempt <= MAX_TRANSIENT_REBUILD_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        // attempt 2 is the first one that waits.
        const backoffMs = backoffDelayMs(attempt - 2, DEFAULT_REFRESH_FAILURE_BACKOFF_MS, DEFAULT_REFRESH_FAILURE_MAX_BACKOFF_MS);
        await sleep(backoffMs);
      }

      let current: Awaited<ReturnType<typeof getBotChatToken>>;
      try {
        current = await getBotChatToken();
      } catch (lookupErr) {
        // A DB blip mustn't end recovery silently: Twurple keeps this provider's refresh failure
        // cached, so chat would stay broken after the DB recovers. Count it as a failed attempt
        // and back off; the owner is alerted below if every attempt fails.
        log.error(`Failed to re-read the stored chat token while recovering from a transient refresh failure for ${userId} (attempt ${attempt}/${MAX_TRANSIENT_REBUILD_ATTEMPTS}):`, lookupErr);
        continue;
      }
      if (current?.connectionId !== connectionId) return; // superseded by a reconnect since this failure fired

      log.warn(
        `Refresh failure for ${userId} does not look like a revoked/invalid token — rebuilding the chat connection from the still-stored token (attempt ${attempt}/${MAX_TRANSIENT_REBUILD_ATTEMPTS}).`,
      );
      try {
        await restart();
        return; // reconnected — recovered
      } catch (restartErr) {
        log.error(`Failed to rebuild the chat connection after a transient refresh failure for ${userId} (attempt ${attempt}/${MAX_TRANSIENT_REBUILD_ATTEMPTS}):`, restartErr);
      }
    }

    void sendOwnerAlert(
      `🟠 Twitch chat bot's token refresh has failed ${MAX_TRANSIENT_REBUILD_ATTEMPTS} times in a row and stopped retrying automatically. Check server logs — reconnect manually at ${BOT_AUTH_CONNECT_URL} if this persists.`,
    );
  } finally {
    transientRebuildInFlight.delete(connectionId);
  }
}

/**
 * Body of {@link buildBotAuthProvider}'s `onRefreshFailure` listener: on a transient failure,
 * rebuilds the connection (see {@link rebuildAfterTransientRefreshFailure}); on a confirmed
 * invalid/revoked refresh token, clears the stored token (if this connection still owns it),
 * restarts chat, and alerts the owner. If clearing the token fails, it skips the restart but still
 * alerts the owner. May reject on a DB error in the transient path — the listener catches it.
 * @param userId - The Twitch user ID the failure fired for.
 * @param error - The refresh error Twurple reported.
 * @param connectionId - The `connection_id` the provider was built for.
 * @param restart - `restartTwitchBot`, injected by the caller.
 */
async function handleRefreshFailure(userId: string, error: Error, connectionId: number, restart: () => Promise<void>): Promise<void> {
  log.error(`Failed to refresh chat token for ${userId}: ${error.message}`);
  if (!isInvalidRefreshTokenError(error)) {
    await rebuildAfterTransientRefreshFailure(userId, connectionId, restart);
    return;
  }
  let cleared: boolean;
  try {
    cleared = await clearBotChatTokenIfOwnedBy(connectionId);
  } catch (clearErr) {
    // The DB is unreachable, so the revoked token is still stored and chat keeps running on its
    // last access token until Twitch rejects it. Don't restart (nothing was cleared), but still
    // tell the owner — they need to reconnect the bot either way.
    log.error(`Failed to clear ${userId}'s revoked chat token:`, clearErr);
    void sendOwnerAlert(`🔴 Twitch chat bot's token was revoked/expired and could not refresh (clearing it from the database also failed). Reconnect it at ${BOT_AUTH_CONNECT_URL}`);
    return;
  }
  if (!cleared) {
    log.warn(`Not clearing the stored token for ${userId} — a reconnect replaced this connection first.`);
    return;
  }
  // Disconnect the now-credential-less chat session immediately rather than leaving it running
  // on its last-known (still-live-for-now) access token until Twitch eventually rejects it —
  // restart() is used (not a bare stop) so this serializes against a concurrent /admin/bot-auth
  // reconnect instead of racing it: if a newer connection has already been saved by the time
  // this runs, it just reconnects with that current token instead of leaving chat down. Failure
  // here is logged but never suppresses the owner alert below — the DB is already cleared
  // either way, so the owner must be told.
  try {
    await restart();
  } catch (restartErr) {
    log.error(`Failed to disconnect the chat client after clearing ${userId}'s revoked token:`, restartErr);
  }
  void sendOwnerAlert(`🔴 Twitch chat bot's token was revoked/expired and could not refresh. Reconnect it at ${BOT_AUTH_CONNECT_URL}`);
}

/**
 * Builds a `RefreshingAuthProvider` seeded with the bot's own stored chat token, wired to
 * persist a refreshed token back to the DB (`onRefresh`) and, on a refresh failure that looks
 * like a genuinely invalid/revoked refresh token (see {@link isInvalidRefreshTokenError}), to
 * clear it, disconnect the now-dead chat session, and alert the owner. A transient failure
 * (network error, timeout, 5xx) instead rebuilds the connection from the still-stored token (see
 * {@link rebuildAfterTransientRefreshFailure}) rather than merely leaving it in place: Twurple's
 * `RefreshingAuthProvider` permanently caches a refresh failure per user for the life of the
 * provider instance (`_cachedRefreshFailures`) and never retries it on its own, so without a
 * rebuild a single transient blip would silently and permanently break chat auth in this process
 * until a manual restart — even though the stored token itself is still perfectly valid. Replaces
 * the old `StaticAuthProvider` seeded from the static `TWITCH_OAUTH_TOKEN` env var (see #550). Its
 * `onRefresh`/`onRefreshFailure` callbacks are guarded against a reconnect superseding this
 * provider while one of them is in flight via a database-level compare-and-swap
 * (`saveBotChatTokenIfOwnedBy`/`clearBotChatTokenIfOwnedBy`, keyed to `stored.connectionId`, the
 * row's `connection_id` at the moment this provider was built): a write that started before a
 * reconnect but completes after it finds `connection_id` already bumped past that value and is
 * dropped as a no-op instead of clobbering the newer connection's token. Keyed on `connection_id`
 * rather than the Twitch user ID specifically so a reconnect to the *same* account is covered
 * too, not just a reconnect to a different one — see the discussion on PR #666. Both callbacks
 * catch and log their own errors, since Twurple drops the promise a listener returns.
 * @param stored - The bot's decrypted chat token, as loaded from the DB.
 * @param restart - `twitchBot.ts`'s `restartTwitchBot`, injected by the caller rather than
 *   imported directly — this module builds the auth provider `twitchBot.ts` uses, so importing
 *   `restartTwitchBot` from there directly would create a circular import between the two.
 * @returns A `RefreshingAuthProvider` with the bot's user already added under the `chat` intent.
 */
export function buildBotAuthProvider(stored: BotChatToken, restart: () => Promise<void>): RefreshingAuthProvider {
  const authProvider = new RefreshingAuthProvider({ clientId: TWITCH_CLIENT_ID, clientSecret: TWITCH_CLIENT_SECRET });
  const { connectionId } = stored;

  // Twurple's event emitter calls these listeners synchronously and drops the returned promise, so
  // any rejection escaping them (a DB error in the save/clear, or getBotChatToken inside the
  // rebuild loop) would surface as an unhandledRejection and exit the process. Each listener
  // therefore catches and logs everything itself.
  /** Persists a refreshed token for this connection; never rejects (see above). */
  authProvider.onRefresh(async (userId, newToken) => {
    try {
      const expiryMs = newToken.expiresIn != null ? Date.now() + newToken.expiresIn * 1000 - 60_000 : null;
      const saved = await saveBotChatTokenIfOwnedBy(connectionId, newToken.accessToken, newToken.refreshToken!, expiryMs);
      if (!saved) log.warn(`Dropped a refreshed token for ${userId} — a reconnect replaced this connection first.`);
    } catch (err) {
      log.error(`Failed to persist the refreshed chat token for ${userId}:`, err);
    }
  });
  /** Handles a refresh failure (rebuild on transient, clear + restart + alert on revoked); never rejects (see above). */
  authProvider.onRefreshFailure(async (userId, error) => {
    try {
      await handleRefreshFailure(userId, error, connectionId, restart);
    } catch (err) {
      log.error(`Failed to handle the chat token refresh failure for ${userId}:`, err);
    }
  });

  const now = Date.now();
  const initialToken: AccessToken = {
    accessToken: stored.accessToken,
    refreshToken: stored.refreshToken,
    scope: ['chat:read', 'chat:edit'],
    expiresIn: stored.tokenExpiry != null ? Math.max(0, Math.floor((stored.tokenExpiry - now) / 1000)) : null,
    obtainmentTimestamp: now,
  };
  authProvider.addUser(stored.twitchUserId, initialToken, ['chat']);

  return authProvider;
}
