import { describe, it, expect, vi, afterEach } from 'vitest';
import { runStreamdeckKeyGrant, runStreamdeckKeyRevoke, streamdeckKeyRevokeCount } from './streamdeckKeyQueue';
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

describe('server access ordering', () => {
  it('writes a revoke at once, whatever user mutation is running', async () => {
    const mutation = held();
    const first = runUserMutation('b', mutation.operation);

    await expect(runStreamdeckKeyRevoke('b', 'g', async () => 'done')).resolves.toBe('done');

    mutation.release();
    await first;
  });

  it('refuses a grant asked for before a revoke, but not one asked for after or in another guild', async () => {
    const since = streamdeckKeyRevokeCount('e', 'g');
    await runStreamdeckKeyRevoke('e', 'g', async () => {});
    const grant = vi.fn(async () => 'granted');

    await expect(runStreamdeckKeyGrant('e', 'g', since, grant)).resolves.toBeNull();
    expect(grant).not.toHaveBeenCalled();
    await expect(runStreamdeckKeyGrant('e', 'g', streamdeckKeyRevokeCount('e', 'g'), grant)).resolves.toBe('granted');
    await expect(runStreamdeckKeyGrant('e', 'other', 0, grant)).resolves.toBe('granted');
  });

  it('writes a revoke after a grant already under way', async () => {
    const grant = held();
    const first = runStreamdeckKeyGrant('f', 'g', 0, grant.operation);
    await settle();
    const revoke = vi.fn(async () => {});
    const second = runStreamdeckKeyRevoke('f', 'g', revoke);
    await settle();
    expect(revoke).not.toHaveBeenCalled();

    grant.release();
    await Promise.all([first, second]);
    expect(revoke).toHaveBeenCalled();
  });

  it.each([
    ['refused', () => Promise.resolve(false)],
    ['failed', () => Promise.reject(new Error('DB down'))],
  ])('leaves earlier grants alone after a %s revoke', async (name, revoke) => {
    await runStreamdeckKeyRevoke(name, 'g', revoke).catch(() => {});

    expect(streamdeckKeyRevokeCount(name, 'g')).toBe(0);
  });

  it('reports a revoke still running after 15s as timed out, and still counts it when it lands', async () => {
    vi.useFakeTimers();
    const revoke = held();
    const first = runStreamdeckKeyRevoke('h', 'g', revoke.operation);
    const rejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;

    revoke.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(streamdeckKeyRevokeCount('h', 'g')).toBe(1);
  });
});
