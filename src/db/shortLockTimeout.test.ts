import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
const { logWarnSpy } = vi.hoisted(() => ({ logWarnSpy: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => ({ warn: logWarnSpy }) }));

import { makeMockConnection, makeMockPool } from '../test-utils/mockMysqlPool';
import { getPool } from './pool';
import { retryOnLockTimeout, withShortLockTimeout } from './shortLockTimeout';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('withShortLockTimeout', () => {
  it('runs fn under a 5s lock wait, then resets it and releases the connection', async () => {
    const conn = makeMockConnection();
    vi.mocked(getPool).mockReturnValue(makeMockPool({ connection: conn }) as any);
    expect(await withShortLockTimeout(async (c) => { await c.execute('SELECT 1'); return 'done'; })).toBe('done');
    expect(conn.execute.mock.calls.map(([sql]) => sql)).toEqual([
      'SET SESSION innodb_lock_wait_timeout = 5', 'SELECT 1', 'SET SESSION innodb_lock_wait_timeout = DEFAULT',
    ]);
    expect(conn.release).toHaveBeenCalledOnce();
  });

  it('still resets and releases when fn throws', async () => {
    const conn = makeMockConnection();
    vi.mocked(getPool).mockReturnValue(makeMockPool({ connection: conn }) as any);
    await expect(withShortLockTimeout(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(conn.execute).toHaveBeenLastCalledWith('SET SESSION innodb_lock_wait_timeout = DEFAULT');
    expect(conn.release).toHaveBeenCalledOnce();
  });

  it('destroys the connection instead of releasing it when the reset fails', async () => {
    const conn = makeMockConnection();
    conn.execute.mockImplementation(async (sql: string) => {
      if (sql.endsWith('DEFAULT')) throw new Error('gone');
      return [[], []];
    });
    vi.mocked(getPool).mockReturnValue(makeMockPool({ connection: conn }) as any);
    expect(await withShortLockTimeout(async () => 1)).toBe(1);
    expect(conn.destroy).toHaveBeenCalledOnce();
    expect(conn.release).not.toHaveBeenCalled();
    expect(logWarnSpy).toHaveBeenCalledWith(expect.stringContaining('destroying connection'), expect.any(Error));
  });
});

describe('retryOnLockTimeout', () => {
  const lockWait = Object.assign(new Error('lock wait'), { code: 'ER_LOCK_WAIT_TIMEOUT' });

  it('runs the write again after a lock wait timeout', async () => {
    const write = vi.fn().mockRejectedValueOnce(lockWait).mockResolvedValue('done');
    await expect(retryOnLockTimeout(write)).resolves.toBe('done');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('gives up after three attempts', async () => {
    const write = vi.fn().mockRejectedValue(lockWait);
    await expect(retryOnLockTimeout(write)).rejects.toBe(lockWait);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('does not repeat a write that failed for another reason', async () => {
    const write = vi.fn().mockRejectedValue(new Error('gone'));
    await expect(retryOnLockTimeout(write)).rejects.toThrow('gone');
    expect(write).toHaveBeenCalledOnce();
  });
});
