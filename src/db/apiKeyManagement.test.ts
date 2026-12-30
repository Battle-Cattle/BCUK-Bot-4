import { describe, it, expect, vi, beforeEach } from 'vitest';

// `withTransaction` is reimplemented here so the test doesn't load pool.ts's config import chain.
vi.mock('./pool', () => {
  const getPool = vi.fn();
  return {
    getPool,
    withTransaction: async (work: (conn: unknown) => Promise<unknown>) => work(await getPool().getConnection()),
  };
});
vi.mock('mysql2/promise', () => ({ default: {} }));

import { createHash } from 'node:crypto';
import { getPool } from './pool';
import {
  ApiKeyNotFoundError, StaleKeyFormError, createApiKey, isApiKeyVersionCurrent, keyVersionFromHash, listApiKeys, reactivateApiKey,
  regenerateApiKey, revokeAllApiKeys, revokeApiKeyById, updateApiKey,
} from './apiKeyManagement';
import { makeMockPool } from '../test-utils/mockMysqlPool';

const hash = createHash('sha256').update('k').digest('hex');
const settings = { name: 'Deck', permissions: ['sfx.play' as const], inactivityDays: 30 };

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * A pool whose connection and pool queries answer by the first matching SQL fragment.
 * @param answers Rows (or a result header) for each fragment.
 * @returns The mock and every call made, as `[sql, params]`.
 */
function answering(answers: [string, unknown][]) {
  const execute = vi.fn((sql: string, _params?: unknown[]) => {
    const found = answers.find(([fragment]) => sql.includes(fragment));
    return Promise.resolve([found ? found[1] : { insertId: 7, affectedRows: 1 }, []]);
  });
  const pool = makeMockPool();
  pool.execute.mockImplementation(execute);
  pool._conn.execute.mockImplementation(execute);
  vi.mocked(getPool).mockReturnValue(pool as any);
  return execute;
}

/** The parameters of each call whose SQL starts with `verb`. */
const writes = (execute: ReturnType<typeof answering>, verb: string) =>
  execute.mock.calls.filter(([sql]) => sql.startsWith(verb)).map(([, params]) => params);

const owner: [string, unknown] = ['FROM `user`', [{ discord_id: '1' }]];

describe('keyVersionFromHash', () => {
  it('gives a stable 32-char hex marker that differs per key and never equals the stored hash', () => {
    expect(keyVersionFromHash(hash)).toMatch(/^[0-9a-f]{32}$/);
    expect(keyVersionFromHash(hash)).toBe(keyVersionFromHash(hash));
    expect(keyVersionFromHash('0'.repeat(64))).not.toBe(keyVersionFromHash(hash));
    expect(hash).not.toContain(keyVersionFromHash(hash));
  });
});

describe('listApiKeys', () => {
  it('gathers each key\'s permissions and carries the highest id', async () => {
    const row = { id: 9, name: 'Deck', key_hint: null, key_hash: hash, origin: 'manual', inactivity_days: 90, created_at: new Date(), last_used_at: null, blocked: 1 };
    answering([
      ['AS marker', [{ marker: 12 }]],
      ['LEFT JOIN api_key_permission', [{ ...row, permission: 'sfx.play' }, { ...row, permission: 'nonsense' }]],
    ]);

    const result = await listApiKeys('1', 'g1');

    expect(result.createMarker).toBe(12);
    expect(result.keys).toMatchObject([
      { id: 9, hint: null, permissions: ['sfx.play'], regenerateRequired: true, version: keyVersionFromHash(hash) },
    ]);
  });
});

describe('createApiKey', () => {
  it('inserts a manual key when the marker still matches', async () => {
    const execute = answering([owner, ['AS marker', [{ marker: 3 }]], ['SELECT COUNT', [{ n: 0 }]]]);

    const made = await createApiKey('1', settings, 3);

    expect(made.id).toBe(7);
    expect(writes(execute, 'INSERT INTO api_key (')).toHaveLength(0);
    expect(execute.mock.calls.some(([sql]) => sql.includes('INSERT INTO api_key\n'))).toBe(true);
  });

  it('refuses a stale marker and writes nothing', async () => {
    const execute = answering([owner, ['AS marker', [{ marker: 4 }]]]);

    await expect(createApiKey('1', settings, 3)).rejects.toBeInstanceOf(StaleKeyFormError);

    expect(writes(execute, 'INSERT')).toEqual([]);
  });
});

