import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => {
  const getPool = vi.fn();
  return {
    getPool,
    runInTransaction: async (conn: any, work: () => Promise<unknown>) => {
      await conn.beginTransaction();
      try {
        const result = await work();
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    },
    withTransaction: async (work: (conn: unknown) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
  };
});
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  getPricingForReward,
  getPricingConfigById,
  getPricingConfigsForStreamer,
  getAllEnabledPricingRows,
  updatePricingConfigById,
  insertPricingConfig,
  recordPricingUpdate,
  deletePricingConfig,
  markPricingUnsupported,
  updatePricingCooldownForReward,
  getPricingSettingsForStreamer,
  getPricingSettingsForStreamers,
  savePricingSettingsForStreamer,
} from './rewardPricing';
import { makeMockPool, makeMockConnection, type MockPool } from '../test-utils/mockMysqlPool';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows/meta. */
function makePool(rows: unknown[] = [], meta: unknown = {}) {
  return makeMockPool({ rows, meta });
}

/** A pool whose dedicated connection resolves every statement to `header`, for the writes made with a short lock wait. */
function makeWritePool(header: unknown = { affectedRows: 1 }) {
  const connection = makeMockConnection({ execute: vi.fn().mockResolvedValue([header, []]) });
  const pool = makeMockPool({ connection });
  vi.mocked(getPool).mockReturnValue(pool as any);
  return pool;
}

/** The statements run on the write connection, without the ones that set and reset its lock wait. */
function writes(pool: MockPool): [string, unknown[]][] {
  return (pool._conn.execute.mock.calls as [string, unknown[]][]).filter(([sql]) => !sql.startsWith('SET SESSION'));
}

/** The statement at `index` of {@link writes}, failing the test when no such write was made. */
function write(pool: MockPool, index = 0): [string, unknown[]] {
  const statement = writes(pool)[index];
  if (!statement) throw new Error(`no write at index ${index}`);
  return statement;
}

/** Makes the next statement that isn't the lock-wait setting reject with `error`. */
function failNextWrite(pool: MockPool, error: Error) {
  let failed = false;
  pool._conn.execute.mockImplementation(async (sql: string) => {
    if (failed || sql.startsWith('SET SESSION')) return [{ affectedRows: 1 }, []];
    failed = true;
    throw error;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

const sampleRow = {
  id: 1,
  streamer_id: 7,
  twitch_reward_id: 'rwd-abc',
  enabled: 1,
  base_cost: 200,
  cooldown_seconds: 300,
  max_multiplier: '4.000',
  curve: '1.500',
  round_to_nearest: 0,
  demand: '0.500000',
  demand_updated_at: '1700000000000',
  last_pushed_cost: 400,
  last_redemption_id: 'redemption-abc',
  twitch_unsupported: 0,
};

describe('getPricingForReward', () => {
  it('returns null when no row found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getPricingForReward(7, 'rwd-abc')).toBeNull();
  });

  it('maps a found row, converting numeric strings and BIT columns', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([sampleRow]) as any);
    const row = await getPricingForReward(7, 'rwd-abc');
    expect(row).toEqual({
      id: 1,
      streamer_id: 7,
      twitch_reward_id: 'rwd-abc',
      enabled: true,
      base_cost: 200,
      cooldown_seconds: 300,
      max_multiplier: 4,
      curve: 1.5,
      round_to_nearest: 0,
      demand: 0.5,
      demand_updated_at: '1700000000000',
      last_pushed_cost: 400,
      last_redemption_id: 'redemption-abc',
      twitch_unsupported: false,
    });
  });

  it('maps a null last_redemption_id as null', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ ...sampleRow, last_redemption_id: null }]) as any);
    const row = await getPricingForReward(7, 'rwd-abc');
    expect(row!.last_redemption_id).toBeNull();
  });

  it('queries with streamerId and twitchRewardId', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getPricingForReward(7, 'rwd-abc');
    expect(pool.execute.mock.calls[0]![1]).toEqual([7, 'rwd-abc']);
  });

  it('maps a null last_pushed_cost as null', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ ...sampleRow, last_pushed_cost: null }]) as any);
    const row = await getPricingForReward(7, 'rwd-abc');
    expect(row!.last_pushed_cost).toBeNull();
  });
});

