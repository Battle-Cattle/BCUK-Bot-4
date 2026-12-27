import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../db', () => ({
  GrantChangedError: class extends Error {},
  requestServerAccess: vi.fn(),
  getGuildStatusForKey: vi.fn(),
  revokeApiKey: vi.fn(),
  revokeApiKeyAsAdmin: vi.fn(),
  approveApiKey: vi.fn(),
  denyApiKey: vi.fn(),
  getAllApiKeys: vi.fn(),
  getPendingRequests: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));
vi.mock('../guildAccess', () => ({ readCurrentAccessLevel: vi.fn() }));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-token';
    next();
  },
}));
vi.mock('../middleware', () => ({ requireAdmin: (_req: any, _res: any, next: any) => next() }));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import supertest from 'supertest';
import router from './apiAccess';
import {
  GrantChangedError, requestServerAccess, getGuildStatusForKey, revokeApiKey, revokeApiKeyAsAdmin, approveApiKey,
  denyApiKey, getAllApiKeys, getPendingRequests,
} from '../../db';
import { readCurrentAccessLevel } from '../guildAccess';
import { buildTestApp } from '../../test-utils/expressTestApp';

const GUILD_ID = '900000000000000001';
const USER = { discordId: '111222333444555666', discordName: 'Alice', accessLevel: 3, currentGuildId: GUILD_ID, isOwner: false, guilds: [] };
const TARGET = '123456789012345678';
const ADMIN_PAGE = '/admin/streamdeck-keys';

/** The router with a signed-in user and a render stub that echoes its locals. */
const buildApp = () => buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: USER, mockRender: 'nested' });

/** Posts a form carrying the current guild, unless the body overrides it. */
const post = (path: string, body: Record<string, string> = {}) =>
  supertest(buildApp()).post(path).type('form').send({ guild_id: GUILD_ID, ...body });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readCurrentAccessLevel).mockResolvedValue(0);
  vi.mocked(requestServerAccess).mockResolvedValue('pending');
  vi.mocked(revokeApiKey).mockResolvedValue(undefined);
  vi.mocked(revokeApiKeyAsAdmin).mockResolvedValue(true);
  vi.mocked(getGuildStatusForKey).mockResolvedValue({ status: 'approved' } as any);
  vi.mocked(getAllApiKeys).mockResolvedValue([]);
  vi.mocked(getPendingRequests).mockResolvedValue([]);
});

describe('POST /api-keys/access/request', () => {
  it('asks with the access level read now, not the session\'s', async () => {
    const res = await post('/api-keys/access/request');

    expect(res.headers.location).toBe('/api-keys');
    expect(requestServerAccess).toHaveBeenCalledWith(USER.discordId, 0, GUILD_ID);
  });

  it.each([
    ['request_denied', () => vi.mocked(requestServerAccess).mockResolvedValue('denied')],
    ['request_failed', () => vi.mocked(readCurrentAccessLevel).mockResolvedValue(null)],
    ['request_failed', () => vi.mocked(requestServerAccess).mockRejectedValue(new Error('DB down'))],
  ])('redirects with %s', async (code, arrange) => {
    arrange();

    const res = await post('/api-keys/access/request');

    expect(res.headers.location).toBe(`/api-keys?error=${code}`);
  });

  it('changes nothing when the page was drawn for another server', async () => {
    const res = await post('/api-keys/access/request', { guild_id: '900000000000000002' });

    expect(res.headers.location).toBe('/api-keys?error=guild_changed');
    expect(requestServerAccess).not.toHaveBeenCalled();
  });
});

describe('POST /api-keys/access/revoke', () => {
  it('gives up access to the current server', async () => {
    const res = await post('/api-keys/access/revoke');

    expect(res.headers.location).toBe('/api-keys');
    expect(revokeApiKey).toHaveBeenCalledWith(USER.discordId, GUILD_ID);
  });

  it('redirects a failure', async () => {
    vi.mocked(revokeApiKey).mockRejectedValue(new Error('DB down'));

    const res = await post('/api-keys/access/revoke');

    expect(res.headers.location).toBe('/api-keys?error=revoke_failed');
  });
});

describe('the admin page', () => {
  it('lists pending and all requests for the current server', async () => {
    const res = await supertest(buildApp()).get(`${ADMIN_PAGE}?error=grant_changed`);

    expect(res.body).toMatchObject({ view: 'streamdeck-keys-admin', locals: { pending: [], all: [], error: 'grant_changed' } });
    expect(getAllApiKeys).toHaveBeenCalledWith(GUILD_ID);
  });

  it('answers 500 when the lists can\'t be read', async () => {
    vi.mocked(getPendingRequests).mockRejectedValue(new Error('DB down'));
    const app = buildTestApp({ router, sessionUser: USER, mockRender: (view, _locals, res) => { res.json({ view }); } });

    expect((await supertest(app).get(ADMIN_PAGE)).status).toBe(500);
  });

  it.each([
    ['approve', approveApiKey, [TARGET, USER.discordId, GUILD_ID]],
    ['deny', denyApiKey, [TARGET, GUILD_ID]],
  ] as const)('can %s a request, and reports a failure', async (action, write, args) => {
    expect((await post(`${ADMIN_PAGE}/${action}`, { discord_id: TARGET })).headers.location).toBe(ADMIN_PAGE);
    expect(write).toHaveBeenCalledWith(...args);

    vi.mocked(write).mockRejectedValue(new Error('DB down'));
    expect((await post(`${ADMIN_PAGE}/${action}`, { discord_id: TARGET })).headers.location)
      .toBe(`${ADMIN_PAGE}?error=${action}_failed`);
  });

  it.each(['approve', 'deny', 'revoke'])('refuses a bad Discord ID on %s', async (action) => {
    const res = await post(`${ADMIN_PAGE}/${action}`, { discord_id: 'bad' });

    expect(res.headers.location).toBe(`${ADMIN_PAGE}?error=invalid_discord_id`);
  });
});

describe('POST /admin/streamdeck-keys/revoke', () => {
  const form = { discord_id: TARGET, requested_at: '2026-01-01 10:00:00' };

  it('revokes the grant the form was drawn for', async () => {
    const res = await post(`${ADMIN_PAGE}/revoke`, form);

    expect(res.headers.location).toBe(ADMIN_PAGE);
    expect(revokeApiKeyAsAdmin).toHaveBeenCalledWith(USER.discordId, TARGET, GUILD_ID, form.requested_at);
  });

  it('does nothing for a person with no row in this server', async () => {
    vi.mocked(getGuildStatusForKey).mockResolvedValue(null);

    await post(`${ADMIN_PAGE}/revoke`, form);

    expect(revokeApiKeyAsAdmin).not.toHaveBeenCalled();
  });

  it.each([
    ['grant_changed', () => vi.mocked(revokeApiKeyAsAdmin).mockRejectedValue(new GrantChangedError())],
    ['revoke_failed', () => vi.mocked(revokeApiKeyAsAdmin).mockResolvedValue(false)],
  ])('redirects with %s', async (code, arrange) => {
    arrange();

    const res = await post(`${ADMIN_PAGE}/revoke`, form);

    expect(res.headers.location).toBe(`${ADMIN_PAGE}?error=${code}`);
  });
});
