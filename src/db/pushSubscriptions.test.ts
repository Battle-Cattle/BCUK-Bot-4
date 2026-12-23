import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { createHash } from 'node:crypto';
import { getPool } from './pool';
import {
  hashPushEndpoint, upsertPushSubscription, deletePushSubscriptionByHash, deleteUserPushSubscription, recordPushSubscriptionSuccess,
  listOwnerPushSubscriptions, countPushSubscriptionsForUser,
} from './pushSubscriptions';
import { makeMockPool } from '../test-utils/mockMysqlPool';

const INPUT = { endpoint: 'https://push.example/abc', p256dh: 'pk', auth: 'au', vapidKeyId: 'k1', userAgentLabel: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('hashPushEndpoint', () => {
  it('is the lowercase hex SHA-256 of the endpoint', () => {
    expect(hashPushEndpoint('https://x')).toBe(createHash('sha256').update('https://x').digest('hex'));
    expect(hashPushEndpoint('https://x')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('upsertPushSubscription', () => {
  it('upserts on the endpoint hash with the user and every field', async () => {
    const pool = makeMockPool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await upsertPushSubscription('42', INPUT);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO push_subscription');
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(sql).toContain('AS new_row');
    expect(sql).toContain('discord_id       = new_row.discord_id');
    expect(sql).not.toContain('created_at');
    expect(params).toEqual(['42', INPUT.endpoint, hashPushEndpoint(INPUT.endpoint), 'pk', 'au', 'k1', null]);
  });
});

describe('upsertPushSubscription: the last success', () => {
  it('is assigned first, with every stored column qualified (bare names are ambiguous with the new_row alias)', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await upsertPushSubscription('42', INPUT);
    expect(pool.execute).toHaveBeenCalledOnce();
    const sql = pool.execute.mock.calls[0]![0] as string; // called once, checked above
    const update = sql.slice(sql.indexOf('ON DUPLICATE KEY UPDATE')).replace(/--.*$/gm, '');
    expect(update).toMatch(/^ON DUPLICATE KEY UPDATE\s+last_success_at\s+=/);
    for (const column of ['last_success_at', 'discord_id', 'p256dh', 'auth', 'vapid_key_id']) {
      // Only the assignment target itself may appear unqualified.
      expect(update.match(new RegExp(`(?<![.\\w])${column}\\b`, 'g')), column).toHaveLength(1);
    }
  });
});

describe('recordPushSubscriptionSuccess', () => {
  it('stamps only the row that still has the sent keys, VAPID key and user', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await recordPushSubscriptionSuccess({ id: '7', endpointHash: 'h', p256dh: 'p', auth: 'a', vapidKeyId: 'k', discordId: '1' });
    expect(pool.execute).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('CAST(p256dh AS BINARY)'), ['7', 'h', 'p', 'a', 'k', '1']);
  });
});

describe('deletes', () => {
  it.each([true, false])('deletePushSubscriptionByHash reports whether a row went (%s)', async (deleted) => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows: deleted ? 1 : 0 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await deletePushSubscriptionByHash('h')).toBe(deleted);
    expect(pool.execute.mock.calls[0]![1]).toEqual(['h']);
  });

  it.each([true, false])('deleteUserPushSubscription scopes the delete to the user (%s)', async (deleted) => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows: deleted ? 1 : 0 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await deleteUserPushSubscription('42', 'h')).toBe(deleted);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('discord_id = ?');
    expect(params).toEqual(['42', 'h']);
  });
});

describe('listOwnerPushSubscriptions', () => {
  it('joins on the owner flag and maps rows, keeping ids as strings', async () => {
    const created = new Date('2030-01-01T00:00:00Z');
    const pool = makeMockPool({ rows: [
      { id: 7, discord_id: '123456789012345678', endpoint: 'e', endpoint_hash: 'h', p256dh: 'p', auth: 'a', vapid_key_id: 'k', user_agent_label: null, created_at: created, last_success_at: null },
      { id: 8, discord_id: '1', endpoint: 'e2', endpoint_hash: 'h2', p256dh: 'p', auth: 'a', vapid_key_id: 'k', user_agent_label: 'Chrome', created_at: created, last_success_at: created },
    ] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    const rows = await listOwnerPushSubscriptions();
    expect(pool.execute.mock.calls[0]![0]).toContain('u.is_owner = 1');
    expect(rows[0]).toEqual({
      id: '7', discordId: '123456789012345678', endpoint: 'e', endpointHash: 'h', p256dh: 'p', auth: 'a',
      vapidKeyId: 'k', userAgentLabel: null, createdAt: created, lastSuccessAt: null,
    });
    expect(rows[1]).toMatchObject({ userAgentLabel: 'Chrome', lastSuccessAt: created });
  });
});

describe('countPushSubscriptionsForUser', () => {
  it('returns the count, and 0 for no row', async () => {
    const pool = makeMockPool({ rows: [{ n: 3 }] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await countPushSubscriptionsForUser('42', 'k1', 'hash')).toBe(3);
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [] }) as any);
    expect(await countPushSubscriptionsForUser('42', 'k1', 'hash')).toBe(0);
  });

  it('counts only the user\'s rows under the current key, leaving out the endpoint being subscribed', async () => {
    const pool = makeMockPool({ rows: [{ n: 1 }] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    await countPushSubscriptionsForUser('42', 'k1', 'hash');
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain('discord_id = ?');
    expect(sql).toContain('vapid_key_id = ?');
    expect(sql).toContain('endpoint_hash <> ?');
    expect(params).toEqual(['42', 'k1', 'hash']);
  });
});
