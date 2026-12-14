import mysql, { type PoolConnection } from 'mysql2/promise';
import { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME } from '../shared/config';
import { createLogger } from '../shared/logger';

const log = createLogger('DB');

let pool: mysql.Pool | undefined;
let sessionPool: mysql.Pool | undefined;

// `connectTimeout` only bounds opening a *new* connection. Without these, a connection whose
// socket goes silently dead (e.g. a network drop that never sends a TCP RST/FIN) can sit hung
// indefinitely — mysql2 only frees a pooled connection on an 'error'/'end' event, which a true
// black hole never fires, so stuck connections would otherwise leak out of a pool permanently.
// TCP keepalive probes detect that dead socket and surface it as a connection error instead, so
// the pool can evict and replace it. Shared by both pools below.
const KEEPALIVE_OPTIONS = { enableKeepAlive: true, keepAliveInitialDelay: 10_000 } as const;

/**
 * Whether a database host is this machine's loopback interface, where no one can sit on the network
 * path between the bot and MySQL.
 * @param host Value of `DB_HOST`.
 * @returns True for `localhost`, `127.x.x.x` and `::1`.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * Connection settings shared by the pool and the migration runner's dedicated connection, so
 * both talk to the same database the same way (including BIGINT columns as strings).
 * `allowPublicKeyRetrieval` is on only for a loopback host. After a MySQL restart (a reboot) its
 * `caching_sha2_password` cache is empty, so the first login needs full authentication, which
 * mysql2 refuses over a non-TLS connection unless it may fetch the server's RSA key. That fetch is
 * only unsafe across a real network, so a remote host keeps the strict default.
 * @returns Host, credentials, database and number-handling options for `mysql2`.
 */
export function connectionOptions(): mysql.ConnectionOptions {
  return {
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 10_000,
    allowPublicKeyRetrieval: isLoopbackHost(DB_HOST),
  };
}

/**
 * Returns the shared connection pool, creating it on first use.
 * @returns The process-wide mysql2 pool.
 */
export function getPool(): mysql.Pool {
  if (!pool) {
    pool = mysql.createPool({
      ...connectionOptions(),
      waitForConnections: true,
      connectionLimit: 15,
      queueLimit: 100,
      ...KEEPALIVE_OPTIONS,
    });
  }
  return pool;
}

/** Size of the session-store pool: mysql2's default, the size express-mysql-session's own pool had. */
const SESSION_POOL_CONNECTION_LIMIT = 10;
/**
 * Most session lookups that may wait for a connection. mysql2's default is unbounded, so a flood of
 * cookie-carrying requests could queue lookups without limit and grow memory; past this, mysql2
 * rejects a lookup at once ("Queue limit reached."), which the panel answers with a 503.
 */
const SESSION_POOL_QUEUE_LIMIT = 50;

/**
 * Returns the web panel's session-store pool, creating it on first use. It is kept apart from
 * {@link getPool}'s on purpose: express-session looks a session up on every request that carries
 * a cookie, so on the shared pool a burst of panel requests could fill its bounded queue and make
 * the bot's own queries fail. Its own queue is bounded too ({@link SESSION_POOL_QUEUE_LIMIT}), and
 * the panel's IP-keyed pre-session limiter caps how often one client can reach it. It also gets the
 * shared connection settings and keepalive, and is ended by {@link closePool} at shutdown.
 * @returns The process-wide mysql2 pool for session storage.
 */
export function getSessionPool(): mysql.Pool {
  sessionPool ??= mysql.createPool({
    ...connectionOptions(),
    waitForConnections: true,
    connectionLimit: SESSION_POOL_CONNECTION_LIMIT,
    queueLimit: SESSION_POOL_QUEUE_LIMIT,
    ...KEEPALIVE_OPTIONS,
  });
  return sessionPool;
}