describe('getPricingConfigById', () => {
  it('returns null when no row found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getPricingConfigById(1, 7)).toBeNull();
  });

  it('returns the mapped row when found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([sampleRow]) as any);
    const row = await getPricingConfigById(1, 7);
    expect(row!.id).toBe(1);
    expect(row!.twitch_reward_id).toBe('rwd-abc');
  });

  it('queries with id and streamerId', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getPricingConfigById(1, 7);
    expect(pool.execute.mock.calls[0]![1]).toEqual([1, 7]);
  });
});

describe('getPricingConfigsForStreamer', () => {
  it('returns all rows for the streamer', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([sampleRow, { ...sampleRow, id: 2 }]) as any);
    const rows = await getPricingConfigsForStreamer(7);
    expect(rows).toHaveLength(2);
  });
});

describe('getAllEnabledPricingRows', () => {
  it('returns all enabled rows without params', async () => {
    const pool = makePool([sampleRow]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const rows = await getAllEnabledPricingRows();
    expect(rows).toHaveLength(1);
    expect(pool.execute.mock.calls[0]![0]).toContain('enabled = 1');
  });
});

const config = { enabled: true, base_cost: 200, cooldown_seconds: 300, max_multiplier: 4, curve: 1.5, round_to_nearest: 0 };

describe('updatePricingConfigById', () => {
  it('updates only the row the form showed, keeping the stored value of each field left out', async () => {
    const pool = makeWritePool();
    await expect(updatePricingConfigById(9, 7, 'rwd-abc', {
      ...config, base_cost: null, cooldown_seconds: null, max_multiplier: null, curve: null,
    })).resolves.toBe(true);
    const [sql, params] = write(pool);
    for (const column of ['base_cost', 'cooldown_seconds', 'max_multiplier', 'curve']) {
      expect(sql).toContain(`${column} = COALESCE(?, ${column})`);
    }
    expect(sql).toContain('WHERE id = ? AND streamer_id = ? AND twitch_reward_id = ?');
    expect(sql).not.toContain('demand');
    expect(params).toEqual([1, null, null, null, null, 0, 9, 7, 'rwd-abc']);
  });

  it('reports a row that is gone or was replaced', async () => {
    makeWritePool({ affectedRows: 0 });
    await expect(updatePricingConfigById(9, 7, 'rwd-abc', config)).resolves.toBe(false);
  });

  it('waits at most 5s for a locked row, then resets the connection for its next user', async () => {
    const pool = makeWritePool();
    await updatePricingConfigById(9, 7, 'rwd-abc', config);
    const statements = pool._conn.execute.mock.calls.map(([sql]) => sql as string);
    expect(statements[0]).toBe('SET SESSION innodb_lock_wait_timeout = 5');
    expect(statements.at(-1)).toBe('SET SESSION innodb_lock_wait_timeout = DEFAULT');
    expect(pool._conn.release).toHaveBeenCalled();
  });
});

describe('insertPricingConfig', () => {
  it('inserts a first config', async () => {
    const pool = makeWritePool();
    await expect(insertPricingConfig(7, 'rwd-abc', config)).resolves.toBe(true);
    expect(write(pool)[0]).not.toContain('ON DUPLICATE KEY');
  });

  it('reports a config that exists already, and passes other failures on', async () => {
    const pool = makeWritePool();
    failNextWrite(pool, Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }));
    await expect(insertPricingConfig(7, 'rwd-abc', config)).resolves.toBe(false);
    failNextWrite(pool, new Error('DB down'));
    await expect(insertPricingConfig(7, 'rwd-abc', config)).rejects.toThrow('DB down');
  });
});

