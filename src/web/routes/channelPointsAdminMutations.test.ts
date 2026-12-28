import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getViewerWelcomeSettings: vi.fn(),
  getStreamerByDiscordId: vi.fn(),
  setCompanionConfirmationRequired: vi.fn(),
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

vi.mock('../../twitch/twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  return { createCustomReward: vi.fn(), getCustomReward: vi.fn(), updateCustomReward: vi.fn(), TwitchRewardUnsupportedError };
});

vi.mock('../../twitch/twitchUserTokens', () => ({
  getValidToken: vi.fn(),
}));

vi.mock('../../twitch/pricing/rewardPricingService', () => ({
  deleteRewardAndPricing: vi.fn().mockResolvedValue(undefined),
}));

import supertest from 'supertest';
import { router } from './channelPointsAdminMutations';
import {
  getStreamerByDiscordId, setCompanionConfirmationRequired, getViewerWelcomeSettings,
} from '../../db';
import { createCustomReward, updateCustomReward, TwitchRewardUnsupportedError } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { deleteRewardAndPricing } from '../../twitch/pricing/rewardPricingService';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { deferred } from '../../test-utils/deferredPromise';
import { waitFor } from '../../test-utils/waitFor';
import { runRewardExclusive } from './channelPointsAdminRewardQueue';

type SessionUser = { discordId: string; discordName: string; discordAvatar: string | null; accessLevel: 0 | 1 | 2 | 3; isOwner: boolean };
const USER: SessionUser = { discordId: '100000000000000001', discordName: 'TestUser', discordAvatar: null, accessLevel: 0, isOwner: false };

const MOCK_STREAMER = { id: 123, twitch_user_id: 'twitch123', twitch_name: 'teststreamer', discord_id: USER.discordId };

const VALID_REWARD_ID = '12345678-1234-1234-8234-123456789abc';

const VALID_REWARD_FORM = {
  title: 'Cool Reward', cost: '200', prompt: '', background_color: '',
};

/** Builds a supertest-ready app: the channel points admin mutations router with a stubbed session (no render stub — these routes redirect). */
function buildApp(sessionUser: SessionUser = USER) {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser });
}

const VALID_REWARD_TWITCH_DATA = { id: VALID_REWARD_ID, global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(createCustomReward).mockResolvedValue(VALID_REWARD_TWITCH_DATA as any);
  vi.mocked(deleteRewardAndPricing).mockResolvedValue(undefined);
  vi.mocked(setCompanionConfirmationRequired).mockResolvedValue(undefined);
});

describe('POST /rewards', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp()).post('/rewards').type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it.each([
    ['missing title', { title: '' }],
    ['missing cost', { cost: '' }],
    ['non-positive cost', { cost: '0' }],
    ['user input required with no prompt', { is_user_input_required: 'on', prompt: '' }],
    ['max-per-stream enabled with no value', { is_max_per_stream_enabled: 'on', max_per_stream: '' }],
  ])('redirects with invalid_reward_fields when %s', async (_name, override) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards').type('form').send({ ...VALID_REWARD_FORM, ...override });
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_fields');
    expect(createCustomReward).not.toHaveBeenCalled();
  });

  it('creates the reward and redirects to success', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards').type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?success=reward_created');
    expect(createCustomReward).toHaveBeenCalledWith('twitch123', 'user-token', expect.objectContaining({
      title: 'Cool Reward', cost: 200,
    }));
  });

  it('redirects with create_failed when no valid token is available', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getValidToken).mockResolvedValue(null);
    const res = await supertest(buildApp()).post('/rewards').type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?error=create_failed');
    expect(createCustomReward).not.toHaveBeenCalled();
  });

  it('redirects with create_failed when createCustomReward throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(createCustomReward).mockRejectedValueOnce(new Error('Twitch down'));
    const res = await supertest(buildApp()).post('/rewards').type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?error=create_failed');
  });
});

describe('POST /rewards/:twitchRewardId/delete', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/delete`);
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it('redirects with error for an invalid reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards/not-a-uuid/delete');
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
  });

  it('deletes the reward and redirects to success', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/delete`);
    expect(res.headers.location).toBe('/channel-points?success=reward_deleted');
    expect(deleteRewardAndPricing).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID);
  });

  it('waits for a pricing change of the same reward that is under way, so it cannot outlive the delete', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const setup = deferred();
    const held = runRewardExclusive(MOCK_STREAMER.id, VALID_REWARD_ID, () => setup.promise);

    // supertest sends only once the response is asked for.
    const res = supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/delete`).then((r) => r);
    try {
      await waitFor(() => expect(getStreamerByDiscordId).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(deleteRewardAndPricing).not.toHaveBeenCalled();
    } finally {
      setup.resolve();
      await Promise.allSettled([held, res]);
    }
    expect((await res).headers.location).toBe('/channel-points?success=reward_deleted');
    expect(deleteRewardAndPricing).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID);
  });

  it('redirects with delete_failed when deleteRewardAndPricing throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(deleteRewardAndPricing).mockRejectedValueOnce(new Error('403'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/delete`);
    expect(res.headers.location).toBe('/channel-points?error=delete_failed');
  });
});

