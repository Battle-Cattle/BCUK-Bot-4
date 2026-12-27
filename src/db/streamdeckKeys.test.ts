import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ACCESS_LEVEL_MOCK } from '../test-utils/accessLevelMock';

// `withTransaction` is reimplemented here (rather than via `importOriginal`) so this
// test doesn't pull in pool.ts's real `../shared/config` import chain, which throws
// in a test environment with no DISCORD_TOKEN etc. set. The logic mirrors pool.ts's
// real implementation exactly, driven by the same mocked `getPool()`.
vi.mock('./pool', () => {
  const getPool = vi.fn();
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
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
  };
});
vi.mock('mysql2/promise', () => ({ default: {} }));
vi.mock('./users', () => ({
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

import { getPool } from './pool';
import { AccessLevel } from './users';
import {
  requestServerAccess,
  isKeyApprovedForGuild,
  getApprovedGuildIdsForKey,
  getApiKeyServers,
  getGuildStatusForKey,
  approveApiKey,
  denyApiKey,
  revokeApiKey,
  revokeApiKeyAsAdmin,
  GrantChangedError,
  getPendingRequests,
  getAllApiKeys,
} from './streamdeckKeys';
import { makeMockPool } from '../test-utils/mockMysqlPool';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows. */
function makePool(rows: unknown[] = []) {
  return makeMockPool({ rows });
}

/** Pool mock whose getConnection() returns a fake transactional connection, matching the overlayVideos.ts test convention. */
function makeTransactionalPool() {
  return makeMockPool();
}

beforeEach(() => {
  vi.clearAllMocks();
});

/** A transactional pool, for the writes that run in one. */
function makeAdminPool(row: object | undefined, user: object | undefined, member: object | undefined) {
  const pool = makeTransactionalPool();
  pool._conn.execute
    .mockResolvedValueOnce([user ? [user] : [], []])
    .mockResolvedValueOnce([member ? [member] : [], []])
    .mockResolvedValueOnce([row ? [row] : [], []]);
  vi.mocked(getPool).mockReturnValue(pool as any);
  return pool;
}

// ─── requestServerAccess ──────────────────────────────────────────────────────

describe('requestServerAccess', () => {
  /** A pool that answers the upsert, then the read of the row it left. */
  function makeRequestPool(status: string) {
    const pool = makePool();
    pool.execute
      .mockResolvedValueOnce([{}, []])
      .mockResolvedValueOnce([[{ discord_id: '1', guild_id: 'g2', status, requested_at: new Date(), approved_at: null, approved_by: null }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    return pool;
  }

  it.each([
    [AccessLevel.USER, 'pending', null],
    [AccessLevel.MANAGER, 'approved', '1'],
  ])('asks as access level %s', async (level, status, approvedBy) => {
    const pool = makeRequestPool(status);

    await expect(requestServerAccess('1', level, 'g2')).resolves.toBe(status);

    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(params.slice(0, 3)).toEqual(['1', 'g2', status]);
    expect(params[5]).toBe(approvedBy);
    // Each assignment sees the earlier ones, so `status` must be set last.
    const assignments = [...sql.matchAll(/^\s+(\w+)\s*=\s*IF\(api_guild_approval\.status = 'revoked'/gm)].map((m) => m[1]);
    expect(assignments).toEqual(['requested_at', 'approved_at', 'approved_by', 'status']);
  });

  it('rejects when the row is missing afterwards', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);

    await expect(requestServerAccess('1', AccessLevel.USER, 'g2')).rejects.toThrow('was not recorded');
  });
});

// ─── isKeyApprovedForGuild ──────────────────────────────────────────────────────

describe('isKeyApprovedForGuild', () => {
  it('returns true when a matching approved row exists', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ 1: 1 }]) as any);
    expect(await isKeyApprovedForGuild(1, 'g1')).toBe(true);
  });

  it('returns false when no matching approved row exists', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await isKeyApprovedForGuild(1, 'g1')).toBe(false);
  });

  it('also requires current guild membership or owner status, not just an approval row', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await isKeyApprovedForGuild(1, 'g1');
    const [sql, params] = vi.mocked(pool.execute).mock.calls[0]!;
    expect(sql).toMatch(/FROM guild_member gm WHERE gm\.guild_id = s\.guild_id AND gm\.discord_id = s\.discord_id/);
    expect(sql).toMatch(/u\.is_owner = 1/);
    expect(params).toEqual([1, 'g1']);
  });

  it('requires the key to be unrevoked and newer than the server\'s last revoke', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await isKeyApprovedForGuild(1, 'g1');
    const [sql] = vi.mocked(pool.execute).mock.calls[0]!;
    expect(sql).toContain('k.revoked_at IS NULL');
    expect(sql).toContain('(s.last_revoked_at IS NULL OR k.secret_created_at > s.last_revoked_at)');
  });
});

