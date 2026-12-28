import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getViewerWelcomeSettings: vi.fn(),
  getStreamerByDiscordId: vi.fn(),
  updatePricingConfigById: vi.fn(),
  insertPricingConfig: vi.fn(),
  savePricingSettingsForStreamer: vi.fn(),
  DEFAULT_PRICING_COOLDOWN_SECONDS: 60,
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

vi.mock('../../twitch/twitchRewardsApi', () => ({
  getCustomReward: vi.fn(),
}));

vi.mock('../../twitch/twitchUserTokens', () => ({
  getValidToken: vi.fn(),
}));

vi.mock('../../twitch/pricing/rewardPricingService', () => ({
  applyDecayTick: vi.fn().mockResolvedValue(undefined),
  resetAndDeletePricing: vi.fn().mockResolvedValue(true),
}));

import supertest from 'supertest';
import { router } from './channelPointsAdminPricingMutations';
import { getStreamerByDiscordId, updatePricingConfigById, insertPricingConfig, savePricingSettingsForStreamer, getViewerWelcomeSettings } from '../../db';
import { getCustomReward } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { applyDecayTick, resetAndDeletePricing } from '../../twitch/pricing/rewardPricingService';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { deferred } from '../../test-utils/deferredPromise';
import { waitFor } from '../../test-utils/waitFor';

type SessionUser = { discordId: string; discordName: string; discordAvatar: string | null; accessLevel: 0 | 1 | 2 | 3; isOwner: boolean };
const USER: SessionUser = { discordId: '100000000000000001', discordName: 'TestUser', discordAvatar: null, accessLevel: 0, isOwner: false };

const MOCK_STREAMER = { id: 123, twitch_user_id: 'twitch123', twitch_name: 'teststreamer', discord_id: USER.discordId };

const VALID_REWARD_ID = '12345678-1234-1234-8234-123456789abc';
const VALID_REWARD_TWITCH_DATA = { id: VALID_REWARD_ID, global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 } };

/** Builds a supertest-ready app: the channel points pricing mutations router with a stubbed session (no render stub — these routes redirect). */
function buildApp(sessionUser: SessionUser = USER) {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(getCustomReward).mockResolvedValue(VALID_REWARD_TWITCH_DATA as any);
  vi.mocked(updatePricingConfigById).mockResolvedValue(true);
  vi.mocked(insertPricingConfig).mockResolvedValue(true);
  vi.mocked(savePricingSettingsForStreamer).mockResolvedValue(undefined);
  vi.mocked(applyDecayTick).mockResolvedValue(undefined);
  vi.mocked(resetAndDeletePricing).mockResolvedValue(true);
});

