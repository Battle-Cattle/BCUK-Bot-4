import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { cfg, gates, errorBodies, logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  cfg: { enabled: true },
  gates: { owner: 'allow' as 'allow' | 'deny', order: [] as string[] },
  errorBodies: [] as unknown[],
}));

const VAPID_KEY = 'B'.repeat(87);

vi.mock('../../shared/logger', () => ({ createLogger: () => logger }));
vi.mock('../../shared/config', () => ({
  VAPID_PUBLIC_KEY: 'B'.repeat(87),
  VAPID_PRIVATE_KEY: 'PRIVATE-KEY-MUST-NOT-LEAK',
  VAPID_SUBJECT: 'mailto:secret@example.com',
  get WEB_PUSH_ENABLED() {
    return cfg.enabled;
  },
}));
vi.mock('../middleware', () => ({
  requireOwnerJson: (_req: any, res: any, next: any) => {
    gates.order.push('owner');
    if (gates.owner === 'deny') {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    next();
  },
}));
vi.mock('../../db', () => ({
  upsertPushSubscription: vi.fn(),
  deleteUserPushSubscription: vi.fn(),
  countPushSubscriptionsForUser: vi.fn(),
  hashPushEndpoint: vi.fn((endpoint: string) => `hash:${endpoint}`),
}));
vi.mock('../../push/ownerPushSender', () => ({ sendOwnerPush: vi.fn() }));
vi.mock('../../discord/ownerAlerts', () => ({ sendOwnerAlert: vi.fn() }));

import supertest from 'supertest';
import express from 'express';
import { upsertPushSubscription, deleteUserPushSubscription, countPushSubscriptionsForUser } from '../../db';
import { sendOwnerPush } from '../../push/ownerPushSender';
import { sendOwnerAlert } from '../../discord/ownerAlerts';
import { deriveVapidKeyId } from '../../push/vapidKeyId';
import router, { MAX_PUSH_SUBSCRIPTIONS_PER_USER, PUSH_TEST_COOLDOWN_MS, __resetPushTestCooldownForTests } from './pushSubscriptions';

const CSRF = 'a'.repeat(64);
const DISCORD_ID = '111111111111111111';
const P256DH = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
const AUTH = Buffer.alloc(16, 9).toString('base64url');
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * Builds the app: JSON body parser, a session (with a CSRF token) the real `csrfProtection` checks, the router under `/api`
 * and an error handler that answers a CSRF failure the way `server.ts` does.
 * @param user - Session user, or null for none.
 * @returns The Express app.
 */
function buildApp(user: { discordId: string } | null = { discordId: DISCORD_ID }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).session = { user, csrfToken: CSRF };
    next();
  });
  app.use('/api', router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    errorBodies.push(err);
    res.status(err.code === 'EBADCSRFTOKEN' ? 403 : 500).json({ error: err.code ?? 'error' });
  });
  return app;
}

/** A valid subscribe body, with optional overrides. */
function subscription(overrides: Record<string, unknown> = {}) {
  return { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH }, applicationServerKey: VAPID_KEY, ...overrides };
}

/**
 * POSTs JSON with the session's CSRF token and a browser User-Agent.
 * @param path - Path under `/api`.
 * @param body - JSON body.
 * @returns The supertest request.
 */
function post(path: string, body: unknown, app = buildApp()) {
  return supertest(app).post(`/api${path}`).set('X-CSRF-Token', CSRF).set('User-Agent', UA).send(body as object);
}

beforeEach(() => {
  vi.clearAllMocks();
  cfg.enabled = true;
  gates.owner = 'allow';
  gates.order.length = 0;
  errorBodies.length = 0;
  __resetPushTestCooldownForTests();
  vi.mocked(countPushSubscriptionsForUser).mockResolvedValue(0);
  vi.mocked(upsertPushSubscription).mockResolvedValue(undefined);
  vi.mocked(deleteUserPushSubscription).mockResolvedValue(true);
  vi.mocked(sendOwnerPush).mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/push/config', () => {
  it('returns the public key and nothing else about the VAPID setup', async () => {
    const res = await supertest(buildApp()).get('/api/push/config').expect(200);
    expect(res.body).toEqual({ ok: true, enabled: true, publicKey: VAPID_KEY });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE-KEY');
    expect(JSON.stringify(res.body)).not.toContain('secret@example.com');
  });

  it('reports push as off, with no key, when Web Push is not configured', async () => {
    cfg.enabled = false;
    const res = await supertest(buildApp()).get('/api/push/config').expect(200);
    expect(res.body).toEqual({ ok: true, enabled: false, publicKey: null });
  });

  it('is owner-only', async () => {
    gates.owner = 'deny';
    const res = await supertest(buildApp()).get('/api/push/config').expect(403);
    expect(res.body).toEqual({ error: 'forbidden' });
  });
});

