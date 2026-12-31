import { describe, it, expect, vi, beforeEach } from 'vitest';

// `withTransactionOrNotFound` is reimplemented here (rather than via `importOriginal`) so this test
// doesn't pull in pool.ts's real `../shared/config` import chain; it mirrors the real one's
// commit, rollback-and-rethrow and release on the connection `getPool()` hands out.
vi.mock('./pool', () => {
  const getPool = vi.fn();
  const signal = new Error('not found');
  return {
    getPool,
    withTransactionOrNotFound: async (work: (conn: unknown, nf: () => never) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn, () => { throw signal; });
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback();
        if (err === signal) return null;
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
  listCompanionConfirmationRewardIds, isCompanionConfirmationRequired, setCompanionConfirmationRequired,
  recordPendingRedemptionAck, claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund,
  getRedemptionAckStreamerId, listPendingRedemptionAcks, pruneResolvedRedemptionAcks,
} from './redemptionCompanionAck';
import { makeMockPool } from '../test-utils/mockMysqlPool';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('reward_companion_confirmation', () => {
  it('lists a streamer\'s confirmation rewards as a set', async () => {
    const pool = makeMockPool({ rows: [{ twitch_reward_id: 'a' }, { twitch_reward_id: 'b' }] });
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(listCompanionConfirmationRewardIds(3)).resolves.toEqual(new Set(['a', 'b']));
    expect(pool.execute.mock.calls[0]![1]).toEqual([3]);
  });

  it('reports whether one reward requires confirmation', async () => {
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [{ 1: 1 }] }) as any);
    await expect(isCompanionConfirmationRequired(3, 'a')).resolves.toBe(true);
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [] }) as any);
    await expect(isCompanionConfirmationRequired(3, 'a')).resolves.toBe(false);
  });

  it('turns confirmation on with a row-alias upsert, and off with a delete, each with a short lock wait', async () => {
    const pool = makeMockPool();
    vi.mocked(getPool).mockReturnValue(pool as any);

    await setCompanionConfirmationRequired(3, 'a', true);
    await setCompanionConfirmationRequired(3, 'a', false);

    const calls = pool._conn.execute.mock.calls;
    expect(calls.filter(([sql]) => sql === 'SET SESSION innodb_lock_wait_timeout = 5')).toHaveLength(2);
    const changes = calls.filter(([sql]) => !(sql as string).startsWith('SET SESSION'));
    expect(changes).toHaveLength(2);
    const [on, off] = changes;
    expect(on![0]).toContain('INSERT INTO reward_companion_confirmation (streamer_id, twitch_reward_id) VALUES (?, ?) AS new_row');
    expect(on![1]).toEqual([3, 'a']);
    expect(off![0]).toContain('DELETE FROM reward_companion_confirmation WHERE streamer_id = ? AND twitch_reward_id = ?');
    expect(off![1]).toEqual([3, 'a']);
  });

  it('runs the change again after a lock wait timeout', async () => {
    const pool = makeMockPool();
    let failed = false;
    pool._conn.execute.mockImplementation(async (sql: string) => {
      if (failed || sql.startsWith('SET SESSION')) return [[], []];
      failed = true;
      throw Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
    });
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(setCompanionConfirmationRequired(3, 'a', true)).resolves.toBeUndefined();
    expect(pool._conn.execute.mock.calls.filter(([sql]) => (sql as string).includes('reward_companion_confirmation'))).toHaveLength(2);
  });
});

