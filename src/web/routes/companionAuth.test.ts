import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

/** Mocks `../../db` so `exchangeCodeForToken` is stubbed instead of hitting a real Twitch/DB call. */
vi.mock('../../db', () => ({
  ApiKeyLimitError: class extends Error {},
  exchangeCodeForToken: vi.fn(),
  revokeTokenByHash: vi.fn(),
}));
vi.mock('../apiKeyAuth', () => ({
  authenticateApiKey: (req: any, res: any, next: any) => {
    if (req.headers.authorization !== 'Bearer good-token') {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    req.apiKey = { id: 7, discordId: 'user1', permissions: ['sfx.play'], hash: 'hash1' };
    next();
  },
}));
/** Mocks the shared logger so route handlers don't write real log output during tests. */
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
// authLimiter is a process-wide singleton shared with /auth's routes (see
// rateLimits.ts); stub it out here so the functional tests below aren't subject to
// real rate limiting. Its wiring is verified separately in companionAuth.rateLimit.test.ts.
vi.mock('../rateLimits', () => ({
  authLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('./companionEvents', () => ({ disconnectCompanionKeys: vi.fn() }));

import express from 'express';
import supertest from 'supertest';
import router from './companionAuth';
import { ApiKeyLimitError, exchangeCodeForToken, revokeTokenByHash } from '../../db';
import { disconnectCompanionKeys } from './companionEvents';
import { buildTestApp } from '../../test-utils/expressTestApp';

/** Builds a supertest-ready app: the companion-auth router with a customizable raw session and a render mock that returns the view/locals as JSON. */
function buildApp(sessionOverrides: Record<string, unknown> = {}) {
  return buildTestApp({
    router,
    bodyParser: 'json',
    session: { ...sessionOverrides },
    mockRender: (view, locals, res) => res.status(res.statusCode || 200).json({ view, locals }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PKCE_QUERY = `code_challenge=${CHALLENGE}&code_challenge_method=S256`;

// ─── GET /companion/login ─────────────────────────────────────────────────────

describe('GET /companion/login', () => {
  it('renders error 400 when redirect_uri is missing', async () => {
    const res = await supertest(buildApp()).get('/companion/login?state=abc');
    expect(res.status).toBe(400);
  });

  it('renders error 400 when state is missing', async () => {
    const res = await supertest(buildApp()).get('/companion/login?redirect_uri=http://127.0.0.1:9999/callback');
    expect(res.status).toBe(400);
  });

  it('renders error 400 when redirect_uri is not a loopback host', async () => {
    const res = await supertest(buildApp())
      .get('/companion/login?redirect_uri=https://evil.example/cb&state=abc');
    expect(res.status).toBe(400);
  });

  it('renders error 400 when redirect_uri uses https on a loopback host (scheme must be http)', async () => {
    const res = await supertest(buildApp())
      .get('/companion/login?redirect_uri=https://127.0.0.1:9999/cb&state=abc');
    expect(res.status).toBe(400);
  });

  it('renders error 400 when redirect_uri is unparseable', async () => {
    const res = await supertest(buildApp())
      .get('/companion/login?redirect_uri=not-a-url&state=abc');
    expect(res.status).toBe(400);
  });

  it('renders error 400 when no PKCE challenge is sent', async () => {
    const res = await supertest(buildApp()).get('/companion/login?redirect_uri=http://127.0.0.1:9999/callback&state=s');
    expect(res.status).toBe(400);
  });

  it('accepts a 127.0.0.1 loopback redirect_uri, stashes session state, and redirects to /auth/discord', async () => {
    let capturedSession: any;
    const app = express();
    app.use((req: any, _res: any, next: any) => {
      req.session = {};
      capturedSession = req.session;
      next();
    });
    app.use(router);
    const res = await supertest(app)
      .get('/companion/login?redirect_uri=http://127.0.0.1:9999/callback&state=appstate1&' + PKCE_QUERY);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/auth/discord?return=companion');
    expect(capturedSession.companionOAuth).toMatchObject({
      redirectUri: 'http://127.0.0.1:9999/callback',
      appState: 'appstate1',
    });
  });

  it('accepts a localhost loopback redirect_uri', async () => {
    const res = await supertest(buildApp())
      .get('/companion/login?redirect_uri=http://localhost:9999/callback&state=abc&' + PKCE_QUERY);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/auth/discord?return=companion');
  });
});

describe('what /companion/login is asked for', () => {
  /** Runs a login and returns what it stashed, with the status. */
  async function stash(extra: string): Promise<{ status: number; pending: any }> {
    const session: any = {};
    const app = express();
    app.use((req: any, res: any, next: any) => {
      req.session = session;
      res.render = () => res.end();
      next();
    });
    app.use(router);
    const res = await supertest(app)
      .get(`/companion/login?redirect_uri=http://127.0.0.1:9999/callback&state=s&${PKCE_QUERY}${extra}`);
    return { status: res.status, pending: session.companionOAuth };
  }

  it('treats an app that sends nothing, as current companions do, as a companion asking for events', async () => {
    const { pending } = await stash('');
    expect(pending).toMatchObject({ appName: 'Companion app', deviceName: '', permissions: ['companion.events'] });
  });

  it('keeps the name, device and known permissions, dropping unknown ones and repeats', async () => {
    const { pending } = await stash('&app_name=Stream%20Deck&device_name=Desk&permissions=sfx.play%20made.up%20sfx.play,voice.control');
    expect(pending).toMatchObject({ appName: 'Stream Deck', deviceName: 'Desk', permissions: ['sfx.play', 'voice.control'] });
  });

  it('strips control and formatting characters, collapses space and caps the lengths', async () => {
    const { pending } = await stash(`&app_name=%E2%80%AE%00A%0A%09%20B&device_name=${'x'.repeat(60)}`);
    expect(pending.appName).toBe('A B');
    expect(pending.deviceName).toBe('x'.repeat(40));
    expect((await stash(`&app_name=${'y'.repeat(60)}`)).pending.appName).toBe('y'.repeat(50));
  });

  it('counts an emoji as two towards the cap, without splitting it', async () => {
    const { pending } = await stash(`&app_name=a${'%F0%9F%8E%A7'.repeat(30)}`);
    expect(pending.appName).toBe(`a${'🎧'.repeat(24)}`);
  });

  it('ignores a repeated name parameter', async () => {
    expect((await stash('&app_name=a&app_name=b')).pending.appName).toBe('Companion app');
  });

  it.each(['&permissions=made.up', '&permissions=sfx.play&permissions=voice.control'])(
    'refuses a permission list with nothing it can read (%s)',
    async (extra) => {
      expect(await stash(extra)).toEqual({ status: 400, pending: undefined });
    },
  );
});

// ─── POST /api/companion/oauth/token ──────────────────────────────────────────

describe('POST /api/companion/oauth/token', () => {
  it('returns 400 when code is missing', async () => {
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({});
    expect(res.status).toBe(400);
    expect(exchangeCodeForToken).not.toHaveBeenCalled();
  });

  it('returns 400 when exchangeCodeForToken reports the code is invalid/expired/used', async () => {
    vi.mocked(exchangeCodeForToken).mockResolvedValue(null);
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'bad', code_verifier: VERIFIER });
    expect(res.status).toBe(400);
  });

  it('returns a token when the code is valid', async () => {
    vi.mocked(exchangeCodeForToken).mockResolvedValue({ token: 'plain-token-value', discordId: 'user1' });
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: VERIFIER });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: 'plain-token-value' });
    expect(exchangeCodeForToken).toHaveBeenCalledWith('good', VERIFIER);
  });

  it('returns 400 without a code_verifier', async () => {
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good' });
    expect(res.status).toBe(400);
    expect(exchangeCodeForToken).not.toHaveBeenCalled();
  });

  it('leaves other logins and their connections alone', async () => {
    vi.mocked(exchangeCodeForToken).mockResolvedValue({ token: 'plain-token-value', discordId: 'user1' });
    await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: VERIFIER });
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
    expect(revokeTokenByHash).not.toHaveBeenCalled();
  });

  it('returns 409 key_limit when the user can hold no more keys', async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(new ApiKeyLimitError('limit'));
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: VERIFIER });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ ok: false, error: 'key_limit' });
  });

  it('returns 500 when exchangeCodeForToken throws', async () => {
    vi.mocked(exchangeCodeForToken).mockRejectedValue(new Error('DB error'));
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: VERIFIER });
    expect(res.status).toBe(500);
  });
});

