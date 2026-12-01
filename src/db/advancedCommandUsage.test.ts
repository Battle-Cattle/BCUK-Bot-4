import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => {
  const getPool = vi.fn();
  const signal = new Error('not found');
  return {
    getPool,
    withTransaction: async (work: (conn: unknown) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }
    },
    withTransactionOrNotFound: async (work: (conn: unknown, nf: () => never) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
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
vi.mock('./loyaltyPoints', () => ({ adjustBalanceOnConn: vi.fn(), spendBalanceOnConn: vi.fn() }));

import { makeMockPool, type MockPool } from '../test-utils/mockMysqlPool';
import { getPool } from './pool';
import { adjustBalanceOnConn, spendBalanceOnConn } from './loyaltyPoints';
import {
  recordAdvancedCommandUsage, spendAndRecordAdvancedCommandUsage, countAdvancedCommandUses, resolveAdvancedCommandUsage,
  getAdvancedCommandUsageStreamerId, listPendingAdvancedCommandUsage, listRecentAdvancedCommandUsage,
} from './advancedCommandUsage';

let pool: MockPool;

beforeEach(() => {
  vi.clearAllMocks();
  pool = makeMockPool();
  vi.mocked(getPool).mockReturnValue(pool as any);
});

describe('recordAdvancedCommandUsage', () => {
  it('inserts the use', async () => {
    const start = new Date('2026-10-15T18:00:00Z');
    await recordAdvancedCommandUsage({
      eventId: 'e1', commandId: 7, streamerId: 3, commandName: 'Hydrate', source: 'chat',
      twitchUsername: 'viewer', pointsSpent: 100, streamStartedAt: start, status: 'pending',
    });
    expect(pool.execute.mock.calls[0]![1]).toEqual(['e1', 7, 3, 'Hydrate', 'chat', 'viewer', 100, start, 'pending']);
  });
});

describe('spendAndRecordAdvancedCommandUsage', () => {
  const usage = {
    eventId: 'e1', commandId: 7, streamerId: 3, commandName: 'Hydrate', source: 'chat' as const,
    twitchUsername: 'viewer', pointsSpent: 100, streamStartedAt: null, status: 'pending' as const,
  };

  it('spends the points and inserts the row on one connection, in one committed transaction', async () => {
    vi.mocked(spendBalanceOnConn).mockResolvedValue(400);

    expect(await spendAndRecordAdvancedCommandUsage(usage)).toBe(400);

    expect(spendBalanceOnConn).toHaveBeenCalledWith(pool._conn, 3, 'viewer', 100);
    expect(pool._conn.execute.mock.calls[0]![1]).toEqual(['e1', 7, 3, 'Hydrate', 'chat', 'viewer', 100, null, 'pending']);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
    expect(pool._conn.rollback).not.toHaveBeenCalled();
  });

  it('inserts nothing and returns null when the balance is too low', async () => {
    vi.mocked(spendBalanceOnConn).mockResolvedValue(null);

    expect(await spendAndRecordAdvancedCommandUsage(usage)).toBeNull();

    expect(pool._conn.execute).not.toHaveBeenCalled();
  });

  it('rolls the spend back and rethrows when the insert fails', async () => {
    vi.mocked(spendBalanceOnConn).mockResolvedValue(400);
    pool._conn.execute.mockRejectedValueOnce(new Error('insert failed'));

    await expect(spendAndRecordAdvancedCommandUsage(usage)).rejects.toThrow('insert failed');

    expect(pool._conn.rollback).toHaveBeenCalledOnce();
    expect(pool._conn.commit).not.toHaveBeenCalled();
  });

  it('refuses a use with no viewer or no cost', async () => {
    await expect(spendAndRecordAdvancedCommandUsage({ ...usage, twitchUsername: null })).rejects.toThrow('positive cost');
    await expect(spendAndRecordAdvancedCommandUsage({ ...usage, pointsSpent: 0 })).rejects.toThrow('positive cost');
    expect(spendBalanceOnConn).not.toHaveBeenCalled();
  });
});

describe('countAdvancedCommandUses', () => {
  it('counts a live stream\'s non-refunded chat uses, parsing the BIGINT count', async () => {
    const start = new Date('2026-10-15T18:00:00Z');
    pool.execute.mockResolvedValueOnce([[{ uses: '4' }], []]);
    expect(await countAdvancedCommandUses(7, { streamStartedAt: start })).toBe(4);
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain("status <> 'refunded'");
    expect(sql).toContain('stream_started_at = ?');
    expect(params).toEqual([7, start]);
  });

  it('counts one viewer\'s offline uses since a time', async () => {
    const since = new Date('2026-10-15T06:00:00Z');
    pool.execute.mockResolvedValueOnce([[{ uses: 1 }], []]);
    expect(await countAdvancedCommandUses(7, { offlineSince: since }, 'viewer')).toBe(1);
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain('stream_started_at IS NULL AND triggered_at >= ?');
    expect(params).toEqual([7, since, 'viewer']);
  });
});

describe('resolveAdvancedCommandUsage', () => {
  it('resolves a pending use and returns what a refund needs', async () => {
    pool._conn.execute
      .mockResolvedValueOnce([[{ streamer_id: 3, command_name: 'Hydrate', twitch_username: 'viewer', points_spent: 100 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    const result = await resolveAdvancedCommandUsage('e1', { status: 'refunded', refundReason: 'companion_error', errorMessage: 'x'.repeat(300) });
    expect(result).toEqual({ streamerId: 3, commandName: 'Hydrate', twitchUsername: 'viewer', pointsSpent: 100 });
    expect(pool._conn.execute.mock.calls[0]![0]).toContain("status = 'pending' FOR UPDATE");
    const params = pool._conn.execute.mock.calls[1]![1];
    expect(params[0]).toBe('refunded');
    expect(params[1]).toBe('companion_error');
    expect(params[2]).toHaveLength(255);
    // The credit runs on the same transaction connection, before the commit.
    expect(adjustBalanceOnConn).toHaveBeenCalledWith(pool._conn, 3, 'viewer', 100);
    expect(pool._conn.commit).toHaveBeenCalled();
  });

  it('rolls back the status change when the credit fails, leaving the use pending', async () => {
    pool._conn.execute
      .mockResolvedValueOnce([[{ streamer_id: 3, command_name: 'Hydrate', twitch_username: 'viewer', points_spent: 100 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(adjustBalanceOnConn).mockRejectedValueOnce(new Error('deadlock'));
    await expect(resolveAdvancedCommandUsage('e1', { status: 'refunded', refundReason: 'no_ack' })).rejects.toThrow('deadlock');
    expect(pool._conn.rollback).toHaveBeenCalled();
    expect(pool._conn.commit).not.toHaveBeenCalled();
  });

  it('credits nothing for a success, a free use or a Stream Deck use', async () => {
    const row = { streamer_id: 3, command_name: 'Hydrate', twitch_username: 'viewer', points_spent: 100 };
    pool._conn.execute.mockResolvedValueOnce([[row], []]).mockResolvedValueOnce([{}, []]);
    await resolveAdvancedCommandUsage('e1', { status: 'succeeded' });
    pool._conn.execute.mockResolvedValueOnce([[{ ...row, points_spent: 0 }], []]).mockResolvedValueOnce([{}, []]);
    await resolveAdvancedCommandUsage('e2', { status: 'refunded', refundReason: 'no_ack' });
    pool._conn.execute.mockResolvedValueOnce([[{ ...row, twitch_username: null }], []]).mockResolvedValueOnce([{}, []]);
    await resolveAdvancedCommandUsage('e3', { status: 'refunded', refundReason: 'no_ack' });
    expect(adjustBalanceOnConn).not.toHaveBeenCalled();
  });

  it('returns null when the use is no longer pending', async () => {
    pool._conn.execute.mockResolvedValueOnce([[], []]);
    expect(await resolveAdvancedCommandUsage('e1', { status: 'succeeded' })).toBeNull();
    expect(pool._conn.execute).toHaveBeenCalledOnce();
  });
});

describe('lookups', () => {
  it('finds the streamer a use belongs to', async () => {
    pool.execute.mockResolvedValueOnce([[{ streamer_id: 3 }], []]).mockResolvedValueOnce([[], []]);
    expect(await getAdvancedCommandUsageStreamerId('e1')).toBe(3);
    expect(await getAdvancedCommandUsageStreamerId('nope')).toBeNull();
  });

  it('lists pending event ids', async () => {
    pool.execute.mockResolvedValueOnce([[{ event_id: 'a' }, { event_id: 'b' }], []]);
    expect(await listPendingAdvancedCommandUsage()).toEqual(['a', 'b']);
  });

  it('lists recent uses for the usage log', async () => {
    const at = new Date();
    pool.execute.mockResolvedValueOnce([[{
      event_id: 'e1', command_name: 'Hydrate', source: 'streamdeck', twitch_username: null, points_spent: 0,
      status: 'no_ack_needed', refund_reason: null, error_message: null, triggered_at: at,
    }], []]);
    expect(await listRecentAdvancedCommandUsage(3, 50)).toEqual([{
      eventId: 'e1', commandName: 'Hydrate', source: 'streamdeck', twitchUsername: null, pointsSpent: 0,
      status: 'no_ack_needed', refundReason: null, errorMessage: null, triggeredAt: at,
    }]);
    expect(pool.execute.mock.calls[0]![1]).toEqual([3, 50]);
  });
});
