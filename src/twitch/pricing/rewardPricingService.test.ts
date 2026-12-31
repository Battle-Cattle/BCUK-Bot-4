import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getPricingForReward: vi.fn(),
  recordPricingUpdate: vi.fn(),
  recordPricingHistory: vi.fn(),
  markPricingUnsupported: vi.fn(),
  deletePricingConfig: vi.fn(),
  getPricingSettingsForStreamer: vi.fn(),
  getStreamerById: vi.fn(),
  getRedemptionProgress: vi.fn(),
  markRedemptionEffect: vi.fn(),
  deleteRewardOfflinePauseRow: vi.fn(),
}));

vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return {
    updateRewardCost: vi.fn(), deleteCustomReward: vi.fn(), TwitchRewardUnsupportedError, TwitchRewardAuthError,
  };
});

import {
  getPricingForReward, recordPricingUpdate, recordPricingHistory, markPricingUnsupported, deletePricingConfig,
  getPricingSettingsForStreamer, getStreamerById, getRedemptionProgress, markRedemptionEffect, deleteRewardOfflinePauseRow,
} from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { updateRewardCost, deleteCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from '../twitchRewardsApi';
import {
  applyRedemptionPricing, applyDecayTick, resetAndDeletePricing, deleteRewardAndPricing, revertRedemptionPricing,
  registerRewardPricingRuntime, cancelPendingRedemptionPushes,
} from './rewardPricingService';
import { __resetPushRateLimiterForTests, __pushRateLimiterSizeForTests } from './rewardPricePush';

const settings = { half_life_seconds: 1800, time_to_max_multiplier: 2 };
const streamer = { id: 1, twitch_user_id: 'bc1', eventsub_access_token: 'tok' } as any;

function makeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 1,
    streamer_id: 1,
    twitch_reward_id: 'rwd1',
    enabled: true,
    base_cost: 200,
    cooldown_seconds: 300,
    max_multiplier: 4,
    curve: 1.5,
    round_to_nearest: 0,
    demand: 0,
    demand_updated_at: String(Date.now()),
    last_pushed_cost: null,
    last_redemption_id: null,
    twitch_unsupported: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPricingSettingsForStreamer).mockResolvedValue(settings);
  vi.mocked(getRedemptionProgress).mockReset().mockResolvedValue(null);
  vi.mocked(markRedemptionEffect).mockReset().mockResolvedValue(undefined);
  vi.mocked(getStreamerById).mockResolvedValue(streamer);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(recordPricingHistory).mockResolvedValue(undefined);
  vi.mocked(deletePricingConfig).mockResolvedValue(undefined);
  // clearAllMocks() resets call history but not mockResolvedValue/mockRejectedValue
  // implementations, so reset this explicitly — otherwise a test that rejects
  // updateRewardCost without ...Once leaks that rejection into later tests.
  vi.mocked(updateRewardCost).mockResolvedValue(undefined);
  vi.mocked(deleteCustomReward).mockResolvedValue(undefined);
  // The push rate limiter's last-pushed-at cache is module-level state that would
  // otherwise leak between tests (e.g. a push in one test silently rate-limiting
  // the next test's push, since both use the same default reward key).
  __resetPushRateLimiterForTests();
  // Deferred post-redemption pushes are module-level timers too.
  cancelPendingRedemptionPushes();
});

