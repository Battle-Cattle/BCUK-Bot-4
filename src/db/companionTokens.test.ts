import { describe, it, expect, vi, beforeEach } from 'vitest';

// `withTransaction` is reimplemented here so the test doesn't load pool.ts's config import chain.
vi.mock('./pool', () => {
  const getPool = vi.fn();
  return {
    getPool,
    withTransaction: async (work: (conn: unknown) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    },
  };
});
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import { issueToken, findDiscordIdByTokenHash, getTokenStatus, revokeToken, revokeTokenByHash } from './companionTokens';
import { createHash } from 'crypto';
import { makeMockPool } from '../test-utils/mockMysqlPool';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows. */
function makePool(rows: unknown[] = []) {
  return makeMockPool({ rows });
}

/** Hashes a string with SHA-256 and returns it as a hex digest, matching the stored-token hashing scheme. */
function sha256hex(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── issueToken ───────────────────────────────────────────────────────────────

/** A pool whose transaction answers the owner lock and the key insert. */
function makeIssuePool() {
  const pool = makePool();
  pool._conn.execute.mockImplementation((sql: string) => {
    if (sql.includes('FROM `user`')) return Promise.resolve([[{ discord_id: '123' }], []]);
    if (sql.startsWith('SELECT k.id')) return Promise.resolve([[{ id: 3 }], []]);
    return Promise.resolve([{ insertId: 7 }, []]);
  });
  vi.mocked(getPool).mockReturnValue(pool as any);
  return pool;
}

describe('issueToken', () => {
  it('locks the owner, revokes their companion key and inserts a hashed replacement', async () => {
    const pool = makeIssuePool();
    const plain = await issueToken('123');
    expect(plain).toMatch(/^[0-9a-f]{64}$/); // 32 bytes as hex
    const [lock, find, revoke, insert, permission] = pool._conn.execute.mock.calls as [string, unknown[]][];
    expect(lock![0]).toContain('FOR UPDATE');
    expect(find![0]).not.toContain('FOR UPDATE');
    expect(find![1]).toEqual(['companion.events', '123']);
    expect(revoke![0]).toContain('SET revoked_at = NOW()');
    expect(revoke![1]).toEqual([3]);
    expect(insert![0]).toContain('INSERT INTO api_key (');
    expect(insert![1]).toEqual(['123', 'Companion app', sha256hex(plain), plain.slice(-4), 'manual']);
    expect(permission![1]).toEqual([7, 'companion.events']);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
  });
});

// ─── findDiscordIdByTokenHash ─────────────────────────────────────────────────

/** The row a key lookup returns for a key holding one permission. */
function keyRow(discordId: string, hash: string, permission = 'companion.events') {
  return { id: 7, discord_id: discordId, key_hash: hash, permission };
}

describe('findDiscordIdByTokenHash', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await findDiscordIdByTokenHash('a'.repeat(64));
    expect(result).toBeNull();
  });

  it('returns null when stored hash does not match incoming hash', async () => {
    const incoming = 'aa'.repeat(32);
    const stored = 'bb'.repeat(32);
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('1', stored)]) as any);
    const result = await findDiscordIdByTokenHash(incoming);
    expect(result).toBeNull();
  });

  it('returns null when stored and incoming hash have different lengths', async () => {
    const incoming = 'ab'.repeat(32);
    const stored = 'ab'.repeat(16);
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('1', stored)]) as any);
    const result = await findDiscordIdByTokenHash(incoming);
    expect(result).toBeNull();
  });

  it('returns the discord_id when hash matches', async () => {
    const hash = sha256hex('mysecrettoken');
    const pool = makePool([keyRow('42', hash)]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await findDiscordIdByTokenHash(hash);
    expect(result).toBe('42');
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('revoked_at IS NULL');
  });

  it('refuses a Stream Deck key', async () => {
    const hash = sha256hex('mysecretkey');
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('42', hash, 'sfx.play')]) as any);
    await expect(findDiscordIdByTokenHash(hash)).resolves.toBeNull();
  });

  it('only matches a token whose owner still belongs to a guild or is the bot owner (#1004)', async () => {
    const hash = sha256hex('mysecrettoken');
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(findDiscordIdByTokenHash(hash)).resolves.toBeNull();
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM guild_member gm WHERE gm\.discord_id = k\.discord_id\)/);
    expect(sql).toMatch(/u\.is_owner = 1/);
    expect(params).toEqual([hash]);
  });
});

// ─── getTokenStatus ───────────────────────────────────────────────────────────

describe('getTokenStatus', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await getTokenStatus('999');
    expect(result).toBeNull();
  });

  it('reports hasToken=true when revoked_at is null', async () => {
    const now = new Date();
    const row = { created_at: now, revoked_at: null };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const result = await getTokenStatus('1');
    expect(result).toEqual({ hasToken: true, createdAt: now });
  });

  it('reports hasToken=false when revoked_at is set', async () => {
    const row = { created_at: new Date(), revoked_at: new Date() };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const result = await getTokenStatus('1');
    expect(result!.hasToken).toBe(false);
  });
});

// ─── revokeToken ──────────────────────────────────────────────────────────────

describe('revokeToken', () => {
  it('locks the owner, then revokes their companion keys', async () => {
    const pool = makeIssuePool();
    await revokeToken('123');
    const [lock, find, revoke] = pool._conn.execute.mock.calls as [string, unknown[]][];
    expect(lock![0]).toContain('FOR UPDATE');
    expect(find![1]).toEqual(['companion.events', '123']);
    expect(revoke![1]).toEqual([3]);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
  });

  it('writes nothing for a user who does not exist', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(revokeToken('123')).rejects.toThrow('no such user');
    expect(pool._conn.execute).toHaveBeenCalledOnce();
  });
});

// ─── revokeTokenByHash ────────────────────────────────────────────────────────

describe('revokeTokenByHash', () => {
  it('revokes only the active token with that hash, and reports whether it did', async () => {
    const pool = makePool();
    pool.execute.mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 0 }]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(revokeTokenByHash('123', 'hash-a')).resolves.toBe(true);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('SET revoked_at = NOW()');
    expect(sql).toContain('UPDATE api_key SET');
    expect(sql).toContain('discord_id = ? AND key_hash = ? AND revoked_at IS NULL');
    expect(params).toEqual(['123', 'hash-a']);

    await expect(revokeTokenByHash('123', 'replaced')).resolves.toBe(false);
  });
});