describe('owner and CSRF gates', () => {
  const routes = ['/push/subscribe', '/push/unsubscribe', '/push/test'];

  it.each(routes)('POST %s answers 403 for a non-owner, before anything is stored or sent', async (path) => {
    gates.owner = 'deny';
    await post(path, subscription()).expect(403);
    expect(upsertPushSubscription).not.toHaveBeenCalled();
    expect(deleteUserPushSubscription).not.toHaveBeenCalled();
    expect(sendOwnerPush).not.toHaveBeenCalled();
  });

  it.each(routes)('POST %s refuses a missing CSRF token', async (path) => {
    const res = await supertest(buildApp()).post(`/api${path}`).send(subscription()).expect(403);
    expect(res.body).toEqual({ error: 'EBADCSRFTOKEN' });
    expect(upsertPushSubscription).not.toHaveBeenCalled();
    expect(sendOwnerPush).not.toHaveBeenCalled();
  });

  it.each(routes)('POST %s refuses a wrong CSRF token', async (path) => {
    await supertest(buildApp()).post(`/api${path}`).set('X-CSRF-Token', 'b'.repeat(64)).send(subscription()).expect(403);
    expect(upsertPushSubscription).not.toHaveBeenCalled();
    expect(sendOwnerPush).not.toHaveBeenCalled();
  });

  it('runs the owner gate before the CSRF check, so a non-owner learns nothing from a token error', async () => {
    gates.owner = 'deny';
    const res = await supertest(buildApp()).post('/api/push/subscribe').send(subscription()).expect(403);
    expect(res.body).toEqual({ error: 'forbidden' });
    expect(gates.order).toEqual(['owner']);
    expect(errorBodies).toEqual([]);
  });

  it.each(routes)('POST %s answers 401 when the session has no user (defensive fallback)', async (path) => {
    const res = await post(path, subscription(), buildApp(null)).expect(401);
    expect(res.body).toEqual({ ok: false, error: 'unauthenticated' });
  });
});

