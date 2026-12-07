import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '../../test-utils/waitFor';
import { mockLogger } from '../../test-utils/loggerMock';

/** Mocks the shared logger so route handlers don't write real log output during tests. */
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../guildScopedStatus', () => ({
  getGuildScopedStatus: vi.fn(),
}));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  getSfxTriggerCount: vi.fn(),
  getCustomCommandCount: vi.fn(),
  getCounterCount: vi.fn(),
  getRecentStreamerEvents: vi.fn(),
}));

vi.mock('../../twitch/eventsub/twitchEventSubCreate', () => ({
  hasAuthFailedSubs: vi.fn(),
}));

vi.mock('../../twitch/twitchScopeBackfill', () => ({
  missingScopeLabels: vi.fn().mockResolvedValue([]),
}));

vi.mock('../guildAccess', () => ({
  getLiveAccessForRequest: vi.fn(),
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

vi.mock('./dashboardEvents', () => ({
  RECENT_EVENTS_LIMIT: 20,
}));

import supertest from 'supertest';
import router from './dashboard';
import { getGuildScopedStatus } from '../guildScopedStatus';
import {
  getStreamerByDiscordId, getSfxTriggerCount, getCustomCommandCount, getCounterCount, getRecentStreamerEvents,
} from '../../db';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { missingScopeLabels } from '../../twitch/twitchScopeBackfill';
import { getLiveAccessForRequest } from '../guildAccess';
import { buildTestApp } from '../../test-utils/expressTestApp';

const STATUS = { discord: { ready: true }, voice: {}, twitch: {} };

/**
 * Builds a minimal Express app with the dashboard router mounted, a stubbed session, and res.render captured as JSON.
 * @param sessionUser - The session user to attach to each request, or undefined for an anonymous session.
 * @returns The configured Express app, ready to be driven with supertest.
 */
function buildApp(sessionUser: unknown = undefined) {
  return buildTestApp({ router, sessionUser, mockRender: 'spread' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getGuildScopedStatus).mockResolvedValue(STATUS as any);
  vi.mocked(getSfxTriggerCount).mockResolvedValue(3);
  vi.mocked(getCustomCommandCount).mockResolvedValue(5);
  vi.mocked(getCounterCount).mockResolvedValue(2);
  vi.mocked(getRecentStreamerEvents).mockResolvedValue([]);
  vi.mocked(getLiveAccessForRequest).mockResolvedValue({ dbUser: { twitch_name: null } } as any);
});

describe('GET /', () => {
  it('renders the dashboard with needsReconnect false when no session user', async () => {
    const res = await supertest(buildApp()).get('/');
    expect(res.status).toBe(200);
    expect(res.body.view).toBe('dashboard');
    expect(res.body.status).toEqual(STATUS);
    expect(res.body.needsReconnect).toBe(false);
    expect(res.body.hasStreamer).toBe(false);
    expect(res.body.recentEvents).toEqual([]);
    expect(getStreamerByDiscordId).not.toHaveBeenCalled();
    expect(getRecentStreamerEvents).not.toHaveBeenCalled();
    expect(getGuildScopedStatus).toHaveBeenCalledWith(null);
  });

  it.each([
    ['trims, strips a leading # and lowercases the login', ' #Streamer_One ', 'streamer_one'],
    ['passes a plain login through', 'streamer_two', 'streamer_two'],
    ['gives null for a login that is not a valid Twitch name', 'ab', null],
    ['gives null when the user has no twitch_name', null, null],
  ])('passes the user\'s own channel to the view: %s (#1114)', async (_case, twitchName, expected) => {
    vi.mocked(getLiveAccessForRequest).mockResolvedValue({ dbUser: { twitch_name: twitchName } } as any);

    const res = await supertest(buildApp({ discordId: '100', currentGuildId: 'guild-A' })).get('/');

    expect(res.body.ownChannel).toBe(expected);
    // The per-request lookup requireAuth already made, keyed by the session's Discord id.
    expect(getLiveAccessForRequest).toHaveBeenCalledWith(expect.anything(), '100');
  });

  it('gives a null own channel when the live user row no longer exists, and when signed out, without a lookup (#1114)', async () => {
    vi.mocked(getLiveAccessForRequest).mockResolvedValue(null);
    expect((await supertest(buildApp({ discordId: '100' })).get('/')).body.ownChannel).toBeNull();

    vi.mocked(getLiveAccessForRequest).mockClear();
    expect((await supertest(buildApp()).get('/')).body.ownChannel).toBeNull();
    expect(getLiveAccessForRequest).not.toHaveBeenCalled();
  });

  it('leaves the status payload exactly as the status store returned it, adding only the own channel (#1114)', async () => {
    vi.mocked(getLiveAccessForRequest).mockResolvedValue({ dbUser: { twitch_name: 'streamer_one' } } as any);

    const res = await supertest(buildApp({ discordId: '100', currentGuildId: 'guild-A' })).get('/');

    expect(res.body.status).toEqual(STATUS);
    expect(JSON.stringify(res.body.status)).not.toContain('streamer_one');
  });

  it('includes usage-stat counts from the db layer', async () => {
    const res = await supertest(buildApp({ discordId: '100', currentGuildId: 'guild-A' })).get('/');
    expect(res.body.usageStats).toEqual({ sfxCount: 3, commandCount: 5, counterCount: 2 });
  });

  it('reports counterCount as 0 without querying the DB when no guild is selected (e.g. not logged in)', async () => {
    const res = await supertest(buildApp()).get('/');
    expect(res.body.usageStats).toEqual({ sfxCount: 3, commandCount: 5, counterCount: 0 });
    expect(getCounterCount).not.toHaveBeenCalled();
  });

  it('scopes status to the session\'s current guild', async () => {
    await supertest(buildApp({ discordId: '100', currentGuildId: 'guild-A' })).get('/');
    expect(getGuildScopedStatus).toHaveBeenCalledWith('guild-A');
  });

  it('sets needsReconnect true when the streamer has auth-failed subs', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({
      eventsub_access_token: 'token',
      twitch_name: 'streamer',
    } as any);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(true);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.status).toBe(200);
    expect(res.body.needsReconnect).toBe(true);
    expect(hasAuthFailedSubs).toHaveBeenCalledWith('streamer');
  });

  it('sets needsReconnect false when the streamer has no access token', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({
      eventsub_access_token: null,
      twitch_name: 'streamer',
    } as any);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(true);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.body.needsReconnect).toBe(false);
  });

  it('sets needsReconnect false when the streamer has no twitch_name', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({
      eventsub_access_token: 'token',
      twitch_name: null,
    } as any);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(true);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.body.needsReconnect).toBe(false);
  });

  it('passes the labels of missing scopes for a connected streamer, leaving needsReconnect alone (#1333)', async () => {
    const streamer = { id: 31, eventsub_access_token: 'token', twitch_name: 'streamer' };
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(streamer as any);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(false);
    vi.mocked(missingScopeLabels).mockResolvedValue(['the !clip command']);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.body.missingScopes).toEqual(['the !clip command']);
    expect(res.body.needsReconnect).toBe(false);
    expect(missingScopeLabels).toHaveBeenCalledWith(streamer);
  });

  it('passes no missing scopes, and never checks Twitch, for a streamer with no stored token or no streamer record (#1333)', async () => {
    vi.mocked(missingScopeLabels).mockResolvedValue(['the !clip command']);
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 31, eventsub_access_token: null, twitch_name: 'streamer' } as any);
    const disconnected = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(disconnected.body.missingScopes).toEqual([]);

    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const none = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(none.body.missingScopes).toEqual([]);
    expect(missingScopeLabels).not.toHaveBeenCalled();
  });

  it('sets needsReconnect false when there is no streamer record', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.body.needsReconnect).toBe(false);
    expect(res.body.hasStreamer).toBe(false);
    expect(res.body.recentEvents).toEqual([]);
    expect(getRecentStreamerEvents).not.toHaveBeenCalled();
  });

  it('renders a 500 error page when getStreamerByDiscordId throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockRejectedValue(new Error('DB down'));
    const res = await supertest(buildApp({ discordId: '100' })).get('/');
    expect(res.status).toBe(500);
  });

  it('starts getGuildScopedStatus concurrently with the usage-stat and streamer queries, not sequentially before them', async () => {
    let resolveStatus!: (value: typeof STATUS) => void;
    vi.mocked(getGuildScopedStatus).mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }) as any);
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);

    const responsePromise = supertest(buildApp({ discordId: '100', currentGuildId: 'guild-A' })).get('/');
    // supertest's Test is a lazy thenable — the request isn't actually dispatched until it's
    // awaited/`.then()`ed, so attach a no-op handler now to kick it off without consuming the
    // promise this test still awaits below.
    responsePromise.catch(() => {});

    // If getGuildScopedStatus were awaited before the Promise.all batch (rather than inside
    // it), these wouldn't have been called yet — they'd still be waiting on that await. Give
    // the request time to reach the route handler and start every call in the batch, then
    // assert they've all started even though getGuildScopedStatus's own promise is still
    // unresolved.
    await waitFor(() => expect(getStreamerByDiscordId).toHaveBeenCalled());
    expect(getSfxTriggerCount).toHaveBeenCalled();
    expect(getCustomCommandCount).toHaveBeenCalled();
    expect(getCounterCount).toHaveBeenCalledWith('guild-A');

    resolveStatus(STATUS);
    const res = await responsePromise;
    expect(res.status).toBe(200);
    expect(res.body.status).toEqual(STATUS);
  });

  it('loads and maps recent events when a streamer exists', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 42, eventsub_access_token: null, twitch_name: null } as any);
    const occurredAt = new Date('2026-07-17T12:00:00Z');
    vi.mocked(getRecentStreamerEvents).mockResolvedValue([
      { id: 1, eventType: 'follow', displayName: 'someviewer', detail: null, occurredAt },
    ]);

    const res = await supertest(buildApp({ discordId: '100' })).get('/');

    expect(res.body.hasStreamer).toBe(true);
    expect(getRecentStreamerEvents).toHaveBeenCalledWith(42, 20);
    expect(res.body.recentEvents).toEqual([
      { id: 1, eventType: 'follow', displayName: 'someviewer', detail: null, occurredAt: occurredAt.toISOString() },
    ]);
  });
});
