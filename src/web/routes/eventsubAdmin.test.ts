import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

/** Mocks the shared logger so route handlers don't write real log output during tests. */
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  clearStreamerToken: vi.fn(),
  listGuildStreamerIds: vi.fn(),
}));

vi.mock('../../twitch/eventsub/twitchEventSub', () => ({
  reloadEventSubSubscriptions: vi.fn(),
}));

vi.mock('../../twitch/rewardOfflinePauseRelease', () => ({
  withRewardsReleased: vi.fn((_ids: number[], change: () => Promise<unknown>) => change()),
}));
vi.mock('../../twitch/twitchUserTokens', () => ({
  withTokenLock: vi.fn((_id: number, change: () => Promise<unknown>) => change()),
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

vi.mock('../middleware', () => ({
  requireAdmin: (req: any, res: any, next: any) => {
    if (req.session.user?.accessLevel >= 3) return next();
    res.status(403).render('error', { message: 'denied' });
  },
}));

import supertest from 'supertest';
import router from './eventsubAdmin';
import { clearStreamerToken, listGuildStreamerIds } from '../../db';
import { withRewardsReleased } from '../../twitch/rewardOfflinePauseRelease';
import { reloadEventSubSubscriptions } from '../../twitch/eventsub/twitchEventSub';
import { buildTestApp } from '../../test-utils/expressTestApp';

/**
 * Builds a minimal Express app with the eventsub admin router mounted, a stubbed session, and res.render captured as JSON.
 * @param accessLevel - The access level to assign to the session user (defaults to Admin).
 * @param currentGuildId - The session user's currently-selected guild (defaults to `'guild-1'`).
 * @returns The configured Express app, ready to be driven with supertest.
 */
function buildApp(accessLevel = 3, currentGuildId = 'guild-1') {
  return buildTestApp({ router, sessionUser: { discordId: '1', accessLevel, currentGuildId }, mockRender: 'spread' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(clearStreamerToken).mockResolvedValue(true);
  vi.mocked(listGuildStreamerIds).mockResolvedValue([42]);
});

describe('POST /streams/twitch-disconnect/:streamerId', () => {
  it('redirects with invalid_id when streamerId is not a positive integer', async () => {
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/not-a-number');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?error=invalid_id');
    expect(clearStreamerToken).not.toHaveBeenCalled();
  });

  it('redirects with invalid_id for a zero id', async () => {
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/0');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?error=invalid_id');
  });

  it('redirects with invalid_id for a negative id', async () => {
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/-1');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?error=invalid_id');
  });

  it('clears the token, scoped to the caller\'s current guild, and triggers a reload on success', async () => {
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/42');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams');
    expect(clearStreamerToken).toHaveBeenCalledWith(42, 'guild-1');
    // The rewards are released first, and only for a streamer of the caller's own guild.
    expect(listGuildStreamerIds).toHaveBeenCalledWith('guild-1', { streamerId: 42 });
    expect(withRewardsReleased).toHaveBeenCalledWith([42], expect.any(Function));
    expect(reloadEventSubSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('redirects with invalid_id when the streamer disappears before the token is cleared', async () => {
    vi.mocked(clearStreamerToken).mockResolvedValue(false);
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/42');
    expect(res.headers.location).toBe('/admin/streams?error=invalid_id');
    expect(reloadEventSubSubscriptions).not.toHaveBeenCalled();
  });

  it('redirects with invalid_id and does not reload when the streamer belongs to a different guild', async () => {
    vi.mocked(listGuildStreamerIds).mockResolvedValue([]);
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/42');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?error=invalid_id');
    expect(clearStreamerToken).not.toHaveBeenCalled();
    expect(reloadEventSubSubscriptions).not.toHaveBeenCalled();
  });

  it('redirects with eventsub_disconnect_failed when clearStreamerToken throws', async () => {
    vi.mocked(clearStreamerToken).mockRejectedValue(new Error('DB down'));
    const res = await supertest(buildApp()).post('/streams/twitch-disconnect/42');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/streams?error=eventsub_disconnect_failed');
    expect(reloadEventSubSubscriptions).not.toHaveBeenCalled();
  });

  it('denies access below Admin level', async () => {
    const res = await supertest(buildApp(2)).post('/streams/twitch-disconnect/42');
    expect(res.status).toBe(403);
    expect(clearStreamerToken).not.toHaveBeenCalled();
  });
});