describe('revertRedemptionPricing', () => {
  it('no-ops when the reward has no enabled pricing config', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ enabled: false }));
    await revertRedemptionPricing(1, 'rwd1', Date.now());
    expect(recordPricingUpdate).not.toHaveBeenCalled();
  });

  it('takes the redemption increment back off demand and pushes the lowered price', async () => {
    // cooldown 300 / (2 × 1800) → increment 1/12; a just-applied increment on top of 0.25 demand.
    const now = Date.now();
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.25 + 1 / 12, demand_updated_at: String(now), last_pushed_cost: 999, last_redemption_id: 'redemption-1',
    }));
    await revertRedemptionPricing(1, 'rwd1', now);

    expect(updateRewardCost).toHaveBeenCalledWith('bc1', 'rwd1', expect.any(Number), 'user-token');
    const fields = vi.mocked(recordPricingUpdate).mock.calls[0]![2];
    expect(fields.demand).toBeCloseTo(0.25, 3);
    // The revert isn't a redemption: it leaves the idempotency key alone and writes no ledger flag.
    expect(fields.lastRedemptionId).toBe('redemption-1');
    expect(fields.pricingAppliedRedemptionId).toBeNull();
    expect(getRedemptionProgress).not.toHaveBeenCalled();
  });
});

describe('applyRedemptionPricing', () => {
  it('no-ops (no DB write, no Twitch call) when no pricing config exists', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).not.toHaveBeenCalled();
  });

  it('no-ops when pricing is disabled for the reward', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ enabled: false }));
    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).not.toHaveBeenCalled();
  });

  it('records the new demand straight away but defers the Twitch push of the raised price', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      expect(updateRewardCost).not.toHaveBeenCalled();
      // last_pushed_cost stays as it was until the deferred push actually lands.
      expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
        demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
        lastPushedCost: null, lastRedemptionId: 'redemption-1', pricingAppliedRedemptionId: 'redemption-1',
      });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(updateRewardCost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(updateRewardCost).toHaveBeenCalledWith('bc1', 'rwd1', expect.any(Number), 'user-token');
      expect(recordPricingUpdate).toHaveBeenLastCalledWith(1, 'rwd1', expect.objectContaining({
        lastPushedCost: expect.any(Number), pricingAppliedRedemptionId: null,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces a burst of redemptions on one reward into a single deferred push', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      await vi.advanceTimersByTimeAsync(3_000);
      await applyRedemptionPricing(1, 'rwd1', 'redemption-2');
      // Fires 5s after the first redemption, not pushed back by the second.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(updateRewardCost).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(updateRewardCost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a decay tick inside the delay push the raised price early', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      await vi.advanceTimersByTimeAsync(2_000);
      await applyDecayTick(1, 'rwd1'); // a scheduler tick landing inside the delay
      expect(updateRewardCost).not.toHaveBeenCalled();
      expect(recordPricingUpdate).toHaveBeenLastCalledWith(1, 'rwd1', expect.objectContaining({ lastPushedCost: null }));

      await vi.advanceTimersByTimeAsync(3_000);
      expect(updateRewardCost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still pushes a revert immediately while a redemption push is pending', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0.5, last_pushed_cost: 999 }));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      await revertRedemptionPricing(1, 'rwd1', now);
      expect(updateRewardCost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs (rather than throws) when the deferred push fails', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValueOnce(makeRow({ demand: 0, last_pushed_cost: null }))
        .mockRejectedValueOnce(new Error('db down'));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updateRewardCost).not.toHaveBeenCalled();
      expect(recordPricingUpdate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a pending deferred push when cancelled', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
      await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
      cancelPendingRedemptionPushes();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(updateRewardCost).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks the reward unsupported and disables it on a 403, without recording demand or history', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(updateRewardCost).mockRejectedValueOnce(new TwitchRewardUnsupportedError('403'));
    await applyDecayTick(1, 'rwd1');
    expect(markPricingUnsupported).toHaveBeenCalledWith(1, 'rwd1');
    expect(recordPricingUpdate).not.toHaveBeenCalled();
    expect(recordPricingHistory).not.toHaveBeenCalled();
  });

  it('records a price history point using the row id, computed cost, and demand', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42, demand: 0, last_pushed_cost: null }));
    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    expect(recordPricingHistory).toHaveBeenCalledWith(42, expect.any(Number), expect.any(Number), expect.any(Number));
  });

  it('does not fail the sync when recording history throws', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(recordPricingHistory).mockRejectedValueOnce(new Error('history db down'));
    await expect(applyRedemptionPricing(1, 'rwd1', 'redemption-1')).resolves.toBeUndefined();
    expect(recordPricingUpdate).toHaveBeenCalled();
  });

  it('on a 401, does not mark the reward unsupported but still persists the recalculated demand', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(updateRewardCost).mockRejectedValueOnce(new TwitchRewardAuthError('401'));
    await applyDecayTick(1, 'rwd1');
    expect(markPricingUnsupported).not.toHaveBeenCalled();
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: null, lastRedemptionId: null, pricingAppliedRedemptionId: null,
    });
  });

  it('skips the Twitch call when the recomputed price equals last_pushed_cost', async () => {
    // demand pinned at 1 (max), last_pushed_cost already at the max price -> redemption increment
    // still saturates at demand=1, so price stays the same as last_pushed_cost.
    const maxPrice = Math.round(200 * (1 + Math.pow(1, 1.5) * 4)); // 1000
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 1, demand_updated_at: String(Date.now()), last_pushed_cost: maxPrice }));
    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: maxPrice, lastRedemptionId: 'redemption-1', pricingAppliedRedemptionId: 'redemption-1',
    });
  });

  it('swallows a Twitch push failure but still persists the recalculated demand', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(updateRewardCost).mockRejectedValueOnce(new Error('Twitch down'));
    await expect(applyDecayTick(1, 'rwd1')).resolves.toBeUndefined();
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: null, lastRedemptionId: null, pricingAppliedRedemptionId: null,
    });
  });

  it('skips the push (but still persists demand) when no valid token is available', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(getValidToken).mockResolvedValue(null);
    await applyDecayTick(1, 'rwd1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: null, lastRedemptionId: null, pricingAppliedRedemptionId: null,
    });
  });

  it('serializes two concurrent calls on the same reward key', async () => {
    const order: string[] = [];
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });

    vi.mocked(getPricingForReward).mockImplementation(async () => {
      order.push('read');
      if (order.filter((o) => o === 'read').length === 1) {
        await firstGate; // first call blocks here until released
      }
      return makeRow({ demand: 0, last_pushed_cost: null });
    });
    vi.mocked(recordPricingUpdate).mockImplementation(async () => {
      order.push('write');
    });

    const first = applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    const second = applyRedemptionPricing(1, 'rwd1', 'redemption-1'); // same key — must wait for first to finish

    // Give the second call a chance to run if it were (incorrectly) not serialized.
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['read']); // second call's read hasn't happened yet — it's queued behind the first

    resolveFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['read', 'write', 'read', 'write']);
  });

  it('does not serialize calls on different reward keys', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    await Promise.all([
      applyRedemptionPricing(1, 'rwd1', 'redemption-1'),
      applyRedemptionPricing(1, 'rwd2', 'redemption-2'),
    ]);
    expect(recordPricingUpdate).toHaveBeenCalledTimes(2);
  });
});