describe('recordPricingUpdate', () => {
  const fields = { demand: 0.75, demandUpdatedAtMs: 1700000000000, lastPushedCost: 350, lastRedemptionId: 'redemption-abc' };

  it('updates demand, demand_updated_at, last_pushed_cost, and last_redemption_id', async () => {
    const pool = makeWritePool();
    await recordPricingUpdate(7, 'rwd-abc', fields);
    const [sql, params] = write(pool);
    expect(sql).toContain('SET demand = ?, demand_updated_at = ?, last_pushed_cost = ?, last_redemption_id = ?');
    expect(params).toEqual([0.75, 1700000000000, 350, 'redemption-abc', 7, 'rwd-abc']);
    expect(pool._conn.beginTransaction).not.toHaveBeenCalled();
  });

  it('writes the reward update and the redemption\'s pricing_applied ledger flag in one transaction', async () => {
    const pool = makeWritePool();
    await recordPricingUpdate(7, 'rwd-abc', { ...fields, pricingAppliedRedemptionId: 'redemption-abc' });

    expect(pool._conn.beginTransaction).toHaveBeenCalled();
    expect(pool._conn.execute.mock.calls[0]![0]).toBe('SET SESSION innodb_lock_wait_timeout = 5');
    const update = write(pool);
    const ledger = write(pool, 1);
    expect(update[0]).toContain('UPDATE reward_pricing');
    expect(update[1]).toEqual([0.75, 1700000000000, 350, 'redemption-abc', 7, 'rwd-abc']);
    expect(ledger[0]).toContain('INSERT INTO redemption_handled (redemption_id, streamer_id, pricing_applied)');
    expect(ledger[1]).toEqual(['redemption-abc', 7]);
    expect(pool._conn.commit).toHaveBeenCalled();
  });

  it('rolls back the reward update when the ledger write fails', async () => {
    const pool = makeWritePool();
    pool._conn.execute.mockImplementation(async (sql: string) => {
      if (sql.includes('redemption_handled')) throw new Error('ledger write failed');
      return [{ affectedRows: 1 }, []];
    });

    await expect(recordPricingUpdate(7, 'rwd-abc', { ...fields, pricingAppliedRedemptionId: 'redemption-abc' }))
      .rejects.toThrow('ledger write failed');

    expect(pool._conn.rollback).toHaveBeenCalled();
    expect(pool._conn.commit).not.toHaveBeenCalled();
  });

  it('accepts a null lastPushedCost and a null lastRedemptionId', async () => {
    const pool = makeWritePool();
    await recordPricingUpdate(7, 'rwd-abc', { ...fields, lastPushedCost: null, lastRedemptionId: null });
    expect(write(pool)[1]).toEqual([0.75, 1700000000000, null, null, 7, 'rwd-abc']);
  });
});

describe('writes that nothing else would repair', () => {
  const lockWait = Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' });

  it.each([
    ['a config delete', () => deletePricingConfig(9, 7)],
    ['a refund\'s demand reversal', () => recordPricingUpdate(7, 'rwd-abc', {
      demand: 0.5, demandUpdatedAtMs: 1, lastPushedCost: null, lastRedemptionId: null, retryOnLockWait: true,
    })],
  ])('runs %s again after a lock wait timeout', async (_name, run) => {
    const pool = makeWritePool();
    failNextWrite(pool, lockWait);
    await expect(run()).resolves.toBeUndefined();
    expect(writes(pool)).toHaveLength(2);
  });
});

