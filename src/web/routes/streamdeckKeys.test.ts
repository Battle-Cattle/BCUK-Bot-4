import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '../../test-utils/waitFor';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../db', () => ({
  hasApiKey: vi.fn().mockResolvedValue(false),
  createApiKeyAndRequestGuildAccess: vi.fn().mockResolvedValue({ plain: 'a'.repeat(64), version: 'version-of-aaaa', status: 'pending' }),
  requestGuildAccessForExistingKey: vi.fn().mockResolvedValue({ status: 'pending' }),
  rotateApiKey: vi.fn().mockResolvedValue({ plain: 'b'.repeat(64), version: 'version-of-bbbb' }),
  getApiKeyVersion: vi.fn().mockResolvedValue('current-version'),
  getGuildStatusForKey: vi.fn().mockResolvedValue(null),
  revokeApiKey: vi.fn().mockResolvedValue(undefined),
  revokeApiKeyAsAdmin: vi.fn().mockResolvedValue(true),
  approveApiKey: vi.fn().mockResolvedValue(undefined),
  denyApiKey: vi.fn().mockResolvedValue(undefined),
  getAllApiKeys: vi.fn().mockResolvedValue([]),
  getPendingRequests: vi.fn().mockResolvedValue([]),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));
vi.mock('../guildAccess', () => ({ readCurrentAccessLevel: vi.fn() }));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-token';
    next();
  },
}));
vi.mock('../middleware', () => ({
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
// The real queue, spied on so a test can tell when a request has reached it.
vi.mock('../../shared/streamdeckKeyQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/streamdeckKeyQueue')>();
  return {
    ...actual,
    runStreamdeckKeyChange: vi.fn(actual.runStreamdeckKeyChange),
    runStreamdeckKeyRevoke: vi.fn(actual.runStreamdeckKeyRevoke),
  };
});
import express from 'express';
import supertest from 'supertest';
import router, { __resetRecentRotationsForTests } from './streamdeckKeys';
import {
  hasApiKey, createApiKeyAndRequestGuildAccess, requestGuildAccessForExistingKey, rotateApiKey,
  getApiKeyVersion, getGuildStatusForKey, revokeApiKey, revokeApiKeyAsAdmin,
  approveApiKey, denyApiKey, getAllApiKeys, getPendingRequests,
} from '../../db';
import { AccessLevel } from '../../db';
import { readCurrentAccessLevel } from '../guildAccess';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { runStreamdeckKeyChange, runStreamdeckKeyRevoke } from '../../shared/streamdeckKeyQueue';
import { runUserMutation, userMutationQueue } from '../../shared/userMutationQueue';

const GUILD_ID = '900000000000000001';
const SESSION_USER = {
  discordId: '111222333444555666',
  discordName: 'Alice',
  accessLevel: AccessLevel.ADMIN,
  currentGuildId: GUILD_ID,
  isOwner: false,
  guilds: [{ guildId: GUILD_ID, name: 'Test Guild' }],
};
const VALID_DISCORD_ID = '123456789012345678';

/** Builds a supertest-ready app: the streamdeck keys router with a stubbed session and a render mock that nests locals under a `locals` key. */
function buildApp(sessionUser = SESSION_USER) {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser, mockRender: 'nested' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readCurrentAccessLevel).mockResolvedValue(AccessLevel.ADMIN);
  vi.mocked(revokeApiKey).mockResolvedValue(undefined);
  vi.mocked(revokeApiKeyAsAdmin).mockResolvedValue(true);
  vi.mocked(hasApiKey).mockResolvedValue(false);
  vi.mocked(createApiKeyAndRequestGuildAccess).mockResolvedValue({ plain: 'a'.repeat(64), version: 'version-of-aaaa', status: 'pending' } as any);
  vi.mocked(requestGuildAccessForExistingKey).mockResolvedValue({ status: 'pending' } as any);
  vi.mocked(rotateApiKey).mockResolvedValue({ plain: 'b'.repeat(64), version: 'version-of-bbbb' } as any);
  vi.mocked(getApiKeyVersion).mockResolvedValue('current-version');
  vi.mocked(getGuildStatusForKey).mockResolvedValue(null);
  vi.mocked(getAllApiKeys).mockResolvedValue([]);
  vi.mocked(getPendingRequests).mockResolvedValue([]);
  __resetRecentRotationsForTests();
});

// ─── GET /streamdeck-key ──────────────────────────────────────────────────────

