import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { waitFor } from '../test-utils/waitFor';

const mockLog = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));

import {
  flushRateLimitedPaths,
  MAX_RECORDED_PATHS,
  RATE_LIMITED_PATHS_FILE,
  recordRateLimitedPath,
  resetRateLimitedPathsForTest,
} from './rateLimitedPaths';

let dir: string;
let file: string;

/**
 * A generous limit on how long to wait for a timer-driven write to finish. Tests wait on the rename
 * having happened, not on the file, so the limit only bounds a write that never comes; it stays well
 * inside the 15s CI test budget.
 */
const WRITE_TIMEOUT_MS = 10_000;

/**
 * Waits until `rename` has been called `times` times and the last call has settled, so the file can
 * be read once without racing a rename that is still replacing it (that fails on Windows).
 *
 * @param rename - Spy on `fs.promises.rename`
 * @param times - How many renames to wait for
 */
async function settledRename(rename: { mock: { results: Array<{ value: unknown }> } }, times: number): Promise<void> {
  await waitFor(() => expect(rename.mock.results).toHaveLength(times), { timeout: WRITE_TIMEOUT_MS });
  await rename.mock.results[times - 1]!.value; // the call was just counted, so its result is recorded
}

describe('recordRateLimitedPath', () => {
  beforeEach(() => {
    // The recorder is pointed at a temporary file, so running the suite never touches the real counts.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limited-paths-'));
    file = path.join(dir, 'rate-limited-paths.txt');
    mockLog.error.mockClear();
    mockLog.warn.mockClear();
    resetRateLimitedPathsForTest(file);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetRateLimitedPathsForTest(file);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to the logs directory', () => {
    expect(RATE_LIMITED_PATHS_FILE).toBe(path.join('logs', 'rate-limited-paths.txt'));
  });

  it('counts hits per path and lists the most-hit first', async () => {
    for (const p of ['/.git/config', '/env.js', '/env.js', '/env.js', '/.git/config', '/a']) recordRateLimitedPath(p);
    await flushRateLimitedPaths();
    expect(fs.readFileSync(file, 'utf8')).toBe('3\t/env.js\n2\t/.git/config\n1\t/a\n');
  });

  it('keeps the totals from the file across a restart', async () => {
    fs.writeFileSync(file, '5\t/env.js\n');
    recordRateLimitedPath('/env.js');
    recordRateLimitedPath('/wp-login.php');
    await flushRateLimitedPaths();
    expect(fs.readFileSync(file, 'utf8')).toBe('6\t/env.js\n1\t/wp-login.php\n');
  });

  it('writes the file a minute after the first hit, batching the hits in between', async () => {
    const rename = vi.spyOn(fs.promises, 'rename');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    recordRateLimitedPath('/x');
    recordRateLimitedPath('/x');
    expect(fs.existsSync(file)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await settledRename(rename, 1);
    expect(fs.readFileSync(file, 'utf8')).toBe('2\t/x\n');
  });

  it('strips whitespace and control characters, caps length and skips empty paths', async () => {
    recordRateLimitedPath('/a b\r\n/c');
    recordRateLimitedPath(`/${'x'.repeat(500)}`);
    recordRateLimitedPath(' \n');
    await flushRateLimitedPaths();
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(lines.sort()).toEqual(['1\t/ab/c', `1\t/${'x'.repeat(199)}`].sort());
  });

  it('drops new paths at the cap but keeps counting known ones', async () => {
    fs.writeFileSync(file, Array.from({ length: MAX_RECORDED_PATHS }, (_, i) => `1\t/p${i}\n`).join(''));
    recordRateLimitedPath('/one-more');
    recordRateLimitedPath('/p0');
    await flushRateLimitedPaths();
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('/one-more');
    expect(text.startsWith('2\t/p0\n')).toBe(true);
  });

  it('writes through a temporary file that is renamed into place', async () => {
    const rename = vi.spyOn(fs.promises, 'rename');
    recordRateLimitedPath('/x');
    await flushRateLimitedPaths();
    expect(rename).toHaveBeenCalledWith(`${file}.tmp`, file);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it('does nothing when there is nothing to flush', async () => {
    await expect(flushRateLimitedPaths()).resolves.toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('logs a write failure instead of throwing', async () => {
    recordRateLimitedPath('/boom');
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    await expect(flushRateLimitedPaths()).resolves.toBeUndefined();
    expect(mockLog.error).toHaveBeenCalledWith('Failed to write the rate-limited paths file', expect.any(Error));
  });

  it('logs a rename failure instead of throwing', async () => {
    recordRateLimitedPath('/boom');
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('busy'));
    await expect(flushRateLimitedPaths()).resolves.toBeUndefined();
    expect(mockLog.error).toHaveBeenCalledWith('Failed to write the rate-limited paths file', expect.any(Error));
  });

  it('retries a minute after a failed write, even when no more requests are blocked', async () => {
    recordRateLimitedPath('/retry');
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    const rename = vi.spyOn(fs.promises, 'rename');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await flushRateLimitedPaths();
    expect(fs.existsSync(file)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await settledRename(rename, 1);
    expect(fs.readFileSync(file, 'utf8')).toBe('1\t/retry\n');
  });

  it('logs only the first of several failed writes in a row as an error, and starts over after a success', async () => {
    recordRateLimitedPath('/boom');
    const write = vi.spyOn(fs.promises, 'writeFile');
    write.mockRejectedValueOnce(new Error('one')).mockRejectedValueOnce(new Error('two'));
    await flushRateLimitedPaths();
    await flushRateLimitedPaths();
    expect(mockLog.error).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
    // Called as methods of the logger, not detached from it (winston's level methods rely on `this`).
    expect(mockLog.error.mock.contexts[0]).toBe(mockLog);
    expect(mockLog.warn.mock.contexts[0]).toBe(mockLog);
    await flushRateLimitedPaths();
    write.mockRejectedValueOnce(new Error('three'));
    await flushRateLimitedPaths();
    expect(mockLog.error).toHaveBeenCalledTimes(2);
  });

  it('keeps flushing after an unexpected rejection from a write attempt', async () => {
    recordRateLimitedPath('/x');
    // Building the file's lines iterates the counts map; make that throw once, outside writeCounts's try/catch.
    vi.spyOn(Map.prototype, Symbol.iterator).mockImplementationOnce(() => { throw new Error('unexpected'); });
    await expect(flushRateLimitedPaths()).resolves.toBeUndefined();
    expect(mockLog.error).toHaveBeenCalledWith('Unexpected failure flushing the rate-limited paths', expect.any(Error));
    vi.restoreAllMocks();
    await flushRateLimitedPaths();
    expect(fs.readFileSync(file, 'utf8')).toBe('1\t/x\n');
  });

  it('stops retrying once a write succeeds', async () => {
    recordRateLimitedPath('/ok');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await flushRateLimitedPaths();
    expect(vi.getTimerCount()).toBe(0);
  });

  /** Makes the next write wait on a gate, then fail or pass through to the real write. @returns the gate's release function and the spy */
  function gateNextWrite(fail: boolean) {
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (target, data) => {
      await gate;
      if (fail) throw new Error('disk full');
      await realWrite(target, data);
    });
    return { release, spy };
  }

  it('skips a stale retry when a later queued flush has already written the counts', async () => {
    recordRateLimitedPath('/a');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { release, spy } = gateNextWrite(true);
    const first = flushRateLimitedPaths();
    const second = flushRateLimitedPaths();
    release();
    await Promise.all([first, second]);
    // The first write failed and armed a retry; the queued second one succeeded.
    expect(spy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('1\t/a\n');
  });

  it('still flushes a hit that arrives while a write is in flight', async () => {
    recordRateLimitedPath('/a');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const { release, spy } = gateNextWrite(false);
    const rename = vi.spyOn(fs.promises, 'rename');
    const flush = flushRateLimitedPaths();
    // Let the write start (and take its snapshot, holding one hit) before the second hit arrives.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spy).toHaveBeenCalledTimes(1);
    recordRateLimitedPath('/a');
    release();
    await flush;
    expect(fs.readFileSync(file, 'utf8')).toBe('1\t/a\n');
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    // Wait on the second write's rename, not on the file: polling the file with readFileSync while the
    // rename replaces it fails the rename on Windows, which leaves the old contents and a retry a minute away.
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(2), { timeout: WRITE_TIMEOUT_MS });
    await rename.mock.results[1]!.value; // the call was just counted, so its result is recorded
    expect(fs.readFileSync(file, 'utf8')).toBe('2\t/a\n');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('never lets an earlier, slower write replace a newer snapshot', async () => {
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (target, data) => {
      await firstGate;
      await realWrite(target, data);
    });
    recordRateLimitedPath('/a');
    const first = flushRateLimitedPaths();
    recordRateLimitedPath('/a');
    const second = flushRateLimitedPaths();
    // The second flush must not start writing while the first is still in flight.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeSpy).toHaveBeenCalledTimes(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(fs.readFileSync(file, 'utf8')).toBe('2\t/a\n');
  });
});
