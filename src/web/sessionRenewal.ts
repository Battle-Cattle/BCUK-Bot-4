import type { SessionData } from 'express-session';

/**
 * A page load or user action renews the session at most this often, so clicking around the panel
 * doesn't write the session row on every request. The cookie can end up to this much earlier than a
 * full 24 hours after the very last renewing request.
 */
export const SESSION_RENEW_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Renews a session on a page load or user action: updating `lastSeenAt` marks it modified, so express-session
 * re-sends the cookie with a fresh idle expiry and saves the row with the same expiry. A session from
 * before #981 gets its login time set here, so its absolute cap counts from its first renewing request
 * after the deploy. Kept apart from `sessionLifetime.ts` so `csrf.ts` can renew a session once a
 * request's CSRF token checks out (#1250) without an import cycle.
 * @param session - The request's session data.
 * @param now - Current time, ms since the epoch.
 */
export function renewSession(session: Partial<SessionData>, now: number): void {
  if (session.lastSeenAt !== undefined && now - session.lastSeenAt < SESSION_RENEW_INTERVAL_MS) return;
  session.loginAt ??= now;
  session.lastSeenAt = now;
}