describe('GET /streamdeck-key', () => {
  it('renders streamdeck-keys with keyRow', async () => {
    const keyRow = { discord_id: '1', guild_id: GUILD_ID, status: 'pending', requested_at: new Date(), approved_at: null, approved_by: null };
    vi.mocked(getGuildStatusForKey).mockResolvedValue(keyRow as any);
    const res = await supertest(buildApp()).get('/streamdeck-key');
    expect(res.status).toBe(200);
    const body = res.body as any;
    expect(body.view).toBe('streamdeck-keys');
    expect(body.locals.keyRow).toMatchObject({ discord_id: '1', status: 'pending' });
    expect(body.locals.newKey).toBeNull();
    expect(body.locals.keyVersion).toBe('current-version');
    expect(getGuildStatusForKey).toHaveBeenCalledWith(SESSION_USER.discordId, GUILD_ID);
  });

  it('returns 500 on DB error', async () => {
    vi.mocked(getGuildStatusForKey).mockRejectedValueOnce(new Error('DB down'));
    const app = express();
    app.use((req: any, _res: any, next: any) => { req.session = { user: SESSION_USER }; next(); });
    app.use((req: any, res: any, next: any) => {
      (req as any).csrfToken = () => 'tok';
      res.render = (view: string, locals: unknown) => res.status((res as any).statusCode).json({ view, locals });
      next();
    });
    app.use(router);
    const res = await supertest(app).get('/streamdeck-key');
    expect(res.status).toBe(500);
  });
});

// ─── POST /streamdeck-key/request ────────────────────────────────────────────

