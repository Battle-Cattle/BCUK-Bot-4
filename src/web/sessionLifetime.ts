// How long a web panel session lasts (#981, #1224): 24 hours since the last page load or user action
// (a non-GET request), and never more than 7 days since login. Background reads (the dashboard's
// refreshes, live connections) don't renew it, so a tab left open still logs out a day after it was
// last used. A resumed tab or PWA sends no page load, so the panel's script posts to
// `/api/session/renew` when it becomes visible again (#1249).
import type { NextFunction, Request, Response } from 'express';
import type { SessionData } from 'express-session';
import { promisify } from 'util';
import { markSessionStoreError } from './rateLimits';
import { hasValidCsrfToken } from './csrf';

/** Idle timeout: a session ends this long after its last renewing request (the cookie's `maxAge`). */
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;

/** Absolute cap: a session ends this long after login however active it is (decided 2026-11-11). */
export const SESSION_ABSOLUTE_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A page load renews the session at most this often, so clicking around the panel doesn't write
 * the session row on every page. The cookie can end up to this much earlier than a full 24 hours
 * after the very last page load.
 */
export const SESSION_RENEW_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Tells whether a request is the browser loading a page (a top-level navigation), as opposed to a
 * `fetch()`, `EventSource`, image or script request, none of which send `Sec-Fetch-Mode: navigate`.
 * A browser that sends no `Sec-Fetch-*` headers never counts as loading a page.
 * @param req - Express request.
 * @returns True for a top-level page load.
 */
export function isPageLoad(req: Request): boolean {
  return req.get('sec-fetch-mode') === 'navigate' && (req.get('sec-fetch-dest') ?? 'document') === 'document';
}

/**
 * Tells whether a request is a user action: a state-changing request (anything but GET, HEAD or
 * OPTIONS) that carries the session's CSRF token, such as the panel's `fetch()` POSTs for toggles
 * and SFX controls. Polling and event streams are GETs, so they never count, and neither does a
 * non-GET request with a missing or wrong token (#1250): `csrfProtection` rejects it later, and a
 * forged cross-site request must not extend the session.
 * @param req - Express request with its session loaded.
 * @returns True for a non-safe-method request with a valid CSRF token.
 */
export function isUserAction(req: Request): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && hasValidCsrfToken(req);
}

/**
 * Tells whether a logged-in session has run out: past the absolute cap since login, or idle for
 * longer than the idle timeout since its last renewing request. A session from before #981 has
 * neither time recorded and is left to its cookie's own expiry.
 * @param session - The request's session data.
 * @param now - Current time, ms since the epoch.
 * @returns True when the session must end.
 */
export function isSessionPastLifetime(session: Partial<SessionData>, now: number): boolean {
  if (session.loginAt !== undefined && now - session.loginAt > SESSION_ABSOLUTE_MAX_MS) return true;
  return session.lastSeenAt !== undefined && now - session.lastSeenAt > SESSION_IDLE_MS;
}

/**
 * When a session ends, whichever comes first: its cookie's expiry, 24 hours after its last renewing
 * request, or 7 days after login. The dashboard's live streams close then, since an idle-expired
 * session's cookie is dropped by the browser and nothing else would end its stream. A page load
 * in another tab can renew the session after this is read, so the time is a lower bound, and the
 * stream's reconnect re-checks the session.
 * @param session - The request's session data.
 * @returns The earliest end time (ms since the epoch), or undefined when the session records none.
 */
export function sessionEndsAt(session: Partial<SessionData>): number | undefined {
  const times: number[] = [];
  // Read through a plain shape: express-session's own typing marks `expires` deprecated for setting it, but this reads the expiry it computed.
  const cookieExpiry = (session.cookie as { expires?: unknown } | undefined)?.expires;
  if (cookieExpiry instanceof Date || typeof cookieExpiry === 'string' || typeof cookieExpiry === 'number') {
    const at = new Date(cookieExpiry).getTime();
    if (!Number.isNaN(at)) times.push(at);
  }
  if (session.lastSeenAt !== undefined) times.push(session.lastSeenAt + SESSION_IDLE_MS);
  if (session.loginAt !== undefined) times.push(session.loginAt + SESSION_ABSOLUTE_MAX_MS);
  return times.length > 0 ? Math.min(...times) : undefined;
}

/**
 * Records a fresh login's times on the session, so the absolute cap and idle timeout count from now.
 * @param session - The newly regenerated session.
 * @param now - Login time, ms since the epoch.
 */
export function startSessionLifetime(session: Partial<SessionData>, now: number): void {
  session.loginAt = now;
  session.lastSeenAt = now;
}

/**
 * Renews a session on a page load or user action: updating `lastSeenAt` marks it modified, so express-session
 * re-sends the cookie with a fresh {@link SESSION_IDLE_MS} expiry and saves the row with the same
 * expiry. A session from before #981 gets its login time set here, so its absolute cap counts from
 * its first renewing request after the deploy.
 * @param session - The request's session data.
 * @param now - Current time, ms since the epoch.
 */
function renewSession(session: Partial<SessionData>, now: number): void {
  if (session.lastSeenAt !== undefined && now - session.lastSeenAt < SESSION_RENEW_INTERVAL_MS) return;
  session.loginAt ??= now;
  session.lastSeenAt = now;
}

/**
 * Express middleware, run straight after the session middleware: ends a logged-in session that is
 * past its lifetime (see {@link isSessionPastLifetime}) and renews one on a page load (see
 * {@link isPageLoad}) or user action (see {@link isUserAction}). Requests without a logged-in session pass straight through.
 * @param req - Express request with its session loaded.
 * @param _res - Express response (unused).
 * @param next - Continues the chain, with a session-store error if ending the session failed.
 * @returns Resolves once the request has been passed on.
 */
export async function enforceSessionLifetime(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!req.session.user) return next();
  const now = Date.now();
  if (isSessionPastLifetime(req.session, now)) {
    // Swaps the session for a fresh, empty one (deleting the old row), so the request carries on
    // logged out: a page redirects to login and `/api` answers 401.
    try {
      await promisify(req.session.regenerate.bind(req.session))();
    } catch (err) {
      return next(markSessionStoreError(err));
    }
    return next();
  }
  if (isPageLoad(req) || isUserAction(req)) renewSession(req.session, now);
  next();
}
