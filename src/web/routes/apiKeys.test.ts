import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../db', () => ({
  API_KEY_LIMIT: 25,
  ApiKeyLimitError: class extends Error {},
  ApiKeyNotFoundError: class extends Error {},
  StaleKeyFormError: class extends Error {},
  createApiKey: vi.fn(),
  getGuildStatusForKey: vi.fn(),
  isApiKeyVersionCurrent: vi.fn(),
  listApiKeys: vi.fn(),
  reactivateApiKey: vi.fn(),
  regenerateApiKey: vi.fn(),
  revokeAllApiKeys: vi.fn(),
  revokeApiKeyById: vi.fn(),
  updateApiKey: vi.fn(),
}));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-token';
    next();
  },
}));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('./companionEvents', () => ({ disconnectCompanionKeys: vi.fn() }));

import supertest from 'supertest';
import router from './apiKeys';
import { __resetRecentSecretsForTests } from './apiKeySecrets';
import {
  ApiKeyLimitError, ApiKeyNotFoundError, StaleKeyFormError, createApiKey, getGuildStatusForKey, isApiKeyVersionCurrent,
  listApiKeys, reactivateApiKey, regenerateApiKey, revokeAllApiKeys, revokeApiKeyById, updateApiKey,
} from '../../db';
import { disconnectCompanionKeys } from './companionEvents';
import { runUserMutation } from '../../shared/userMutationQueue';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { TimeoutError } from '../../shared/withTimeout';

const USER = { discordId: '111', discordName: 'Alice', accessLevel: 0, currentGuildId: '900', isOwner: false, guilds: [] };
const MADE = { id: 9, secret: 'bcuk_secret', version: 'v1' };
const LIST = { keys: [], createMarker: 4 };

/** The router with a signed-in user and a render stub that echoes its locals. */
const buildApp = () => buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: USER, mockRender: 'nested' });

/** Posts a form to the router. */
const post = (path: string, body: Record<string, string | string[]> = {}) =>
  supertest(buildApp()).post(path).type('form').send(body);

const createForm = { name: ' Deck ', permissions: ['sfx.play', 'sfx.play'], inactivity_days: '30', create_marker: '4' };

beforeEach(() => {
  vi.resetAllMocks();
  __resetRecentSecretsForTests();
  vi.mocked(listApiKeys).mockResolvedValue(LIST);
  vi.mocked(getGuildStatusForKey).mockResolvedValue(null);
  vi.mocked(isApiKeyVersionCurrent).mockResolvedValue(true);
  vi.mocked(createApiKey).mockResolvedValue(MADE);
  vi.mocked(regenerateApiKey).mockResolvedValue(MADE);
  vi.mocked(updateApiKey).mockResolvedValue({ lostEvents: false });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api-keys', () => {
  it('renders the user\'s keys, never cached, with only a known error', async () => {
    const res = await supertest(buildApp()).get('/api-keys?error=key_limit');

    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.locals).toMatchObject({ keys: [], createMarker: 4, newSecret: null, error: 'key_limit', keyLimit: 25 });
    expect(listApiKeys).toHaveBeenCalledWith('111', '900');
    expect((await supertest(buildApp()).get('/api-keys?error=nope')).body.locals.error).toBeNull();
  });

  it('answers 500 when the keys can\'t be read', async () => {
    vi.mocked(listApiKeys).mockRejectedValue(new Error('DB down'));
    const app = buildTestApp({
      router, sessionUser: USER, mockRender: (view, _locals, res) => { res.json({ view }); },
    });

    const res = await supertest(app).get('/api-keys');

    expect(res.status).toBe(500);
  });

  it.each(['/streamdeck-key', '/companion-key'])('sends the old address %s to the page', async (path) => {
    const res = await supertest(buildApp()).get(path);

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/api-keys');
  });
});