describe('redemption idempotency', () => {
  it('no-ops entirely (no Twitch call, no DB write) when the redemption id matches last_redemption_id', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0, last_pushed_cost: null, last_redemption_id: 'redemption-1',
    }));

    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');

    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).not.toHaveBeenCalled();
    expect(recordPricingHistory).not.toHaveBeenCalled();
  });

  it('applies the increment normally when the redemption id differs from last_redemption_id', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0, last_pushed_cost: null, last_redemption_id: 'redemption-1',
    }));

    await applyRedemptionPricing(1, 'rwd1', 'redemption-2');

    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: null, lastRedemptionId: 'redemption-2', pricingAppliedRedemptionId: 'redemption-2',
    });
  });

  it('retrying the same redemption id after a first attempt succeeded is a no-op', async () => {
    let currentRow: any = makeRow({ demand: 0, last_pushed_cost: null });
    vi.mocked(getPricingForReward).mockImplementation(async () => currentRow);
    vi.mocked(recordPricingUpdate).mockImplementation(async (_streamerId, _rewardId, fields) => {
      currentRow = {
        ...currentRow,
        demand: fields.demand,
        demand_updated_at: String(fields.demandUpdatedAtMs),
        last_pushed_cost: fields.lastPushedCost,
        last_redemption_id: fields.lastRedemptionId,
      };
    });

    await applyRedemptionPricing(1, 'rwd1', 'redemption-1'); // first attempt succeeds
    await applyRedemptionPricing(1, 'rwd1', 'redemption-1'); // retry of the same redemption

    expect(recordPricingUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not re-apply an older redemption the ledger records as priced, after a newer one moved last_redemption_id', async () => {
    // A's pricing committed (with its ledger flag) but a later step failed; B then priced the same
    // reward, so last_redemption_id no longer names A. The ledger flag must still stop A's retry.
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0.5, last_pushed_cost: null, last_redemption_id: 'redemption-B' }));
    vi.mocked(getRedemptionProgress).mockResolvedValue({ dashboardRecorded: true, pricingApplied: true, welcomeVerdict: null, handled: false });

    await applyRedemptionPricing(1, 'rwd1', 'redemption-A');

    expect(getRedemptionProgress).toHaveBeenCalledWith('redemption-A');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).not.toHaveBeenCalled();
  });

  it('backfills the ledger flag when only last_redemption_id recognises the redemption, so a later retry after a newer redemption stays a no-op', async () => {
    // A was priced before the ledger existed (or its ledger write was lost): only last_redemption_id knows.
    let currentRow: any = makeRow({ demand: 0.5, last_pushed_cost: null, last_redemption_id: 'redemption-A' });
    const pricedInLedger = new Set<string>();
    vi.mocked(getPricingForReward).mockImplementation(async () => currentRow);
    vi.mocked(markRedemptionEffect).mockImplementation(async (id) => { pricedInLedger.add(id); });
    vi.mocked(getRedemptionProgress).mockImplementation(async (id) => (
      pricedInLedger.has(id) ? { dashboardRecorded: true, pricingApplied: true, welcomeVerdict: null, handled: false } : null
    ));
    vi.mocked(recordPricingUpdate).mockImplementation(async (_s, _r, fields) => {
      if (fields.pricingAppliedRedemptionId) pricedInLedger.add(fields.pricingAppliedRedemptionId);
      currentRow = { ...currentRow, last_redemption_id: fields.lastRedemptionId };
    });

    await applyRedemptionPricing(1, 'rwd1', 'redemption-A'); // retry of A: skipped, flag backfilled
    expect(markRedemptionEffect).toHaveBeenCalledWith('redemption-A', 1, 'pricing_applied');
    expect(recordPricingUpdate).not.toHaveBeenCalled();

    await applyRedemptionPricing(1, 'rwd1', 'redemption-B'); // B moves last_redemption_id
    expect(recordPricingUpdate).toHaveBeenCalledTimes(1);

    await applyRedemptionPricing(1, 'rwd1', 'redemption-A'); // another retry of A: still a no-op
    expect(recordPricingUpdate).toHaveBeenCalledTimes(1);
  });

  it('prices a redemption the ledger has no pricing record for', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null, last_redemption_id: 'redemption-B' }));
    vi.mocked(getRedemptionProgress).mockResolvedValue({ dashboardRecorded: true, pricingApplied: false, welcomeVerdict: null, handled: false });

    await applyRedemptionPricing(1, 'rwd1', 'redemption-A');

    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', expect.objectContaining({ pricingAppliedRedemptionId: 'redemption-A' }));
  });

  it('does not consult the ledger on a decay-only tick', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0.5, last_pushed_cost: null }));
    await applyDecayTick(1, 'rwd1');
    expect(getRedemptionProgress).not.toHaveBeenCalled();
  });

  it('persists a decay-only tick without touching an existing last_redemption_id', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.5, demand_updated_at: String(Date.now() - 300_000), last_pushed_cost: null, last_redemption_id: 'redemption-1',
    }));

    await applyDecayTick(1, 'rwd1');

    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: expect.any(Number), lastRedemptionId: 'redemption-1', pricingAppliedRedemptionId: null,
    });
  });
});