// ─── getApiKeyServers ──────────────────────────────────────────────────────────

describe('getApiKeyServers', () => {
  it('maps each server, flagging one revoked since the key was made', async () => {
    const pool = makePool([
      { guild_id: 'g1', name: 'One', status: 'approved', newer: 1 },
      { guild_id: 'g2', name: null, status: 'pending', newer: 0 },
    ]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    expect(await getApiKeyServers(7)).toEqual([
      { guildId: 'g1', name: 'One', status: 'approved', regenerateRequired: false },
      { guildId: 'g2', name: null, status: 'pending', regenerateRequired: true },
    ]);
    expect(vi.mocked(pool.execute).mock.calls[0]![1]).toEqual([7]);
  });
});

// ─── getApprovedGuildIdsForKey ─────────────────────────────────────────────────

describe('getApprovedGuildIdsForKey', () => {
  it('returns the list of approved guild IDs as strings', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ guild_id: 'g1' }, { guild_id: 'g2' }]) as any);
    expect(await getApprovedGuildIdsForKey(1)).toEqual(['g1', 'g2']);
  });

  it('returns an empty array when no approved guilds', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getApprovedGuildIdsForKey(1)).toEqual([]);
  });

  it('excludes guilds the key owner is no longer a member of (unless owner)', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getApprovedGuildIdsForKey(1);
    const [sql] = vi.mocked(pool.execute).mock.calls[0]!;
    expect(sql).toMatch(/FROM guild_member gm/);
    expect(sql).toMatch(/u\.is_owner = 1/);
  });
});

// ─── getGuildStatusForKey ───────────────────────────────────────────────────────

describe('getGuildStatusForKey', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await getGuildStatusForKey('999', 'g1');
    expect(result).toBeNull();
  });

  it('maps a row with all fields', async () => {
    const now = new Date();
    const row = {
      discord_id: '123',
      guild_id: 'g1',
      status: 'pending',
      requested_at: now,
      approved_at: null,
      approved_by: null,
    };
    const pool = makePool([row]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await getGuildStatusForKey('123', 'g1');
    expect(result!.discord_id).toBe('123');
    expect(result!.guild_id).toBe('g1');
    expect(result!.status).toBe('pending');
    expect(result!.requested_at).toBe(now);
    expect(result!.approved_at).toBeNull();
    expect(result!.approved_by).toBeNull();
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('guild_id = ?');
    expect(params).toEqual(['123', 'g1']);
  });

  it('maps a row with approver info', async () => {
    const row = {
      discord_id: '1',
      guild_id: 'g1',
      status: 'approved',
      requested_at: new Date(),
      approved_at: new Date(),
      approved_by: '99',
    };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const result = await getGuildStatusForKey('1', 'g1');
    expect(result!.approved_by).toBe('99');
  });
});

// ─── approveApiKey ────────────────────────────────────────────────────────────

describe('approveApiKey', () => {
  it('executes UPDATE with approvedBy, discordId, and guildId', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await approveApiKey('user1', 'admin1', 'g1');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'approved'");
    expect(sql).toContain('guild_id = ?');
    expect(params).toEqual(['admin1', 'user1', 'g1']);
  });
});

// ─── denyApiKey ───────────────────────────────────────────────────────────────

describe('denyApiKey', () => {
  it('executes UPDATE setting status to denied, scoped to guildId', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await denyApiKey('user1', 'g1');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'denied'");
    expect(sql).toContain('guild_id = ?');
    expect(params).toEqual(['user1', 'g1']);
  });
});

// ─── revokeApiKey ─────────────────────────────────────────────────────────────

describe('revokeApiKey', () => {
  it('executes UPDATE setting status to revoked, scoped to guildId', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await revokeApiKey('user1', 'g1');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'revoked'");
    expect(sql).toContain('guild_id = ?');
    expect(params).toEqual(['user1', 'g1']);
  });

  it('only revokes approved access, stamping the time', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await revokeApiKey('user1', 'g1');
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'approved'");
    expect(sql).toContain('last_revoked_at = UTC_TIMESTAMP(3)');
  });
});

