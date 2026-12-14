import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));

const health = vi.hoisted(() => ({ oks: new Map<string, { ok: boolean; error: string | null }>() }));
vi.mock('../shared/healthStore', () => ({ getHealthSnapshot: () => ({}) }));
vi.mock('./ownerAlertHealth', () => ({ deriveComponentOks: () => health.oks }));

const alerts = vi.hoisted(() => ({ sendOwnerAlert: vi.fn() }));
vi.mock('./ownerAlerts', () => ({ sendOwnerAlert: alerts.sendOwnerAlert }));

vi.mock('./ownerAlertReport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ownerAlertReport')>()),
  sendCatchUpReport: vi.fn().mockResolvedValue(undefined),
  settleInFlightOutage: vi.fn(),
}));

import { sendCatchUpReport, settleInFlightOutage } from './ownerAlertReport';
import {
  __resetOwnerAlertStateForTests,
  attemptDownAlert,
  componentStates,
  dispatchDownAlert,
  isShuttingDown,
  markShuttingDown,
  newComponentState,
  reportIfDelivered,
  type ComponentAlertState,
} from './ownerAlertState';

/** Lets pending promise continuations run, so fire-and-forget alert chains settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Adds a tracked, failing `db` component and returns its state. */
function trackFailingDb(): ComponentAlertState {
  const state = newComponentState(true, 1_000);
  componentStates.set('db', state);
  return state;
}