describe('applyDecayTick', () => {
  it('applies decay without the redemption increment', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.5,
      demand_updated_at: String(Date.now() - 300_000), // 300s elapsed
      last_pushed_cost: null,
    }));
    await applyDecayTick(1, 'rwd1');
    const [, , fieldsArg] = vi.mocked(recordPricingUpdate).mock.calls[0]!;
    const demandArg = fieldsArg.demand;
    // decay(0.5, ~300s elapsed, half_life=1800s) = 0.5 * 2^(-300/1800)
    expect(demandArg).toBeCloseTo(0.5 * Math.pow(2, -300 / 1800), 2);
  });

  it('fetches settings itself when no settingsHint is passed', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0.5, last_pushed_cost: null }));
    await applyDecayTick(1, 'rwd1');
    expect(getPricingSettingsForStreamer).toHaveBeenCalledWith(1);
  });

  it('uses the provided settingsHint instead of fetching settings', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.5,
      demand_updated_at: String(Date.now() - 300_000),
      last_pushed_cost: null,
    }));
    const hintSettings = { half_life_seconds: 60, time_to_max_multiplier: 2 };

    await applyDecayTick(1, 'rwd1', hintSettings);

    expect(getPricingSettingsForStreamer).not.toHaveBeenCalled();
    const [, , fieldsArg] = vi.mocked(recordPricingUpdate).mock.calls[0]!;
    const demandArg = fieldsArg.demand;
    // decay(0.5, ~300s elapsed, half_life=60s from the hint, not the default 1800s) ≈ 0
    expect(demandArg).toBeCloseTo(0.5 * Math.pow(2, -300 / 60), 4);
  });
});