describe('POST /api/push/subscribe', () => {
  it('stores the subscription for the session user under the current key, with a label from the User-Agent', async () => {
    const res = await post('/push/subscribe', subscription({ expirationTime: null })).expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(upsertPushSubscription).toHaveBeenCalledExactlyOnceWith(DISCORD_ID, {
      endpoint: ENDPOINT,
      p256dh: P256DH,
      auth: AUTH,
      vapidKeyId: deriveVapidKeyId(VAPID_KEY),
      userAgentLabel: 'Chrome on Windows',
    });
  });

  it('stores a null label when the browser is not recognised', async () => {
    await supertest(buildApp()).post('/api/push/subscribe').set('X-CSRF-Token', CSRF).set('User-Agent', 'curl/8').send(subscription()).expect(200);
    expect(vi.mocked(upsertPushSubscription).mock.calls[0]![1].userAgentLabel).toBeNull();
  });

  it('answers 503 push_disabled when Web Push is off, storing nothing', async () => {
    cfg.enabled = false;
    const res = await post('/push/subscribe', subscription()).expect(503);
    expect(res.body).toEqual({ ok: false, error: 'push_disabled' });
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty body', {}, 400, 'invalid_subscription'],
    ['a bad endpoint host', subscription({ endpoint: 'https://evil.example/x' }), 400, 'unsupported_push_service'],
    ['plain http', subscription({ endpoint: 'http://fcm.googleapis.com/x' }), 400, 'invalid_subscription'],
    ['a short p256dh', subscription({ keys: { p256dh: 'short', auth: AUTH } }), 400, 'invalid_subscription'],
    ['a key from another VAPID key', subscription({ applicationServerKey: 'C'.repeat(87) }), 409, 'key_mismatch'],
  ])('refuses %s without touching the database', async (_name, body, status, error) => {
    const res = await post('/push/subscribe', body).expect(status);
    expect(res.body).toEqual({ ok: false, error });
    expect(countPushSubscriptionsForUser).not.toHaveBeenCalled();
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON', async () => {
    const res = await supertest(buildApp()).post('/api/push/subscribe').set('X-CSRF-Token', CSRF).set('Content-Type', 'text/plain').send('endpoint=x').expect(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_subscription' });
  });

  it('refuses a new browser once the owner has the maximum', async () => {
    vi.mocked(countPushSubscriptionsForUser).mockResolvedValue(MAX_PUSH_SUBSCRIPTIONS_PER_USER);
    const res = await post('/push/subscribe', subscription()).expect(409);
    expect(res.body).toEqual({ ok: false, error: 'subscription_limit', max: MAX_PUSH_SUBSCRIPTIONS_PER_USER });
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });

  it('allows one more below the maximum', async () => {
    vi.mocked(countPushSubscriptionsForUser).mockResolvedValue(MAX_PUSH_SUBSCRIPTIONS_PER_USER - 1);
    await post('/push/subscribe', subscription()).expect(200);
    expect(upsertPushSubscription).toHaveBeenCalledOnce();
  });

  it('counts the other subscriptions under the current key, leaving out the endpoint itself, so re-subscribing at the cap works', async () => {
    // The count already excludes this endpoint, so a user holding it plus 9 others reads 9 and may re-subscribe.
    vi.mocked(countPushSubscriptionsForUser).mockResolvedValue(MAX_PUSH_SUBSCRIPTIONS_PER_USER - 1);
    await post('/push/subscribe', subscription()).expect(200);
    expect(countPushSubscriptionsForUser).toHaveBeenCalledExactlyOnceWith(DISCORD_ID, deriveVapidKeyId(VAPID_KEY), `hash:${ENDPOINT}`);
  });

  it('upserts under the session user, so an endpoint another user held moves to this owner', async () => {
    await post('/push/subscribe', subscription(), buildApp({ discordId: '222222222222222222' })).expect(200);
    expect(vi.mocked(upsertPushSubscription).mock.calls[0]![0]).toBe('222222222222222222');
  });

  it('runs one user\'s subscribes one after another, so the cap cannot be passed by racing', async () => {
    const releases: Array<() => void> = [];
    vi.mocked(countPushSubscriptionsForUser).mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve(0)); }));
    const app = buildApp();
    const first = post('/push/subscribe', subscription(), app).then((r) => r);
    const second = post('/push/subscribe', subscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/two' }), app).then((r) => r);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    await new Promise<void>((resolve) => { setTimeout(resolve, 30); });
    expect(releases).toHaveLength(1); // the second has not started its count yet
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(upsertPushSubscription).toHaveBeenCalledTimes(2);
  });

  it('answers 500 server_error when the database fails, without leaking the error', async () => {
    vi.mocked(upsertPushSubscription).mockRejectedValue(new Error('connection refused to db.internal'));
    const res = await post('/push/subscribe', subscription()).expect(500);
    expect(res.body).toEqual({ ok: false, error: 'server_error' });
  });

  it('answers 500 server_error when the work times out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishCount!: () => void;
    vi.mocked(countPushSubscriptionsForUser).mockImplementation(() => new Promise((resolve) => { finishCount = () => resolve(0); }));
    const pending = post('/push/subscribe', subscription()).then((r) => r);
    await vi.waitFor(() => expect(countPushSubscriptionsForUser).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await pending).status).toBe(500);
    finishCount(); // the user's slot stays held until the work settles, and the queue is shared across tests
  });

  it('keeps the user\'s slot held after a timed-out subscribe, so a second one cannot pass the cap while the first write is still running', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const releases: Array<() => void> = [];
    vi.mocked(countPushSubscriptionsForUser).mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve(0)); }));
    const app = buildApp();
    const first = post('/push/subscribe', subscription(), app).then((r) => r);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await first).status).toBe(500);
    let secondStatus: number | undefined;
    const second = post('/push/subscribe', subscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/two' }), app).then((r) => {
      secondStatus = r.status;
    });
    // Let the request reach the server on real I/O (only setTimeout is faked), then fire its deadline.
    for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
    await vi.advanceTimersByTimeAsync(5_001);
    await second;
    expect(secondStatus).toBe(500); // timed out waiting for the slot
    expect(countPushSubscriptionsForUser).toHaveBeenCalledOnce(); // the second never started its count
    releases[0]!();
  });

  it('never logs the endpoint, the keys or the User-Agent', async () => {
    await post('/push/subscribe', subscription()).expect(200);
    vi.mocked(upsertPushSubscription).mockRejectedValueOnce(new Error('boom'));
    await post('/push/subscribe', subscription()).expect(500);
    const logged = JSON.stringify([logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => fn.mock.calls));
    expect(logged).toContain('Stored push subscription');
    for (const secret of [ENDPOINT, P256DH, AUTH, UA]) expect(logged).not.toContain(secret);
  });
});