describe('POST /rewards/:twitchRewardId/companion-confirmation', () => {
  const path = `/rewards/${VALID_REWARD_ID}/companion-confirmation`;

  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp()).post(path).type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it('waits for an edit of the same reward to finish, so the edit cannot put auto-fulfilment back on after the requirement is saved', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getValidToken).mockResolvedValue('user-token');
    const gate = deferred();
    const edit = runRewardExclusive(MOCK_STREAMER.id, VALID_REWARD_ID, () => gate.promise);
    const request = supertest(buildApp()).post(path).type('form').send({ enabled: 'on' }).then((r) => r);
    try {
      await new Promise((r) => setTimeout(r, 30));
      expect(updateCustomReward).not.toHaveBeenCalled();
      expect(setCompanionConfirmationRequired).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await Promise.allSettled([edit, request]);
    }
    const res = await request;
    await waitFor(() => expect(setCompanionConfirmationRequired).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, true));
    expect(res.headers.location).toBe('/channel-points?success=confirmation_saved');
  });

  it('redirects with error for an invalid reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards/not-a-uuid/companion-confirmation').type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
  });

  it('turns confirmation on after making the reward use the request queue', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(path).type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?success=confirmation_saved');
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', { should_redemptions_skip_request_queue: false });
    expect(setCompanionConfirmationRequired).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, true);
    expect(vi.mocked(updateCustomReward).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(setCompanionConfirmationRequired).mock.invocationCallOrder[0]!);
  });

  it('turns confirmation off without touching the reward on Twitch', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(path).type('form').send({});
    expect(res.headers.location).toBe('/channel-points?success=confirmation_saved');
    expect(updateCustomReward).not.toHaveBeenCalled();
    expect(setCompanionConfirmationRequired).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, false);
  });

  it('refuses a reward the bot did not create, saving nothing', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new TwitchRewardUnsupportedError('403'));
    const res = await supertest(buildApp()).post(path).type('form').send({ enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?error=confirmation_unsupported');
    expect(setCompanionConfirmationRequired).not.toHaveBeenCalled();
  });

  it('redirects with confirmation_failed without a token or when saving fails', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getValidToken).mockResolvedValueOnce(null);
    const noToken = await supertest(buildApp()).post(path).type('form').send({ enabled: 'on' });
    expect(noToken.headers.location).toBe('/channel-points?error=confirmation_failed');

    vi.mocked(setCompanionConfirmationRequired).mockRejectedValueOnce(new Error('DB down'));
    const dbDown = await supertest(buildApp()).post(path).type('form').send({});
    expect(dbDown.headers.location).toBe('/channel-points?error=confirmation_failed');
  });
});

describe('the welcome reward', () => {
  beforeEach(() => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: true, rewardId: VALID_REWARD_ID, connectedAccountId: 'twitch123', ownsWelcomes: true, welcomeAccountId: 'twitch123' });
  });

  it.each([VALID_REWARD_ID, VALID_REWARD_ID.toUpperCase()])('cannot be deleted as %s', async (id) => {
    const res = await supertest(buildApp()).post(`/rewards/${id}/delete`);
    expect(res.headers.location).toBe('/channel-points?error=welcome_reward_managed');
    expect(deleteRewardAndPricing).not.toHaveBeenCalled();
  });

  it('is not deleted when the setting cannot be read', async () => {
    vi.mocked(getViewerWelcomeSettings).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/delete`);
    expect(res.headers.location).toBe('/channel-points?error=delete_failed');
    expect(deleteRewardAndPricing).not.toHaveBeenCalled();
  });

  it('cannot be made to wait for the companion app, but that can be switched off', async () => {
    const url = `/rewards/${VALID_REWARD_ID}/companion-confirmation`;
    const on = await supertest(buildApp()).post(url).type('form').send({ enabled: 'on' });
    expect(on.headers.location).toBe('/channel-points?error=welcome_reward_managed');
    expect(setCompanionConfirmationRequired).not.toHaveBeenCalled();
    const off = await supertest(buildApp()).post(url).type('form').send({});
    expect(off.headers.location).toBe('/channel-points?success=confirmation_saved');
  });
});
