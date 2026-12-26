import { describe, it, expect, vi, afterEach } from 'vitest';
import { runStreamdeckKeyChange, runStreamdeckKeyRevoke } from './streamdeckKeyQueue';
import { runUserMutation } from './userMutationQueue';
import { TimeoutError } from './withTimeout';

/**
 * An operation that records when it starts and stays running until released.
 * @returns The operation, its spy and the function that lets it finish.
 */
function held() {
  let release = (): void => {};
  const operation = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
  return { operation, release: () => release() };
}

/** Lets every queued step that can run do so. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

describe('Stream Deck key queue', () => {
  it('makes a change wait for another mutation of the same user', async () => {
    const mutation = held();
    const first = runUserMutation('a', mutation.operation);
    const change = vi.fn(async () => {});
    const second = runStreamdeckKeyChange('a', change);
    await settle();
    expect(change).not.toHaveBeenCalled();

    mutation.release();
    await Promise.all([first, second]);
    expect(change).toHaveBeenCalled();
  });

  it('does not make a revoke wait for another mutation of the same user', async () => {
    const mutation = held();
    const first = runUserMutation('b', mutation.operation);

    await expect(runStreamdeckKeyRevoke('b', async () => 'done')).resolves.toBe('done');

    mutation.release();
    await first;
  });

  it('does not make one user wait for another', async () => {
    const revoke = held();
    const first = runStreamdeckKeyRevoke('c', revoke.operation);

    await expect(runStreamdeckKeyChange('d', async () => 'done')).resolves.toBe('done');

    revoke.release(); // the immediate write
    await settle();
    revoke.release(); // the write in the slot
    await first;
  });

  it('keeps the slot after a timeout, so a later change cannot overtake a running revoke', async () => {
    vi.useFakeTimers();
    const revoke = held();
    const first = runStreamdeckKeyRevoke('e', revoke.operation);
    const rejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;

    const change = vi.fn(async () => {});
    const second = runStreamdeckKeyChange('e', change);
    await vi.advanceTimersByTimeAsync(0);
    expect(change).not.toHaveBeenCalled();

    revoke.release(); // the immediate write
    await vi.advanceTimersByTimeAsync(0);
    expect(change).not.toHaveBeenCalled();

    revoke.release(); // the write in the slot
    await second;
    expect(change).toHaveBeenCalled();
  });

  it('writes a revoke at once, then again after the changes ahead of it', async () => {
    const change = held();
    const first = runStreamdeckKeyChange('f', change.operation);
    await settle();
    const revoke = vi.fn(async () => {});

    const second = runStreamdeckKeyRevoke('f', revoke);
    await settle();
    expect(revoke).toHaveBeenCalledTimes(1);

    change.release();
    await Promise.all([first, second]);
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it('rejects with the second write\'s error', async () => {
    const revoke = vi.fn<() => Promise<void>>().mockResolvedValueOnce().mockRejectedValueOnce(new Error('DB down'));

    await expect(runStreamdeckKeyRevoke('g', revoke)).rejects.toThrow('DB down');
  });
});
