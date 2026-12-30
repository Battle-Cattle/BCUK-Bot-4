import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { createHash } from 'node:crypto';
import { getPool } from './pool';
import { ApiKeyLimitError, countActiveApiKeys, deleteDeadApiKeys, findActiveKeyByHash, getApiKeyDetails, insertApiKey, touchApiKeys, API_KEY_LIMIT } from './apiKeys';
import { makeMockPool } from '../test-utils/mockMysqlPool';

beforeEach(() => {
  vi.clearAllMocks();
});

const hash = 'ab'.repeat(32);

describe('findActiveKeyByHash', () => {
  it('gathers the key\'s permissions, ignoring any this build does not know', async () => {
    const rows = ['sfx.play', 'not.a.permission', 'companion.events']
      .map((permission) => ({ id: 3, discord_id: '42', key_hash: hash, permission, expires_in: '60' }));
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows }) as any);

    await expect(findActiveKeyByHash(hash)).resolves
      .toEqual({ expired: false, stale: false, expiresInSeconds: 60, id: 3, discordId: '42', permissions: ['sfx.play', 'companion.events'] });
  });

  // The pool returns comparisons as strings, and '0' is truthy.
  it.each([
    [{ expired: '1', stale: '1' }, { expired: true }],
    [{ expired: '0', stale: '1', expires_in: '5' }, { expired: false, stale: true, expiresInSeconds: 5, id: 3, discordId: '42', permissions: ['sfx.play'] }],
  ])('reads the flags %j', async (flags, expected) => {
    const rows = [{ id: 3, discord_id: '42', key_hash: hash, permission: 'sfx.play', ...flags }];
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows }) as any);

    await expect(findActiveKeyByHash(hash)).resolves.toEqual(expected);
  });

  it('gives a key with no permissions an empty list', async () => {
    const rows = [{ id: 3, discord_id: '42', key_hash: hash, permission: null }];
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows }) as any);

    await expect(findActiveKeyByHash(hash)).resolves.toMatchObject({ permissions: [] });
  });
});

describe('findActiveKeyByHash refusals', () => {
  it('returns null when no key has the hash', async () => {
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [] }) as any);

    await expect(findActiveKeyByHash(hash)).resolves.toBeNull();
  });

  it.each(['cd'.repeat(32), 'ab'.repeat(16)])('returns null when the stored hash differs (%s)', async (stored) => {
    const rows = [{ id: 3, discord_id: '42', key_hash: stored, permission: 'sfx.play' }];
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows }) as any);

    await expect(findActiveKeyByHash(hash)).resolves.toBeNull();
  });
});

describe('getApiKeyDetails', () => {
  it('returns the key\'s name and its owner\'s display name', async () => {
    const expiresAt = new Date();
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [{ name: 'Stream Deck', discord_name: 'Sam', expires_at: expiresAt }] }) as any);

    await expect(getApiKeyDetails(7, hash)).resolves.toEqual({ name: 'Stream Deck', ownerName: 'Sam', expiresAt });
  });

  it('returns null for a key that is gone or revoked', async () => {
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [] }) as any);

    await expect(getApiKeyDetails(7, hash)).resolves.toBeNull();
  });
});

describe('countActiveApiKeys', () => {
  it.each([
    [[{ n: 3 }], 3],
    [[], 0],
  ])('reads %j as %i unrevoked keys', async (rows, expected) => {
    const pool = makeMockPool({ rows });
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await countActiveApiKeys('42')).toBe(expected);
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('revoked_at IS NULL'), ['42']);
  });
});

describe('insertApiKey', () => {
  const key = { discordId: '42', name: 'Mine', origin: 'manual' as const, permissions: ['sfx.play' as const] };

  /** A connection that reports `held` unrevoked keys. */
  function connWith(held: number) {
    const execute = vi.fn((sql: string) => Promise.resolve(
      sql.startsWith('SELECT COUNT') ? [[{ n: held }], []] : [{ insertId: 7 }, []],
    ));
    return { execute };
  }

  it('stores only the hash and last characters of a prefixed secret', async () => {
    const conn = connWith(0);

    const made = await insertApiKey(conn as any, { ...key, inactivityDays: 30 });

    expect(made.secret).toMatch(/^bcuk_[0-9a-f]{64}$/);
    expect(made.hash).toBe(createHash('sha256').update(made.secret).digest('hex'));
    expect(made.id).toBe(7);
    expect((conn.execute.mock.calls[1] as unknown[])[1])
      .toEqual(['42', 'Mine', made.hash, made.secret.slice(-4), 'manual', 30]);
    expect((conn.execute.mock.calls[2] as unknown[])[1]).toEqual([7, 'sfx.play']);
  });

  it('refuses a key past the limit and writes nothing', async () => {
    const conn = connWith(API_KEY_LIMIT);

    await expect(insertApiKey(conn as any, key)).rejects.toBeInstanceOf(ApiKeyLimitError);

    expect(conn.execute).toHaveBeenCalledOnce();
  });
});

describe('touchApiKeys', () => {
  it('writes nothing for no keys', async () => {
    const pool = makeMockPool({ rows: [] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    await touchApiKeys([]);
    expect(pool.execute).not.toHaveBeenCalled();
  });

  it('writes the given keys in one statement', async () => {
    const pool = makeMockPool({ rows: [] });
    vi.mocked(getPool).mockReturnValue(pool as any);
    await touchApiKeys([3, 5]);
    expect(pool.execute).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('id IN (?, ?)'), [3, 5]);
  });
});

describe('deleteDeadApiKeys', () => {
  it('returns how many keys it deleted', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows: 2 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(deleteDeadApiKeys()).resolves.toBe(2);
  });
});
