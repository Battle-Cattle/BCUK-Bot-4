import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getViewerWelcomeSettings: vi.fn(),
  getStreamerByDiscordId: vi.fn(),
  updatePricingCooldownForReward: vi.fn(),
  isCompanionConfirmationRequired: vi.fn(),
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
  return { getCustomReward: vi.fn(), updateCustomReward: vi.fn(), TwitchRewardUnsupportedError };
});

vi.mock('../../twitch/twitchUserTokens', () => ({
  getValidToken: vi.fn(),
}));

import supertest from 'supertest';
import { router } from './channelPointsAdminEditMutations';
import {
  getStreamerByDiscordId, updatePricingCooldownForReward, isCompanionConfirmationRequired, getViewerWelcomeSettings,
} from '../../db';
import { getCustomReward, updateCustomReward } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { deferred } from '../../test-utils/deferredPromise';
import { waitFor } from '../../test-utils/waitFor';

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
  vi.mocked(getCustomReward).mockResolvedValue(CURRENT_REWARD as any);
  vi.mocked(updateCustomReward).mockResolvedValue(VALID_REWARD_TWITCH_DATA as any);
  vi.mocked(updatePricingCooldownForReward).mockResolvedValue(undefined);
  vi.mocked(isCompanionConfirmationRequired).mockResolvedValue(false);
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

  it('does not write back the echoed dynamic cost after Disable Pricing restored the base cost', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    // The page showed 900 while pricing was on; Twitch is back at the base cost of 100 by the time the edit runs.
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, title: 'Cool Reward', cost: '900', original_cost: '900' });
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(vi.mocked(updateCustomReward).mock.calls[0]![3]).toEqual({ title: 'Cool Reward' });
  });

  it('sends only the fields that changed, and syncs the pricing cooldown to match', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, title: 'Cool Reward', global_cooldown_seconds: '600' });
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(getCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token');
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', {
      title: 'Cool Reward', is_global_cooldown_enabled: true, global_cooldown_seconds: 600,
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

  it('sends no update when nothing changed, but still syncs the pricing cooldown from the reward as read', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?success=reward_updated');
    expect(updateCustomReward).not.toHaveBeenCalled();
    expect(updatePricingCooldownForReward).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, 300);
  });

  it('says the pricing cooldown was not synced when that write fails after the reward was saved', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updatePricingCooldownForReward).mockRejectedValueOnce(new Error('db down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(res.headers.location).toBe('/channel-points?error=pricing_cooldown_not_synced');
  });

  it('says so too when the failed sync follows a change Twitch accepted', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updatePricingCooldownForReward).mockRejectedValueOnce(new Error('db down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ ...UNCHANGED_EDIT_FORM, global_cooldown_seconds: '600' });
    expect(updateCustomReward).toHaveBeenCalledOnce();
    expect(res.headers.location).toBe('/channel-points?error=pricing_cooldown_not_synced');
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
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', { title: 'New', should_redemptions_skip_request_queue: false });
  });

  it('still sends the queue flag off when the snapshot already shows the queue on (confirmation switched on since a skipping write)', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValue(true);
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, should_redemptions_skip_request_queue: false } as any);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM);
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', { should_redemptions_skip_request_queue: false });
  });

  it('runs two edits of one reward one after the other, so the second reads what the first wrote', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const gate = deferred();
    const events: string[] = [];
    vi.mocked(getCustomReward).mockImplementation(async () => { events.push('read'); return CURRENT_REWARD as any; });
    vi.mocked(updatePricingCooldownForReward).mockImplementation(async () => { events.push('sync-start'); await gate.promise; events.push('sync-end'); });
    const app = buildApp();
    const started: Promise<unknown>[] = [];
    try {
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM).then((r) => r));
      await waitFor(() => expect(events).toContain('sync-start'));
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(UNCHANGED_EDIT_FORM).then((r) => r));
      await new Promise((r) => setTimeout(r, 30));
      expect(events).toEqual(['read', 'sync-start']); // the second has not read yet
    } finally {
      gate.resolve();
      await Promise.allSettled(started);
    }
    expect(events.indexOf('sync-end')).toBeLessThan(events.lastIndexOf('read'));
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

describe('editing the welcome reward', () => {
  it('changes the title but not the cost or enabled state, and keeps what a refund needs', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: true, rewardId: VALID_REWARD_ID, connectedAccountId: 'twitch123', ownsWelcomes: true, welcomeAccountId: 'twitch123' });
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, should_redemptions_skip_request_queue: true } as any);
    vi.mocked(updateCustomReward).mockResolvedValue(CURRENT_REWARD as any);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ title: 'New Title', cost: '5', is_global_cooldown_enabled: 'on', global_cooldown_seconds: '300' });
    expect(updateCustomReward).toHaveBeenCalledWith('twitch123', VALID_REWARD_ID, 'user-token', {
      title: 'New Title', is_user_input_required: true, should_redemptions_skip_request_queue: false,
    });
  });
});

describe('editing a welcome reward that was never stored', () => {
  it.each([
    ['rename', { title: 'Renamed' }],
    ['enable', { is_enabled: 'on' }],
    ['reprice', { cost: '999' }],
  ])('refuses to %s it, sending nothing, rather than report a save that drops the change', async (_case, fields) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(null);
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, title: 'Set your welcome message', is_enabled: false, is_user_input_required: true } as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form').send(fields);
    expect(res.headers.location).toBe('/channel-points?error=welcome_reward_leftover');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('still sends a permitted edit of it, keeping the fields a refund depends on', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(null);
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, title: 'Set your welcome message', is_enabled: false, is_user_input_required: true } as any);
    vi.mocked(updateCustomReward).mockResolvedValue(CURRENT_REWARD as any);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ is_global_cooldown_enabled: 'on', global_cooldown_seconds: '300' });
    expect(vi.mocked(updateCustomReward).mock.calls[0]![3]).toMatchObject({
      is_user_input_required: true, should_redemptions_skip_request_queue: false,
    });
  });

  it('edits an ordinary reward with that title as usual', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(null);
    vi.mocked(getCustomReward).mockResolvedValue({ ...CURRENT_REWARD, title: 'Set your welcome message', is_enabled: true } as any);
    vi.mocked(updateCustomReward).mockResolvedValue(CURRENT_REWARD as any);
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}`).type('form')
      .send({ title: 'Renamed', is_global_cooldown_enabled: 'on', global_cooldown_seconds: '300' });
    expect(vi.mocked(updateCustomReward).mock.calls[0]![3]).toMatchObject({ title: 'Renamed', is_enabled: false });
  });
});
