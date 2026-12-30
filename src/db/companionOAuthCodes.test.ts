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

const GRANT = {
  discordId: '123', codeChallenge: null as string | null, keyName: 'Deck',
  permissions: ['sfx.play', 'companion.events'] as const,
  sessionGeneration: 3,
};

/** The row a consumed code reads back as. */
const CODE_ROW = { discord_id: '42', key_name: 'Deck', permissions: 'sfx.play made.up companion.events', session_generation: 3 };

// ─── createCode ───────────────────────────────────────────────────────────────

describe('createCode', () => {
  it('inserts a hashed code with an expiry and returns the plaintext', async () => {
    const execute = vi.fn().mockResolvedValue([{}]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    const plain = await createCode({ ...GRANT, codeChallenge: null });
    expect(plain).toMatch(/^[0-9a-f]{48}$/); // 24 bytes as hex
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO companion_oauth_codes');
    expect(sql).toContain('DATE_ADD(NOW(), INTERVAL ? SECOND)');
    expect(params[0]).toBe(sha256hex(plain));
    expect(params[1]).toBe('123');
    expect(params[2]).toBe(60);
    expect(params.slice(3)).toEqual([null, 'Deck', 'sfx.play companion.events', 3]);
  });

  it('stores the PKCE challenge with the code when one was sent', async () => {
    const execute = vi.fn().mockResolvedValue([{}]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await createCode({ ...GRANT, codeChallenge: 'challenge' });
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

  it('commits, and creates the key the code describes, ignoring a permission it does not know', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[CODE_ROW]])
      .mockResolvedValueOnce([[{ session_generation: 3 }]]) // owner lock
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
    const calls = execute.mock.calls as unknown as [string, unknown[]][];
    expect(calls[1]![0]).toContain('FOR UPDATE');
    expect(calls[4]![0]).toContain('INSERT INTO api_key\n');
    expect(calls[4]![1].slice(0, 2)).toEqual(['42', 'Deck']);
    expect(calls[4]![1][4]).toBe('app_login');
    expect(calls.slice(5).map((call) => call[1])).toEqual([[7, 'sfx.play'], [7, 'companion.events']]);
    expect(calls.some((call) => call[0].includes('revoked_at = NOW()'))).toBe(false);
  });

  it('makes no key when the user signed out other sessions after allowing the login', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[CODE_ROW]])
      .mockResolvedValueOnce([[{ session_generation: 4 }]]);
    const conn = buildConn({ execute });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    expect(await exchangeCodeForToken('good-code')).toBeNull();

    expect(execute).toHaveBeenCalledTimes(3);
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
  });

  it('rolls back and rethrows if issuing the token fails, leaving the code unconsumed for retry', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[CODE_ROW]])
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
