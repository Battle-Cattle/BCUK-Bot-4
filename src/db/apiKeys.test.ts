import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { createHash } from 'node:crypto';
import { getPool } from './pool';
import { ApiKeyLimitError, countActiveApiKeys, findActiveKeyByHash, getApiKeyDetails, insertApiKey, API_KEY_LIMIT } from './apiKeys';
import { makeMockPool } from '../test-utils/mockMysqlPool';

beforeEach(() => {
  vi.clearAllMocks();
});

const hash = 'ab'.repeat(32);

describe('findActiveKeyByHash', () => {
  it('gathers the key\'s permissions, ignoring any this build does not know', async () => {
    const rows = ['sfx.play', 'not.a.permission', 'companion.events']
      .map((permission) => ({ id: 3, discord_id: '42', key_hash: hash, permission }));
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows }) as any);

    await expect(findActiveKeyByHash(hash)).resolves
      .toEqual({ id: 3, discordId: '42', permissions: ['sfx.play', 'companion.events'] });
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
    vi.mocked(getPool).mockReturnValue(makeMockPool({ rows: [{ name: 'Stream Deck', discord_name: 'Sam' }] }) as any);

    await expect(getApiKeyDetails(7, hash)).resolves.toEqual({ name: 'Stream Deck', ownerName: 'Sam' });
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
