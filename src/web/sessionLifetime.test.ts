import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import session from 'express-session';
import supertest from 'supertest';
import {
  enforceSessionLifetime, isPageLoad, isSessionPastLifetime, sessionEndsAt, startSessionLifetime,
  SESSION_ABSOLUTE_MAX_MS, SESSION_IDLE_MS,
} from './sessionLifetime';
import { SESSION_RENEW_INTERVAL_MS } from './sessionRenewal';
import { isSessionStoreBusyError } from './rateLimits';
import { csrfProtection, ensureSessionCsrfToken } from './csrf';

const NOW = Date.UTC(2026, 10, 13, 12);
const USER = { discordId: '1', discordName: 'a', discordAvatar: null, isOwner: false, accessLevel: 0, currentGuildId: null, guilds: [] };

/** A request stub with the given fetch-metadata headers and session data. */
function makeReq(headers: Record<string, string>, sessionData: Record<string, unknown>, regenerate = vi.fn((cb: (e?: unknown) => void) => cb()), method = 'GET') {
  return { method, get: (name: string) => headers[name.toLowerCase()], session: { ...sessionData, regenerate } } as any;
}

const NAVIGATE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
/** A navigation the service worker re-fetches, which the browser reports with destination `empty` (#1349). */
const SW_NAVIGATE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' };
const FETCH = { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isPageLoad', () => {
  it.each([
    ['a top-level navigation', NAVIGATE, true],
    ['a navigation without Sec-Fetch-Dest', { 'sec-fetch-mode': 'navigate' }, true],
    ['a navigation through the service worker (#1349)', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' }, true],
    ['an iframe navigation', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }, false],
    ['a frame navigation', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'frame' }, false],
    ['an embed navigation', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'embed' }, false],
    ['an object navigation', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object' }, false],
    ['a fetch()', FETCH, false],
    ['an EventSource', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }, false],
    ['a browser without fetch metadata', {}, false],
  ])('%s → %s', (_label, headers, expected) => {
    expect(isPageLoad(makeReq(headers, {}))).toBe(expected);
  });

  it('is false for a form POST that sends navigation headers (#1250)', () => {
    expect(isPageLoad(makeReq(NAVIGATE, {}, undefined, 'POST'))).toBe(false);
  });
});

describe('isSessionPastLifetime', () => {
  it('ends a session past the absolute cap however recently it was used', () => {
    expect(isSessionPastLifetime({ loginAt: NOW - SESSION_ABSOLUTE_MAX_MS - 1, lastSeenAt: NOW }, NOW)).toBe(true);
    expect(isSessionPastLifetime({ loginAt: NOW - SESSION_ABSOLUTE_MAX_MS, lastSeenAt: NOW }, NOW)).toBe(false);
  });

  it('ends a session idle for longer than the idle timeout', () => {
    expect(isSessionPastLifetime({ loginAt: NOW - 1000, lastSeenAt: NOW - SESSION_IDLE_MS - 1 }, NOW)).toBe(true);
    expect(isSessionPastLifetime({ loginAt: NOW - 1000, lastSeenAt: NOW - SESSION_IDLE_MS }, NOW)).toBe(false);
  });

  it('leaves a session from before the change (no times recorded) to its cookie', () => {
    expect(isSessionPastLifetime({}, NOW)).toBe(false);
  });
});

describe('startSessionLifetime', () => {
  it('records the login as both the start and the last renewal', () => {
    const data: Record<string, unknown> = {};
    startSessionLifetime(data, NOW);
    expect(data).toEqual({ loginAt: NOW, lastSeenAt: NOW });
  });
});

