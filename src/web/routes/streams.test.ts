import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

const { middlewareCallOrder } = vi.hoisted(() => ({ middlewareCallOrder: [] as string[] }));
vi.mock('../../db', () => ({
  getStreamGroupsForGuild: vi.fn(),
  getStreamersForGuild: vi.fn(),
  getEventSubConnectionStatusForGuild: vi.fn(),
  getGuildMemberUsers: vi.fn(),
  addStreamGroup: vi.fn(),
  updateStreamGroup: vi.fn(),
  removeStreamGroupAndStreamers: vi.fn(),
  addStreamer: vi.fn(),
  removeStreamer: vi.fn(),
  findUser: vi.fn(),
  getMemberAccessLevel: vi.fn(),
  getClipConfigForGuild: vi.fn(),
  upsertClipConfig: vi.fn(),
  CLIP_ROLES: ['everyone', 'subscriber', 'moderator'],
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

vi.mock('../middleware', () => ({
  requireManager: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireManager'); next(); },
  requireManagerJson: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireManagerJson'); next(); },
}));

vi.mock('../../twitch/monitor/twitchMonitor', () => ({
  restartTwitchMonitor: vi.fn(),
  getLiveStates: vi.fn().mockReturnValue([]),
}));
vi.mock('../../twitch/eventsub/twitchEventSub', () => ({ reloadEventSubSubscriptions: vi.fn() }));

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../discord/discordClientStore', () => ({
  getDiscordClient: () => ({
    channels: { fetch: () => Promise.resolve({ guildId: '900000000000000001', type: 0 /* ChannelType.GuildText */ }) },
  }),
}));

import express from 'express';
vi.mock('../../twitch/rewardOfflinePauseRelease', () => ({
  withRewardsReleased: vi.fn((_ids: number[], change: () => Promise<unknown>) => change()),
}));

import supertest from 'supertest';
import router from './streams';
import {
  getStreamGroupsForGuild, getStreamersForGuild, getGuildMemberUsers, getEventSubConnectionStatusForGuild,
  addStreamGroup, addStreamer, findUser, getMemberAccessLevel, getClipConfigForGuild,
} from '../../db';
import { getLiveStates } from '../../twitch/monitor/twitchMonitor';
import { AccessLevel, AccessLevelValue } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';

const GUILD_ID = '900000000000000001';
type SessionUser = { discordId: string; discordName: string; discordAvatar: string | null; accessLevel: AccessLevelValue; currentGuildId: string };
const MANAGER: SessionUser = { discordId: '200000000000000001', discordName: 'ManagerUser', discordAvatar: null, accessLevel: AccessLevel.MANAGER, currentGuildId: GUILD_ID };

/** Builds a supertest-ready app: the streams router with a stubbed session and a render mock that flattens locals into the JSON body. */
function buildApp(sessionUser: SessionUser = MANAGER) {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser, mockRender: 'spread' });
}

beforeEach(() => {
  vi.clearAllMocks();
  middlewareCallOrder.length = 0;
  vi.mocked(getStreamGroupsForGuild).mockResolvedValue([]);
  vi.mocked(getStreamersForGuild).mockResolvedValue([]);
  vi.mocked(getGuildMemberUsers).mockResolvedValue([]);
  vi.mocked(getEventSubConnectionStatusForGuild).mockResolvedValue(new Map());
  vi.mocked(getClipConfigForGuild).mockResolvedValue({ enabled: true, min_role: 'everyone', discord_channel_id: null });
  vi.mocked(getLiveStates).mockReturnValue([]);
  vi.mocked(addStreamGroup).mockResolvedValue(true);
  vi.mocked(addStreamer).mockResolvedValue(undefined);
  vi.mocked(findUser).mockResolvedValue(null);
  vi.mocked(getMemberAccessLevel).mockResolvedValue(AccessLevel.USER);
});

describe('GET /streams — query param filtering', () => {
  it('passes a known error to the template', async () => {
    const res = await supertest(buildApp()).get('/streams?error=missing_fields');
    expect(res.status).toBe(200);
    expect(res.body.error).toBe('missing_fields');
  });

  it('filters an unknown error to null', async () => {
    const res = await supertest(buildApp()).get('/streams?error=arbitrary_injection');
    expect(res.status).toBe(200);
    expect(res.body.error).toBeNull();
  });

  it('filters an unknown success param to null', async () => {
    const res = await supertest(buildApp()).get('/streams?success=arbitrary_injection');
    expect(res.status).toBe(200);
    expect(res.body.success).toBeNull();
  });

  it('passes the clip settings saved success code to the template', async () => {
    const res = await supertest(buildApp()).get('/streams?success=clip_settings_saved');
    expect(res.body.success).toBe('clip_settings_saved');
    expect(res.body.successMessages.clip_settings_saved).toContain('!clip');
  });

  it('passes the session guild\'s clip settings and the role choices to the template', async () => {
    vi.mocked(getClipConfigForGuild).mockResolvedValue({ enabled: false, min_role: 'moderator', discord_channel_id: '123' });
    const res = await supertest(buildApp()).get('/streams');
    expect(getClipConfigForGuild).toHaveBeenCalledWith(GUILD_ID);
    expect(res.body.clipConfig).toEqual({ enabled: false, min_role: 'moderator', discord_channel_id: '123' });
    expect(res.body.clipRoles).toEqual(['everyone', 'subscriber', 'moderator']);
  });

  it('returns 500 when getStreamGroupsForGuild throws', async () => {
    vi.mocked(getStreamGroupsForGuild).mockRejectedValue(new Error('DB down'));
    const res = await supertest(buildApp()).get('/streams');
    expect(res.status).toBe(500);
  });
});

