import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));

import { clearAlertTimers, createDownAlertRetry, isDownRetryDue, settleDownSend, type RetryableState } from './ownerAlertRetry';

/** Builds an alert state for a component that is failing with no "down" DM sent yet, with `overrides` applied. */
function makeState(overrides: Partial<RetryableState> = {}): RetryableState {
  return { generation: 1, failing: true, downAlertSent: false, inFlight: {}, retry: createDownAlertRetry(), pendingDownTimer: null, ...overrides };
}

describe('ownerAlertRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('isDownRetryDue', () => {
    it('is due for a failing component in the same episode with nothing delivered or in flight', () => {
      expect(isDownRetryDue(makeState({ inFlight: null }), 1)).toBe(true);
    });

    it.each([
      ['the episode has moved on', { generation: 2, inFlight: null }],
      ['the component recovered', { failing: false, inFlight: null }],
      ['a down DM was delivered', { downAlertSent: true, inFlight: null }],
      ['a down DM is being sent', { inFlight: {} }],
    ])('is not due when %s', (_label, overrides) => {
      expect(isDownRetryDue(makeState(overrides), 1)).toBe(false);
    });
  });

  describe('settleDownSend', () => {
    it('clears the in-flight record and marks a delivered down DM sent when the episode is current', () => {
      const state = makeState();
      const run = vi.fn();
      settleDownSend(state, true, () => true, () => true, run);
      expect(state.inFlight).toBeNull();
      expect(state.downAlertSent).toBe(true);
      expect(state.retry.pending).toBe(false);
      expect(run).not.toHaveBeenCalled();
    });

    it('leaves a state alone when the send belonged to an earlier episode, and schedules nothing', () => {
      const inFlight = {};
      const state = makeState({ inFlight });
      settleDownSend(state, true, () => false, () => false, vi.fn());
      expect(state.inFlight).toBe(inFlight);
      expect(state.downAlertSent).toBe(false);
      expect(state.retry.pending).toBe(false);
    });

    it("does not cancel a newer episode's pending retry when a send from an earlier episode is delivered", () => {
      const state = makeState();
      state.retry.schedule(vi.fn()); // the newer episode's retry
      settleDownSend(state, true, () => false, () => false, vi.fn());
      expect(state.retry.pending).toBe(true);
    });

    it('keeps an already-delivered down DM marked sent when a later send fails', () => {
      const state = makeState({ downAlertSent: true });
      settleDownSend(state, false, () => true, () => false, vi.fn());
      expect(state.downAlertSent).toBe(true);
    });

    it('cancels a pending retry once a down DM is delivered', () => {
      const state = makeState();
      state.retry.schedule(vi.fn());
      settleDownSend(state, true, () => true, () => true, vi.fn());
      expect(state.retry.pending).toBe(false);
    });

    it('does not schedule a retry when none is wanted', () => {
      const state = makeState();
      settleDownSend(state, false, () => true, () => false, vi.fn());
      expect(state.retry.pending).toBe(false);
    });

    it('retries a failed send after the first delay, and only if a retry is still wanted then', async () => {
      const state = makeState();
      const run = vi.fn();
      let wanted = true;
      settleDownSend(state, false, () => true, () => wanted, run);
      expect(state.retry.pending).toBe(true);

      await vi.advanceTimersByTimeAsync(14_999);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledOnce();

      // A second failure, but by the time the timer fires the retry is no longer wanted.
      settleDownSend(state, false, () => true, () => wanted, run);
      wanted = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run).toHaveBeenCalledOnce();
    });

    it('backs off 15s, 30s, 60s, 120s, 240s and then gives up with a warning', async () => {
      const state = makeState();
      const run = vi.fn();
      const delays = [15_000, 30_000, 60_000, 120_000, 240_000];
      for (const [i, delay] of delays.entries()) {
        settleDownSend(state, false, () => true, () => true, run);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(run).toHaveBeenCalledTimes(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(run).toHaveBeenCalledTimes(i + 1);
      }

      expect(mockLog.warn).not.toHaveBeenCalled();
      settleDownSend(state, false, () => true, () => true, run);
      expect(state.retry.pending).toBe(false);
      expect(mockLog.warn).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(run).toHaveBeenCalledTimes(5);
    });
  });

  describe('clearAlertTimers', () => {
    it('cancels the grace timer and the retry, and starts the backoff over', async () => {
      const grace = vi.fn();
      const retryRun = vi.fn();
      const state = makeState({ pendingDownTimer: setTimeout(grace, 1_000) as unknown as NodeJS.Timeout });
      state.retry.schedule(retryRun);
      expect(state.retry.attempts).toBe(1);

      clearAlertTimers(state);
      expect(state.pendingDownTimer).toBeNull();
      expect(state.retry.pending).toBe(false);
      expect(state.retry.attempts).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(grace).not.toHaveBeenCalled();
      expect(retryRun).not.toHaveBeenCalled();
    });

    it('is safe on a state with nothing pending', () => {
      expect(() => clearAlertTimers(makeState())).not.toThrow();
    });
  });
});
