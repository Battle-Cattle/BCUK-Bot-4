import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { ApiKeyLimitError, exchangeCodeForToken, revokeTokenByHash } from '../../db';
import { isLoopbackRedirectUri } from './validation';
import { renderError } from './viewHelpers';
import { authLimiter } from '../rateLimits';
import { disconnectCompanionKeys } from './companionEvents';
import { requireApiPermission } from '../apiKeyAuth';

const log = createLogger('CompanionAuth');
const router = Router();

const COMPANION_OAUTH_TTL_MS = 10 * 60 * 1000;

/** A PKCE S256 challenge: base64url (no padding) of a SHA-256, always 43 characters (RFC 7636 §4.2). */
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A PKCE code verifier: 43-128 unreserved characters (RFC 7636 §4.1). */
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Reads the required PKCE parameters from `/companion/login`. Only S256 is accepted: `plain`
 * would send the verifier itself through the browser, which is what PKCE exists to avoid.
 * @param query - The request query.
 * @returns The challenge, or undefined when it is missing or invalid.
 */
function parsePkceChallenge(query: Record<string, unknown>): string | undefined {
  const { code_challenge: challenge, code_challenge_method: method } = query;
  if (method !== 'S256' || typeof challenge !== 'string' || !PKCE_CHALLENGE_PATTERN.test(challenge)) return undefined;
  return challenge;
}

/**
 * GET /companion/login — entry point for the companion app's loopback OAuth flow.
 * Validates the loopback redirect_uri, stashes it (with the app's state) on the
 * session, then hands off to the existing Discord OAuth login; the callback
 * branches back here on success and redirects to redirectUri with a one-time code.
 * Rate-limited by `authLimiter`, which responds 429 before this handler runs.
 * @param req.query.redirect_uri - Loopback URL the companion app is listening on.
 * @param req.query.state - Opaque value echoed back to the app for CSRF binding.
 * @param req.query.code_challenge - Required PKCE S256 challenge; the token exchange needs the
 *   matching `code_verifier`. Sent with `code_challenge_method=S256`.
 */
router.get('/companion/login', authLimiter, (req, res) => {
  const { redirect_uri: redirectUri, state } = req.query as { redirect_uri?: string; state?: string };
  if (!redirectUri || !state || !isLoopbackRedirectUri(redirectUri)) {
    return renderError(res, 400, 'Invalid or missing loopback redirect_uri/state.', undefined);
  }
  const codeChallenge = parsePkceChallenge(req.query);
  if (codeChallenge === undefined) {
    return renderError(res, 400, 'Missing or invalid code_challenge: an S256 challenge is required.', undefined);
  }

  req.session.companionOAuth = {
    redirectUri,
    appState: state,
    expiresAt: Date.now() + COMPANION_OAUTH_TTL_MS,
    codeChallenge,
  };

  res.redirect('/auth/discord');
});

/**
 * POST /api/companion/oauth/token — exchanges a one-time authorization code (issued
 * by the /auth/discord/callback companion branch) for a long-lived companion token.
 * The exchange runs in a single DB transaction (see `exchangeCodeForToken`), so a
 * failure issuing the token doesn't permanently burn the one-time code. Since a login
 * replaces the keys earlier app logins made, this also ends the companion SSE connections
 * still open under them. Keys made on the panel, and their connections, are left alone.
 * @param req.body.code - Plaintext one-time code from the loopback redirect.
 * @param req.body.code_verifier - The PKCE verifier, always required.
 * @returns `{ token }` on success, or a 400/409 (`key_limit`)/429/500 JSON error response —
 *   429 comes from `authLimiter` and short-circuits before this handler runs.
 */
router.post('/api/companion/oauth/token', authLimiter, async (req, res) => {
  const { code, code_verifier: codeVerifier } = (req.body ?? {}) as { code?: unknown; code_verifier?: unknown };
  if (!code || typeof code !== 'string') {
    res.status(400).json({ ok: false, error: 'Missing code' });
    return;
  }
  if (typeof codeVerifier !== 'string' || !PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
    res.status(400).json({ ok: false, error: 'Missing or invalid code_verifier' });
    return;
  }

  try {
    const result = await exchangeCodeForToken(code, codeVerifier);
    if (!result) {
      res.status(400).json({ ok: false, error: 'Invalid or expired code' });
      return;
    }
    disconnectCompanionKeys(result.discordId, result.replacedKeyIds);
    res.json({ token: result.token });
  } catch (err) {
    // The code is left unused, so the app can retry it once the user has revoked a key.
    if (err instanceof ApiKeyLimitError) {
      res.status(409).json({ ok: false, error: 'key_limit' });
      return;
    }
    log.error('Companion token exchange failed:', err);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});


/**
 * POST /api/companion/token/revoke — the companion app logging out revokes the token it
 * authenticated with, so a copy of it stops working too, and ends any SSE connection still open
 * under it. Bearer-authenticated by `requireApiPermission`, so only an active token can revoke
 * itself. Only the exact token presented is revoked:
 * if a re-login replaced it after `requireApiPermission` ran, the new token and its connections are
 * left alone.
 * @param req - Express request; `req.apiKey` is set by
 *   `requireApiPermission`.
 * @param res - `{ ok: true }` (also when the token was replaced or revoked in the meantime), 401
 *   from `requireApiPermission` for an unknown or already-revoked token, or 500 on a DB error.
 */
router.post('/api/companion/token/revoke', authLimiter, ...requireApiPermission('companion.events'), async (req, res) => {
  try {
    if (await revokeTokenByHash(req.apiKey!.discordId, req.apiKey!.hash)) {
      disconnectCompanionKeys(req.apiKey!.discordId, [req.apiKey!.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    log.error('Companion token revoke failed:', err);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

export default router;
