import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import { findActiveKeyByHash, findNewestKeyWith, getApiKeyDetails, replaceKeySecret } from './apiKeys';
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

describe('findNewestKeyWith', () => {
  it('returns the newest unrevoked key holding the permission', async () => {
    const pool = makeMockPool({ rows: [{ id: 9, key_hash: hash }] });

    await expect(findNewestKeyWith(pool as any, '42', 'sfx.play')).resolves.toEqual({ id: 9, keyHash: hash });
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('k.revoked_at IS NULL');
    expect(sql).toContain('ORDER BY k.id DESC');
    expect(params).toEqual(['sfx.play', '42']);
  });
});

describe('replaceKeySecret', () => {
  it('rejects when the key is gone or revoked', async () => {
    vi.mocked(getPool).mockReturnValue(makeMockPool({ executeResult: [{ affectedRows: 0 }, []] }) as any);

    await expect(replaceKeySecret(9)).rejects.toThrow('no longer exists or is revoked');
  });
});
