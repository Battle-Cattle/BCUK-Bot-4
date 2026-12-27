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
  hasApiKey,
  createApiKeyAndRequestGuildAccess,
  requestGuildAccessForExistingKey,
  rotateApiKey,
  keyVersionFromHash,
  getApiKeyVersion,
  findKeyByHash,
  isKeyApprovedForGuild,
  getApprovedGuildIdsForKey,
  getGuildStatusForKey,
  approveApiKey,
  denyApiKey,
  revokeApiKey,
  revokeApiKeyAsAdmin,
  getPendingRequests,
  getAllApiKeys,
} from './streamdeckKeys';
import { createHash } from 'crypto';
import { STREAMDECK_PERMISSIONS } from '../shared/apiPermissions';
import { makeMockPool } from '../test-utils/mockMysqlPool';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows. */
function makePool(rows: unknown[] = []) {
  return makeMockPool({ rows });
}

/** Pool mock whose getConnection() returns a fake transactional connection, matching the overlayVideos.ts test convention. */
function makeTransactionalPool() {
  return makeMockPool();
}

/** Hashes a string with SHA-256 and returns it as a hex digest, matching the stored-key hashing scheme. */
function sha256hex(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── hasApiKey ────────────────────────────────────────────────────────────────

describe('hasApiKey', () => {
  it('returns false when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await hasApiKey('1')).toBe(false);
  });

  it('returns true when a row exists', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ 1: 1 }]) as any);
    expect(await hasApiKey('1')).toBe(true);
  });
});

// ─── createApiKeyAndRequestGuildAccess ─────────────────────────────────────────

/** A transactional pool that answers the owner lock, the existing-key check and the key insert. */
function makeCreatePool(existing: unknown[] = []) {
  const pool = makeTransactionalPool();
  pool._conn.execute.mockImplementation((sql: string) => {
    if (sql.includes('FROM `user`')) return Promise.resolve([[{ discord_id: '1' }], []]);
    if (sql.startsWith('SELECT k.id, k.key_hash FROM api_key')) return Promise.resolve([existing, []]);
    return Promise.resolve([{ insertId: 7 }, []]);
  });
  vi.mocked(getPool).mockReturnValue(pool as any);
  return pool;
}

/** The calls made on the transaction's connection whose SQL contains `text`. */
function callsWith(pool: ReturnType<typeof makeTransactionalPool>, text: string) {
  return (pool._conn.execute.mock.calls as [string, unknown[]][]).filter(([sql]) => sql.includes(text));
}

describe('createApiKeyAndRequestGuildAccess', () => {
  it('locks the owner, then inserts the key, its permissions and the guild request in one transaction', async () => {
    const pool = makeCreatePool();

    const result = await createApiKeyAndRequestGuildAccess('1', AccessLevel.USER, 'g1');

    expect(result.plain).toMatch(/^[0-9a-f]{64}$/);
    expect(result.status).toBe('pending');
    expect(pool._conn.execute.mock.calls[0]![0]).toContain('FOR UPDATE');
    const [[, keyParams]] = callsWith(pool, 'INSERT INTO api_key (') as [[string, unknown[]]];
    expect(keyParams).toEqual(['1', 'Stream Deck', sha256hex(result.plain), result.plain.slice(-4), 'manual']);
    expect(result.version).toBe(keyVersionFromHash(sha256hex(result.plain)));
    expect(callsWith(pool, 'INSERT INTO api_key_permission').map(([, params]) => params))
      .toEqual(STREAMDECK_PERMISSIONS.map((p) => [7, p]));
    expect(callsWith(pool, 'INSERT INTO api_guild_approval')[0]![1])
      .toEqual(['1', 'g1', 'pending', expect.any(Date), null, null]);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
    expect(pool._conn.release).toHaveBeenCalledOnce();
  });

  it('auto-approves for MANAGER access level and above', async () => {
    const pool = makeCreatePool();

    const result = await createApiKeyAndRequestGuildAccess('1', AccessLevel.MANAGER, 'g1');

    expect(result.status).toBe('approved');
    expect(callsWith(pool, 'INSERT INTO api_guild_approval')[0]![1])
      .toEqual(['1', 'g1', 'approved', expect.any(Date), expect.any(Date), '1']);
  });

  it('refuses a second Stream Deck key and writes nothing', async () => {
    const pool = makeCreatePool([{ id: 3, key_hash: 'x' }]);

    await expect(createApiKeyAndRequestGuildAccess('1', AccessLevel.USER, 'g1')).rejects.toThrow('already has one');

    expect(callsWith(pool, 'INSERT')).toEqual([]);
    expect(pool._conn.rollback).toHaveBeenCalledOnce();
  });

  it('rolls back and releases the connection when a later insert fails', async () => {
    const pool = makeCreatePool();
    const answer = pool._conn.execute.getMockImplementation()!;
    pool._conn.execute.mockImplementation((sql: string) => (
      sql.includes('api_guild_approval') ? Promise.reject(new Error('duplicate guild-status row')) : answer(sql)
    ));

    await expect(createApiKeyAndRequestGuildAccess('1', AccessLevel.USER, 'g1')).rejects.toThrow('duplicate guild-status row');

    expect(pool._conn.commit).not.toHaveBeenCalled();
    expect(pool._conn.rollback).toHaveBeenCalledOnce();
    expect(pool._conn.release).toHaveBeenCalledOnce();
  });
});