describe('POST /rewards/:twitchRewardId/pricing', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it('redirects with error for an invalid reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post('/rewards/not-a-uuid/pricing')
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
  });

  it.each([
    ['base_cost', { base_cost: '0' }],
    ['max_multiplier', { max_multiplier: '-1' }],
    ['curve', { curve: '0' }],
  ])('redirects with invalid_config when %s is invalid', async (_name, override) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5', ...override });
    expect(res.headers.location).toBe('/channel-points?error=invalid_config');
  });

  it('saves the config using the reward\'s live Twitch cooldown, best-effort resyncs, and redirects to success', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', enabled: 'on', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(res.headers.location).toBe('/channel-points?success=pricing_saved');
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, {
      enabled: true, base_cost: 200, cooldown_seconds: 300, max_multiplier: 4, curve: 1.5, round_to_nearest: 0,
    });
    expect(applyDecayTick).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID);
  });

  it('defaults round_to_nearest to 0 (off) when not sent', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({ round_to_nearest: 0 }));
  });

  it('saves a configured round_to_nearest value', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5', round_to_nearest: '10' });
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({ round_to_nearest: 10 }));
  });

  it('redirects with invalid_config when round_to_nearest is outside {0, 5, 10}', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5', round_to_nearest: '7' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_config');
    expect(updatePricingConfigById).not.toHaveBeenCalled();
  });

  it.each([
    ['the reward is no longer found on Twitch', () => vi.mocked(getCustomReward).mockResolvedValue(null)],
    ['the live Twitch lookup throws', () => vi.mocked(getCustomReward).mockRejectedValue(new Error('Twitch down'))],
    ['the token is refused', () => vi.mocked(getCustomReward).mockRejectedValue(new Error('[TwitchAPI] getCustomReward failed: 401'))],
    ['the reward is not manageable', () => vi.mocked(getCustomReward).mockRejectedValue(new Error('[TwitchAPI] getCustomReward failed: 403'))],
  ])('keeps the stored cooldown when %s', async (_name, arrange) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    arrange();
    await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({ cooldown_seconds: null }));
  });

  it('looks up the one reward, by id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(getCustomReward).toHaveBeenCalledExactlyOnceWith('twitch123', VALID_REWARD_ID, 'user-token');
  });

  it('treats a missing enabled checkbox as false', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({ enabled: false }));
  });

  it('still redirects to success when the best-effort resync throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(applyDecayTick).mockRejectedValueOnce(new Error('twitch down'));
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(res.headers.location).toBe('/channel-points?success=pricing_saved');
  });

  it('redirects with save_failed when the write throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(updatePricingConfigById).mockRejectedValueOnce(new Error('DB down'));
    const res = await supertest(buildApp())
      .post(`/rewards/${VALID_REWARD_ID}/pricing`)
      .type('form')
      .send({ config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' });
    expect(res.headers.location).toBe('/channel-points?error=save_failed');
  });
});