/**
 * Closes the shared and session-store pools, if they have been created, and clears both
 * singletons. Both are ended even if one `end()` fails, so a failure on the bot's pool can't leave
 * the session pool open; the first failure is then rethrown. The singletons are cleared up front
 * because mysql2 marks a pool closed as soon as `end()` starts, so it can't be reused either way.
 * @returns Resolves once both pools have ended; rejects with the first `end()` failure.
 */
export async function closePool(): Promise<void> {
  const pools = [pool, sessionPool].filter((p): p is mysql.Pool => p !== undefined);
  pool = undefined;
  sessionPool = undefined;
  const results = await Promise.allSettled(pools.map((p) => p.end()));
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * Rolls back `conn`'s open transaction. If the rollback itself fails, the connection may still be
 * inside that transaction holding its locks, so the failure is logged and the connection destroyed
 * rather than left to go back to the pool; a later `conn.release()` is a no-op on a destroyed
 * pool connection, so callers' `finally` blocks stay safe. Never rejects.
 * @param conn Pool connection whose transaction should be rolled back.
 */
async function rollbackOrDestroy(conn: PoolConnection): Promise<void> {
  try {
    await conn.rollback();
  } catch (rollbackError) {
    log.error('ROLLBACK failed; destroying the connection so an open transaction cannot leak back into the pool:', rollbackError);
    conn.destroy();
  }
}

/**
 * Runs `work` inside a transaction on an already-acquired `conn`: begins the transaction,
 * invokes `work`, and commits once it resolves. If `work` throws, the transaction is rolled
 * back and the error is rethrown. A failed rollback is logged and the connection destroyed (see
 * {@link rollbackOrDestroy}); the original error still propagates. Does not acquire or release `conn`; the caller owns its lifecycle, which
 * is what lets a caller like `removeCustomCommand` (in `customCommands.ts`) hold the same
 * connection across a named-lock acquire/release that must wrap the transaction.
 * @param conn Pool connection to run the transaction on.
 * @param work Callback that performs the transactional work.
 * @returns The value returned by `work`, once the transaction has committed.
 */
export async function runInTransaction<T>(conn: PoolConnection, work: () => Promise<T>): Promise<T> {
  try {
    await conn.beginTransaction();
    const result = await work();
    await conn.commit();
    return result;
  } catch (err) {
    await rollbackOrDestroy(conn);
    throw err;
  }
}

/**
 * Runs `work` inside a database transaction: acquires a connection, begins the
 * transaction, invokes `work(conn)`, and commits once it resolves. If `work`
 * throws (including a caller-defined sentinel error used to signal an early
 * "not found" exit), the transaction is rolled back and the error is rethrown. A
 * failed rollback is logged and destroys the connection (see {@link runInTransaction}),
 * and the original error still propagates. The connection
 * is always released in a `finally`, regardless of outcome.
 * @param work Callback that receives the transaction's connection and performs the work.
 * @returns The value returned by `work`, once the transaction has committed.
 */
export async function withTransaction<T>(work: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await getPool().getConnection();
  try {
    return await runInTransaction(conn, () => work(conn));
  } finally {
    conn.release();
  }
}

/**
 * Like {@link withTransaction}, but for the common "load a row, maybe mutate it,
 * bail out if it doesn't exist" shape: `work` is passed a `notFound()` function
 * that rolls back the transaction and resolves this call to `null`, instead of
 * every call site declaring its own throwaway sentinel error class to get the
 * same effect. Any other thrown error still propagates and rejects as usual.
 * @param work Callback that receives the transaction's connection and a
 *   `notFound()` escape hatch to call (and `return`) when the target row is missing.
 * @returns The value returned by `work`, or null if `work` called `notFound()`.
 */
export async function withTransactionOrNotFound<T>(
  work: (conn: PoolConnection, notFound: () => never) => Promise<T>,
): Promise<T | null> {
  const notFoundSignal = new Error('withTransactionOrNotFound: not found');
  try {
    return await withTransaction((conn) => work(conn, () => { throw notFoundSignal; }));
  } catch (err) {
    if (err === notFoundSignal) return null;
    throw err;
  }
}
