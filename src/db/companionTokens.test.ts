import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import { findCompanionKeyByHash, revokeTokenByHash } from './companionTokens';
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

// ─── findCompanionKeyByHash ─────────────────────────────────────────────────

/** The row a key lookup returns for a key holding one permission. */
function keyRow(discordId: string, hash: string, permission = 'companion.events') {
  return { id: 7, discord_id: discordId, key_hash: hash, permission, expires_in: '3600' };
}

describe('findCompanionKeyByHash', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    const result = await findCompanionKeyByHash('a'.repeat(64));
    expect(result).toBeNull();
  });

  it('returns null when stored hash does not match incoming hash', async () => {
    const incoming = 'aa'.repeat(32);
    const stored = 'bb'.repeat(32);
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('1', stored)]) as any);
    const result = await findCompanionKeyByHash(incoming);
    expect(result).toBeNull();
  });

  it('returns null when stored and incoming hash have different lengths', async () => {
    const incoming = 'ab'.repeat(32);
    const stored = 'ab'.repeat(16);
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('1', stored)]) as any);
    const result = await findCompanionKeyByHash(incoming);
    expect(result).toBeNull();
  });

  it('returns the owner and the time left when the hash matches', async () => {
    const hash = sha256hex('mysecrettoken');
    const pool = makePool([keyRow('42', hash)]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await findCompanionKeyByHash(hash);
    expect(result).toEqual({ discordId: '42', expiresInSeconds: 3600 });
    const [sql] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('revoked_at IS NULL');
  });

  it('refuses a Stream Deck key', async () => {
    const hash = sha256hex('mysecretkey');
    vi.mocked(getPool).mockReturnValue(makePool([keyRow('42', hash, 'sfx.play')]) as any);
    await expect(findCompanionKeyByHash(hash)).resolves.toBeNull();
  });

  it('only matches a token whose owner still belongs to a guild or is the bot owner (#1004)', async () => {
    const hash = sha256hex('mysecrettoken');
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(findCompanionKeyByHash(hash)).resolves.toBeNull();
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM guild_member gm WHERE gm\.discord_id = k\.discord_id\)/);
    expect(sql).toMatch(/u\.is_owner = 1/);
    expect(params).toEqual([hash]);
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