describe('POST /streamdeck-key/request', () => {
  it('approves by the level read inside the queue, not the one in the session', async () => {
    vi.mocked(readCurrentAccessLevel).mockResolvedValue(AccessLevel.USER);

    await supertest(buildApp()).post('/streamdeck-key/request');

    expect(readCurrentAccessLevel).toHaveBeenCalledWith(SESSION_USER.discordId, GUILD_ID);
    expect(createApiKeyAndRequestGuildAccess).toHaveBeenCalledWith(SESSION_USER.discordId, AccessLevel.USER, GUILD_ID);
  });

  it('sees a demotion that lands while the request is waiting in the queue', async () => {
    let release = (): void => {};
    const held = runUserMutation(SESSION_USER.discordId, () => new Promise<void>((resolve) => { release = resolve; }));
    const queued = vi.spyOn(userMutationQueue, 'run');

    const request = supertest(buildApp()).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(queued).toHaveBeenCalled());
    vi.mocked(readCurrentAccessLevel).mockResolvedValue(AccessLevel.USER);
    release();
    await Promise.all([held, request]);
    queued.mockRestore();

    expect(createApiKeyAndRequestGuildAccess).toHaveBeenCalledWith(SESSION_USER.discordId, AccessLevel.USER, GUILD_ID);
  });

  it('writes nothing for a user who has left the server by the time the request runs', async () => {
    vi.mocked(readCurrentAccessLevel).mockResolvedValue(null);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.headers.location).toBe('/streamdeck-key?error=request_failed');
    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
  });

  it('mints a brand-new key when the user has no existing guild status and no key', async () => {
    vi.mocked(getGuildStatusForKey)
      .mockResolvedValueOnce(null) // pre-check
      .mockResolvedValueOnce({ discord_id: '1', guild_id: GUILD_ID, status: 'pending' } as any); // post-request
    vi.mocked(hasApiKey).mockResolvedValue(false);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBe('a'.repeat(64));
    expect((res.body as any).locals.keyVersion).toBe('version-of-aaaa');
    expect(getApiKeyVersion).not.toHaveBeenCalled();
    expect(createApiKeyAndRequestGuildAccess).toHaveBeenCalledWith(SESSION_USER.discordId, SESSION_USER.accessLevel, GUILD_ID);
    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
    expect(rotateApiKey).not.toHaveBeenCalled();
  });

  it('reuses the existing key with no new plaintext when the user already has a key from another guild', async () => {
    vi.mocked(getGuildStatusForKey)
      .mockResolvedValueOnce(null) // no status for this guild yet
      .mockResolvedValueOnce({ discord_id: '1', guild_id: GUILD_ID, status: 'pending' } as any);
    vi.mocked(hasApiKey).mockResolvedValue(true);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBeNull();
    expect(requestGuildAccessForExistingKey).toHaveBeenCalledWith(SESSION_USER.discordId, SESSION_USER.accessLevel, GUILD_ID);
    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
  });

  it('is idempotent — a duplicate request while approved neither creates nor rotates a key', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ discord_id: '1', guild_id: GUILD_ID, status: 'approved' } as any);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBeNull();
    expect((res.body as any).locals.keyRow).toMatchObject({ status: 'approved' });
    expect(rotateApiKey).not.toHaveBeenCalled();
    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
  });

  it('is idempotent — a duplicate request while pending neither creates nor rotates a key', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ discord_id: '1', guild_id: GUILD_ID, status: 'pending' } as any);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBeNull();
    expect((res.body as any).locals.keyRow).toMatchObject({ status: 'pending' });
    expect(rotateApiKey).not.toHaveBeenCalled();
    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
  });

  it('re-requests guild access after a revoke and rotates the key, so a revoked (e.g. leaked) key never comes back', async () => {
    vi.mocked(getGuildStatusForKey)
      .mockResolvedValueOnce({ discord_id: '1', guild_id: GUILD_ID, status: 'revoked' } as any)
      .mockResolvedValueOnce({ discord_id: '1', guild_id: GUILD_ID, status: 'pending' } as any);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBe('b'.repeat(64));
    expect((res.body as any).locals.keyVersion).toBe('version-of-bbbb');
    expect((res.body as any).locals.keyRow).toMatchObject({ status: 'pending' });
    expect(requestGuildAccessForExistingKey).toHaveBeenCalledWith(SESSION_USER.discordId, SESSION_USER.accessLevel, GUILD_ID);
    expect(rotateApiKey).toHaveBeenCalledWith(SESSION_USER.discordId);
    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
    // Rotated before access is re-requested, so a failed re-request never revives the old key.
    expect(vi.mocked(rotateApiKey).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(requestGuildAccessForExistingKey).mock.invocationCallOrder[0]!);
  });

  it('re-shows the rotated key when a re-request after a revoke is submitted twice in quick succession', async () => {
    vi.mocked(getGuildStatusForKey)
      .mockResolvedValueOnce({ discord_id: '1', guild_id: GUILD_ID, status: 'revoked' } as any)
      .mockResolvedValue({ discord_id: '1', guild_id: GUILD_ID, status: 'pending' } as any);
    const app = buildApp();

    const first = await supertest(app).post('/streamdeck-key/request');
    const second = await supertest(app).post('/streamdeck-key/request');

    expect((first.body as any).locals.newKey).toBe('b'.repeat(64));
    expect((second.body as any).locals.newKey).toBe('b'.repeat(64));
    // The re-shown key carries the marker it was issued with, so its rotate form still matches it.
    expect((first.body as any).locals.keyVersion).toBe('version-of-bbbb');
    expect((second.body as any).locals.keyVersion).toBe('version-of-bbbb');
    expect(rotateApiKey).toHaveBeenCalledOnce();
  });

  it('redirects to ?error=request_denied when this guild was previously denied', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ discord_id: '1', guild_id: GUILD_ID, status: 'denied' } as any);

    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect(res.headers.location).toBe('/streamdeck-key?error=request_denied');
    expect(rotateApiKey).not.toHaveBeenCalled();
    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
  });

  it('sends the key status page with Cache-Control: no-store, since it can carry a plaintext key', async () => {
    const res = await supertest(buildApp()).post('/streamdeck-key/request');

    expect((res.body as any).locals.newKey).toBe('a'.repeat(64));
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('redirects to ?error=request_failed on error', async () => {
    vi.mocked(createApiKeyAndRequestGuildAccess).mockRejectedValueOnce(new Error('DB error'));
    const res = await supertest(buildApp()).post('/streamdeck-key/request');
    expect(res.headers.location).toBe('/streamdeck-key?error=request_failed');
  });

  it('serializes two concurrent requests from the same brand-new user, avoiding a duplicate-key race', async () => {
    const callOrder: string[] = [];
    let resolveFirstHasApiKey!: () => void;
    const firstHasApiKeyGate = new Promise<void>((resolve) => { resolveFirstHasApiKey = resolve; });
    let hasApiKeyCalls = 0;
    // Models the DB state createApiKeyAndRequestGuildAccess would actually
    // persist — without this, both requests would see "no existing key" and
    // the test would just be asserting the duplicate-insert race it claims to prevent.
    let persistedGuildStatus: { status: string } | null = null;

    vi.mocked(getGuildStatusForKey).mockImplementation(async () => persistedGuildStatus as any);
    vi.mocked(hasApiKey).mockImplementation(async () => {
      hasApiKeyCalls += 1;
      callOrder.push('hasApiKey-start');
      if (hasApiKeyCalls === 1) {
        await firstHasApiKeyGate;
      }
      callOrder.push('hasApiKey-end');
      return persistedGuildStatus !== null;
    });
    vi.mocked(createApiKeyAndRequestGuildAccess).mockImplementation(async () => {
      callOrder.push('create');
      persistedGuildStatus = { status: 'pending' };
      return { plain: 'a'.repeat(64), version: 'version-of-aaaa', status: 'pending' };
    });
    const app = buildApp();
    // supertest/superagent requests are thenable but lazy — chaining .then()
    // immediately (rather than just holding the unawaited value) is what
    // actually dispatches the request.
    const firstReq = supertest(app).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(callOrder).toContain('hasApiKey-start'));
    const secondReq = supertest(app).post('/streamdeck-key/request').then((r) => r);

    // Once the second request has been queued, every mocked DB call it could
    // make settles within a turn of the event loop, so after one it would
    // (incorrectly) have started its own hasApiKey check. It should instead be
    // stuck behind the mutation queue holding the first request's operation.
    await waitFor(() => expect(runStreamdeckKeyChange).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(callOrder).toEqual(['hasApiKey-start']);

    resolveFirstHasApiKey();
    await firstReq;
    await secondReq;

    // The second request only starts once the first has fully committed its
    // guild-status row, so it sees existingGuildStatus already set (pending)
    // and takes the idempotent no-op branch — it never even reaches the
    // hasApiKey check, let alone races into a second identity insert.
    expect(callOrder).toEqual(['hasApiKey-start', 'hasApiKey-end', 'create']);
    expect(createApiKeyAndRequestGuildAccess).toHaveBeenCalledTimes(1);
    expect(rotateApiKey).not.toHaveBeenCalled();
  });
});