describe('redemption_companion_ack', () => {
  const ROW = {
    redemption_id: 'r1', streamer_id: 3, twitch_reward_id: 'a', reward_title: 'Lights', user_login: 'alice', redeemed_at_ms: '1700000000000',
  };

  it('records a pending redemption, leaving an existing row alone, and reports it pending', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockResolvedValueOnce([[{ status: 'pending' }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(recordPendingRedemptionAck({
      redemptionId: 'r1', streamerId: 3, twitchRewardId: 'a', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: 5,
    })).resolves.toBe(true);

    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain('ON DUPLICATE KEY UPDATE redemption_id = new_row.redemption_id');
    expect(params).toEqual(['r1', 3, 'a', 'Lights', 'alice', 5]);
    expect(pool.execute.mock.calls[1]![1]).toEqual(['r1']);
  });

  // affectedRows is 1 for a no-op duplicate-key update too (mysql2 sets CLIENT_FOUND_ROWS), so it
  // must never decide: only the stored status does.
  it.each([
    ['pending', 0, true],
    ['refunded', 0, false],
    ['refunded', 1, false],
    ['refund_failed', 1, false],
    ['fulfilled', 1, false],
  ])('on a retry, reports an existing %s row (affectedRows %i) as pending only if it is', async (status, affectedRows, expected) => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([{ affectedRows }, []]).mockResolvedValueOnce([[{ status }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(recordPendingRedemptionAck({
      redemptionId: 'r1', streamerId: 3, twitchRewardId: 'a', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: 5,
    })).resolves.toBe(expected);
  });

  it('claims a pending row for a refund in one locked transaction and returns it, with the BIGINT timestamp as a number', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockResolvedValueOnce([[ROW], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(claimRedemptionAck('r1', { status: 'refunding', refundReason: 'no_ack', errorMessage: 'x'.repeat(300) })).resolves.toEqual({
      redemptionId: 'r1', streamerId: 3, twitchRewardId: 'a', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: 1700000000000,
    });
    const [selectSql, selectParams] = pool._conn.execute.mock.calls[0]!;
    expect(selectSql).toContain('status IN (?)');
    expect(selectSql).toContain('FOR UPDATE');
    expect(selectParams).toEqual(['r1', 'pending']);
    const [updateSql, updateParams] = pool._conn.execute.mock.calls[1]!;
    expect(updateSql).toContain('refund_reason = COALESCE(refund_reason, ?)');
    expect(updateSql).toContain('resolved_at = NULL');
    expect(updateParams).toEqual(['refunding', 'no_ack', 'x'.repeat(255), 'r1']);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
  });

  it('stamps resolved_at when claiming for a fulfilment', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockResolvedValueOnce([[ROW], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await claimRedemptionAck('r1', { status: 'fulfilled' });

    const [updateSql, updateParams] = pool._conn.execute.mock.calls[1]!;
    expect(updateSql).toContain('resolved_at = CURRENT_TIMESTAMP');
    // A fulfilment clears any refund reason and error text an earlier released refund left behind.
    expect(updateSql).toContain('refund_reason = NULL');
    expect(updateSql).toContain('error_message = NULL');
    expect(updateParams).toEqual(['fulfilled', 'r1']);
  });

  it('marks the claimed redemption resumed only when the row was already refunding', async () => {
    const pool = makeMockPool();
    pool._conn.execute
      .mockResolvedValueOnce([[{ ...ROW, status: 'refunding' }], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[{ ...ROW, status: 'pending' }], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    const recovered = await claimRedemptionAck('r1', { status: 'refunding', refundReason: 'restart', recovering: true });
    const fresh = await claimRedemptionAck('r1', { status: 'refunding', refundReason: 'restart', recovering: true });

    expect(recovered?.resumed).toBe(true);
    expect(fresh).not.toHaveProperty('resumed');
  });

  it('lets a recovering claim match a row left refunding, keeping its stored reason', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockResolvedValueOnce([[ROW], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await claimRedemptionAck('r1', { status: 'refunding', refundReason: 'restart', recovering: true });

    expect(pool._conn.execute.mock.calls[0]![1]).toEqual(['r1', 'pending', 'refunding']);
    expect(pool._conn.execute.mock.calls[1]![0]).toContain('refund_reason = COALESCE(refund_reason, ?)');
  });

  it('returns null, updating nothing, when no claimable row matches', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(claimRedemptionAck('r1', { status: 'fulfilled' })).resolves.toBeNull();
    expect(pool._conn.execute).toHaveBeenCalledTimes(1);
  });

  it('rolls the claim back and rethrows when reading or updating the row fails', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockResolvedValueOnce([[ROW], []]).mockRejectedValueOnce(new Error('db blip'));
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(claimRedemptionAck('r1', { status: 'refunding', refundReason: 'no_ack' })).rejects.toThrow('db blip');

    expect(pool._conn.rollback).toHaveBeenCalledOnce();
    expect(pool._conn.commit).not.toHaveBeenCalled();
    expect(pool._conn.release).toHaveBeenCalledOnce();
  });

  it('rolls the claim back and rethrows when reading the row fails', async () => {
    const pool = makeMockPool();
    pool._conn.execute.mockRejectedValueOnce(new Error('pool queue timeout'));
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(claimRedemptionAck('r1', { status: 'refunding', refundReason: 'no_ack' })).rejects.toThrow('pool queue timeout');

    expect(pool._conn.rollback).toHaveBeenCalledOnce();
    expect(pool._conn.commit).not.toHaveBeenCalled();
  });

  it('releases a refunding claim back to pending, keeping its reason and error text', async () => {
    const pool = makeMockPool({ executeResult: [{ affectedRows: 1 }, []] });
    vi.mocked(getPool).mockReturnValue(pool as any);

    await releaseRedemptionAck('r1');

    const sql = pool.execute.mock.calls[0]![0] as string;
    expect(sql).toContain("SET status = 'pending'");
    expect(sql).toContain("status = 'refunding'");
    // The refund reason and error text stay, so a retry still records the original cause.
    expect(sql).not.toContain('refund_reason');
    expect(sql).not.toContain('error_message');
    expect(pool.execute.mock.calls[0]![1]).toEqual(['r1']);
  });

  it('finishes a refund as refunded without touching the error text, or as refund_failed with the refusal', async () => {
    const pool = makeMockPool({ executeResult: [{ affectedRows: 1 }, []] });
    vi.mocked(getPool).mockReturnValue(pool as any);

    await finishRedemptionRefund('r1', 'refunded', null);
    await finishRedemptionRefund('r1', 'refund_failed', 'n'.repeat(300));

    const [okSql, okParams] = pool.execute.mock.calls[0]!;
    expect(okSql).not.toContain('error_message');
    expect(okSql).toContain("status = 'refunding'");
    expect(okParams).toEqual(['refunded', 'r1']);
    const [failSql, failParams] = pool.execute.mock.calls[1]!;
    expect(failSql).toContain('error_message = ?');
    expect(failParams).toEqual(['refund_failed', 'n'.repeat(255), 'r1']);
  });

  it('looks up the owning streamer', async () => {
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [{ streamer_id: 3 }] }) as any);
    await expect(getRedemptionAckStreamerId('r1')).resolves.toBe(3);
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [] }) as any);
    await expect(getRedemptionAckStreamerId('r1')).resolves.toBeNull();
  });

  it('lists pending and refunding redemption ids', async () => {
    const pool = makeMockPool({ rows: [{ redemption_id: 'r1' }, { redemption_id: 'r2' }] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(listPendingRedemptionAcks()).resolves.toEqual(['r1', 'r2']);
    expect(pool.execute.mock.calls[0]![0]).toContain("status IN ('pending', 'refunding')");
  });

  it('prunes only resolved rows older than the retention', async () => {
    const pool = makeMockPool({ executeResult: [{ affectedRows: 4 }, []] });
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(pruneResolvedRedemptionAcks(1500)).resolves.toBe(4);
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain("status NOT IN ('pending', 'refunding')");
    expect(params).toEqual([2]);
  });
});