describe('POST /api-keys/create', () => {
  it('shows the new secret once, uncached, with trimmed and deduplicated settings', async () => {
    const res = await post('/api-keys/create', createForm);

    expect(res.body.locals.newSecret).toBe('bcuk_secret');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(createApiKey).toHaveBeenCalledWith('111', { name: 'Deck', permissions: ['sfx.play'], inactivityDays: 30 }, 4);
  });

  it('shows the same secret for a double submit, without making another key', async () => {
    await post('/api-keys/create', createForm);
    const res = await post('/api-keys/create', createForm);

    expect(res.body.locals.newSecret).toBe('bcuk_secret');
    expect(createApiKey).toHaveBeenCalledOnce();
  });

  it('gives two submits that arrive together the same secret', async () => {
    const [first, second] = await Promise.all([post('/api-keys/create', createForm), post('/api-keys/create', createForm)]);

    expect([first.body.locals.newSecret, second.body.locals.newSecret]).toEqual(['bcuk_secret', 'bcuk_secret']);
    expect(createApiKey).toHaveBeenCalledOnce();
  });

  it('does not hand one tab\'s secret to a form asking for different settings', async () => {
    await post('/api-keys/create', createForm);
    vi.mocked(createApiKey).mockRejectedValue(new StaleKeyFormError());

    const res = await post('/api-keys/create', { ...createForm, name: 'Other' });

    expect(res.headers.location).toBe('/api-keys?error=already_created');
  });

  it('does not show a key again once it has been revoked', async () => {
    await post('/api-keys/create', createForm);
    vi.mocked(isApiKeyVersionCurrent).mockResolvedValue(false);
    vi.mocked(createApiKey).mockRejectedValue(new StaleKeyFormError());

    const res = await post('/api-keys/create', createForm);

    expect(res.headers.location).toBe('/api-keys?error=already_created');
  });

  it('forgets the secret after ten seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await post('/api-keys/create', createForm);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.mocked(createApiKey).mockRejectedValue(new StaleKeyFormError());

    const res = await post('/api-keys/create', createForm);

    expect(res.headers.location).toBe('/api-keys?error=already_created');
  });

  it('still shows the secret when the list can\'t be read afterwards', async () => {
    vi.mocked(listApiKeys).mockRejectedValue(new Error('DB down'));

    const res = await post('/api-keys/create', createForm);

    expect(res.body.locals).toMatchObject({ newSecret: 'bcuk_secret', keys: null, createMarker: null });
  });

  it.each([
    [{ name: ' ' }, 'invalid_name'],
    [{ name: 'x'.repeat(101) }, 'invalid_name'],
    [{ permissions: [] }, 'invalid_permissions'],
    [{ permissions: ['sfx.play', 'admin'] }, 'invalid_permissions'],
    [{ inactivity_days: '31' }, 'invalid_key'],
    [{ create_marker: '-1' }, 'invalid_key'],
  ])('refuses %o with %s', async (change, code) => {
    const res = await post('/api-keys/create', { ...createForm, ...change } as Record<string, string | string[]>);

    expect(res.headers.location).toBe(`/api-keys?error=${code}`);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it.each([
    [new ApiKeyLimitError(), 'key_limit'],
    [new TimeoutError('t'), 'outcome_unknown'],
    [new Error('DB down'), 'create_failed'],
  ])('redirects with the banner for %s', async (error, code) => {
    vi.mocked(createApiKey).mockRejectedValue(error);

    const res = await post('/api-keys/create', createForm);

    expect(res.headers.location).toBe(`/api-keys?error=${code}`);
  });
});

describe('POST /api-keys/:id/edit', () => {
  const form = { name: 'Deck', permissions: 'sfx.play', inactivity_days: '90' };

  it('saves the settings, leaving streams open while the key keeps companion events', async () => {
    const res = await post('/api-keys/9/edit', form);

    expect(res.headers.location).toBe('/api-keys');
    expect(updateApiKey).toHaveBeenCalledWith('111', 9, { name: 'Deck', permissions: ['sfx.play'], inactivityDays: 90 });
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
  });

  it('closes the key\'s streams when it loses companion events', async () => {
    vi.mocked(updateApiKey).mockResolvedValue({ lostEvents: true });

    await post('/api-keys/9/edit', form);

    expect(disconnectCompanionKeys).toHaveBeenCalledWith('111', [9]);
  });

  it.each([
    ['/api-keys/abc/edit', form, 'invalid_key'],
    ['/api-keys/9/edit', { ...form, name: '' }, 'invalid_name'],
  ])('refuses %s', async (path, body, code) => {
    const res = await post(path, body);

    expect(res.headers.location).toBe(`/api-keys?error=${code}`);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('reports a key that is not the user\'s', async () => {
    vi.mocked(updateApiKey).mockRejectedValue(new ApiKeyNotFoundError());

    const res = await post('/api-keys/9/edit', form);

    expect(res.headers.location).toBe('/api-keys?error=invalid_key');
  });
});

describe('POST /api-keys/:id/regenerate', () => {
  it('shows the new secret and closes the key\'s streams, once for a double submit', async () => {
    await post('/api-keys/9/regenerate', { key_version: 'v0' });
    const res = await post('/api-keys/9/regenerate', { key_version: 'v0' });

    expect(res.body.locals.newSecret).toBe('bcuk_secret');
    expect(regenerateApiKey).toHaveBeenCalledExactlyOnceWith('111', 9, 'v0');
    expect(disconnectCompanionKeys).toHaveBeenCalledExactlyOnceWith('111', [9]);
  });

  it('gives two submits that arrive together one new secret', async () => {
    const both = await Promise.all([
      post('/api-keys/9/regenerate', { key_version: 'v0' }), post('/api-keys/9/regenerate', { key_version: 'v0' }),
    ]);

    expect(both.map((res) => res.body.locals.newSecret)).toEqual(['bcuk_secret', 'bcuk_secret']);
    expect(regenerateApiKey).toHaveBeenCalledOnce();
  });

  it('refuses a stale form', async () => {
    vi.mocked(regenerateApiKey).mockRejectedValue(new StaleKeyFormError());

    const res = await post('/api-keys/9/regenerate', { key_version: 'v0' });

    expect(res.headers.location).toBe('/api-keys?error=already_regenerated');
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
  });

  it('refuses a form without a version', async () => {
    const res = await post('/api-keys/9/regenerate');

    expect(res.headers.location).toBe('/api-keys?error=invalid_key');
    expect(regenerateApiKey).not.toHaveBeenCalled();
  });
});

describe('revoking', () => {
  it.each([[true, 1], [false, 0]])('closes one key\'s streams only when %s was revoked', async (revoked, closes) => {
    vi.mocked(revokeApiKeyById).mockResolvedValue(revoked);

    const res = await post('/api-keys/9/revoke');

    expect(res.headers.location).toBe('/api-keys');
    expect(revokeApiKeyById).toHaveBeenCalledWith('111', 9);
    expect(disconnectCompanionKeys).toHaveBeenCalledTimes(closes);
  });

  it.each(['/api-keys/9/revoke', '/api-keys/revoke-all'])('does not queue %s behind the user\'s other changes', async (path) => {
    let release!: () => void;
    const busy = runUserMutation(USER.discordId, () => new Promise<void>((resolve) => { release = resolve; }));
    vi.mocked(revokeApiKeyById).mockResolvedValue(true);
    vi.mocked(revokeAllApiKeys).mockResolvedValue([9]);

    const res = await post(path);
    release();
    await busy;

    expect(res.headers.location).toBe('/api-keys');
    expect(disconnectCompanionKeys).toHaveBeenCalledWith('111', [9]);
  });

  it('revokes every key and closes their streams', async () => {
    vi.mocked(revokeAllApiKeys).mockResolvedValue([1, 2]);

    const res = await post('/api-keys/revoke-all');

    expect(res.headers.location).toBe('/api-keys');
    expect(disconnectCompanionKeys).toHaveBeenCalledWith('111', [1, 2]);
  });

  it.each([
    ['/api-keys/abc/revoke', 'invalid_key'],
    ['/api-keys/9/revoke', 'revoke_failed'],
    ['/api-keys/revoke-all', 'revoke_failed'],
  ])('redirects a failed %s', async (path, code) => {
    vi.mocked(revokeApiKeyById).mockRejectedValue(new Error('DB down'));
    vi.mocked(revokeAllApiKeys).mockRejectedValue(new Error('DB down'));

    const res = await post(path);

    expect(res.headers.location).toBe(`/api-keys?error=${code}`);
    expect(disconnectCompanionKeys).not.toHaveBeenCalled();
  });
});

describe('POST /api-keys/:id/reactivate', () => {
  it.each([
    [true, '/api-keys'],
    [false, '/api-keys?error=invalid_key'],
  ])('turns the user\'s key back on (found: %s)', async (found, location) => {
    vi.mocked(reactivateApiKey).mockResolvedValue(found);

    const res = await post('/api-keys/9/reactivate');

    expect(res.headers.location).toBe(location);
    expect(reactivateApiKey).toHaveBeenCalledWith('111', 9);
  });

  it('refuses a key id that is not a number', async () => {
    const res = await post('/api-keys/x/reactivate');

    expect(res.headers.location).toBe('/api-keys?error=invalid_key');
    expect(reactivateApiKey).not.toHaveBeenCalled();
  });

  it('redirects with an error when the write fails', async () => {
    vi.mocked(reactivateApiKey).mockRejectedValue(new Error('DB down'));

    const res = await post('/api-keys/9/reactivate');

    expect(res.headers.location).toBe('/api-keys?error=reactivate_failed');
  });
});