// ─── POST /streamdeck-key/rotate ─────────────────────────────────────────────

describe('POST /streamdeck-key/rotate', () => {
  it('rotates the key when the user already has one, regardless of this guild\'s status', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ discord_id: '1', guild_id: GUILD_ID, status: 'approved' } as any);

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate');

    expect(res.status).toBe(200);
    expect((res.body as any).locals.newKey).toBeTruthy();
    expect((res.body as any).locals.keyRow).toMatchObject({ status: 'approved' });
    expect(rotateApiKey).toHaveBeenCalledWith(SESSION_USER.discordId);
  });

  it('embeds the new key\'s marker so the next rotate form is tied to the key just shown', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate').type('form').send({ key_version: 'current-version' });

    expect((res.body as any).locals.keyVersion).toBe('version-of-bbbb');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('does not rotate again when a form for an already-replaced key is resubmitted after the dedupe window', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(getApiKeyVersion).mockResolvedValue('newer-version');

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate').type('form').send({ key_version: 'stale-version' });

    expect(res.headers.location).toBe('/streamdeck-key?error=already_rotated');
    expect(rotateApiKey).not.toHaveBeenCalled();
  });

  it('rotates when the form carries the current key\'s marker', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate').type('form').send({ key_version: 'current-version' });

    expect(res.status).toBe(200);
    expect(rotateApiKey).toHaveBeenCalledOnce();
  });

  it('redirects to ?error=rotate_failed when the user has no existing key', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(false);

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate');

    expect(res.headers.location).toBe('/streamdeck-key?error=rotate_failed');
    expect(rotateApiKey).not.toHaveBeenCalled();
  });

  it('redirects to ?error=rotate_failed on a DB error', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(rotateApiKey).mockRejectedValueOnce(new Error('DB error'));

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate');

    expect(res.headers.location).toBe('/streamdeck-key?error=rotate_failed');
  });

  it('reads the guild status before rotating the key, not concurrently', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    const callOrder: string[] = [];

    vi.mocked(getGuildStatusForKey).mockImplementation(async () => {
      callOrder.push('status');
      return { discord_id: '1', guild_id: GUILD_ID, status: 'approved' } as any;
    });
    vi.mocked(rotateApiKey).mockImplementation(async () => {
      callOrder.push('rotate');
      return { plain: 'b'.repeat(64), version: 'version-of-bbbb' };
    });

    await supertest(buildApp()).post('/streamdeck-key/rotate');

    // Read again afterwards, to show a revoke written during the rotation.
    expect(callOrder).toEqual(['status', 'rotate', 'status']);
  });

  it('never rotates the key if reading the guild status fails first, so no plaintext is generated and lost', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(getGuildStatusForKey).mockRejectedValueOnce(new Error('DB down'));

    const res = await supertest(buildApp()).post('/streamdeck-key/rotate');

    expect(res.headers.location).toBe('/streamdeck-key?error=rotate_failed');
    expect(rotateApiKey).not.toHaveBeenCalled();
  });

  it('a rapid duplicate rotate within the dedupe window reuses the first rotation instead of rotating again', async () => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(rotateApiKey).mockResolvedValue({ plain: 'first-plain-key', version: 'version-of-firs' } as any);

    const app = buildApp();
    const first = await supertest(app).post('/streamdeck-key/rotate');
    expect((first.body as any).locals.newKey).toBe('first-plain-key');

    // If the dedupe guard failed to kick in, this second call would return
    // whatever rotateApiKey resolves to now — which is unchanged, so a
    // regression here wouldn't be masked by a queued "once" value.
    const second = await supertest(app).post('/streamdeck-key/rotate');

    expect((second.body as any).locals.newKey).toBe('first-plain-key');
    expect(rotateApiKey).toHaveBeenCalledOnce();
  });

  it('reuses the same rotated key across a guild switch within the dedupe window, but always reports the current guild\'s fresh status', async () => {
    const OTHER_GUILD_ID = '900000000000000002';
    const sessionInGuildA = SESSION_USER;
    const sessionInGuildB = { ...SESSION_USER, currentGuildId: OTHER_GUILD_ID };

    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(rotateApiKey).mockResolvedValue({ plain: 'shared-plain-key', version: 'version-of-shar' } as any);
    vi.mocked(getGuildStatusForKey).mockImplementation(async (_discordId, guildId) => ({
      discord_id: SESSION_USER.discordId,
      guild_id: guildId,
      status: guildId === GUILD_ID ? 'approved' : 'pending',
    } as any));

    const appA = buildApp(sessionInGuildA);
    const firstInA = await supertest(appA).post('/streamdeck-key/rotate');
    expect((firstInA.body as any).locals.newKey).toBe('shared-plain-key');
    expect((firstInA.body as any).locals.keyRow).toMatchObject({ guild_id: GUILD_ID, status: 'approved' });

    // Same discordId, different guild, within the dedupe window — the
    // global key secret is reused (not rotated again, which would silently
    // invalidate the one just shown for guild A), but the guild's approval
    // status is still read fresh and correctly reflects guild B, not a
    // stale cached value from guild A.
    const appB = buildApp(sessionInGuildB);
    const firstInB = await supertest(appB).post('/streamdeck-key/rotate');
    expect((firstInB.body as any).locals.newKey).toBe('shared-plain-key');
    expect((firstInB.body as any).locals.keyVersion).toBe('version-of-shar');
    expect((firstInB.body as any).locals.keyRow).toMatchObject({ guild_id: OTHER_GUILD_ID, status: 'pending' });
    expect(rotateApiKey).toHaveBeenCalledOnce();
  });

  it('rotates again once the dedupe window has passed', async () => {
    // Uses a Date.now() spy (not fake timers) so supertest's real HTTP round
    // trip isn't disrupted — the dedupe check reads Date.now() lazily, so
    // there's no setTimeout/interval involved to fake.
    const dateNowSpy = vi.spyOn(Date, 'now');
    try {
      vi.mocked(hasApiKey).mockResolvedValue(true);
      vi.mocked(rotateApiKey).mockResolvedValueOnce({ plain: 'first-plain-key', version: 'version-of-firs' } as any);
      dateNowSpy.mockReturnValue(1_000_000);

      const app = buildApp();
      const first = await supertest(app).post('/streamdeck-key/rotate');
      expect((first.body as any).locals.newKey).toBe('first-plain-key');

      vi.mocked(rotateApiKey).mockResolvedValueOnce({ plain: 'second-plain-key', version: 'version-of-seco' } as any);
      dateNowSpy.mockReturnValue(1_000_000 + 10_000 + 1);

      const second = await supertest(app).post('/streamdeck-key/rotate');

      expect((second.body as any).locals.newKey).toBe('second-plain-key');
      expect(rotateApiKey).toHaveBeenCalledTimes(2);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('actively evicts the cached plaintext once the dedupe window elapses, not just on next access', async () => {
    // Captures the scheduled eviction callback instead of letting a real
    // timer fire, then invokes it directly — proving eviction happens via
    // that callback (not merely via the lazy age check on next read) by
    // triggering a second rotation while Date.now() is still unchanged
    // (i.e. still "within window" by age alone).
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      vi.mocked(hasApiKey).mockResolvedValue(true);
      vi.mocked(rotateApiKey).mockResolvedValueOnce({ plain: 'first-plain-key', version: 'version-of-firs' } as any);

      const app = buildApp();
      await supertest(app).post('/streamdeck-key/rotate');

      // The eviction timer is the only one armed for the 10s dedupe window.
      const [callback] = setTimeoutSpy.mock.calls.find(([, delay]) => delay === 10_000)!;
      (callback as () => void)();

      vi.mocked(rotateApiKey).mockResolvedValueOnce({ plain: 'second-plain-key', version: 'version-of-seco' } as any);
      const second = await supertest(app).post('/streamdeck-key/rotate');

      expect((second.body as any).locals.newKey).toBe('second-plain-key');
      expect(rotateApiKey).toHaveBeenCalledTimes(2);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

// ─── POST /streamdeck-key/revoke ──────────────────────────────────────────────

describe('POST /streamdeck-key/revoke', () => {
  it('redirects to /streamdeck-key on success, scoped to the current guild', async () => {
    const res = await supertest(buildApp()).post('/streamdeck-key/revoke');
    expect(res.headers.location).toBe('/streamdeck-key');
    expect(revokeApiKey).toHaveBeenCalledWith(SESSION_USER.discordId, GUILD_ID);
  });

  it('redirects to ?error=revoke_failed on error', async () => {
    vi.mocked(revokeApiKey).mockRejectedValue(new Error('DB error'));
    const res = await supertest(buildApp()).post('/streamdeck-key/revoke');
    expect(res.headers.location).toBe('/streamdeck-key?error=revoke_failed');
  });
});

// ─── GET /admin/streamdeck-keys ───────────────────────────────────────────────

describe('GET /admin/streamdeck-keys', () => {
  it('renders streamdeck-keys-admin with pending and all lists', async () => {
    vi.mocked(getPendingRequests).mockResolvedValue([{ discord_id: '1', status: 'pending' }] as any);
    vi.mocked(getAllApiKeys).mockResolvedValue([{ discord_id: '1', status: 'approved' }] as any);
    const res = await supertest(buildApp()).get('/admin/streamdeck-keys');
    expect(res.status).toBe(200);
    const body = res.body as any;
    expect(body.view).toBe('streamdeck-keys-admin');
    expect(body.locals.pending).toHaveLength(1);
    expect(body.locals.all).toHaveLength(1);
  });

  it('returns 500 on DB error', async () => {
    vi.mocked(getPendingRequests).mockRejectedValueOnce(new Error('DB down'));
    const app = express();
    app.use((req: any, _res: any, next: any) => { req.session = { user: SESSION_USER }; next(); });
    app.use((req: any, res: any, next: any) => {
      (req as any).csrfToken = () => 'tok';
      res.render = (view: string, locals: unknown) => res.status((res as any).statusCode).json({ view, locals });
      next();
    });
    app.use(router);
    const res = await supertest(app).get('/admin/streamdeck-keys');
    expect(res.status).toBe(500);
  });
});

// ─── POST /admin/streamdeck-keys/approve ─────────────────────────────────────

describe('POST /admin/streamdeck-keys/approve', () => {
  it('approves key and redirects to /admin/streamdeck-keys', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/approve').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys');
    expect(approveApiKey).toHaveBeenCalledWith(VALID_DISCORD_ID, SESSION_USER.discordId, GUILD_ID);
  });

  it('redirects to ?error=invalid_discord_id for invalid ID', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/approve').send(`discord_id=bad&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=invalid_discord_id');
  });

  it('redirects to ?error=approve_failed on DB error', async () => {
    vi.mocked(approveApiKey).mockRejectedValueOnce(new Error('DB error'));
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/approve').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=approve_failed');
  });
});