describe('enforceSessionLifetime', () => {
  it('passes a request without a logged-in session straight through', async () => {
    const req = makeReq(NAVIGATE, {});
    const next = vi.fn();
    await enforceSessionLifetime(req, {} as any, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.session.lastSeenAt).toBeUndefined();
  });

  it.each([['a page load', NAVIGATE], ['a service-worker navigation (#1349)', SW_NAVIGATE]])('renews a session on %s', async (_label, headers) => {
    const req = makeReq(headers, { user: USER, loginAt: NOW - 3_600_000, lastSeenAt: NOW - SESSION_RENEW_INTERVAL_MS });
    await enforceSessionLifetime(req, {} as any, vi.fn());
    expect(req.session.lastSeenAt).toBe(NOW);
    expect(req.session.loginAt).toBe(NOW - 3_600_000);
  });

  it('renews at most once per renewal interval', async () => {
    const lastSeenAt = NOW - SESSION_RENEW_INTERVAL_MS + 1;
    const req = makeReq(NAVIGATE, { user: USER, loginAt: NOW - 3_600_000, lastSeenAt });
    await enforceSessionLifetime(req, {} as any, vi.fn());
    expect(req.session.lastSeenAt).toBe(lastSeenAt);
  });

  it('does not renew on a background request', async () => {
    const req = makeReq(FETCH, { user: USER, loginAt: NOW - 3_600_000, lastSeenAt: NOW - 3_600_000 });
    const next = vi.fn();
    await enforceSessionLifetime(req, {} as any, next);
    expect(req.session.lastSeenAt).toBe(NOW - 3_600_000);
    expect(next).toHaveBeenCalledWith();
  });

  it('does not renew on a non-GET request itself: csrfProtection does, once the token is valid (#1250)', async () => {
    for (const headers of [FETCH, NAVIGATE]) {
      const req = makeReq(headers, { user: USER, loginAt: NOW - 3_600_000, lastSeenAt: NOW - 3_600_000 }, undefined, 'POST');
      await enforceSessionLifetime(req, {} as any, vi.fn());
      expect(req.session.lastSeenAt).toBe(NOW - 3_600_000);
    }
  });

  it('gives a session from before the change its login time on its first page load', async () => {
    const req = makeReq(NAVIGATE, { user: USER });
    await enforceSessionLifetime(req, {} as any, vi.fn());
    expect(req.session).toMatchObject({ loginAt: NOW, lastSeenAt: NOW });
  });

  it('leaves a session from before the change alone on a background request', async () => {
    const req = makeReq(FETCH, { user: USER });
    await enforceSessionLifetime(req, {} as any, vi.fn());
    expect(req.session.loginAt).toBeUndefined();
  });

  it('ends a session past its lifetime and carries on logged out', async () => {
    const req = makeReq(NAVIGATE, { user: USER, loginAt: NOW - SESSION_ABSOLUTE_MAX_MS - 1, lastSeenAt: NOW });
    const next = vi.fn();
    await enforceSessionLifetime(req, {} as any, next);
    expect(req.session.regenerate).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
  });

  it('passes on a store failure while ending a session, marked as a session-store error', async () => {
    const err = new Error('Queue limit reached.');
    const req = makeReq(FETCH, { user: USER, loginAt: NOW, lastSeenAt: NOW - SESSION_IDLE_MS - 1 }, vi.fn((cb) => cb(err)));
    const next = vi.fn();
    await enforceSessionLifetime(req, {} as any, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(isSessionStoreBusyError(err)).toBe(true);
  });
});

describe('with express-session', () => {
  /** An app on a memory store: `/login` logs in, `/page` and `/api` report whether a user is logged in. */
  function buildApp() {
    const store = new session.MemoryStore();
    const app = express();
    // Secure cookie as in production: requests come "through the proxy" over HTTPS.
    app.set('trust proxy', 1);
    app.use(session({
      secret: 'x'.repeat(32), resave: false, saveUninitialized: false, store,
      cookie: { secure: true, httpOnly: true, sameSite: 'lax', maxAge: SESSION_IDLE_MS },
    }));
    app.use(enforceSessionLifetime);
    // Stands in for a multipart parser that fills `req.body._csrf` after the session middleware ran.
    app.use((req, _res, next) => {
      const field = req.get('x-test-multipart-csrf');
      if (field !== undefined) req.body = { _csrf: field };
      next();
    });
    app.use(csrfProtection);
    app.get('/login', (req, res) => {
      req.session.user = USER as any;
      startSessionLifetime(req.session, Date.now());
      res.send(ensureSessionCsrfToken(req));
    });
    app.post(['/action', '/api/session/renew'], (req, res) => {
      res.status(req.session.user ? 200 : 401).send('done');
    });
    app.get(['/page', '/api'], (req, res) => {
      res.status(req.session.user ? 200 : 401).send(req.session.user ? 'in' : 'out');
    });
    return { app, store };
  }

  /**
   * A client that keeps the session cookie by hand (supertest's agent won't send a `Secure` cookie
   * over plain HTTP) and sends each request as if over HTTPS through the proxy.
   */
  function makeClient(app: express.Express) {
    let cookie = '';
    let csrf = '';
    const get = async (path: string, headers: Record<string, string> = {}) => {
      const res = await supertest(app).get(path).set({ ...headers, 'X-Forwarded-Proto': 'https', Cookie: cookie });
      if (path === '/login') csrf = res.text;
      const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0];
      if (setCookie) cookie = setCookie.split(';')[0]!;
      return res;
    };
    const post = async (path: string, headers: Record<string, string> = {}, token: string | null = csrf) => {
      const tokenHeader: Record<string, string> = token === null ? {} : { 'X-CSRF-Token': token };
      const res = await supertest(app).post(path).set({ ...headers, 'X-Forwarded-Proto': 'https', Cookie: cookie, ...tokenHeader });
      const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0];
      if (setCookie) cookie = setCookie.split(';')[0]!;
      return res;
    };
    return { get, post, csrfToken: () => csrf };
  }

  /** The `Expires` date of a response's session cookie, or undefined if none was set. */
  function cookieExpiry(res: supertest.Response): number | undefined {
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? [])[0];
    const match = cookie && /Expires=([^;]+)/.exec(cookie);
    return match ? Date.parse(match[1]!) : undefined;
  }

  it.each([['a page load', NAVIGATE], ['a service-worker navigation (#1349)', SW_NAVIGATE]])('re-sends the cookie with a fresh expiry on %s, but not on a background request', async (_label, navigation) => {
    const { app } = buildApp();
    const agent = makeClient(app);
    const login = await agent.get('/login');
    expect(cookieExpiry(login)).toBe(Math.floor((NOW + SESSION_IDLE_MS) / 1000) * 1000);

    vi.setSystemTime(NOW + 6 * 3_600_000);
    const background = await agent.get('/api', FETCH);
    expect(background.status).toBe(200);
    expect(cookieExpiry(background)).toBeUndefined();

    const page = await agent.get('/page', navigation);
    expect(page.status).toBe(200);
    expect(cookieExpiry(page)).toBe(Math.floor((NOW + 6 * 3_600_000 + SESSION_IDLE_MS) / 1000) * 1000);
  });

  it('keeps a session alive past 24h after the last page load when the user acted since', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    const action = await agent.post('/action', FETCH);
    expect(action.status).toBe(200);
    expect(cookieExpiry(action)).toBe(Math.floor((NOW + 23 * 3_600_000 + SESSION_IDLE_MS) / 1000) * 1000);
    vi.setSystemTime(NOW + 40 * 3_600_000);
    expect((await agent.get('/api', FETCH)).status).toBe(200);
  });

  it('renews on a resumed tab\'s POST 23h in, so the session is valid the next day', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    expect((await agent.post('/api/session/renew', FETCH)).status).toBe(200);
    vi.setSystemTime(NOW + 40 * 3_600_000);
    expect((await agent.get('/api', FETCH)).status).toBe(200);
  });

  it('does not renew on a POST with a bad CSRF token, so the session still ends 24h after the last renewal', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    expect((await agent.post('/action', FETCH, 'f'.repeat(64))).status).not.toBe(200);
    vi.setSystemTime(NOW + SESSION_IDLE_MS + 1000);
    expect((await agent.get('/api', FETCH)).status).toBe(401);
  });

  it('does not renew on a tokenless form POST that sends navigation headers, even though isPageLoad-style headers are present (#1250)', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    const forged = await agent.post('/action', NAVIGATE, null);
    expect(forged.status).not.toBe(200);
    expect(cookieExpiry(forged)).toBeUndefined();
    vi.setSystemTime(NOW + SESSION_IDLE_MS + 1000);
    expect((await agent.get('/api', FETCH)).status).toBe(401);
  });

  it('renews on a multipart form POST whose _csrf field is parsed after the session middleware', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    const upload = await agent.post('/action', { 'x-test-multipart-csrf': agent.csrfToken() }, null);
    expect(upload.status).toBe(200);
    expect(cookieExpiry(upload)).toBe(Math.floor((NOW + 23 * 3_600_000 + SESSION_IDLE_MS) / 1000) * 1000);
    const wrong = await agent.post('/action', { 'x-test-multipart-csrf': 'f'.repeat(64) }, null);
    expect(wrong.status).not.toBe(200);
  });

  it('still ends a session that only polls, 24h after its last renewing request', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    vi.setSystemTime(NOW + 23 * 3_600_000);
    expect((await agent.get('/api', FETCH)).status).toBe(200);
    vi.setSystemTime(NOW + SESSION_IDLE_MS + 1000);
    expect((await agent.get('/api', FETCH)).status).toBe(401);
  });

  it('logs the user out once the absolute cap has passed, even with daily page loads', async () => {
    const { app } = buildApp();
    const agent = makeClient(app);
    await agent.get('/login');
    for (let day = 1; day <= 7; day++) {
      vi.setSystemTime(NOW + day * 23 * 3_600_000);
      expect((await agent.get('/page', NAVIGATE)).status).toBe(200);
    }
    vi.setSystemTime(NOW + SESSION_ABSOLUTE_MAX_MS + 1);
    expect((await agent.get('/api', FETCH)).status).toBe(401);
    expect((await agent.get('/page', NAVIGATE)).status).toBe(401);
  });
});