describe('round_to_nearest', () => {
  it('pushes the price rounded to the configured step, not the raw computed price', async () => {
    // decay-only tick (no redemption increment) with elapsed~0 keeps demand pinned at exactly 0.5.
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.5, demand_updated_at: String(Date.now()), last_pushed_cost: null, round_to_nearest: 10,
    }));
    await applyDecayTick(1, 'rwd1');
    // raw price at demand=0.5 (base_cost=200, max_multiplier=4, curve=1.5) is 482.84,
    // which rounds to 480 at round_to_nearest=10 (see rewardPricingMath.test.ts).
    expect(updateRewardCost).toHaveBeenCalledWith('bc1', 'rwd1', 480, 'user-token');
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: 480, lastRedemptionId: null, pricingAppliedRedemptionId: null,
    });
  });

  it('skips the Twitch push (but still persists demand) when the rounded price matches last_pushed_cost, even though the underlying demand has changed', async () => {
    // demand=0.5 (raw 482.84) and demand=0.55 (raw 526.32) both round to 500 at
    // round_to_nearest=100 — the update should only fire once the *rounded* price moves.
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({
      demand: 0.55, demand_updated_at: String(Date.now()), last_pushed_cost: 500, round_to_nearest: 100,
    }));
    await applyDecayTick(1, 'rwd1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(recordPricingUpdate).toHaveBeenCalledWith(1, 'rwd1', {
      demand: expect.any(Number), demandUpdatedAtMs: expect.any(Number),
      lastPushedCost: 500, lastRedemptionId: null, pricingAppliedRedemptionId: null,
    });
  });
});

