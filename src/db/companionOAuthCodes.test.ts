import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { getPool } from './pool';
import { createCode, exchangeCodeForToken, pkceS256Challenge } from './companionOAuthCodes';
import { createHash } from 'crypto';
import { makeMockConnection } from '../test-utils/mockMysqlPool';

/** Hashes a string with SHA-256 and returns it as a hex digest, matching the stored-code hashing scheme. */
function sha256hex(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── createCode ───────────────────────────────────────────────────────────────

describe('createCode', () => {
  it('inserts a hashed code with an expiry and returns the plaintext', async () => {
    const execute = vi.fn().mockResolvedValue([{}]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    const plain = await createCode('123');
    expect(plain).toMatch(/^[0-9a-f]{48}$/); // 24 bytes as hex
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO companion_oauth_codes');
    expect(sql).toContain('DATE_ADD(NOW(), INTERVAL ? SECOND)');
    expect(params[0]).toBe(sha256hex(plain));
    expect(params[1]).toBe('123');
    expect(params[2]).toBe(60);
    expect(params[3]).toBeNull();
  });

  it('stores the PKCE challenge with the code when one was sent', async () => {
    const execute = vi.fn().mockResolvedValue([{}]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await createCode('123', 'challenge');
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('code_challenge');
    expect(params[3]).toBe('challenge');
  });
});

describe('pkceS256Challenge', () => {
  it('matches the RFC 7636 appendix B example', () => {
    expect(pkceS256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

// ─── exchangeCodeForToken ───────────────────────────────────────────────────

const buildConn = makeMockConnection;

describe('exchangeCodeForToken', () => {
  it('rolls back and returns null when the UPDATE affects no rows (invalid/expired/used code)', async () => {
    const conn = buildConn({ execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }]) });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    const result = await exchangeCodeForToken('bad-code');

    expect(result).toBeNull();
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back and returns null if the follow-up SELECT finds no row', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[]]);
    const conn = buildConn({ execute });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    const result = await exchangeCodeForToken('good-code');

    expect(result).toBeNull();
    expect(conn.rollback).toHaveBeenCalledTimes(1);
  });

  it('commits and returns a plaintext token and its owning discord ID when the code is valid', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[{ discord_id: '42' }]])
      .mockResolvedValueOnce([[{ discord_id: '42' }]]) // owner lock
      .mockResolvedValueOnce([[]]) // no earlier login key to revoke
      .mockResolvedValueOnce([[{ n: 0 }]]) // keys held
      .mockResolvedValue([{ insertId: 7 }]);
    const conn = buildConn({ execute });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    const result = await exchangeCodeForToken('good-code');

    expect(result?.token).toMatch(/^bcuk_[0-9a-f]{64}$/); // prefix, then 32 bytes as hex
    expect(result?.discordId).toBe('42');
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledTimes(1);
    const [tokenSql, tokenParams] = execute.mock.calls[5] as [string, unknown[]];
    expect(execute.mock.calls[1]![0]).toContain('FOR UPDATE');
    expect(tokenSql).toContain('INSERT INTO api_key\n');
    expect(tokenParams[0]).toBe('42');
    expect(tokenParams[4]).toBe('app_login');
  });

  it('rolls back and rethrows if issuing the token fails, leaving the code unconsumed for retry', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[{ discord_id: '42' }]])
      .mockRejectedValueOnce(new Error('insert failed'));
    const conn = buildConn({ execute });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    await expect(exchangeCodeForToken('good-code')).rejects.toThrow('insert failed');

    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledTimes(1);
  });
});

describe('exchangeCodeForToken with PKCE', () => {
  it('requires the stored challenge to match the verifier\'s, and no stored challenge without a verifier', async () => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 0 }]);
    const conn = buildConn({ execute });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    await exchangeCodeForToken('code', 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('(code_challenge IS NULL AND ? IS NULL) OR code_challenge = ?');
    expect(params.slice(1)).toEqual(['E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM']);

    await exchangeCodeForToken('code');
    expect((execute.mock.calls[1] as [string, unknown[]])[1].slice(1)).toEqual([null, null]);
  });
});