describe('pricing saves and deletes of one reward share a slot', () => {
  it('holds a second save until the first has written its config', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const gate = deferred();
    vi.mocked(updatePricingConfigById).mockImplementationOnce(() => gate.promise.then(() => true));
    const form = { config_id: '5', enabled: 'on', base_cost: '100', max_multiplier: '2', curve: '1' };
    const app = buildApp();
    const started: Promise<unknown>[] = [];
    try {
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send(form).then((r) => r));
      await waitFor(() => expect(updatePricingConfigById).toHaveBeenCalledTimes(1));
      const lookupsBefore = vi.mocked(getCustomReward).mock.calls.length;
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send(form).then((r) => r));
      await new Promise((r) => setTimeout(r, 30));
      expect(getCustomReward).toHaveBeenCalledTimes(lookupsBefore); // the second has not looked up the cooldown yet
    } finally {
      gate.resolve();
      await Promise.allSettled(started);
    }
    expect(updatePricingConfigById).toHaveBeenCalledTimes(2);
  });

  it('holds a delete until an in-flight save has finished, so the save can\'t recreate the config afterwards', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const gate = deferred();
    vi.mocked(updatePricingConfigById).mockImplementationOnce(() => gate.promise.then(() => true));
    const app = buildApp();
    const started: Promise<unknown>[] = [];
    try {
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send({ config_id: '5', enabled: 'on', base_cost: '100', max_multiplier: '2', curve: '1' }).then((r) => r));
      await waitFor(() => expect(updatePricingConfigById).toHaveBeenCalledTimes(1));
      started.push(supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`).then((r) => r));
      await new Promise((r) => setTimeout(r, 30));
      expect(resetAndDeletePricing).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await Promise.allSettled(started);
    }
    expect(resetAndDeletePricing).toHaveBeenCalledTimes(1);
  });
});

describe('POST /rewards/:twitchRewardId/pricing/delete', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`);
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
  });

  it('redirects with error for an invalid reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post('/rewards/not-a-uuid/pricing/delete');
    expect(res.headers.location).toBe('/channel-points?error=invalid_reward_id');
  });

  it('disables pricing and redirects to success', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`);
    expect(res.headers.location).toBe('/channel-points?success=pricing_deleted');
    expect(resetAndDeletePricing).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, undefined, { keepCost: false });
  });

  it('names the config the page showed, and says so when the reward has another one now', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(resetAndDeletePricing).mockResolvedValue(false);
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`).type('form').send({ config_id: '5' });
    expect(resetAndDeletePricing).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, 5, { keepCost: false });
    expect(res.headers.location).toBe('/channel-points?error=pricing_changed');
  });

  it('redirects with delete_failed when resetAndDeletePricing throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(resetAndDeletePricing).mockRejectedValueOnce(new Error('DB down'));
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`);
    expect(res.headers.location).toBe('/channel-points?error=delete_failed');
  });
});

describe('POST /settings/pricing', () => {
  it('redirects with error when user is not a streamer', async () => {
    const res = await supertest(buildApp(USER))
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '30', time_to_max_multiplier: '2' });
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
    expect(savePricingSettingsForStreamer).not.toHaveBeenCalled();
  });

  it('rejects an invalid half_life_minutes', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '0', time_to_max_multiplier: '2' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_settings');
  });

  it('rejects a half_life_minutes so small it would round down to 0 seconds', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '0.001', time_to_max_multiplier: '2' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_settings');
    expect(savePricingSettingsForStreamer).not.toHaveBeenCalled();
  });

  it('rejects an invalid time_to_max_multiplier', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '30', time_to_max_multiplier: '0' });
    expect(res.headers.location).toBe('/channel-points?error=invalid_settings');
  });

  it('saves the settings converted to seconds and redirects to success', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const res = await supertest(buildApp())
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '30', time_to_max_multiplier: '2' });
    expect(res.headers.location).toBe('/channel-points?success=pricing_settings_saved');
    expect(savePricingSettingsForStreamer).toHaveBeenCalledWith(MOCK_STREAMER.id, { half_life_seconds: 1800, time_to_max_multiplier: 2 });
  });

  it('redirects with save_failed when savePricingSettingsForStreamer throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(savePricingSettingsForStreamer).mockRejectedValueOnce(new Error('DB down'));
    const res = await supertest(buildApp())
      .post('/settings/pricing')
      .type('form')
      .send({ half_life_minutes: '30', time_to_max_multiplier: '2' });
    expect(res.headers.location).toBe('/channel-points?error=save_failed');
  });
});

describe('a save is bound to the config its page showed', () => {
  const form = { enabled: 'on', base_cost: '100', max_multiplier: '2', curve: '1' };

  /** Posts the pricing form of the test reward. */
  const save = async (extra: Record<string, string>) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    return supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send({ ...form, ...extra });
  };

  it('is refused when that row is gone or was replaced, so Disable Pricing stays final', async () => {
    vi.mocked(updatePricingConfigById).mockResolvedValue(false);
    const res = await save({ config_id: '5' });
    expect(res.headers.location).toBe('/channel-points?error=pricing_removed');
    expect(insertPricingConfig).not.toHaveBeenCalled();
    expect(applyDecayTick).not.toHaveBeenCalled();
  });

  it('creates a config from the setup form, with the default cooldown when none can be read', async () => {
    vi.mocked(getCustomReward).mockResolvedValue(null);
    const res = await save({ config_create: '1' });
    expect(res.headers.location).toBe('/channel-points?success=pricing_saved');
    expect(insertPricingConfig).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({ cooldown_seconds: 60 }));
    expect(updatePricingConfigById).not.toHaveBeenCalled();
  });

  it('refuses a second setup of the same reward', async () => {
    vi.mocked(insertPricingConfig).mockResolvedValue(false);
    const res = await save({ config_create: '1' });
    expect(res.headers.location).toBe('/channel-points?error=pricing_changed');
  });

  it('refuses a page with no marker, from before the change', async () => {
    const res = await save({});
    expect(res.headers.location).toBe('/channel-points?error=pricing_changed');
    expect(updatePricingConfigById).not.toHaveBeenCalled();
    expect(insertPricingConfig).not.toHaveBeenCalled();
  });
});

describe('blank pricing fields', () => {
  const BLANK = { base_cost: '', max_multiplier: '', curve: '' };
  const save = (body: Record<string, string | string[]>) =>
    supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send(body);

  beforeEach(() => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getCustomReward).mockResolvedValue({ ...VALID_REWARD_TWITCH_DATA, cost: 750 } as any);
  });

  it('keep the stored values on an edit', async () => {
    expect((await save({ config_id: '5', ...BLANK })).headers.location).toBe('/channel-points?success=pricing_saved');
    expect(updatePricingConfigById).toHaveBeenCalledWith(5, MOCK_STREAMER.id, VALID_REWARD_ID, expect.objectContaining({
      base_cost: null, max_multiplier: null, curve: null, cooldown_seconds: 300,
    }));
  });

  it('start a first setup from the Twitch cost and the form defaults', async () => {
    expect((await save({ config_create: '1', ...BLANK })).headers.location).toBe('/channel-points?success=pricing_saved');
    expect(insertPricingConfig).toHaveBeenCalledWith(MOCK_STREAMER.id, VALID_REWARD_ID, {
      enabled: false, base_cost: 750, max_multiplier: 1, curve: 1, round_to_nearest: 0, cooldown_seconds: 300,
    });
  });

  it('refuse a first setup when the Twitch cost cannot be read, unless a base cost is given', async () => {
    vi.mocked(getCustomReward).mockResolvedValue(null);
    expect((await save({ config_create: '1', ...BLANK })).headers.location).toBe('/channel-points?error=no_twitch_cost');
    expect(insertPricingConfig).not.toHaveBeenCalled();
    expect((await save({ config_create: '1', ...BLANK, base_cost: '90' })).headers.location)
      .toBe('/channel-points?success=pricing_saved');
  });

  it('do not bring back pricing from a page whose config has since been disabled', async () => {
    vi.mocked(updatePricingConfigById).mockResolvedValue(false);
    expect((await save({ config_id: '5', ...BLANK })).headers.location).toBe('/channel-points?error=pricing_removed');
    expect(insertPricingConfig).not.toHaveBeenCalled();
  });

  it('still reject a field that is filled in but invalid, or sent twice', async () => {
    for (const body of [{ curve: '0' }, { base_cost: ['1', '2'] }]) {
      expect((await save({ config_id: '5', ...BLANK, ...body })).headers.location).toBe('/channel-points?error=invalid_config');
    }
  });
});

describe('a write that gives up on a locked row', () => {
  it('keeps the reward\'s slot until it has rejected', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    const stuck = deferred<boolean>();
    vi.mocked(updatePricingConfigById).mockReturnValueOnce(stuck.promise);
    const app = buildApp();
    const body = { config_id: '5', base_cost: '200', max_multiplier: '4', curve: '1.5' };
    const first = supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send(body).then((res) => res);
    await waitFor(() => expect(updatePricingConfigById).toHaveBeenCalledTimes(1));
    const second = supertest(app).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send(body).then((res) => res);
    await waitFor(() => expect(getStreamerByDiscordId).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(updatePricingConfigById).toHaveBeenCalledTimes(1);

    stuck.reject(Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
    expect((await first).headers.location).toBe('/channel-points?error=save_failed');
    expect((await second).headers.location).toBe('/channel-points?success=pricing_saved');
  });
});

describe('pricing on the welcome reward', () => {
  it('is refused: the welcome switch owns its cost', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: true, rewardId: VALID_REWARD_ID, connectedAccountId: 'twitch123', ownsWelcomes: true, welcomeAccountId: 'twitch123' });
    const res = await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing`).type('form').send({ config_create: '1', base_cost: '5' });
    expect(res.headers.location).toBe('/channel-points?error=welcome_reward_managed');
    expect(insertPricingConfig).not.toHaveBeenCalled();
  });
});

describe('turning pricing off on the welcome reward', () => {
  it('leaves its cost alone', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(MOCK_STREAMER as any);
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: true, rewardId: VALID_REWARD_ID, connectedAccountId: 'twitch123', ownsWelcomes: true, welcomeAccountId: 'twitch123' });
    await supertest(buildApp()).post(`/rewards/${VALID_REWARD_ID}/pricing/delete`).type('form').send({});
    expect(resetAndDeletePricing).toHaveBeenCalledWith(123, VALID_REWARD_ID, undefined, { keepCost: true });
  });
});