// ─── requestGuildAccessForExistingKey ──────────────────────────────────────────

describe('requestGuildAccessForExistingKey', () => {
  it('upserts a guild-status row and returns pending for below-Manager access', async () => {
    const pool = {
      execute: vi.fn()
        .mockResolvedValueOnce([[]]) // upsert
        .mockResolvedValueOnce([[{ discord_id: '1', guild_id: 'g2', status: 'pending', requested_at: new Date(), approved_at: null, approved_by: null }]]),
    };
    vi.mocked(getPool).mockReturnValue(pool as any);

    const result = await requestGuildAccessForExistingKey('1', AccessLevel.USER, 'g2');

    expect(result.status).toBe('pending');
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
  });

  it('throws when the resulting status is denied (a previous request for this guild was denied)', async () => {
    const pool = {
      execute: vi.fn()
        .mockResolvedValueOnce([[]]) // upsert (no-ops, guarded by the denied check)
        .mockResolvedValueOnce([[{ discord_id: '1', guild_id: 'g2', status: 'denied', requested_at: new Date(), approved_at: null, approved_by: null }]]),
    };
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(requestGuildAccessForExistingKey('1', AccessLevel.USER, 'g2')).rejects.toThrow('denied');
  });

  it('qualifies every bare column reference in the upsert IF() conditions to avoid ambiguity with new_row', async () => {
    const pool = {
      execute: vi.fn()
        .mockResolvedValueOnce([[]])
        .mockResolvedValueOnce([[{ discord_id: '1', guild_id: 'g2', status: 'pending', requested_at: new Date(), approved_at: null, approved_by: null }]]),
    };
    vi.mocked(getPool).mockReturnValue(pool as any);

    await requestGuildAccessForExistingKey('1', AccessLevel.USER, 'g2');
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    const updateClause = sql.slice(sql.indexOf('ON DUPLICATE KEY UPDATE'));
    for (const match of updateClause.matchAll(/IF\(([^,]+),/g)) {
      expect(match[1]).toContain('api_guild_approval.');
    }
  });
});

// ─── key version markers ─────────────────────────────────────────────────────────

describe('keyVersionFromHash', () => {
  it('gives a stable 32-char hex marker that differs per key and never equals the stored hash', () => {
    const hashA = createHash('sha256').update('key-a').digest('hex');
    const hashB = createHash('sha256').update('key-b').digest('hex');

    expect(keyVersionFromHash(hashA)).toMatch(/^[0-9a-f]{32}$/);
    expect(keyVersionFromHash(hashA)).toBe(keyVersionFromHash(hashA));
    expect(keyVersionFromHash(hashA)).not.toBe(keyVersionFromHash(hashB));
    expect(hashA.startsWith(keyVersionFromHash(hashA))).toBe(false);
  });
});

describe('getApiKeyVersion', () => {
  it('returns the marker for the user\'s stored key hash', async () => {
    const hash = createHash('sha256').update('k').digest('hex');
    const pool = makePool([{ id: 7, key_hash: hash }]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(getApiKeyVersion('1')).resolves.toBe(keyVersionFromHash(hash));
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM api_key k');
    expect(params).toEqual(['sfx.play', '1']);
  });

  it('returns null when the user has no key', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    await expect(getApiKeyVersion('1')).resolves.toBeNull();
  });
});

// ─── rotateApiKey ───────────────────────────────────────────────────────────────

describe('rotateApiKey', () => {
  it('replaces the secret on the user\'s Stream Deck key, returning a new plain key', async () => {
    const pool = makePool();
    pool.execute
      .mockResolvedValueOnce([[{ id: 7, key_hash: 'old' }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    const result = await rotateApiKey('1');

    expect(result.plain).toMatch(/^[0-9a-f]{64}$/);
    const [sql, params] = pool.execute.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('UPDATE api_key SET key_hash = ?');
    expect(params).toEqual([sha256hex(result.plain), result.plain.slice(-4), 7]);
    expect(result.version).toBe(keyVersionFromHash(sha256hex(result.plain)));
  });

  it('rejects when the user has no key', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    await expect(rotateApiKey('1')).rejects.toThrow('no existing Streamdeck API key');
  });
});

// ─── findKeyByHash ────────────────────────────────────────────────────

/** The rows a key lookup returns: one per permission the key holds. */
function keyRows(discordId: string, hash: string, permissions: readonly string[] = STREAMDECK_PERMISSIONS) {
  return permissions.map((permission) => ({ id: 7, discord_id: discordId, key_hash: hash, permission }));
}

describe('findKeyByHash', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await findKeyByHash('a'.repeat(64));
    expect(result).toBeNull();
  });

  it('returns null when stored hash does not match incoming hash', async () => {
    const incoming = 'aa'.repeat(32); // 64 hex chars
    const stored = 'bb'.repeat(32);   // different 64 hex chars
    vi.mocked(getPool).mockReturnValue(makePool(keyRows('1', stored)) as any);
    const result = await findKeyByHash(incoming);
    expect(result).toBeNull();
  });

  it('refuses a key that lacks a Stream Deck permission, such as a companion key', async () => {
    const hash = sha256hex('mysecretkey');
    vi.mocked(getPool).mockReturnValue(makePool(keyRows('42', hash, ['companion.events'])) as any);
    await expect(findKeyByHash(hash)).resolves.toBeNull();
    vi.mocked(getPool).mockReturnValue(makePool(keyRows('42', hash, STREAMDECK_PERMISSIONS.slice(1))) as any);
    await expect(findKeyByHash(hash)).resolves.toBeNull();
  });

  it('returns the owning discordId when hash matches, as a pure identity lookup (no approval filter)', async () => {
    const hash = sha256hex('mysecretkey');
    const pool = makePool(keyRows('42', hash));
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await findKeyByHash(hash);
    expect(result).toEqual({ discordId: '42' });
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('approved');
    expect(params).toEqual([hash]);
  });

  it('returns null when stored and incoming hash have different lengths', async () => {
    const incoming = 'ab'.repeat(32); // 64 chars
    const stored = 'ab'.repeat(16);   // 32 chars — different length
    vi.mocked(getPool).mockReturnValue(makePool(keyRows('1', stored)) as any);
    const result = await findKeyByHash(incoming);
    expect(result).toBeNull();
  });
});