// ─── POST /admin/streamdeck-keys/deny ────────────────────────────────────────

describe('POST /admin/streamdeck-keys/deny', () => {
  it('denies key and redirects', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/deny').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys');
    expect(denyApiKey).toHaveBeenCalledWith(VALID_DISCORD_ID, GUILD_ID);
  });

  it('redirects to ?error=invalid_discord_id for invalid ID', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/deny').send(`discord_id=bad&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=invalid_discord_id');
  });

  it('redirects to ?error=deny_failed on DB error', async () => {
    vi.mocked(denyApiKey).mockRejectedValueOnce(new Error('DB error'));
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/deny').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=deny_failed');
  });
});

// ─── POST /admin/streamdeck-keys/revoke ──────────────────────────────────────

describe('POST /admin/streamdeck-keys/revoke', () => {
  beforeEach(() => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ status: 'approved' } as any);
  });

  it('queues nothing for a user with no key status in this server', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue(null);

    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/revoke').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);

    expect(res.headers.location).toBe('/admin/streamdeck-keys');
    expect(runStreamdeckKeyRevoke).not.toHaveBeenCalled();
    expect(revokeApiKeyAsAdmin).not.toHaveBeenCalled();
  });

  it('revokes key and redirects', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/revoke').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys');
    expect(revokeApiKeyAsAdmin).toHaveBeenCalledWith(SESSION_USER.discordId, VALID_DISCORD_ID, GUILD_ID);
  });

  it('redirects to ?error=invalid_discord_id for invalid ID', async () => {
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/revoke').send(`discord_id=bad&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=invalid_discord_id');
  });

  it('redirects to ?error=revoke_failed on DB error', async () => {
    vi.mocked(revokeApiKeyAsAdmin).mockRejectedValue(new Error('DB error'));
    const res = await supertest(buildApp()).post('/admin/streamdeck-keys/revoke').send(`discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=revoke_failed');
  });
});

// ─── Stale-tab guard (issue #1051) ───────────────────────────────────────────

describe('admin key forms rendered for a guild the session has since left', () => {
  const OTHER_GUILD = '900000000000000002';

  it.each(['approve', 'deny', 'revoke'])('POST /admin/streamdeck-keys/%s with another guild\'s guild_id redirects ?error=guild_changed and changes nothing', async (action) => {
    const res = await supertest(buildApp()).post(`/admin/streamdeck-keys/${action}`).send(`discord_id=${VALID_DISCORD_ID}&guild_id=${OTHER_GUILD}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=guild_changed');
    expect(approveApiKey).not.toHaveBeenCalled();
    expect(denyApiKey).not.toHaveBeenCalled();
    expect(revokeApiKeyAsAdmin).not.toHaveBeenCalled();
  });

  it.each(['approve', 'deny', 'revoke'])('POST /admin/streamdeck-keys/%s without a guild_id redirects ?error=guild_changed', async (action) => {
    const res = await supertest(buildApp()).post(`/admin/streamdeck-keys/${action}`).send(`discord_id=${VALID_DISCORD_ID}`);
    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=guild_changed');
    expect(approveApiKey).not.toHaveBeenCalled();
    expect(denyApiKey).not.toHaveBeenCalled();
    expect(revokeApiKeyAsAdmin).not.toHaveBeenCalled();
  });
});