describe('sessionEndsAt', () => {
  it('is 24 hours after the last page load when that comes first', () => {
    expect(sessionEndsAt({ loginAt: NOW - 1000, lastSeenAt: NOW })).toBe(NOW + SESSION_IDLE_MS);
  });

  it('is 7 days after login when the cap comes first', () => {
    const loginAt = NOW - SESSION_ABSOLUTE_MAX_MS + 5000;

    expect(sessionEndsAt({ loginAt, lastSeenAt: NOW })).toBe(loginAt + SESSION_ABSOLUTE_MAX_MS);
  });

  it.each([
    ['a Date', new Date(NOW + 1000)],
    ['an ISO string, as the MySQL store returns it', new Date(NOW + 1000).toISOString()],
  ])('is the cookie\'s own expiry, given as %s, when that comes first', (_name, expires) => {
    expect(sessionEndsAt({ lastSeenAt: NOW, cookie: { expires } as never })).toBe(NOW + 1000);
  });

  it('ignores a cookie expiry that is not a date', () => {
    expect(sessionEndsAt({ lastSeenAt: NOW, cookie: { expires: 'soon' } as never })).toBe(NOW + SESSION_IDLE_MS);
    expect(sessionEndsAt({ lastSeenAt: NOW, cookie: { expires: true } as never })).toBe(NOW + SESSION_IDLE_MS);
  });

  it('is undefined for a session that records no times and has no cookie expiry (one from before #981)', () => {
    expect(sessionEndsAt({})).toBeUndefined();
  });
});
