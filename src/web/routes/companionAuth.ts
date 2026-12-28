import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { ApiKeyLimitError, exchangeCodeForToken, revokeTokenByHash } from '../../db';
import { parseAppLoginRequest } from '../companionLoginRequest';
import { isLoopbackRedirectUri } from './validation';
import { renderError } from './viewHelpers';
import { authLimiter } from '../rateLimits';
import { disconnectCompanionKeys } from './companionEvents';
import { authenticateApiKey } from '../apiKeyAuth';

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
 * GET /companion/login — entry point for an app's loopback OAuth flow.
 * Validates the loopback redirect_uri, stashes it (with the app's state, name and
 * requested permissions) on the session, then hands off to the Discord OAuth login;
 * the callback goes on to the consent page, whose Allow redirects to redirectUri
 * with a one-time code.
 * Rate-limited by `authLimiter`, which responds 429 before this handler runs.
 * @param req.query.redirect_uri - Loopback URL the companion app is listening on.
 * @param req.query.state - Opaque value echoed back to the app for CSRF binding.
 * @param req.query.code_challenge - Required PKCE S256 challenge; the token exchange needs the
 *   matching `code_verifier`. Sent with `code_challenge_method=S256`.
 * @param req.query.app_name - Optional name the app calls itself.
 * @param req.query.device_name - Optional name of the device it runs on.
 * @param req.query.permissions - Optional permission names, separated by spaces or commas; none
 *   means `companion.events` only.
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
  const request = parseAppLoginRequest(req.query);
  if (!request) {
    return renderError(res, 400, 'None of the requested permissions is known.', undefined);
  }

  req.session.companionOAuth = {
    ...request,
    redirectUri,
    appState: state,
    expiresAt: Date.now() + COMPANION_OAUTH_TTL_MS,
    codeChallenge,
  };

  res.redirect('/auth/discord?return=companion');
});

/**
 * POST /api/companion/oauth/token — exchanges a one-time authorization code (issued
 * by the consent page) for a new key with the name and permissions the user allowed.
 * The exchange runs in a single DB transaction (see `exchangeCodeForToken`), so a
 * failure creating the key doesn't permanently burn the one-time code. Other logins
 * and keys are left alone.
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
 * POST /api/companion/token/revoke — an app logging out revokes the key it authenticated with,
 * whatever its permissions, so a copy of it stops working too, and ends any SSE connection still
 * open under it. Bearer-authenticated by `authenticateApiKey`, so only an active key can revoke
 * itself, and the user's other keys and logins are left alone.
 * @param req - Express request; `req.apiKey` is set by `authenticateApiKey`.
 * @param res - `{ ok: true }` (also when the key was replaced or revoked in the meantime), 401
 *   from `authenticateApiKey` for an unknown or already-revoked key, or 500 on a DB error.
 */
router.post('/api/companion/token/revoke', authLimiter, authenticateApiKey, async (req, res) => {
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