describe('GET /streams/live', () => {
  it('gates the route behind requireManagerJson, not requireManager, so a denial returns JSON', async () => {
    await supertest(buildApp()).get('/streams/live');
    expect(middlewareCallOrder).toEqual(['requireManagerJson']);
  });

  it('returns the current live states as JSON', async () => {
    vi.mocked(getLiveStates).mockReturnValue([{ login: 'streamera' } as any]);
    const res = await supertest(buildApp()).get('/streams/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ streams: [{ login: 'streamera' }] });
    expect(getLiveStates).toHaveBeenCalledWith(GUILD_ID);
  });
});

describe('GET /streams — eligible users and admin EventSub status', () => {
  it('includes users with a Twitch name who are not already streamers, excluding the rest', async () => {
    vi.mocked(getStreamersForGuild).mockResolvedValue([{ discord_id: '1', twitch_name: 'existing' }] as any);
    vi.mocked(getGuildMemberUsers).mockResolvedValue([
      { discord_id: '1', twitch_name: 'existing' }, // already a streamer
      { discord_id: '2', twitch_name: 'eligible' }, // eligible
      { discord_id: '3', twitch_name: null }, // no Twitch name
    ] as any);

    const res = await supertest(buildApp()).get('/streams');

    expect(res.status).toBe(200);
    expect(res.body.eligibleUsers).toEqual([{ discord_id: '2', twitch_name: 'eligible' }]);
  });

  it('sources eligible users from the current guild\'s members only', async () => {
    await supertest(buildApp()).get('/streams');
    expect(getGuildMemberUsers).toHaveBeenCalledWith(GUILD_ID);
  });

  it('passes the current guild\'s EventSub connected flags keyed by streamer row id to admins, and no tokens', async () => {
    vi.mocked(getEventSubConnectionStatusForGuild).mockResolvedValue(new Map([[42, true], [43, false]]));
    const admin: SessionUser = { discordId: '300000000000000001', discordName: 'AdminUser', discordAvatar: null, accessLevel: AccessLevel.ADMIN, currentGuildId: GUILD_ID };

    const res = await supertest(buildApp(admin)).get('/streams');

    expect(res.status).toBe(200);
    expect(getEventSubConnectionStatusForGuild).toHaveBeenCalledWith(GUILD_ID);
    expect(res.body.eventSubConnectedById).toEqual({ 42: true, 43: false });
    expect(res.body).not.toHaveProperty('eventSubById');
    expect(JSON.stringify(res.body)).not.toMatch(/eventsub_(access|refresh)_token/);
  });

  it('does not query EventSub streamers for a non-admin manager', async () => {
    const res = await supertest(buildApp()).get('/streams');

    expect(res.status).toBe(200);
    expect(getEventSubConnectionStatusForGuild).not.toHaveBeenCalled();
    expect(res.body.eventSubConnectedById).toEqual({});
  });
});

describe('getFriendlyError — unknown error code fallback', () => {
  it('falls back to a generic message including the error code for unrecognised keys', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((req: any, res: any, next: any) => {
      req.session = { user: MANAGER };
      res.render = (view: string, locals: any) => res.json({ view, friendlyError: locals.getFriendlyError('totally_made_up') });
      next();
    });
    app.use(router);

    const res = await supertest(app).get('/streams');

    expect(res.status).toBe(200);
    expect(res.body.friendlyError).toBe('An error occurred (totally_made_up).');
  });
});

describe('streams router composition', () => {
  it('mounts the groups sub-router', async () => {
    const res = await supertest(buildApp())
      .post('/streams/groups/add')
      .send('name=n&discord_channel=800000000000000001&live_message=live&new_game_message=game');
    expect(res.status).toBe(302);
    expect(addStreamGroup).toHaveBeenCalled();
  });

  it('mounts the streamers sub-router', async () => {
    vi.mocked(findUser).mockResolvedValue({ twitch_name: 'streamer', discord_id: '100000000000000001' } as any);
    const res = await supertest(buildApp())
      .post('/streams/streamers/add')
      .send('discord_id=100000000000000001&group_id=1');
    expect(res.status).toBe(302);
    expect(addStreamer).toHaveBeenCalled();
  });
});
