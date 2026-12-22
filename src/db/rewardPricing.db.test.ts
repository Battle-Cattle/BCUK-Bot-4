import { describe, it, expect } from 'vitest';
import {
  getPricingForReward, insertPricingConfig, updatePricingConfigById, deletePricingConfig, updatePricingCooldownForReward,
} from './rewardPricing';
import { getPool } from './pool';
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

  it('gives up on a locked row within seconds, and the write never lands afterwards', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await insertPricingConfig(streamerId, 'rwd-3', config);
    const holder = await getPool().getConnection();
    try {
      await holder.beginTransaction();
      await holder.execute('UPDATE reward_pricing SET cooldown_seconds = 111 WHERE streamer_id = ?', [streamerId]);
      const started = Date.now();
      await expect(updatePricingCooldownForReward(streamerId, 'rwd-3', 999)).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
      // The 5s lock wait, with room for a slow runner: well short of the server's default 50s or a doubled wait.
      expect(Date.now() - started).toBeLessThan(9_000);
      await holder.commit();
    } finally {
      // Does nothing after the commit; after a failed assertion it frees the row, so cleanup isn't blocked.
      // A connection that can't roll back is destroyed, so it can't go back to the pool still holding the row.
      await holder.rollback().then(() => holder.release(), () => holder.destroy());
    }
    expect((await getPricingForReward(streamerId, 'rwd-3'))!.cooldown_seconds).toBe(111);
  }, 20_000);

  it('keeps each stored value an edit leaves blank', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await insertPricingConfig(streamerId, 'rwd-4', config);
    const row = (await getPricingForReward(streamerId, 'rwd-4'))!; // inserted above
    await updatePricingConfigById(row.id, streamerId, 'rwd-4', {
      ...config, base_cost: null, cooldown_seconds: null, max_multiplier: null, curve: null,
    });
    await expect(getPricingForReward(streamerId, 'rwd-4')).resolves.toMatchObject({
      base_cost: 200, cooldown_seconds: 300, max_multiplier: 4, curve: 1.5,
    });
  });
});