// ─── PKCE ─────────────────────────────────────────────────────────────────────

describe('PKCE on the companion login', () => {
  it('stashes an S256 code_challenge with the pending login', async () => {
    let capturedSession: any;
    const app = express();
    app.use((req: any, _res: any, next: any) => {
      req.session = {};
      capturedSession = req.session;
      next();
    });
    app.use(router);
    const res = await supertest(app).get(
      `/companion/login?redirect_uri=http://127.0.0.1:9999/callback&state=s&code_challenge=${CHALLENGE}&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    expect(capturedSession.companionOAuth.codeChallenge).toBe(CHALLENGE);
  });

  it.each([
    [`code_challenge=${CHALLENGE}&code_challenge_method=plain`],
    [`code_challenge=${CHALLENGE}`],
    ['code_challenge=too-short&code_challenge_method=S256'],
    ['code_challenge_method=S256'],
  ])('rejects invalid PKCE parameters (%s)', async (pkce) => {
    const res = await supertest(buildApp()).get(`/companion/login?redirect_uri=http://127.0.0.1:9999/callback&state=s&${pkce}`);
    expect(res.status).toBe(400);
  });

  it('passes the code_verifier through to the exchange', async () => {
    vi.mocked(exchangeCodeForToken).mockResolvedValue({ token: 't', discordId: 'user1' });
    const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: VERIFIER });
    expect(res.status).toBe(200);
    expect(exchangeCodeForToken).toHaveBeenCalledWith('good', VERIFIER);
  });

  it.each([['short'], [42], ['x'.repeat(129)], ['has spaces in it that are not allowed by the pkce spec at all']])(
    'rejects a malformed code_verifier (%s)',
    async (codeVerifier) => {
      const res = await supertest(buildApp()).post('/api/companion/oauth/token').send({ code: 'good', code_verifier: codeVerifier });
      expect(res.status).toBe(400);
      expect(exchangeCodeForToken).not.toHaveBeenCalled();
    },
  );
});