describe('updateApiKey', () => {
  it('writes only the permissions that differ, and reports losing companion events', async () => {
    const execute = answering([
      owner,
      ['SELECT inactivity_days', [{ inactivity_days: 90 }]],
      ['SELECT permission', [{ permission: 'companion.events' }, { permission: 'from.the.future' }]],
    ]);

    // The limit stays at 90 days, so only the lost permission can ask for the close.
    await expect(updateApiKey('1', 9, { ...settings, inactivityDays: 90 })).resolves.toEqual({ closeStreams: true });

    expect(writes(execute, 'DELETE')).toEqual([[9, 'companion.events']]);
    expect(writes(execute, 'INSERT INTO api_key_permission')).toEqual([[9, 'sfx.play']]);
  });

  it('asks for the streams to be closed for a shortened limit alone', async () => {
    answering([
      owner,
      ['SELECT inactivity_days', [{ inactivity_days: 180 }]],
      ['SELECT permission', [{ permission: 'sfx.play' }]],
    ]);

    await expect(updateApiKey('1', 9, { ...settings, inactivityDays: 90 })).resolves.toEqual({ closeStreams: true });
  });

  it('rejects, changing no permission, when a revoke wins the race', async () => {
    const execute = answering([owner, ['SELECT inactivity_days', [{ inactivity_days: 90 }]], ['UPDATE', { affectedRows: 0 }]]);

    await expect(updateApiKey('1', 9, settings)).rejects.toBeInstanceOf(ApiKeyNotFoundError);

    expect(writes(execute, 'INSERT')).toEqual([]);
    expect(writes(execute, 'DELETE')).toEqual([]);
  });

  it('refuses a key that is not the user\'s', async () => {
    const execute = answering([owner, ['SELECT inactivity_days', []]]);

    await expect(updateApiKey('1', 9, settings)).rejects.toBeInstanceOf(ApiKeyNotFoundError);

    expect(writes(execute, 'UPDATE')).toEqual([]);
  });
});

describe('regenerateApiKey', () => {
  const current: [string, unknown] = ['SELECT key_hash', [{ key_hash: hash }]];

  it('replaces the secret of the version asked about', async () => {
    const execute = answering([owner, current]);

    const made = await regenerateApiKey('1', 9, keyVersionFromHash(hash));

    const newHash = createHash('sha256').update(made.secret).digest('hex');
    expect(writes(execute, 'UPDATE')).toEqual([[newHash, made.secret.slice(-4), 9, '1']]);
    expect(made.version).toBe(keyVersionFromHash(newHash));
  });

  it.each([
    ['a missing key', [['SELECT key_hash', []]], ApiKeyNotFoundError],
    ['a replaced secret', [['SELECT key_hash', [{ key_hash: '0'.repeat(64) }]]], StaleKeyFormError],
    ['a key revoked meanwhile', [current, ['UPDATE', { affectedRows: 0 }]], ApiKeyNotFoundError],
  ] as [string, [string, unknown][], typeof Error][])('rejects %s', async (_name, answers, error) => {
    answering([owner, ...answers]);

    await expect(regenerateApiKey('1', 9, keyVersionFromHash(hash))).rejects.toBeInstanceOf(error);
  });
});

describe('isApiKeyVersionCurrent', () => {
  it.each([
    ['the same secret', [{ key_hash: hash }], true],
    ['a replaced secret', [{ key_hash: '0'.repeat(64) }], false],
    ['a revoked key', [], false],
  ])('says %s', async (_name, rows, expected) => {
    answering([['SELECT key_hash', rows]]);

    await expect(isApiKeyVersionCurrent('1', 9, keyVersionFromHash(hash))).resolves.toBe(expected);
  });
});

describe('revoking', () => {
  it.each([[1, true], [0, false]])('reports %s row(s) revoked, scoped to the owner', async (affectedRows, expected) => {
    const execute = answering([['UPDATE', { affectedRows }]]);

    await expect(revokeApiKeyById('1', 9)).resolves.toBe(expected);

    expect(writes(execute, 'UPDATE')).toEqual([[9, '1']]);
  });

  it('revokes every active key by id and returns them', async () => {
    const execute = answering([owner, ['SELECT id FROM api_key', [{ id: 3 }, { id: 5 }]]]);

    await expect(revokeAllApiKeys('1')).resolves.toEqual([3, 5]);

    expect(writes(execute, 'UPDATE')).toEqual([[3], [5]]);
  });
});

describe('reactivateApiKey', () => {
  it.each([[1, true], [0, false]])('restarts the owner\'s unrevoked key (%i row)', async (affectedRows, expected) => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValue([{ affectedRows }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    await expect(reactivateApiKey('42', 9)).resolves.toBe(expected);
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('discord_id = ? AND revoked_at IS NULL'), [9, '42']);
  });
});
