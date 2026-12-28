import { afterEach, describe, expect, it, vi } from 'vitest';
import { sleep } from './sleep';

describe('sleep', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves only after the given number of milliseconds', async () => {
    vi.useFakeTimers();
    let resolved = false;
    void sleep(1000).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
  });

  it('rejects with the reason and clears its timer when the signal fires', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const rejected = expect(sleep(1000, controller.signal)).rejects.toThrow('stop');

    controller.abort(new Error('stop'));

    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects at once for a signal that has already fired', async () => {
    await expect(sleep(1000, AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop');
  });
});