// ─── POST /api/companion/token/revoke ─────────────────────────────────────────

describe('POST /api/companion/token/revoke', () => {
  it('revokes the exact key the caller presented, whatever its permissions, and ends its open SSE connections', async () => {
    vi.mocked(revokeTokenByHash).mockResolvedValueOnce(true);
    const res = await supertest(buildApp()).post('/api/companion/token/revoke').set('Authorization', 'Bearer good-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(revokeTokenByHash).toHaveBeenCalledWith('user1', 'hash1');
    expect(disconnectCompanionKeys).toHaveBeenCalledWith('user1', [7]);
  });

  it('leaves the connections alone when the token was replaced or revoked after authenticating', async () => {
    vi.mocked(revokeTokenByHash).mockResolvedValueOnce(false);
    const res = await supertest(buildApp()).post('/api/companion/token/revoke').set('Authorization', 'Bearer good-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
  });

  it('refuses an unknown or already-revoked token', async () => {
    const res = await supertest(buildApp()).post('/api/companion/token/revoke').set('Authorization', 'Bearer stale');
    expect(res.status).toBe(401);
    expect(revokeTokenByHash).not.toHaveBeenCalled();
  });

  it('returns 500 when revoking fails', async () => {
    vi.mocked(revokeTokenByHash).mockRejectedValueOnce(new Error('DB down'));
    const res = await supertest(buildApp()).post('/api/companion/token/revoke').set('Authorization', 'Bearer good-token');
    expect(res.status).toBe(500);
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
  });
});
