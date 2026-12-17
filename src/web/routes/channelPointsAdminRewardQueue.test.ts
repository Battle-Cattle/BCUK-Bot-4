import { describe, it, expect } from 'vitest';
import { runRewardExclusive } from './channelPointsAdminRewardQueue';
import { deferred } from '../../test-utils/deferredPromise';

const ID = '12345678-1234-1234-8234-123456789abc';

describe('runRewardExclusive', () => {
  it('runs operations on one reward one after the other', async () => {
    const gate = deferred();
    const events: string[] = [];
    const first = runRewardExclusive(1, ID, async () => { events.push('a-start'); await gate.promise; events.push('a-end'); });
    const second = runRewardExclusive(1, ID, async () => { events.push('b'); });
    try {
      await Promise.resolve();
      expect(events).toEqual(['a-start']);
    } finally {
      gate.resolve();
      await Promise.allSettled([first, second]);
    }
    expect(events).toEqual(['a-start', 'a-end', 'b']);
  });

  it('treats differently-cased spellings of one reward ID as the same reward', async () => {
    const gate = deferred();
    const events: string[] = [];
    const first = runRewardExclusive(1, ID.toUpperCase(), async () => { events.push('a-start'); await gate.promise; });
    const second = runRewardExclusive(1, ID, async () => { events.push('b'); });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual(['a-start']);
    } finally {
      gate.resolve();
      await Promise.allSettled([first, second]);
    }
    expect(events).toEqual(['a-start', 'b']);
  });

  it('lets other rewards and other streamers run at the same time, and passes the result and errors through', async () => {
    const gate = deferred();
    const held = runRewardExclusive(1, ID, () => gate.promise);
    try {
      await expect(runRewardExclusive(2, ID, async () => 'other streamer')).resolves.toBe('other streamer');
      await expect(runRewardExclusive(1, '87654321-1234-1234-8234-123456789abc', async () => 'other reward')).resolves.toBe('other reward');
    } finally {
      gate.resolve();
      await held;
    }
    await expect(runRewardExclusive(1, ID, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(runRewardExclusive(1, ID, async () => 'still usable')).resolves.toBe('still usable');
  });
});
