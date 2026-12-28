import fs from 'fs';
import path from 'path';
import { createLogger } from '../shared/logger';

const log = createLogger('RateLimitedPaths');

/**
 * File (in the logger's `logs` directory) the rate-limited paths are written to, one
 * `<hits>\t<path>` line each, most-hit first, for tuning fail2ban rules.
 */
export const RATE_LIMITED_PATHS_FILE = path.join('logs', 'rate-limited-paths.txt');

/** Longest path stored; anything longer is cut, so one hostile URL can't bloat the file. */
const MAX_PATH_LENGTH = 200;

/** Most distinct paths kept; past it new paths are dropped (known ones keep counting). */
export const MAX_RECORDED_PATHS = 5000;

/** How long after a new hit the file is rewritten; hits in between are batched. */
const FLUSH_DELAY_MS = 60_000;

/** Hits per path, loaded lazily from the file on first use so a restart keeps the totals. */
let counts: Map<string, number> | undefined;

/** The pending flush timer, if one is scheduled. */
let flushTimer: NodeJS.Timeout | undefined;

/** Where the counts are read from and written to; only tests point it elsewhere. */
let filePath = RATE_LIMITED_PATHS_FILE;

/** Whether counts changed (or a write failed) since the last successful write started, i.e. whether a timer-driven flush has anything to write. */
let dirty = false;

/** Whether the last write failed, so a write that keeps failing logs one error and then warnings, not an error a minute. */
let lastWriteFailed = false;

/** Tail of the queued flushes, so each write finishes before the next starts and the newest snapshot lands last. */
let flushChain: Promise<void> = Promise.resolve();

/**
 * Loads the counts already in the file (none when it doesn't exist yet).
 * @returns Hits per path.
 */
function loadCounts(): Map<string, number> {
  const loaded = new Map<string, number>();
  try {
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const [hits, ...rest] = line.split('\t');
      const entry = rest.join('\t');
      if (entry && loaded.size < MAX_RECORDED_PATHS) loaded.set(entry, Number(hits) || 1);
    }
  } catch {
    // No file yet (or unreadable): start empty.
  }
  return loaded;
}

/**
 * Turns a request path into a single safe line: control characters and whitespace are dropped
 * and the length is capped.
 * @param requestPath - The request's `req.path`.
 * @returns The path to record.
 */
function normalisePath(requestPath: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return requestPath.replaceAll(/[\u0000- \u007f]/g, '').slice(0, MAX_PATH_LENGTH);
}

/**
 * Arms the flush timer unless one is already pending.
 */
function scheduleFlush(): void {
  flushTimer ??= setTimeout(() => {
    // A retry armed by a failed write goes stale when a later queued flush succeeded: skip it then.
    if (dirty) void flushRateLimitedPaths();
    else flushTimer = undefined;
  }, FLUSH_DELAY_MS).unref();
}

/**
 * Writes the current counts, most-hit first, to a temporary file and renames it into place so a
 * crash never leaves a half-written list. A failure is logged and the next attempt scheduled, so
 * the counts still reach disk once the filesystem recovers, even if no more requests are blocked.
 * @returns Resolves once the attempt has finished; never rejects.
 */
async function writeCounts(): Promise<void> {
  if (!counts) return;
  // Cleared before the snapshot, so a hit that lands during the write marks the counts dirty again.
  dirty = false;
  const lines = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p, hits]) => `${hits}\t${p}\n`);
  const tmp = `${filePath}.tmp`;
  try {
    await fs.promises.writeFile(tmp, lines.join(''));
    await fs.promises.rename(tmp, filePath);
    lastWriteFailed = false;
  } catch (err) {
    // Only the first failure in a row is an error (they fill the health dashboard's error buffer);
    // the minute-by-minute retries after it are warnings.
    if (lastWriteFailed) log.warn('Failed to write the rate-limited paths file', err);
    else log.error('Failed to write the rate-limited paths file', err);
    lastWriteFailed = true;
    dirty = true;
    scheduleFlush();
  }
}

/**
 * Writes the counts to the file now (also at shutdown, so the open batching window isn't lost).
 * Flushes are queued one after another, so an earlier, slower write can never replace a newer one.
 * Failures are logged, never thrown.
 * @returns Resolves once this flush has finished (or failed).
 */
export function flushRateLimitedPaths(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  // The catch keeps one unexpected rejection from skipping every later flush.
  flushChain = flushChain.then(writeCounts).catch((err: unknown) => {
    log.error('Unexpected failure flushing the rate-limited paths', err);
  });
  return flushChain;
}

/**
 * Counts a rate-limited request against its path. The counts are written to
 * `logs/rate-limited-paths.txt` (at most once a minute) so the paths scanners probe
 * (`/env.js`, `/.git/config`, ...) and how often can be used to adjust fail2ban rules.
 * @param requestPath - The blocked request's full path, mount point included, without the query string.
 */
export function recordRateLimitedPath(requestPath: string): void {
  const entry = normalisePath(requestPath);
  if (!entry) return;
  counts ??= loadCounts();
  const hits = counts.get(entry);
  if (hits === undefined && counts.size >= MAX_RECORDED_PATHS) return;
  counts.set(entry, (hits ?? 0) + 1);
  dirty = true;
  scheduleFlush();
}

/**
 * Forgets the in-memory counts, cancels any pending flush and points the recorder at another file; for tests.
 * @param file - File to read and write from now on; the default log file when omitted.
 * @internal
 */
export function resetRateLimitedPathsForTest(file: string = RATE_LIMITED_PATHS_FILE): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  counts = undefined;
  lastWriteFailed = false;
  dirty = false;
  flushChain = Promise.resolve();
  filePath = file;
}
