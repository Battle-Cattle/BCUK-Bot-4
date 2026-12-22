import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  setPauseRewardsOffline: vi.fn(),
  setRewardOfflinePauseOptOut: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

vi.mock('../middleware', () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../../twitch/rewardOfflinePauseRequests', () => ({
  requestOfflinePauseCheck: vi.fn(),
  unpauseOptedOutRewardNow: vi.fn(),
  isStreamerReward: vi.fn(),
}));

import supertest from 'supertest';
import { router } from './channelPointsAdminOfflinePause';
import { getStreamerByDiscordId, setPauseRewardsOffline, setRewardOfflinePauseOptOut } from '../../db';
import { requestOfflinePauseCheck, unpauseOptedOutRewardNow, isStreamerReward } from '../../twitch/rewardOfflinePauseRequests';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

const USER = makeSessionUser({ isOwner: false });
const MOCK_STREAMER = { id: 123, twitch_user_id: 'twitch123', twitch_name: 'TestStreamer', discord_id: USER.discordId };
const REWARD_ID = '12345678-1234-1234-8234-123456789abc';

/** Builds a supertest-ready app: the offline pause router with a stubbed session (these routes redirect, so no render stub). */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: USER });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
  vi.mocked(setPauseRewardsOffline).mockResolvedValue(undefined);
  vi.mocked(setRewardOfflinePauseOptOut).mockResolvedValue(undefined);
  vi.mocked(isStreamerReward).mockResolvedValue(true);
});

describe('POST /settings/offline-pause', () => {
  it('redirects with not_a_streamer when the user is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await supertest(buildApp()).post('/settings/offline-pause').type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
    expect(setPauseRewardsOffline).not.toHaveBeenCalled();
  });

  it('turns the switch on without asking the controller to act', async () => {
    const res = await supertest(buildApp()).post('/settings/offline-pause').type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?success=offline_pause_saved');
    expect(setPauseRewardsOffline).toHaveBeenCalledWith(123, true);
    expect(requestOfflinePauseCheck).not.toHaveBeenCalled();
  });

  it('turns the switch off, then asks the controller to unpause at once', async () => {
    const res = await supertest(buildApp()).post('/settings/offline-pause').type('form').send({});
    expect(res.headers.location).toBe('/channel-points?success=offline_pause_saved');
    expect(setPauseRewardsOffline).toHaveBeenCalledWith(123, false);
    expect(requestOfflinePauseCheck).toHaveBeenCalledWith('TestStreamer');
    expect(vi.mocked(setPauseRewardsOffline).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(requestOfflinePauseCheck).mock.invocationCallOrder[0]!);
  });

  it('redirects with offline_pause_failed and does not unpause when saving fails', async () => {
    vi.mocked(setPauseRewardsOffline).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).post('/settings/offline-pause').type('form').send({});
    expect(res.headers.location).toBe('/channel-points?error=offline_pause_failed');
    expect(requestOfflinePauseCheck).not.toHaveBeenCalled();
  });
});

describe('POST /rewards/:twitchRewardId/offline-pause', () => {
  it('redirects with not_a_streamer when the user is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({});
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
    expect(setRewardOfflinePauseOptOut).not.toHaveBeenCalled();
  });

  it('redirects with invalid_reward_id for an id that is not a UUID', async () => {
    const res = await supertest(buildApp()).post('/rewards/not-a-uuid/offline-pause').type('form').send({});
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
    expect(setRewardOfflinePauseOptOut).not.toHaveBeenCalled();
  });

  it('opts the reward out when the checkbox is cleared, then asks the controller to unpause it', async () => {
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({});
    expect(res.headers.location).toBe('/channel-points?success=offline_pause_saved');
    expect(setRewardOfflinePauseOptOut).toHaveBeenCalledWith(123, REWARD_ID, true);
    expect(unpauseOptedOutRewardNow).toHaveBeenCalledWith(123, REWARD_ID);
    expect(vi.mocked(setRewardOfflinePauseOptOut).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(unpauseOptedOutRewardNow).mock.invocationCallOrder[0]!);
  });

  it('refuses to opt out a reward that is not one of the streamer\'s, and saves nothing', async () => {
    vi.mocked(isStreamerReward).mockResolvedValue(false);
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({});
    expect(res.headers.location).toBe('/channel-points?error=reward_not_found');
    expect(setRewardOfflinePauseOptOut).not.toHaveBeenCalled();
  });

  it('includes the reward again when the checkbox is ticked, without unpausing anything', async () => {
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({ pause: 'on' });
    expect(res.headers.location).toBe('/channel-points?success=offline_pause_saved');
    expect(setRewardOfflinePauseOptOut).toHaveBeenCalledWith(123, REWARD_ID, false);
    expect(unpauseOptedOutRewardNow).not.toHaveBeenCalled();
  });

  it('stores the id in lowercase, as Twitch returns it', async () => {
    const upper = REWARD_ID.toUpperCase();
    await supertest(buildApp()).post(`/rewards/${upper}/offline-pause`).type('form').send({ pause: 'on' });
    expect(setRewardOfflinePauseOptOut).toHaveBeenCalledWith(123, REWARD_ID, false);
  });

  it('redirects with offline_pause_failed and does not unpause when saving fails', async () => {
    vi.mocked(setRewardOfflinePauseOptOut).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({});
    expect(res.headers.location).toBe('/channel-points?error=offline_pause_failed');
    expect(unpauseOptedOutRewardNow).not.toHaveBeenCalled();
  });

  it('redirects without waiting for the unpause the controller was handed', async () => {
    vi.mocked(unpauseOptedOutRewardNow).mockImplementation(() => undefined); // returns at once: it is not awaited, so a slow pass can't hang the request
    const res = await supertest(buildApp()).post(`/rewards/${REWARD_ID}/offline-pause`).type('form').send({});
    expect(res.status).toBe(302);
  });
});
