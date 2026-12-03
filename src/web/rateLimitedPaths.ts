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

/**
 * Loads the counts already in the file (none when it doesn't exist yet).
 * @returns Hits per path.
 */
function loadCounts(): Map<string, number> {
  const loaded = new Map<string, number>();
  try {
    for (const line of fs.readFileSync(RATE_LIMITED_PATHS_FILE, 'utf8').split('\n')) {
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
 * Rewrites the file with the current counts, most-hit first. Written to a temporary file and
 * renamed so a crash never leaves a half-written list. Failures are logged, never thrown.
 * @returns Resolves once the file is written (or the attempt failed).
 */
export async function flushRateLimitedPaths(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  if (!counts) return;
  const lines = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p, hits]) => `${hits}\t${p}\n`);
  const tmp = `${RATE_LIMITED_PATHS_FILE}.tmp`;
  try {
    await fs.promises.writeFile(tmp, lines.join(''));
    await fs.promises.rename(tmp, RATE_LIMITED_PATHS_FILE);
  } catch (err) {
    log.error('Failed to write the rate-limited paths file', err);
  }
}

/**
 * Counts a rate-limited request against its path. The counts are written to
 * `logs/rate-limited-paths.txt` (at most once a minute) so the paths scanners probe
 * (`/env.js`, `/.git/config`, ...) and how often can be used to adjust fail2ban rules.
 * @param requestPath - The blocked request's `req.path` (no query string).
 */
export function recordRateLimitedPath(requestPath: string): void {
  const entry = normalisePath(requestPath);
  if (!entry) return;
  counts ??= loadCounts();
  const hits = counts.get(entry);
  if (hits === undefined && counts.size >= MAX_RECORDED_PATHS) return;
  counts.set(entry, (hits ?? 0) + 1);
  flushTimer ??= setTimeout(() => void flushRateLimitedPaths(), FLUSH_DELAY_MS).unref();
}

/**
 * Forgets the in-memory counts and cancels any pending flush; for tests.
 */
export function resetRateLimitedPathsForTest(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  counts = undefined;
}