describe('resetAndDeletePricing', () => {
  it('deletes the config, then resets the Twitch cost to its base_cost', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42, base_cost: 200 }));
    await resetAndDeletePricing(1, 'rwd1');
    expect(updateRewardCost).toHaveBeenCalledWith('bc1', 'rwd1', 200, 'user-token');
    expect(deletePricingConfig).toHaveBeenCalledWith(42, 1);
    const [resetOrder] = vi.mocked(updateRewardCost).mock.invocationCallOrder;
    const [deleteOrder] = vi.mocked(deletePricingConfig).mock.invocationCallOrder;
    expect(deleteOrder).toBeLessThan(resetOrder!);
  });

  it('deletes the config without touching the cost when asked to keep it', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42 }));
    await resetAndDeletePricing(1, 'rwd1', undefined, { keepCost: true });
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(deletePricingConfig).toHaveBeenCalledWith(42, 1);
  });

  it('skips the reset (but still deletes) when the reward is marked unsupported', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42, twitch_unsupported: true }));
    await resetAndDeletePricing(1, 'rwd1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(deletePricingConfig).toHaveBeenCalledWith(42, 1);
  });

  it('no-ops entirely when no pricing config exists for the reward', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await resetAndDeletePricing(1, 'rwd1');
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(deletePricingConfig).not.toHaveBeenCalled();
  });

  it('removes only the named config, leaving one set up since alone', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 43 }));
    await expect(resetAndDeletePricing(1, 'rwd1', 42)).resolves.toBe(false);
    expect(updateRewardCost).not.toHaveBeenCalled();
    expect(deletePricingConfig).not.toHaveBeenCalled();
    await expect(resetAndDeletePricing(1, 'rwd1', 43)).resolves.toBe(true);
    expect(updateRewardCost).toHaveBeenCalledWith('bc1', 'rwd1', makeRow().base_cost, 'user-token');
    expect(deletePricingConfig).toHaveBeenCalledWith(43, 1);
  });

  it('succeeds when a named config is already gone', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await expect(resetAndDeletePricing(1, 'rwd1', 42)).resolves.toBe(true);
  });

  it('leaves the Twitch cost alone when the config cannot be deleted', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42 }));
    vi.mocked(deletePricingConfig).mockRejectedValueOnce(new Error('lock wait'));
    await expect(resetAndDeletePricing(1, 'rwd1')).rejects.toThrow('lock wait');
    expect(updateRewardCost).not.toHaveBeenCalled();
  });

  it('still deletes when the Twitch reset fails', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42 }));
    vi.mocked(updateRewardCost).mockRejectedValueOnce(new Error('twitch down'));
    await expect(resetAndDeletePricing(1, 'rwd1')).resolves.toBe(true);
    expect(deletePricingConfig).toHaveBeenCalledWith(42, 1);
  });

  it('serializes with a concurrent applyDecayTick on the same reward key', async () => {
    const order: string[] = [];
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });

    vi.mocked(getPricingForReward).mockImplementation(async () => {
      order.push('read');
      if (order.filter((o) => o === 'read').length === 1) {
        await firstGate; // the decay tick's read blocks here until released
      }
      return makeRow();
    });
    vi.mocked(deletePricingConfig).mockImplementation(async () => {
      order.push('delete');
    });
    vi.mocked(recordPricingUpdate).mockImplementation(async () => {
      order.push('write');
    });

    const decayTick = applyDecayTick(1, 'rwd1');
    const del = resetAndDeletePricing(1, 'rwd1'); // same key — must wait for the decay tick to finish

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['read']); // the delete's read hasn't happened yet — it's queued behind the decay tick

    resolveFirst();
    await Promise.all([decayTick, del]);
    expect(order).toEqual(['read', 'write', 'read', 'delete']);
  });
});

