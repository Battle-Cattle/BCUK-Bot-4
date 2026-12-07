import { describe, it, expect } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { csrfProtection, oauthStateMatches } from './csrf';
import { SESSION_RENEW_INTERVAL_MS } from './sessionRenewal';

const SESSION_TOKEN = 'a'.repeat(64); // 32 hex bytes

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req: any, _res: any, next: any) => {
    req.session = { csrfToken: SESSION_TOKEN };
    next();
  });
  app.use(csrfProtection);
  app.use((err: any, _req: any, res: any, _next: any) => {
    res.status(err?.code === 'EBADCSRFTOKEN' ? 403 : 500).json({ code: err?.code });
  });
  app.post('/test', (_req, res) => res.json({ ok: true }));
  app.get('/test', (_req, res) => res.json({ ok: true }));
  return app;
}

describe('csrfProtection — safe methods', () => {
  it('allows GET without a token', async () => {
    const res = await supertest(buildApp()).get('/test');
    expect(res.status).toBe(200);
  });
});

describe('csrfProtection — body token', () => {
  it('accepts POST with correct _csrf in body', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .send(`_csrf=${SESSION_TOKEN}`)
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
  });

  it('rejects POST with wrong _csrf in body', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .send('_csrf=wrong-token')
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });

  it('rejects POST with no token', async () => {
    const res = await supertest(buildApp()).post('/test');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });

  it('rejects a 64-char token that is not valid hex, without throwing', async () => {
    const notHex = 'z'.repeat(64);
    const res = await supertest(buildApp())
      .post('/test')
      .send(`_csrf=${notHex}`)
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });
});

describe('csrfProtection — X-CSRF-Token header', () => {
  it('accepts POST with correct X-CSRF-Token header', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .set('X-CSRF-Token', SESSION_TOKEN);
    expect(res.status).toBe(200);
  });

  it('rejects POST with wrong X-CSRF-Token header', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .set('X-CSRF-Token', 'bad-token');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });
});

describe('csrfProtection — X-XSRF-Token header', () => {
  it('accepts POST with correct X-XSRF-Token header', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .set('X-XSRF-Token', SESSION_TOKEN);
    expect(res.status).toBe(200);
  });

  it('rejects POST with wrong X-XSRF-Token header', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .set('X-XSRF-Token', 'bad-token');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });
});

describe('csrfProtection — body takes priority over header', () => {
  it('uses body token when both are present', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .send(`_csrf=${SESSION_TOKEN}`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('X-CSRF-Token', 'wrong-header-token');
    expect(res.status).toBe(200);
  });
});

describe('csrfProtection — X-CSRF-Token falls back to X-XSRF-Token when empty', () => {
  it('uses X-XSRF-Token when X-CSRF-Token is an empty string', async () => {
    const res = await supertest(buildApp())
      .post('/test')
      .set('X-CSRF-Token', '')
      .set('X-XSRF-Token', SESSION_TOKEN);
    expect(res.status).toBe(200);
  });
});

describe('csrfProtection — query string token is ignored', () => {
  it('uses body token and ignores a wrong query token when both are present', async () => {
    const res = await supertest(buildApp())
      .post('/test?_csrf=wrong-query-token')
      .send(`_csrf=${SESSION_TOKEN}`)
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
  });

  it('rejects a request with only a (even correct) query token and no body/header token', async () => {
    const res = await supertest(buildApp())
      .post(`/test?_csrf=${SESSION_TOKEN}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });
});

describe('oauthStateMatches', () => {
  it('returns true when submitted equals stored', () => {
    expect(oauthStateMatches('abc123', 'abc123')).toBe(true);
  });

  it('returns false when submitted differs from stored', () => {
    expect(oauthStateMatches('abc123', 'xyz789')).toBe(false);
  });

  it('returns false without throwing when byte lengths differ (multi-byte input)', () => {
    expect(oauthStateMatches('é', 'e')).toBe(false);
  });
});

describe('csrfProtection — session renewal (#1250)', () => {
  /** An app whose session records `lastSeenAt` as `lastSeenAt` and is logged in unless `loggedIn` is false; returns the session too. */
  function renewalApp(loggedIn = true) {
    const sess: Record<string, unknown> = { csrfToken: SESSION_TOKEN, loginAt: 1, lastSeenAt: 1, ...(loggedIn ? { user: {} } : {}) };
    const app = express();
    app.use(express.json());
    app.use((req: any, _res: any, next: any) => { req.session = sess; next(); });
    app.use(csrfProtection);
    app.use((_err: any, _req: any, res: any, _next: any) => { res.sendStatus(403); });
    app.post('/test', (_req, res) => { res.json({ ok: true }); });
    app.get('/test', (_req, res) => { res.json({ ok: true }); });
    return { app, sess };
  }

  it('renews a logged-in session on a POST with a valid token', async () => {
    const { app, sess } = renewalApp();
    await supertest(app).post('/test').set('X-CSRF-Token', SESSION_TOKEN).expect(200);
    expect(sess.lastSeenAt).toBeGreaterThan(Date.now() - SESSION_RENEW_INTERVAL_MS);
  });

  it('does not renew on a POST with a missing or wrong token', async () => {
    const { app, sess } = renewalApp();
    await supertest(app).post('/test').expect(403);
    await supertest(app).post('/test').set('X-CSRF-Token', 'f'.repeat(64)).expect(403);
    expect(sess.lastSeenAt).toBe(1);
  });

  it('does not renew on a GET, or when nobody is logged in', async () => {
    const { app, sess } = renewalApp();
    await supertest(app).get('/test').expect(200);
    expect(sess.lastSeenAt).toBe(1);
    const anon = renewalApp(false);
    await supertest(anon.app).post('/test').set('X-CSRF-Token', SESSION_TOKEN).expect(200);
    expect(anon.sess.lastSeenAt).toBe(1);
  });
});
