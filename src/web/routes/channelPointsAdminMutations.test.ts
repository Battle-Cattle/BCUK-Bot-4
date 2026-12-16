import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  updatePricingCooldownForReward: vi.fn(),
  isCompanionConfirmationRequired: vi.fn(),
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
  getStreamerByDiscordId, updatePricingCooldownForReward, isCompanionConfirmationRequired, setCompanionConfirmationRequired,
} from '../../db';
import { createCustomReward, getCustomReward, updateCustomReward, TwitchRewardUnsupportedError } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { deleteRewardAndPricing } from '../../twitch/pricing/rewardPricingService';
import { buildTestApp } from '../../test-utils/expressTestApp';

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

/** A reward as Twitch returns it, which an edit merges the form over. */
const CURRENT_REWARD = {
  id: VALID_REWARD_ID, title: 'Old Title', cost: 100, is_enabled: true, prompt: 'Old prompt', is_user_input_required: false,
  background_color: '#00E5CB', should_redemptions_skip_request_queue: false,
  max_per_stream_setting: { is_enabled: false, max_per_stream: 0 },
  max_per_user_per_stream_setting: { is_enabled: false, max_per_user_per_stream: 0 },
  global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 },
};

/** The edit form as a browser submits it for CURRENT_REWARD: every checkbox in its current state, text prefilled. */
const UNCHANGED_EDIT_FORM = {
  title: 'Old Title', cost: '100', prompt: 'Old prompt', background_color: '#00E5CB', is_enabled: 'on',
  is_global_cooldown_enabled: 'on', global_cooldown_seconds: '300',
};

const VALID_REWARD_TWITCH_DATA = { id: VALID_REWARD_ID, global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(createCustomReward).mockResolvedValue(VALID_REWARD_TWITCH_DATA as any);
  vi.mocked(getCustomReward).mockResolvedValue(CURRENT_REWARD as any);
  vi.mocked(updateCustomReward).mockResolvedValue(VALID_REWARD_TWITCH_DATA as any);
  vi.mocked(updatePricingCooldownForReward).mockResolvedValue(undefined);
  vi.mocked(deleteRewardAndPricing).mockResolvedValue(undefined);
  vi.mocked(isCompanionConfirmationRequired).mockResolvedValue(false);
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

describe('POST /rewards/:twitchRewardId', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it('redirects with error for an invalid reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards/not-a-uuid').type('form').send(VALID_REWARD_FORM);
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
  });

  it('redirects with invalid_reward_fields for a supplied field that is invalid, sending nothing', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, title: 'x'.repeat(46) });
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_fields');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('sends only the fields that changed, and syncs the pricing cooldown to match', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, title: 'Cool Reward', global_cooldown_seconds: '600' });
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(getCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token');
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', {
      title: 'Cool Reward', global_cooldown_seconds: 600,
    });
    expect(updatePricingCooldownForReward).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, 300);
  });

  it('accepts an edit that leaves every other field blank, keeping their current values', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ title: '', cost: '250', is_enabled: 'on', is_global_cooldown_enabled: 'on' });
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', { cost: 250 });
  });

  it('sends no update, and no cooldown sync, when nothing changed', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(updateCustomReward).not.toHaveBeenCalled();
    expect(updatePricingCooldownForReward).not.toHaveBeenCalled();
  });

  it('keeps redemptions in the request queue when the reward requires companion confirmation', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValue(true);
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, should_redemptions_skip_request_queue: true } as any);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, should_redemptions_skip_request_queue: 'on' });
    expect(isCompanionConfirmationRequired).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID);
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', {
      should_redemptions_skip_request_queue: false,
    });
  });

  it('does not let the form turn the request queue off for a reward that requires companion confirmation', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValue(true);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, title: 'New', should_redemptions_skip_request_queue: 'on' });
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', { title: 'New' });
  });

  it('still redirects to success when the best-effort cooldown sync throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updatePricingCooldownForReward).mockRejectedValueOnce(new Error('DB down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send({ ...UNCHANGED_EDIT_FORM, cost: '150' });
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
  });

  it('redirects with reward_not_found when Twitch has no such reward, sending nothing', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getCustomReward).mockResolvedValueOnce(null);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?error=reward_not_found');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('redirects with update_failed when the reward cannot be read, never falling back to a full update', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getCustomReward).mockRejectedValueOnce(new Error('Twitch down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?error=update_failed');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('redirects with update_failed when no valid token is available', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getValidToken).mockResolvedValue(null);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?error=update_failed');
    expect(getCustomReward).not.toHaveBeenCalled();
  });

  it('redirects with update_failed when updateCustomReward throws (e.g. a 403 for a reward this app did not create)', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('403'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send({ ...UNCHANGED_EDIT_FORM, cost: '150' });
    expect(res.headers.location).toBe('/channel-points?error=update_failed');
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