describe('deleteRewardAndPricing', () => {
  it('deletes the reward on Twitch, then deletes the local pricing config', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42 }));
    await deleteRewardAndPricing(1, 'rwd1');
    expect(deleteCustomReward).toHaveBeenCalledWith('bc1', 'rwd1', 'user-token');
    expect(deletePricingConfig).toHaveBeenCalledWith(42, 1);
    const [deleteRewardOrder] = vi.mocked(deleteCustomReward).mock.invocationCallOrder;
    const [deleteConfigOrder] = vi.mocked(deletePricingConfig).mock.invocationCallOrder;
    expect(deleteRewardOrder).toBeLessThan(deleteConfigOrder!);
  });

  it('also deletes the reward\'s offline pause ledger row, after the Twitch delete', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await deleteRewardAndPricing(1, 'rwd1');
    expect(deleteRewardOfflinePauseRow).toHaveBeenCalledWith(1, 'rwd1');
    expect(vi.mocked(deleteCustomReward).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(deleteRewardOfflinePauseRow).mock.invocationCallOrder[0]!);
  });

  it('still succeeds when the ledger row cannot be deleted (the reward is already gone from Twitch)', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    vi.mocked(deleteRewardOfflinePauseRow).mockRejectedValueOnce(new Error('db down'));
    await expect(deleteRewardAndPricing(1, 'rwd1')).resolves.toBeUndefined();
  });

  it('deletes the reward on Twitch without touching the local config when none exists', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await deleteRewardAndPricing(1, 'rwd1');
    expect(deleteCustomReward).toHaveBeenCalledWith('bc1', 'rwd1', 'user-token');
    expect(deletePricingConfig).not.toHaveBeenCalled();
  });

  it('throws (and does not delete the local config) when no valid token is available', async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    await expect(deleteRewardAndPricing(1, 'rwd1')).rejects.toThrow();
    expect(deleteCustomReward).not.toHaveBeenCalled();
    expect(deletePricingConfig).not.toHaveBeenCalled();
  });

  it('propagates a 403 from Twitch (reward not created by this app) without deleting the local config or ledger row', async () => {
    vi.mocked(deleteCustomReward).mockRejectedValueOnce(new TwitchRewardUnsupportedError('403'));
    await expect(deleteRewardAndPricing(1, 'rwd1')).rejects.toBeInstanceOf(TwitchRewardUnsupportedError);
    expect(deletePricingConfig).not.toHaveBeenCalled();
    expect(deleteRewardOfflinePauseRow).not.toHaveBeenCalled();
  });

  it('serializes with a concurrent applyRedemptionPricing on the same reward key', async () => {
    const order: string[] = [];
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });

    vi.mocked(getPricingForReward).mockImplementation(async () => {
      order.push('read');
      if (order.filter((o) => o === 'read').length === 1) {
        await firstGate; // the redemption's read blocks here until released
      }
      return makeRow({ id: 42, demand: 0, last_pushed_cost: null });
    });
    vi.mocked(recordPricingUpdate).mockImplementation(async () => {
      order.push('write');
    });
    vi.mocked(deletePricingConfig).mockImplementation(async () => {
      order.push('delete');
    });

    const redemption = applyRedemptionPricing(1, 'rwd1', 'redemption-1');
    const del = deleteRewardAndPricing(1, 'rwd1'); // same key — must wait for the redemption to finish

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['read']); // the delete's read hasn't happened yet — it's queued behind the redemption

    resolveFirst();
    await Promise.all([redemption, del]);
    expect(order).toEqual(['read', 'write', 'read', 'delete']);
  });
});

