import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Response } from 'express';

vi.mock('../db', () => ({ findCompanionKeyByHash: vi.fn() }));
vi.mock('./routes/sseChannel', () => ({ chainConnectionCleanup: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));

import { endStreamWithKey } from './companionStreamExpiry';
import { findCompanionKeyByHash } from '../db';
import { chainConnectionCleanup } from './routes/sseChannel';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** A key with this long left. */
const key = (expiresInSeconds: number) => ({ discordId: '42', expiresInSeconds });

/** An attached stream whose `close()` runs the teardown chained onto it. */
function stream() {
  let teardown = () => {};
  vi.mocked(chainConnectionCleanup).mockImplementation((_res, extra) => {
    teardown = extra;
    return true;
  });
  const listeners = new Map<string, () => void>();
  const res = { end: vi.fn(), on: vi.fn((event: string, cb: () => void) => { listeners.set(event, cb); }) };
  return {
    res,
    open: () => endStreamWithKey(res as unknown as Response, 'hash'),
    /** What a failed write runs. */
    close: () => teardown(),
    emit: (event: 'close' | 'error') => listeners.get(event)!(), // both are registered by open()
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(findCompanionKeyByHash).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('endStreamWithKey', () => {
  it('ends the stream as the key expires, when nothing renewed it', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValueOnce(key(30 * 60)).mockResolvedValue(null);
    const { res, open } = stream();
    await open();

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(res.end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(res.end).toHaveBeenCalledOnce();
    expect(findCompanionKeyByHash).toHaveBeenCalledTimes(2);
  });

  it('keeps the stream of a renewed key, checking at least hourly', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValueOnce(key(30 * 60)).mockResolvedValue(key(90 * 24 * 60 * 60));
    const { res, open } = stream();
    await open();

    await vi.advanceTimersByTimeAsync(30 * MINUTE + 1000);
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(findCompanionKeyByHash).toHaveBeenCalledTimes(3);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('retries a failed later check, and ends the stream at the expiry last read', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValueOnce(key(90 * 60)).mockRejectedValue(new Error('db down'));
    const { res, open } = stream();
    await open();

    await vi.advanceTimersByTimeAsync(90 * MINUTE);
    expect(res.end).not.toHaveBeenCalled();
    expect(vi.mocked(findCompanionKeyByHash).mock.calls.length).toBeGreaterThan(2);

    await vi.advanceTimersByTimeAsync(1000);
    expect(res.end).toHaveBeenCalledOnce();
  });

  it.each(['close', 'error'] as const)('stops checking on a %s event', async (event) => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue(key(60));
    const { open, emit } = stream();
    await open();

    emit(event);
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(findCompanionKeyByHash).toHaveBeenCalledOnce();
  });

  it('ends the stream when the check at expiry stalls', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValueOnce(key(60)).mockReturnValue(new Promise(() => {}));
    const { res, open } = stream();
    await open();

    await vi.advanceTimersByTimeAsync(61_000 + 9_000);
    expect(res.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);

    expect(res.end).toHaveBeenCalledOnce();
  });

  it('stops checking once a failed write tears the stream down', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue(key(60));
    const { open, close } = stream();
    await open();

    close();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(findCompanionKeyByHash).toHaveBeenCalledOnce();
  });

  it('does not keep checking a stream that was torn down before it began', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue(key(60));
    const { open } = stream();
    vi.mocked(chainConnectionCleanup).mockReturnValue(false);

    await open();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(findCompanionKeyByHash).toHaveBeenCalledOnce();
  });

  it.each([
    ['resolves', () => Promise.resolve(null)],
    ['rejects', () => Promise.reject(new Error('db down'))],
  ])('leaves a stream alone that closed before a check that %s', async (_case, answer) => {
    const { res, open, close } = stream();
    vi.mocked(findCompanionKeyByHash).mockImplementation(async () => {
      close();
      return answer();
    });

    await open();

    expect(res.end).not.toHaveBeenCalled();
  });
});
