import { describe, it, expect } from 'vitest';
import { backoffDelayMs } from './backoff';

describe('backoffDelayMs', () => {
  // One row per caller, with that caller's base and cap, so none of their delays can move unnoticed.
  it.each([
    ['discord reconnect', 5_000, 300_000, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000]],
    ['voice reconnect', 5_000, 60_000, [5_000, 10_000, 20_000, 40_000, 60_000]],
    ['EventSub reconnect', 1_000, 30_000, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]],
    ['refresh failure', 5_000, 60_000, [5_000, 10_000, 20_000, 40_000, 60_000]],
  ])('%s', (_site, baseMs, maxMs, delays) => {
    expect(delays.map((_, attempt) => backoffDelayMs(attempt, baseMs, maxMs))).toEqual(delays);
  });

  it('stays at the cap for a very large attempt', () => {
    expect(backoffDelayMs(5_000, 1_000, 30_000)).toBe(30_000);
  });
});