describe('push rate limiting', () => {
  it('does not push to Twitch again for the same reward within the rate-limit window, but still persists demand both times', async () => {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));

    await applyDecayTick(1, 'rwd1');
    await applyDecayTick(1, 'rwd1'); // same reward, moments later — within the 5s window

    expect(updateRewardCost).toHaveBeenCalledTimes(1);
    expect(recordPricingUpdate).toHaveBeenCalledTimes(2);
  });

  it('does not rate-limit a different reward for the same streamer', async () => {
    vi.mocked(getPricingForReward).mockImplementation(async (_streamerId, twitchRewardId) =>
      makeRow({ twitch_reward_id: twitchRewardId, demand: 0, last_pushed_cost: null }));

    await applyDecayTick(1, 'rwd1');
    await applyDecayTick(1, 'rwd2');

    expect(updateRewardCost).toHaveBeenCalledTimes(2);
  });

  it('pushes again once the rate-limit window has elapsed', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));

      await applyDecayTick(1, 'rwd1');
      expect(updateRewardCost).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await applyDecayTick(1, 'rwd1');
      expect(updateRewardCost).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('live pricing update push', () => {
  it('pushes the computed cost and demand to the registered runtime after a successful sync', async () => {
    const pushPricingUpdate = vi.fn();
    registerRewardPricingRuntime({ pushPricingUpdate });
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));

    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');

    expect(pushPricingUpdate).toHaveBeenCalledWith(1, {
      rewardId: 'rwd1', cost: expect.any(Number), demand: expect.any(Number), recordedAt: expect.any(Number),
    });
  });

  it('still pushes the live update when recording price history fails', async () => {
    const pushPricingUpdate = vi.fn();
    registerRewardPricingRuntime({ pushPricingUpdate });
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));
    vi.mocked(recordPricingHistory).mockRejectedValueOnce(new Error('history db down'));

    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');

    expect(pushPricingUpdate).toHaveBeenCalled();
  });

  it('does not push when the reward has no pricing config', async () => {
    const pushPricingUpdate = vi.fn();
    registerRewardPricingRuntime({ pushPricingUpdate });
    vi.mocked(getPricingForReward).mockResolvedValue(null);

    await applyRedemptionPricing(1, 'rwd1', 'redemption-1');

    expect(pushPricingUpdate).not.toHaveBeenCalled();
  });

  it('does not fail the sync when the runtime push throws', async () => {
    registerRewardPricingRuntime({
      pushPricingUpdate: () => { throw new Error('push failed'); },
    });
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ demand: 0, last_pushed_cost: null }));

    await expect(applyRedemptionPricing(1, 'rwd1', 'redemption-1')).resolves.toBeUndefined();
    expect(recordPricingUpdate).toHaveBeenCalled();
  });
});

describe('push rate limiter cleanup on delete', () => {
  /** Runs a decay tick that pushes a changed price, leaving a rate-limiter entry for the reward. */
  async function seedPushRecord(): Promise<void> {
    vi.mocked(getPricingForReward).mockResolvedValue(makeRow({ id: 42, demand: 0.5, last_pushed_cost: 999 }));
    await applyDecayTick(1, 'rwd1');
    expect(__pushRateLimiterSizeForTests()).toBe(1);
  }

  it('resetAndDeletePricing forgets the reward\'s last-push record', async () => {
    await seedPushRecord();
    await resetAndDeletePricing(1, 'rwd1');
    expect(__pushRateLimiterSizeForTests()).toBe(0);
  });

  it('deleteRewardAndPricing forgets the reward\'s last-push record', async () => {
    await seedPushRecord();
    await deleteRewardAndPricing(1, 'rwd1');
    expect(__pushRateLimiterSizeForTests()).toBe(0);
  });

  it('deleteRewardAndPricing forgets the record even when no pricing config row remains', async () => {
    await seedPushRecord();
    vi.mocked(getPricingForReward).mockResolvedValue(null);
    await deleteRewardAndPricing(1, 'rwd1');
    expect(__pushRateLimiterSizeForTests()).toBe(0);
  });

  it('keeps the record when the Twitch delete fails (the reward still exists)', async () => {
    await seedPushRecord();
    vi.mocked(deleteCustomReward).mockRejectedValueOnce(new Error('twitch down'));
    await expect(deleteRewardAndPricing(1, 'rwd1')).rejects.toThrow();
    expect(__pushRateLimiterSizeForTests()).toBe(1);
  });
});
