import { describe, it, expect } from 'vitest';
import { getPricingForReward, insertPricingConfig, updatePricingConfigById, deletePricingConfig } from './rewardPricing';
import { insertRow } from '../test-utils/realDbRows';

// A pricing config's identity against a real MySQL (npm run test:db): the matched-row count of an unchanged save, the
// duplicate key of a second setup and row ids that are never reused, which a mocked pool can't show.

const config = { enabled: true, base_cost: 200, cooldown_seconds: 300, max_multiplier: 4, curve: 1.5, round_to_nearest: 0 };

describe('reward pricing identity (real MySQL)', () => {
  it('creates once, and saves identical values again', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await expect(insertPricingConfig(streamerId, 'rwd-1', config)).resolves.toBe(true);
    await expect(insertPricingConfig(streamerId, 'rwd-1', { ...config, base_cost: 999 })).resolves.toBe(false);
    const row = (await getPricingForReward(streamerId, 'rwd-1'))!; // inserted above
    expect(row.base_cost).toBe(200);
    await expect(updatePricingConfigById(row.id, streamerId, 'rwd-1', config)).resolves.toBe(true);
    await expect(updatePricingConfigById(row.id, streamerId, 'rwd-1', { ...config, cooldown_seconds: null })).resolves.toBe(true);
    expect((await getPricingForReward(streamerId, 'rwd-1'))!.cooldown_seconds).toBe(300);
  });

  it('does not let a save for a deleted config touch the one set up after it', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await insertPricingConfig(streamerId, 'rwd-2', config);
    const old = (await getPricingForReward(streamerId, 'rwd-2'))!; // inserted above
    await deletePricingConfig(old.id, streamerId);
    await expect(updatePricingConfigById(old.id, streamerId, 'rwd-2', config)).resolves.toBe(false);
    await expect(getPricingForReward(streamerId, 'rwd-2')).resolves.toBeNull();
    await insertPricingConfig(streamerId, 'rwd-2', config);
    await expect(updatePricingConfigById(old.id, streamerId, 'rwd-2', { ...config, base_cost: 999 })).resolves.toBe(false);
    expect((await getPricingForReward(streamerId, 'rwd-2'))!.base_cost).toBe(200);
  });
});
