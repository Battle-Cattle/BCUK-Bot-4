import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

const { middlewareCallOrder } = vi.hoisted(() => ({ middlewareCallOrder: [] as string[] }));
vi.mock('../../db', () => ({
  upsertClipConfig: vi.fn(),
  getClipConfigForGuild: vi.fn(),
  CLIP_ROLES: ['everyone', 'subscriber', 'moderator'],
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    middlewareCallOrder.push('csrfProtection');
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

vi.mock('../middleware', () => ({
  requireManager: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireManager'); next(); },
}));

vi.mock('./guildTextChannel', () => ({ checkGuildTextChannel: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import supertest from 'supertest';
import router from './streamClipSettings';
import { upsertClipConfig, getClipConfigForGuild } from '../../db';
import { AccessLevel } from '../../db';
import { checkGuildTextChannel } from './guildTextChannel';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

const GUILD_ID = '900000000000000001';
const MANAGER = makeSessionUser({ accessLevel: AccessLevel.MANAGER, currentGuildId: GUILD_ID });

/** Builds a supertest-ready app: the clip settings router with a stubbed manager session. */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: MANAGER, mockRender: 'spread' });
}

/** POSTs a form to the clip settings route. */
function post(form: Record<string, string>) {
  return supertest(buildApp()).post('/streams/clip-settings').type('form').send(form);
}

beforeEach(() => {
  vi.clearAllMocks();
  middlewareCallOrder.length = 0;
  vi.mocked(upsertClipConfig).mockResolvedValue(undefined);
  vi.mocked(getClipConfigForGuild).mockResolvedValue({ enabled: true, min_role: 'everyone', discord_channel_id: null });
  vi.mocked(checkGuildTextChannel).mockResolvedValue(null);
});

describe('POST /streams/clip-settings', () => {
  it('requires a manager and checks the CSRF token, in that order', async () => {
    await post({ min_role: 'everyone' });
    expect(middlewareCallOrder).toEqual(['requireManager', 'csrfProtection']);
  });

  it('saves the settings for the session\'s guild and redirects with a success code', async () => {
    const res = await post({ enabled: 'on', min_role: 'subscriber', discord_channel: ' 800000000000000001 ' });
    expect(checkGuildTextChannel).toHaveBeenCalledWith(GUILD_ID, '800000000000000001');
    expect(upsertClipConfig).toHaveBeenCalledWith(GUILD_ID, {
      enabled: true, min_role: 'subscriber', discord_channel_id: '800000000000000001',
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?success=clip_settings_saved');
  });

  it('does not ask Discord again about the channel that is already saved, so the command can still be switched off', async () => {
    vi.mocked(getClipConfigForGuild).mockResolvedValue({ enabled: true, min_role: 'everyone', discord_channel_id: '800000000000000001' });
    vi.mocked(checkGuildTextChannel).mockResolvedValue('discord_unavailable');
    const res = await post({ min_role: 'moderator', discord_channel: '800000000000000001' });
    expect(checkGuildTextChannel).not.toHaveBeenCalled();
    expect(upsertClipConfig).toHaveBeenCalledWith(GUILD_ID, { enabled: false, min_role: 'moderator', discord_channel_id: '800000000000000001' });
    expect(res.headers.location).toBe('/admin/streams?success=clip_settings_saved');
  });

  it('checks a channel that differs from the saved one', async () => {
    vi.mocked(getClipConfigForGuild).mockResolvedValue({ enabled: true, min_role: 'everyone', discord_channel_id: '800000000000000001' });
    await post({ min_role: 'everyone', discord_channel: '800000000000000002' });
    expect(checkGuildTextChannel).toHaveBeenCalledWith(GUILD_ID, '800000000000000002');
  });

  it('saves an unchecked box as off and a blank channel as none, without checking the channel', async () => {
    await post({ min_role: 'moderator', discord_channel: '   ' });
    expect(checkGuildTextChannel).not.toHaveBeenCalled();
    expect(upsertClipConfig).toHaveBeenCalledWith(GUILD_ID, { enabled: false, min_role: 'moderator', discord_channel_id: null });
  });

  it('saves a missing channel field as none', async () => {
    await post({ enabled: 'on', min_role: 'everyone' });
    expect(upsertClipConfig).toHaveBeenCalledWith(GUILD_ID, { enabled: true, min_role: 'everyone', discord_channel_id: null });
  });

  it('uses the session\'s guild, ignoring a guild_id in the form', async () => {
    await post({ min_role: 'everyone', guild_id: '111111111111111111' });
    expect(upsertClipConfig).toHaveBeenCalledWith(GUILD_ID, expect.any(Object));
  });

  it.each(['vip', '', 'EVERYONE'])('rejects the role %j and saves nothing', async (role) => {
    const res = await post({ min_role: role });
    expect(res.headers.location).toBe('/admin/streams?error=invalid_clip_role');
    expect(upsertClipConfig).not.toHaveBeenCalled();
  });

  it('rejects a missing role', async () => {
    const res = await post({});
    expect(res.headers.location).toBe('/admin/streams?error=invalid_clip_role');
  });

  it.each(['invalid_channel', 'discord_unavailable'] as const)('redirects with %s and saves nothing when the channel check says so', async (code) => {
    vi.mocked(checkGuildTextChannel).mockResolvedValue(code);
    const res = await post({ min_role: 'everyone', discord_channel: '800000000000000001' });
    expect(res.headers.location).toBe(`/admin/streams?error=${code}`);
    expect(upsertClipConfig).not.toHaveBeenCalled();
  });

  it('redirects with a failure code and logs when saving throws', async () => {
    vi.mocked(upsertClipConfig).mockRejectedValue(new Error('db down'));
    const res = await post({ min_role: 'everyone' });
    expect(res.headers.location).toBe('/admin/streams?error=update_clip_settings_failed');
  });

  it('redirects with a failure code when the channel lookup throws', async () => {
    vi.mocked(checkGuildTextChannel).mockRejectedValue(new Error('discord down'));
    const res = await post({ min_role: 'everyone', discord_channel: '800000000000000001' });
    expect(res.headers.location).toBe('/admin/streams?error=update_clip_settings_failed');
    expect(upsertClipConfig).not.toHaveBeenCalled();
  });
});