// ─── Ordering of revokes against key changes ─────────────────────────────────

/**
 * Makes the next call of a mock wait until the returned function is called.
 * @param mock - The mocked DB write to hold.
 * @param value - What the held call resolves with.
 * @returns Lets the held call finish.
 */
function holdNextCall(mock: unknown, value?: unknown): () => void {
  let release = (): void => {};
  (mock as ReturnType<typeof vi.fn>).mockImplementationOnce(
    () => new Promise((resolve) => { release = () => resolve(value); }),
  );
  return () => release();
}

describe('Stream Deck key change ordering', () => {
  const selfRevoke = () => supertest(buildApp()).post('/streamdeck-key/revoke').then((r) => r);
  const adminRevoke = (discordId = SESSION_USER.discordId) =>
    supertest(buildApp()).post('/admin/streamdeck-keys/revoke').send(`discord_id=${discordId}&guild_id=${GUILD_ID}`).then((r) => r);
  const rotate = () => supertest(buildApp()).post('/streamdeck-key/rotate').then((r) => r);

  beforeEach(() => {
    vi.mocked(hasApiKey).mockResolvedValue(true);
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ status: 'approved' } as any);
  });

  it.each([
    ['self', selfRevoke, revokeApiKey],
    ['admin', () => adminRevoke(), revokeApiKeyAsAdmin],
  ])('a %s revoke is written while that user\'s rotation is still running', async (_name, revoke, write) => {
    const finishRotation = holdNextCall(rotateApiKey, { plain: 'b'.repeat(64), version: 'version-of-bbbb' });
    const rotation = rotate();
    await waitFor(() => expect(rotateApiKey).toHaveBeenCalled());

    // Answered before the rotation ends, so a restart now would not drop it.
    await revoke();
    expect(write).toHaveBeenCalledTimes(1);

    finishRotation();
    await rotation;
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['self', selfRevoke],
    ['admin', () => adminRevoke()],
  ])('a request made before a %s revoke neither rotates the key nor grants access', async (_name, revoke) => {
    let release = (): void => {};
    const held = runUserMutation(SESSION_USER.discordId, () => new Promise<void>((resolve) => { release = resolve; }));
    const request = supertest(buildApp()).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(runStreamdeckKeyChange).toHaveBeenCalled());
    await revoke();
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ status: 'revoked' } as any);

    release();
    await Promise.all([held, request]);

    expect(rotateApiKey).not.toHaveBeenCalled();
    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
  });

  it('a revoke landing while a re-request rotates the key leaves access revoked and shows the new key', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue({ status: 'revoked' } as any);
    const finishRotation = holdNextCall(rotateApiKey, { plain: 'b'.repeat(64), version: 'version-of-bbbb' });
    const request = supertest(buildApp()).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(rotateApiKey).toHaveBeenCalled());
    await selfRevoke();

    finishRotation();
    const res = await request;

    expect(requestGuildAccessForExistingKey).not.toHaveBeenCalled();
    expect((res.body as any).locals.newKey).toBe('b'.repeat(64));
  });

  it('a revoke landing before a first key is created leaves none created', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue(null);
    let finishLookup = (_exists: boolean): void => {};
    vi.mocked(hasApiKey).mockImplementationOnce(() => new Promise((resolve) => { finishLookup = resolve; }));
    const request = supertest(buildApp()).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(hasApiKey).toHaveBeenCalled());
    await selfRevoke();

    finishLookup(false);
    const res = await request;

    expect(createApiKeyAndRequestGuildAccess).not.toHaveBeenCalled();
    expect((res.body as any).locals.newKey).toBeNull();
  });

  it('a stalled revoke leaves the user\'s other mutations and rotations running', async () => {
    const finishRevoke = holdNextCall(revokeApiKey);
    const revocation = selfRevoke();
    await waitFor(() => expect(revokeApiKey).toHaveBeenCalled());

    await expect(runUserMutation(SESSION_USER.discordId, async () => 'removed')).resolves.toBe('removed');
    await expect(rotate()).resolves.toMatchObject({ status: 200 });

    finishRevoke();
    await revocation;
  });

  it('a refused admin revoke is reported as failed and does not block a request made before it', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue(null);
    let release = (): void => {};
    const held = runUserMutation(SESSION_USER.discordId, () => new Promise<void>((resolve) => { release = resolve; }));
    const request = supertest(buildApp()).post('/streamdeck-key/request').then((r) => r);
    await waitFor(() => expect(runStreamdeckKeyChange).toHaveBeenCalled());
    vi.mocked(getGuildStatusForKey).mockResolvedValueOnce({ status: 'approved' } as any);
    vi.mocked(revokeApiKeyAsAdmin).mockResolvedValue(false);

    const res = await adminRevoke();
    release();
    await Promise.all([held, request]);

    expect(res.headers.location).toBe('/admin/streamdeck-keys?error=revoke_failed');
    expect(requestGuildAccessForExistingKey).toHaveBeenCalled();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('DB down'))],
    ['stalls', () => new Promise<never>(() => {})],
  ])('still shows the new key when the status read after the rotation %s', async (_name, refresh) => {
    vi.mocked(getGuildStatusForKey).mockResolvedValueOnce({ status: 'approved' } as any).mockImplementationOnce(refresh as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const response = rotate();
      while (vi.mocked(getGuildStatusForKey).mock.calls.length < 2) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await response;

      expect((res.body as any).locals.newKey).toBe('b'.repeat(64));
      expect((res.body as any).locals.keyRow).toEqual({ status: 'approved' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a rotate after an admin revoke issues a new key once the dedupe window has passed', async () => {
    vi.mocked(rotateApiKey)
      .mockResolvedValueOnce({ plain: 'b'.repeat(64), version: 'version-of-bbbb' } as any)
      .mockResolvedValueOnce({ plain: 'c'.repeat(64), version: 'version-of-cccc' } as any);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await rotate();
    await adminRevoke();

    now.mockReturnValue(1_000_000 + 10_000);
    const res = await rotate();
    now.mockRestore();

    expect((res.body as any).locals.newKey).toBe('c'.repeat(64));
  });

  it.each([
    ['self', selfRevoke],
    ['admin', () => adminRevoke()],
  ])('a %s revoke keeps the rotation dedupe window, so a duplicate rotate gets the same key', async (_name, revoke) => {
    await rotate();
    await revoke();

    const res = await rotate();

    expect((res.body as any).locals.newKey).toBe('b'.repeat(64));
    expect(rotateApiKey).toHaveBeenCalledTimes(1);
  });

  it.each(['/streamdeck-key', '/admin/streamdeck-keys'])('GET %s passes ?error=outcome_unknown to the page', async (page) => {
    const res = await supertest(buildApp()).get(`${page}?error=outcome_unknown`);

    expect((res.body as any).locals.error).toBe('outcome_unknown');
  });

  it.each([
    ['/streamdeck-key/request', createApiKeyAndRequestGuildAccess, '', '/streamdeck-key'],
    ['/streamdeck-key/rotate', rotateApiKey, '', '/streamdeck-key'],
    ['/streamdeck-key/revoke', revokeApiKey, '', '/streamdeck-key'],
    ['/admin/streamdeck-keys/revoke', revokeApiKeyAsAdmin, `discord_id=${VALID_DISCORD_ID}&guild_id=${GUILD_ID}`, '/admin/streamdeck-keys'],
  ])('%s reports a change still running after 15s as unresolved, not failed', async (path, write, body, page) => {
    if (write === createApiKeyAndRequestGuildAccess) {
      vi.mocked(hasApiKey).mockResolvedValue(false);
      vi.mocked(getGuildStatusForKey).mockResolvedValue(null);
    }
    const finish = holdNextCall(write, { plain: 'd'.repeat(64), version: 'version-of-dddd' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const response = supertest(buildApp()).post(path).send(body).then((r) => r);
      while (vi.mocked(write as any).mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await response).headers.location).toBe(`${page}?error=outcome_unknown`);
    } finally {
      finish();
      vi.useRealTimers();
    }
  });
});
