import { describe, it, expect, vi } from 'vitest';

const runMigrations = vi.fn();
const closePool = vi.fn();
vi.mock('../db', () => ({ runMigrations: () => runMigrations(), closePool: () => closePool() }));
const openTestServerConnection = vi.fn();
vi.mock('./realDbServer', () => ({ openTestServerConnection: (...args: unknown[]) => openTestServerConnection(...args) }));

import { deferred } from './deferredPromise';
import { flushMicrotasks } from './flushMicrotasks';
import { prepareWorkerDatabase, workerDatabase } from './realDb';

// prepareWorkerDatabase's failure path and what close() does to the database, with the server
// mocked. The rest runs against a real MySQL in realDb.db.test.ts (npm run test:db).

const ENV = { TEST_DB_HOST: '127.0.0.1', TEST_DB_USER: 'root', TEST_DB_PASSWORD: 'test', VITEST_POOL_ID: '1' };

describe('prepareWorkerDatabase', () => {
  it('closes its connection and rethrows when preparation fails after connecting', async () => {
    const conn = { query: vi.fn().mockResolvedValue([[], []]), end: vi.fn().mockRejectedValue(new Error('already closed')) };
    openTestServerConnection.mockResolvedValue(conn);
    runMigrations.mockRejectedValue(new Error('Migration 0002 failed'));

    await expect(prepareWorkerDatabase(ENV)).rejects.toThrow('Migration 0002 failed');
    expect(conn.end).toHaveBeenCalled();
    expect(() => workerDatabase()).toThrow(/No worker database/);
  });
});

describe('WorkerDatabase.close', () => {
  /** Prepares a worker database on a mocked connection whose queries all return no rows. */
  async function prepare() {
    const conn = { query: vi.fn().mockResolvedValue([[], []]), end: vi.fn().mockResolvedValue(undefined) };
    openTestServerConnection.mockResolvedValue(conn);
    runMigrations.mockResolvedValue(undefined);
    closePool.mockReset().mockResolvedValue(undefined);
    return { conn, db: await prepareWorkerDatabase(ENV) };
  }
  const DROP = 'DROP DATABASE IF EXISTS `bcuk_test_w1`';

  it('closes the pools, then drops a recreated database so the next file migrates a fresh one', async () => {
    const { conn, db } = await prepare();
    await db.recreateEmpty();
    const pools = deferred();
    closePool.mockReturnValue(pools.promise);

    const closing = db.close();
    await flushMicrotasks();
    expect(conn.query).not.toHaveBeenCalledWith(DROP);

    pools.resolve();
    await closing;
    expect(conn.query).toHaveBeenLastCalledWith(DROP);
    expect(conn.end).toHaveBeenCalled();
  });

  it('keeps a database that was never recreated', async () => {
    const { conn, db } = await prepare();

    await db.close();

    expect(conn.query).not.toHaveBeenCalledWith(DROP);
    expect(conn.end).toHaveBeenCalled();
  });

  it('fails, and still closes its connection, when the drop fails', async () => {
    const { conn, db } = await prepare();
    await db.recreateEmpty();
    conn.query.mockRejectedValueOnce(new Error('drop refused'));

    await expect(db.close()).rejects.toThrow('drop refused');
    expect(conn.end).toHaveBeenCalled();
  });
});
