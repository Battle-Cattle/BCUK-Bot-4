import crypto from 'crypto';
import type { RequestHandler } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Session tokens are always 64 lowercase hex chars (crypto.randomBytes(32).toString('hex')).
const CSRF_TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Converts a CSRF token to a 32-byte buffer for constant-time comparison, or null if it isn't
 * valid 64-char hex (an attacker-controlled submitted token can be any string). Format-checking
 * the length here doesn't leak anything security-relevant — a CSRF token's expected length is
 * public knowledge, not part of the secret — so this is just a cheap pre-check to guarantee both
 * buffers passed to `timingSafeEqual` are always the same length, without hashing either token.
 * @param token - The token to convert, either the session's or one submitted with the request.
 * @returns The decoded 32 bytes, or null when the token isn't 64 hex characters.
 */
function csrfTokenBuffer(token: string): Buffer | null {
  return CSRF_TOKEN_HEX_PATTERN.test(token) ? Buffer.from(token, 'hex') : null;
}

/**
 * Constant-time comparison of a submitted OAuth `state` against the session's stored value.
 * Compares UTF-8 byte length rather than JS string length before calling `timingSafeEqual` — it
 * requires equal-length buffers, and a submitted value containing multi-byte characters can have
 * the same string length as `stored` while its UTF-8 byte length differs, which would otherwise
 * throw instead of returning false. The length check up front doesn't leak anything — the
 * expected length is public.
 *
 * Shared by the OAuth callback routes (`auth.ts`, `eventsubCallback.ts`) — import this rather
 * than duplicating it.
 * @param submitted - The `state` value from the OAuth callback query string.
 * @param stored - The `state` value saved in the session when the flow started.
 * @returns True only when both values are byte-for-byte identical.
 */
export function oauthStateMatches(submitted: string, stored: string): boolean {
  const submittedBuf = Buffer.from(submitted, 'utf8');
  const storedBuf = Buffer.from(stored, 'utf8');
  if (submittedBuf.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(submittedBuf, storedBuf);
}

/**
 * Creates the error passed to `next()` for a CSRF failure.
 * @returns An error with `code: 'EBADCSRFTOKEN'`.
 */
function createCsrfError(): Error & { code: string } {
  const error = new Error('Invalid CSRF token') as Error & { code: string };
  error.code = 'EBADCSRFTOKEN';
  return error;
}

/**
 * Return the session's CSRF token, generating and storing a new one if absent.
 *
 * @param req - Express request with a `session` object attached.
 * @returns The 64-character hex CSRF token bound to this session.
 */
export function ensureSessionCsrfToken(req: Parameters<RequestHandler>[0]): string {
  if (typeof req.session.csrfToken !== 'string' || req.session.csrfToken.length === 0) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }

  return req.session.csrfToken;
}

/**
 * Extracts the submitted CSRF token from the `_csrf` body field, else the non-blank
 * `x-csrf-token` header, else the `x-xsrf-token` header.
 * @param req - Express request.
 * @returns The submitted token, or null if none was sent.
 */
function getSubmittedCsrfToken(req: Parameters<RequestHandler>[0]): string | null {
  if (typeof req.body?._csrf === 'string') return req.body._csrf;
  const xcsrf = req.headers['x-csrf-token'];
  const header = (typeof xcsrf === 'string' && xcsrf.trim() !== '') ? xcsrf : req.headers['x-xsrf-token'];
  if (typeof header === 'string') return header;
  return null;
}

/**
 * Tells whether the request's submitted CSRF token (see {@link getSubmittedCsrfToken}) matches the
 * given session token, in constant time.
 * @param req - Express request.
 * @param sessionToken - The session's CSRF token.
 * @returns True only when a token was submitted and it equals `sessionToken`.
 */
function submittedTokenMatches(req: Parameters<RequestHandler>[0], sessionToken: string): boolean {
  const submittedToken = getSubmittedCsrfToken(req);
  if (!submittedToken) return false;
  const submittedBuffer = csrfTokenBuffer(submittedToken);
  const sessionBuffer = csrfTokenBuffer(sessionToken);
  return !!submittedBuffer && !!sessionBuffer && crypto.timingSafeEqual(submittedBuffer, sessionBuffer);
}

/**
 * Checks a non-safe request's CSRF token without creating a session token or raising an error, for
 * code that runs before `csrfProtection` and must know whether that check will pass (the session
 * lifetime renewal, which a forged request must not trigger). Reads only what the body parsers have
 * already filled in, so a multipart form's `_csrf` field, parsed later, doesn't count here.
 * @param req - Express request with its session loaded.
 * @returns True when the session has a CSRF token and the request submitted a matching one.
 */
export function hasValidCsrfToken(req: Parameters<RequestHandler>[0]): boolean {
  const sessionToken = req.session.csrfToken;
  return typeof sessionToken === 'string' && sessionToken.length > 0 && submittedTokenMatches(req, sessionToken);
}

/**
 * Express middleware that enforces CSRF protection on all non-safe HTTP methods.
 * Safe methods (GET, HEAD, OPTIONS) pass through unconditionally.
 *
 * For unsafe methods the submitted token is resolved in this priority order:
 * 1. Form/JSON body field `_csrf`
 * 2. `X-CSRF-Token` header (ignored when empty)
 * 3. `X-XSRF-Token` header
 *
 * The query string is deliberately not checked — a CSRF token placed in a URL
 * can leak via server access logs, browser history, and the `Referer` header
 * sent to third-party resources the page subsequently loads.
 *
 * The submitted token must match the session's `csrfToken` via constant-time
 * comparison. Mismatches call `next` with an error bearing `code: 'EBADCSRFTOKEN'`.
 * @param req - The incoming request; its session's token is created if missing and `req.csrfToken` is set.
 * @param _res - Unused response.
 * @param next - Called with no argument to continue, or with an `EBADCSRFTOKEN` error on a mismatch.
 */
export const csrfProtection: RequestHandler = (req, _res, next) => {
  const sessionToken = ensureSessionCsrfToken(req);
  req.csrfToken = () => sessionToken;

  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }

  next(submittedTokenMatches(req, sessionToken) ? undefined : createCsrfError());
};