// ─── isKeyApprovedForGuild ──────────────────────────────────────────────────────

describe('isKeyApprovedForGuild', () => {
  it('returns true when a matching approved row exists', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ 1: 1 }]) as any);
    expect(await isKeyApprovedForGuild('1', 'g1')).toBe(true);
  });

  it('returns false when no matching approved row exists', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await isKeyApprovedForGuild('1', 'g1')).toBe(false);
  });

  it('also requires current guild membership or owner status, not just an approval row', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await isKeyApprovedForGuild('1', 'g1');
    const [sql, params] = vi.mocked(pool.execute).mock.calls[0]!;
    expect(sql).toMatch(/FROM guild_member gm WHERE gm\.guild_id = s\.guild_id AND gm\.discord_id = s\.discord_id/);
    expect(sql).toMatch(/u\.is_owner = 1/);
    expect(params).toEqual(['1', 'g1']);
  });
});

// ─── getApprovedGuildIdsForKey ─────────────────────────────────────────────────

describe('getApprovedGuildIdsForKey', () => {
  it('returns the list of approved guild IDs as strings', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([{ guild_id: 'g1' }, { guild_id: 'g2' }]) as any);
    expect(await getApprovedGuildIdsForKey('1')).toEqual(['g1', 'g2']);
  });

  it('returns an empty array when no approved guilds', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getApprovedGuildIdsForKey('1')).toEqual([]);
  });

  it('excludes guilds the key owner is no longer a member of (unless owner)', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getApprovedGuildIdsForKey('1');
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

  it('only revokes pending or approved access, stamping the time, so a denial can never be revoked away', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await revokeApiKey('user1', 'g1');
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status IN ('pending','approved')");
    expect(sql).toContain('last_revoked_at = UTC_TIMESTAMP(3)');
  });
});

// ─── revokeApiKeyAsAdmin ──────────────────────────────────────────────────────

describe('revokeApiKeyAsAdmin', () => {
  /** Runs the revoke against a connection answering the actor's `user` and `guild_member` reads. */
  async function revoke(user: object | undefined, member: object | undefined) {
    const pool = makeTransactionalPool();
    pool._conn.execute
      .mockResolvedValueOnce([user ? [user] : [], []])
      .mockResolvedValueOnce([member ? [member] : [], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const done = await revokeApiKeyAsAdmin('admin1', 'user1', 'g1');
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