// ─── revokeApiKeyAsAdmin ──────────────────────────────────────────────────────

describe('revokeApiKeyAsAdmin', () => {
  const approved = { status: 'approved', marker: 'm' };

  /** Runs the revoke against a connection answering the actor's reads and then the row's. */
  async function revoke(user: object | undefined, member: object | undefined, row: object | undefined = approved) {
    const pool = makeAdminPool(row, user, member);
    const done = await revokeApiKeyAsAdmin('admin1', 'user1', 'g1', 'm');
    const update = pool._conn.execute.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'));
    return { done, update, calls: pool._conn.execute.mock.calls };
  }

  it.each([
    ['an Admin of the guild', { is_owner: 0 }, { access_level: AccessLevel.ADMIN }],
    ['a bot owner with no membership', { is_owner: 1 }, undefined],
  ])('revokes for %s', async (_name, user, member) => {
    const { done, update, calls } = await revoke(user, member);
    expect(done).toBe(true);
    expect(update?.[1]).toEqual(['user1', 'g1']);
    expect(calls.slice(0, 2).every(([sql]) => String(sql).endsWith('FOR SHARE'))).toBe(true);
  });

  it.each([
    ['a demoted Admin', { is_owner: 0 }, { access_level: AccessLevel.MANAGER }],
    ['a removed member', { is_owner: 0 }, undefined],
    ['a deleted user', undefined, undefined],
  ])('writes nothing for %s', async (_name, user, member) => {
    const { done, update } = await revoke(user, member);
    expect(done).toBe(false);
    expect(update).toBeUndefined();
  });

  it('does nothing, successfully, when the same grant is already revoked', async () => {
    const { done, update } = await revoke({ is_owner: 1 }, undefined, { status: 'revoked', marker: 'm/2026-01-01' });

    expect(done).toBe(true);
    expect(update).toBeUndefined();
  });

  it.each([
    ['no row', undefined],
    ['a later request', { status: 'approved', marker: 'other' }],
    ['a pending request', { status: 'pending', marker: 'm' }],
    ['a denied request', { status: 'denied', marker: 'm' }],
    ['another request since revoked', { status: 'revoked', marker: 'other/2026' }],
  ])('refuses, writing nothing, when the form meets %s', async (_name, row) => {
    const pool = makeAdminPool(row, { is_owner: 1 }, undefined);

    await expect(revokeApiKeyAsAdmin('admin1', 'user1', 'g1', 'm')).rejects.toBeInstanceOf(GrantChangedError);

    expect(pool._conn.execute.mock.calls.some(([sql]) => String(sql).startsWith('UPDATE'))).toBe(false);
  });
});

// ─── getPendingRequests ───────────────────────────────────────────────────────

describe('getPendingRequests', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await getPendingRequests('g1');
    expect(result).toEqual([]);
  });

  it('maps pending rows and scopes the query to guildId', async () => {
    const row = { discord_id: '1', guild_id: 'g1', status: 'pending', requested_at: new Date(), approved_at: null, approved_by: null, user_name: 'Alice', approver_name: null };
    const pool = makePool([row]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await getPendingRequests('g1');
    expect(result).toHaveLength(1);
    expect(result[0]!.guild_id).toBe('g1');
    expect(result[0]!.status).toBe('pending');
    expect(result[0]!.user_name).toBe('Alice');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('s.guild_id = ?');
    expect(params).toEqual(['g1']);
  });
});

// ─── getAllApiKeys ────────────────────────────────────────────────────────────

describe('getAllApiKeys', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await getAllApiKeys('g1');
    expect(result).toEqual([]);
  });

  it('maps multiple rows and scopes the query to guildId', async () => {
    const rows = [
      { discord_id: '1', guild_id: 'g1', status: 'approved', requested_at: new Date(), approved_at: new Date(), approved_by: '2', user_name: 'Alice', approver_name: 'Admin' },
      { discord_id: '3', guild_id: 'g1', status: 'revoked', requested_at: new Date(), approved_at: null, approved_by: null, user_name: 'Bob', approver_name: null },
    ];
    const pool = makePool(rows);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await getAllApiKeys('g1');
    expect(result).toHaveLength(2);
    expect(result[0]!.guild_id).toBe('g1');
    expect(result[0]!.status).toBe('approved');
    expect(result[1]!.guild_id).toBe('g1');
    expect(result[1]!.status).toBe('revoked');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('s.guild_id = ?');
    expect(params).toEqual(['g1']);
  });
});
