// Retry of a failed owner "down" DM, ahead of the watcher's 30-minute still-down re-alert. Kept apart
// from `ownerAlertWatcher.ts` (which decides when an outage is worth a DM) so the watcher's own
// complexity stays flat: this module owns the backoff handle and the checks that decide whether a
// retry is still wanted, and knows nothing about which component it is for.
import { createLogger } from '../shared/logger';
import { BackoffRetry } from '../twitch/eventsub/backoffRetry';

const log = createLogger('OwnerAlertRetry');

/** Delay before the first retry of a failed "down" DM; doubled for each later attempt (15s, 30s, 60s, 120s, 240s). */
const DOWN_RETRY_BASE_MS = 15_000;

/** Upper bound on one retry delay. A safety bound only: five attempts never reach it (the last delay is 240s). */
const DOWN_RETRY_MAX_MS = 5 * 60_000;

/**
 * Retries per failure episode. The five delays add up to under 8 minutes, so the retries are over long
 * before the 30-minute still-down re-alert, which stays the fallback after that.
 */
const DOWN_RETRY_MAX_ATTEMPTS = 5;

/** The part of a component's alert state the retry reads and updates. */
export interface RetryableState {
  /** Bumped on every failing-episode boundary; a retry belongs to the generation it was scheduled in. */
  generation: number;
  failing: boolean;
  downAlertSent: boolean;
  /** The "down" DM still being sent for the current failure, or null. */
  inFlight: object | null;
  /** Handle for the pending retry of this component's failed "down" DM. */
  retry: BackoffRetry;
  /** Handle for the pending grace-period timer, or null. */
  pendingDownTimer: NodeJS.Timeout | null;
}

/**
 * Builds the retry handle a component's alert state holds for its failed "down" DM.
 * @returns A fresh {@link BackoffRetry} with nothing scheduled.
 */
export function createDownAlertRetry(): BackoffRetry {
  return new BackoffRetry(DOWN_RETRY_BASE_MS, DOWN_RETRY_MAX_MS, DOWN_RETRY_MAX_ATTEMPTS);
}

/**
 * Whether a retry scheduled in `generation` is still wanted: the component is still in that failure
 * episode, still failing, no "down" DM has been delivered for it (by a retry or by a catch-up report that
 * named it as still down), and none is being sent right now.
 * @param state - The component's alert state.
 * @param generation - The failure episode the retry was scheduled for.
 * @returns True if a retry should go ahead.
 */
export function isDownRetryDue(state: RetryableState, generation: number): boolean {
  return state.generation === generation && state.failing && !state.downAlertSent && state.inFlight === null;
}

/**
 * Applies the result of a "down" DM send to the component's state and, if it failed while a retry is
 * still wanted, schedules the next retry. The state is only touched if the send's episode is still the
 * current one, so a result that arrives after a recovery cannot revive `downAlertSent` or cancel a newer
 * episode's retry. A delivered DM in the current episode cancels its pending retry; the attempt counter is reset only at episode boundaries (see
 * {@link clearAlertTimers}), so a chain of retries cannot restart itself.
 * @param state - The component's alert state, mutated in place.
 * @param delivered - Whether the DM was delivered.
 * @param isCurrent - Whether the component is still in the failure episode the send was made for.
 * @param shouldRetry - Whether a retry is wanted, checked now and again when the timer fires.
 * @param run - Sends the retry; called once, when the delay has elapsed and `shouldRetry` still holds.
 * @returns void.
 */
export function settleDownSend(
  state: RetryableState,
  delivered: boolean,
  isCurrent: () => boolean,
  shouldRetry: () => boolean,
  run: () => void,
): void {
  if (isCurrent()) {
    state.inFlight = null;
    state.downAlertSent ||= delivered;
    // Only this episode's own retry: a send from an earlier episode must not cancel a newer one's.
    if (delivered) state.retry.cancel();
  }
  if (delivered || !shouldRetry()) return;
  const delay = state.retry.schedule(() => {
    if (shouldRetry()) run();
  });
  if (delay === null) log.warn('Gave up retrying a failed "down" DM; the still-down re-alert and the catch-up report are the fallback.');
}

/**
 * Cancels a component's pending grace-period timer and pending retry, and starts the retry backoff over.
 * Called at every point where the component leaves or begins a failure episode, and at shutdown.
 * @param state - The component's alert state, mutated in place.
 * @returns void.
 */
export function clearAlertTimers(state: Pick<RetryableState, 'pendingDownTimer' | 'retry'>): void {
  if (state.pendingDownTimer) {
    clearTimeout(state.pendingDownTimer);
    state.pendingDownTimer = null;
  }
  state.retry.reset();
}
