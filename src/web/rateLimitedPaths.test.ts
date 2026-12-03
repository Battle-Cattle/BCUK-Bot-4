import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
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

const file = path.resolve(RATE_LIMITED_PATHS_FILE);

describe('recordRateLimitedPath', () => {
  beforeEach(() => {
    mockLog.error.mockClear();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    resetRateLimitedPathsForTest();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetRateLimitedPathsForTest();
    fs.rmSync(file, { force: true });
  });

  it('writes into the logs directory', () => {
    expect(file).toBe(path.resolve('logs', 'rate-limited-paths.txt'));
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
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    recordRateLimitedPath('/x');
    recordRateLimitedPath('/x');
    expect(fs.existsSync(file)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await waitFor(() => expect(fs.existsSync(file)).toBe(true));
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
    expect(rename).toHaveBeenCalledWith(`${RATE_LIMITED_PATHS_FILE}.tmp`, RATE_LIMITED_PATHS_FILE);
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
    fs.rmSync(`${file}.tmp`, { force: true });
  });
});
