// How long a web panel session lasts (#981, #1224): 24 hours since the last page load or user action
// (a non-GET request), and never more than 7 days since login. Background reads (the dashboard's
// refreshes, live connections) don't renew it, so a tab left open still logs out a day after it was
// last used. A resumed tab or PWA sends no page load, so the panel's script posts to
// `/api/session/renew` when it becomes visible again (#1249).
import type { NextFunction, Request, Response } from 'express';
import type { SessionData } from 'express-session';
import { promisify } from 'util';
import { markSessionStoreError } from './rateLimits';
import { renewSession } from './sessionRenewal';

/** Idle timeout: a session ends this long after its last renewing request (the cookie's `maxAge`). */
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;

/** Absolute cap: a session ends this long after login however active it is (decided 2026-11-11). */
export const SESSION_ABSOLUTE_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** `Sec-Fetch-Dest` values of navigations inside another page, which don't renew a session. */
const EMBEDDED_DESTINATIONS = new Set(['iframe', 'frame', 'embed', 'object']);

/**
 * Tells whether a request is the browser loading a page (a top-level GET navigation), as opposed to a
 * form POST, `fetch()`, `EventSource`, image or script request, none of which send `Sec-Fetch-Mode: navigate`.
 * A browser that sends no `Sec-Fetch-*` headers never counts as loading a page. The mode alone decides:
 * a page controlled by the service worker has its navigations re-fetched by the worker, which makes
 * `Sec-Fetch-Dest` `empty` (#1349). Embedded navigations (`iframe`, `frame`, `embed`, `object`) don't count.
 * @param req - Express request.
 * @returns True for a top-level page load.
 */
export function isPageLoad(req: Request): boolean {
  if (req.method !== 'GET' || req.get('sec-fetch-mode') !== 'navigate') return false;
  return !EMBEDDED_DESTINATIONS.has(req.get('sec-fetch-dest') ?? '');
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
 * Express middleware, run straight after the session middleware: ends a logged-in session that is
 * past its lifetime (see {@link isSessionPastLifetime}) and renews one on a page load (see
 * {@link isPageLoad}). A user action (a non-GET request) renews it in `csrfProtection` instead, once its
 * CSRF token is valid (#1250). Requests without a logged-in session pass straight through.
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
  if (isPageLoad(req)) renewSession(req.session, now);
  next();
}