describe('POST /api/push/unsubscribe', () => {
  it('removes the session user\'s own row, looked up by the hash of the endpoint exactly as sent', async () => {
    const res = await post('/push/unsubscribe', { endpoint: ENDPOINT }).expect(200);
    expect(res.body).toEqual({ ok: true, removed: true });
    expect(deleteUserPushSubscription).toHaveBeenCalledExactlyOnceWith(DISCORD_ID, `hash:${ENDPOINT}`);
  });

  it('round-trips: the hash subscribe stores under is the one unsubscribe deletes by', async () => {
    await post('/push/subscribe', subscription()).expect(200);
    await post('/push/unsubscribe', { endpoint: ENDPOINT }).expect(200);
    expect(vi.mocked(countPushSubscriptionsForUser).mock.calls[0]![2]).toBe(vi.mocked(deleteUserPushSubscription).mock.calls[0]![1]);
  });

  it('answers success with removed false for a row that is not there (or is another user\'s)', async () => {
    vi.mocked(deleteUserPushSubscription).mockResolvedValue(false);
    const res = await post('/push/unsubscribe', { endpoint: ENDPOINT }).expect(200);
    expect(res.body).toEqual({ ok: true, removed: false });
  });

  it('still works while Web Push is off, so rows can be cleaned up', async () => {
    cfg.enabled = false;
    await post('/push/unsubscribe', { endpoint: ENDPOINT }).expect(200);
    expect(deleteUserPushSubscription).toHaveBeenCalledOnce();
  });

  it.each([{}, { endpoint: '' }, { endpoint: 5 }, { endpoint: 'a'.repeat(2049) }])('refuses %j', async (body) => {
    const res = await post('/push/unsubscribe', body).expect(400);
    expect(res.body).toEqual({ ok: false, error: 'invalid_subscription' });
    expect(deleteUserPushSubscription).not.toHaveBeenCalled();
  });

  it('answers 500 server_error when the database fails', async () => {
    vi.mocked(deleteUserPushSubscription).mockRejectedValue(new Error('down'));
    const res = await post('/push/unsubscribe', { endpoint: ENDPOINT }).expect(500);
    expect(res.body).toEqual({ ok: false, error: 'server_error' });
  });
});

describe('POST /api/push/test', () => {
  it('sends a fixed test notification straight to the push sender, with no component, and reports delivery', async () => {
    const res = await post('/push/test', {}).expect(200);
    expect(res.body).toEqual({ ok: true, delivered: true });
    expect(sendOwnerPush).toHaveBeenCalledExactlyOnceWith({
      title: 'BCUK Bot test',
      body: 'Test notification from the web panel.',
      tag: 'owner-push-test',
      url: '/',
    });
  });

  it('never goes through sendOwnerAlert, so it sends no Discord DM', async () => {
    await post('/push/test', {}).expect(200);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });

  it('reports delivered false when no push service accepted it', async () => {
    vi.mocked(sendOwnerPush).mockResolvedValue(false);
    const res = await post('/push/test', {}).expect(200);
    expect(res.body).toEqual({ ok: true, delivered: false });
  });

  it('answers 503 push_disabled when Web Push is off', async () => {
    cfg.enabled = false;
    const res = await post('/push/test', {}).expect(503);
    expect(res.body).toEqual({ ok: false, error: 'push_disabled' });
    expect(sendOwnerPush).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After inside the cooldown, and allows another once it has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    await post('/push/test', {}).expect(200);
    vi.setSystemTime(new Date('2026-12-06T12:00:10Z'));
    const blocked = await post('/push/test', {}).expect(429);
    expect(blocked.headers['retry-after']).toBe('20');
    expect(blocked.body).toEqual({ ok: false, error: 'cooldown', retryAfterSeconds: 20 });
    expect(sendOwnerPush).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date(Date.parse('2026-12-06T12:00:00Z') + PUSH_TEST_COOLDOWN_MS));
    await post('/push/test', {}).expect(200);
    expect(sendOwnerPush).toHaveBeenCalledTimes(2);
  });

  it('keeps the cooldown after a send that failed', async () => {
    vi.mocked(sendOwnerPush).mockResolvedValue(false);
    expect((await post('/push/test', {}).expect(200)).body).toEqual({ ok: true, delivered: false });
    expect((await post('/push/test', {}).expect(429)).body.error).toBe('cooldown');
  });

  it('claims the cooldown before the send, so a double click sends one', async () => {
    let finish!: (delivered: boolean) => void;
    vi.mocked(sendOwnerPush).mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const app = buildApp();
    const first = post('/push/test', {}, app).then((r) => r);
    await vi.waitFor(() => expect(sendOwnerPush).toHaveBeenCalledOnce());
    await post('/push/test', {}, app).expect(429);
    finish(true);
    expect((await first).status).toBe(200);
    expect(sendOwnerPush).toHaveBeenCalledOnce();
  });

  it('keeps each user\'s cooldown separate, and forgets users whose window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    await post('/push/test', {}, buildApp({ discordId: 'user-a' })).expect(200);
    await post('/push/test', {}, buildApp({ discordId: 'user-b' })).expect(200); // user-a's cooldown does not block user-b
    vi.setSystemTime(new Date('2026-12-06T12:05:00Z'));
    await post('/push/test', {}, buildApp({ discordId: 'user-a' })).expect(200);
    await post('/push/test', {}, buildApp({ discordId: 'user-b' })).expect(200);
    expect(sendOwnerPush).toHaveBeenCalledTimes(4);
  });
});