describe('ownerAlertState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    health.oks = new Map();
    alerts.sendOwnerAlert.mockResolvedValue(true);
    __resetOwnerAlertStateForTests();
  });

  afterEach(() => {
    __resetOwnerAlertStateForTests();
    vi.useRealTimers();
  });

  describe('newComponentState', () => {
    it('starts with no "down" DM attempted, sent or in flight', () => {
      const state = newComponentState(true, 5_000);
      expect(state).toMatchObject({
        failing: true,
        lastAlertAt: 5_000,
        failingSince: 5_000,
        downAlertSent: false,
        downAlertAttempted: false,
        inFlight: null,
        pendingDownTimer: null,
        lastError: null,
        generation: 0,
      });
    });
  });

  describe('dispatchDownAlert', () => {
    it('sends the "down" or "still down" DM and holds one send in flight at a time', () => {
      const state = trackFailingDb();
      alerts.sendOwnerAlert.mockReturnValue(new Promise(() => {}));
      dispatchDownAlert('db', 'boom', state, false);
      dispatchDownAlert('db', 'boom', state, true);
      expect(alerts.sendOwnerAlert).toHaveBeenCalledTimes(1);
      expect(alerts.sendOwnerAlert.mock.calls[0]?.[0]).toBe('🔴 db is down: boom');
      expect(state.inFlight).toMatchObject({ from: 1_000, error: 'boom', endedAt: null });
    });

    it('words a cooldown re-notification as "still down" and an unknown error as such', () => {
      const state = trackFailingDb();
      dispatchDownAlert('db', null, state, true);
      expect(alerts.sendOwnerAlert.mock.calls[0]?.[0]).toBe('🔴 db is still down: unknown error');
    });

    it('marks the DM delivered and tries the catch-up report once the send resolves', async () => {
      const state = trackFailingDb();
      dispatchDownAlert('db', 'boom', state, false);
      await flush();
      expect(state.downAlertSent).toBe(true);
      expect(state.inFlight).toBeNull();
      expect(settleInFlightOutage).toHaveBeenCalledTimes(1);
      expect(sendCatchUpReport).toHaveBeenCalledTimes(1);
    });

    it('drops the DM when the component has moved past the episode it was sent for', async () => {
      const state = trackFailingDb();
      dispatchDownAlert('db', 'boom', state, false);
      const stillCurrent = alerts.sendOwnerAlert.mock.calls[0]?.[1] as () => boolean;
      expect(stillCurrent()).toBe(true);
      state.generation += 1;
      expect(stillCurrent()).toBe(false);
    });

    it('retries a failed DM after a delay while the episode is still current', async () => {
      const state = trackFailingDb();
      alerts.sendOwnerAlert.mockResolvedValue(false);
      dispatchDownAlert('db', 'boom', state, false);
      await flush();
      expect(alerts.sendOwnerAlert).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      await flush();
      expect(alerts.sendOwnerAlert).toHaveBeenCalledTimes(2);
    });

    it('schedules no retry and no catch-up settlement for a send that fails after shutdown began', async () => {
      const state = trackFailingDb();
      let resolveSend: (delivered: boolean) => void = () => {};
      alerts.sendOwnerAlert.mockReturnValue(new Promise<boolean>((resolve) => { resolveSend = resolve; }));
      dispatchDownAlert('db', 'boom', state, false);
      markShuttingDown();
      resolveSend(false);
      await flush();
      expect(vi.getTimerCount()).toBe(0);
      expect(settleInFlightOutage).not.toHaveBeenCalled();
    });

    it('still settles a send that is delivered after shutdown began', async () => {
      const state = trackFailingDb();
      let resolveSend: (delivered: boolean) => void = () => {};
      alerts.sendOwnerAlert.mockReturnValue(new Promise<boolean>((resolve) => { resolveSend = resolve; }));
      dispatchDownAlert('db', 'boom', state, false);
      markShuttingDown();
      resolveSend(true);
      await flush();
      expect(state.downAlertSent).toBe(true);
      expect(settleInFlightOutage).toHaveBeenCalledTimes(1);
    });
  });

  describe('attemptDownAlert', () => {
    it('does nothing for a state the map no longer holds, or one that has moved to a newer episode', () => {
      const state = trackFailingDb();
      componentStates.set('db', newComponentState(true, 2_000));
      attemptDownAlert('db', state, 0, 'boom', false);
      expect(alerts.sendOwnerAlert).not.toHaveBeenCalled();

      const current = trackFailingDb();
      current.generation = 3;
      attemptDownAlert('db', current, 2, 'boom', false);
      expect(alerts.sendOwnerAlert).not.toHaveBeenCalled();
    });

    it('records the attempt with the latest error from a fresh health snapshot', () => {
      const state = trackFailingDb();
      health.oks = new Map([['db', { ok: false, error: 'fresh error' }]]);
      attemptDownAlert('db', state, 0, 'old error', false);
      expect(state.downAlertAttempted).toBe(true);
      expect(state.lastError).toBe('fresh error');
      expect(state.pendingDownTimer).toBeNull();
      expect(alerts.sendOwnerAlert.mock.calls[0]?.[0]).toBe('🔴 db is down: fresh error');
    });

    it('falls back to the error it was scheduled with when the snapshot has none', () => {
      const state = trackFailingDb();
      attemptDownAlert('db', state, 0, 'old error', false);
      expect(state.lastError).toBe('old error');
      expect(alerts.sendOwnerAlert.mock.calls[0]?.[0]).toBe('🔴 db is down: old error');
    });
  });

  describe('reportIfDelivered', () => {
    it('tries the catch-up report only for a delivered DM', () => {
      reportIfDelivered(false);
      expect(sendCatchUpReport).not.toHaveBeenCalled();
      reportIfDelivered(true);
      expect(sendCatchUpReport).toHaveBeenCalledTimes(1);
    });
  });

  describe('shutdown flag and reset', () => {
    it('reports shutdown once marked, and the test reset clears the flag, the states and their timers', () => {
      expect(isShuttingDown()).toBe(false);
      markShuttingDown();
      expect(isShuttingDown()).toBe(true);

      const state = trackFailingDb();
      state.pendingDownTimer = setTimeout(() => {}, 60_000);
      expect(vi.getTimerCount()).toBe(1);
      __resetOwnerAlertStateForTests();
      expect(isShuttingDown()).toBe(false);
      expect(componentStates.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