describe('recordPricingUpdate on a locked row', () => {
  it('fails fast for a decay tick, which the next tick redoes', async () => {
    const pool = makeWritePool();
    failNextWrite(pool, Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
    await expect(recordPricingUpdate(7, 'rwd-abc', {
      demand: 0.5, demandUpdatedAtMs: 1, lastPushedCost: null, lastRedemptionId: null,
    })).rejects.toThrow('lock wait');
    expect(writes(pool)).toHaveLength(1);
  });
});

describe('markPricingUnsupported', () => {
  it('disables the row and sets twitch_unsupported, scoped by streamerId and twitchRewardId', async () => {
    const pool = makeWritePool();
    await markPricingUnsupported(7, 'rwd-abc');
    const [sql, params] = write(pool);
    expect(sql).toContain('SET enabled = 0, twitch_unsupported = 1');
    expect(params).toEqual([7, 'rwd-abc']);
  });
});

describe('deletePricingConfig', () => {
  it('scopes the DELETE by both id and streamerId', async () => {
    const pool = makeWritePool();
    await deletePricingConfig(3, 7);
    expect(write(pool)[1]).toEqual([3, 7]);
  });
});

describe('updatePricingCooldownForReward', () => {
  it('updates cooldown_seconds, scoped by streamerId and twitchRewardId', async () => {
    const pool = makeWritePool();
    await updatePricingCooldownForReward(7, 'rwd-abc', 120);
    const [sql, params] = write(pool);
    expect(sql).toContain('SET cooldown_seconds = ?');
    expect(params).toEqual([120, 7, 'rwd-abc']);
  });
});

describe('getPricingSettingsForStreamer', () => {
  it('returns defaults without throwing when the row is missing', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const settings = await getPricingSettingsForStreamer(7);
    expect(settings).toEqual({ half_life_seconds: 1800, time_to_max_multiplier: 2 });
  });

  it('returns the stored row converted to numbers', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ half_life_seconds: '900', time_to_max_multiplier: '3.000' }]) as any);
    const settings = await getPricingSettingsForStreamer(7);
    expect(settings).toEqual({ half_life_seconds: 900, time_to_max_multiplier: 3 });
  });

  it('queries scoped by streamerId', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getPricingSettingsForStreamer(7);
    expect(pool.execute.mock.calls[0]![1]).toEqual([7]);
  });
});

describe('getPricingSettingsForStreamers', () => {
  it('returns an empty map without querying when given an empty array', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await getPricingSettingsForStreamers([]);
    expect(result.size).toBe(0);
    expect(pool.execute).not.toHaveBeenCalled();
  });

  it('returns a map keyed by streamer_id, converted to numbers', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([
      { streamer_id: 7, half_life_seconds: '900', time_to_max_multiplier: '3.000' },
      { streamer_id: 9, half_life_seconds: '1800', time_to_max_multiplier: '2.000' },
    ]) as any);
    const result = await getPricingSettingsForStreamers([7, 9]);
    expect(result.size).toBe(2);
    expect(result.get(7)).toEqual({ half_life_seconds: 900, time_to_max_multiplier: 3 });
    expect(result.get(9)).toEqual({ half_life_seconds: 1800, time_to_max_multiplier: 2 });
  });

  it('omits a streamer with no settings row rather than defaulting it', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([
      { streamer_id: 7, half_life_seconds: '900', time_to_max_multiplier: '3.000' },
    ]) as any);
    const result = await getPricingSettingsForStreamers([7, 9]);
    expect(result.has(7)).toBe(true);
    expect(result.has(9)).toBe(false);
  });

  it('builds an IN clause with one placeholder per streamer id', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getPricingSettingsForStreamers([1, 2, 3]);
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain('streamer_id IN (?, ?, ?)');
    expect(params).toEqual([1, 2, 3]);
  });
});

describe('savePricingSettingsForStreamer', () => {
  it('uses the row-alias upsert form and passes the streamerId and new settings', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await savePricingSettingsForStreamer(7, { half_life_seconds: 600, time_to_max_multiplier: 1.5 });
    const sql: string = pool.execute.mock.calls[0]![0];
    expect(sql).toContain('AS new_row');
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(pool.execute.mock.calls[0]![1]).toEqual([7, 600, 1.5]);
  });
});
