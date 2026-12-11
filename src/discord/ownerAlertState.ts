// Per-component state and the "down" DM send for the owner alert watcher (`ownerAlertWatcher.ts`,
// which owns the transition handlers and the start/stop lifecycle). Holds the edge-trigger state
// tracked per component, the deliberate-shutdown flag, and the send that settles against them.
// Imports run one way only: the watcher imports this file, never the reverse.
import { getHealthSnapshot } from '../shared/healthStore';
import type { BackoffRetry } from '../twitch/eventsub/backoffRetry';
import { deriveComponentOks } from './ownerAlertHealth';
import { sendOwnerAlert } from './ownerAlerts';
import {
  collectStillDownUndelivered,
  sendCatchUpReport,
  settleInFlightOutage,
  type InFlightOutage,
  type StillDownEpisode,
} from './ownerAlertReport';
import { clearAlertTimers, createDownAlertRetry, isDownRetryDue, settleDownSend } from './ownerAlertRetry';

/** Per-component edge-trigger state tracked across health-changed notifications. */
export interface ComponentAlertState {
  failing: boolean;
  lastAlertAt: number;
  /**
   * Whether a "down" DM has actually been sent for the current failure. A component seeded as
   * failing at startup (e.g. `twitchChat`, before `startTwitchBot()` has run — see
   * `primeOwnerAlertBaseline` in `ownerAlertWatcher.ts`) starts with this false, so its eventual recovery doesn't fire
   * a "recovered" DM with no matching prior "down" DM.
   */
  downAlertSent: boolean;
  /**
   * Bumped on every failing-episode boundary — a fresh ok→fail transition (or first seen already
   * failing), and a fail→ok recovery. Lets {@link dispatchDownAlert}'s delayed delivery result
   * detect that the component has since moved past the episode it was sent for (recovered, or
   * recovered and failed again) and skip marking {@link downAlertSent} for one that's no longer
   * current.
   */
  generation: number;
  /**
   * Handle for the pending `DOWN_ALERT_GRACE_MS` (in `ownerAlertWatcher.ts`) grace-period timer started on an ok→fail
   * transition, or null once it has fired or been cancelled by a recovery within the window. Kept
   * so a fail→ok transition during the grace window can cancel it — suppressing the "down" DM
   * entirely for a quick reconnect.
   */
  pendingDownTimer: NodeJS.Timeout | null;
  /**
   * Whether the grace timer fired and a "down" DM was attempted for the current failure (whether or
   * not it was delivered). A failure that recovers with this true but {@link downAlertSent} false
   * is an outage the owner was never told about, and goes into the catch-up report.
   */
  downAlertAttempted: boolean;
  /**
   * The "down" DM for the current failure while it is still being sent (waiting for Discord, the
   * owner lookup, or the send itself), else null. Such a component is left out of the catch-up
   * report, since its own DM may still arrive. If the component recovers meanwhile, the record
   * notes when, and the outage is settled once the send resolves (see `settleInFlightOutage`).
   */
  inFlight: InFlightOutage | null;
  /** Timestamp (ms) at which the current failure began, for the catch-up report's "from" time. */
  failingSince: number;
  /** The error message in the last "down" DM attempted for the current failure, for the catch-up report. */
  lastError: string | null;
  /**
   * Backoff handle for retrying a failed "down" DM ahead of the `REALERT_COOLDOWN_MS` re-alert (in `ownerAlertWatcher.ts`)
   * (see `ownerAlertRetry.ts`). Cancelled and reset whenever the component leaves or begins a failure
   * episode, and at shutdown.
   */
  retry: BackoffRetry;
}

/**
 * Builds the alert state for a component, with no "down" DM attempted or sent.
 * @param failing - Whether the component is failing now.
 * @param now - Timestamp (ms) used as the last-alert and failure-start time for a component that is.
 * @returns The fresh state.
 */
export function newComponentState(failing: boolean, now: number): ComponentAlertState {
  return {
    failing,
    lastAlertAt: now,
    downAlertSent: false,
    generation: 0,
    pendingDownTimer: null,
    downAlertAttempted: false,
    inFlight: null,
    failingSince: now,
    lastError: null,
    retry: createDownAlertRetry(),
  };
}

/** Per-component edge-trigger state, keyed by the component's stable id. Never reassigned: the baseline replaces entries in place. */
export const componentStates = new Map<string, ComponentAlertState>();

/**
 * Set by {@link markShuttingDown} once this process has started its own deliberate shutdown.
 * Read through {@link isShuttingDown} when a send resolves or a retry timer fires, never once up
 * front, so a send already in flight at shutdown is still treated as one that is stopping.
 */
let shuttingDown = false;

/**
 * Says whether this process has started its deliberate shutdown.
 * @returns True once {@link markShuttingDown} has been called.
 */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Marks this process as shutting down, so every disconnect that follows is ignored rather than
 * alerted on. There is no matching "resume": the next process boots with fresh module state.
 * @returns void.
 */
export function markShuttingDown(): void {
  shuttingDown = true;
}

/**
 * Test-only: clears every tracked component (and its timers) and the shutdown flag, so each test
 * starts from a clean slate.
 * @returns void.
 */
export function __resetOwnerAlertStateForTests(): void {
  for (const state of componentStates.values()) clearAlertTimers(state);
  componentStates.clear();
  shuttingDown = false;
}

/**
 * Sends a "down" (or, for a cooldown re-notification, "still down") DM for a component — dropped
 * if the component has left this failure episode before the send goes out — and, only once
 * delivery is confirmed, marks {@link ComponentAlertState.downAlertSent} — so a component
 * whose down DM never reached the owner (no runtime, owner lookup failure, or a rejected send)
 * doesn't later fire a false "recovered" DM. Guards against a delayed delivery result from an
 * earlier failure episode incorrectly marking a newer one, via {@link ComponentAlertState.generation}.
 * @param componentId - The component's stable id (see `deriveComponentOks`).
 * @param error - The component's current error message, if any.
 * @param state - The component's tracked alert state, mutated in place once delivery resolves.
 * @param stillDown - Whether this is a cooldown re-notification for an already-failing component,
 *   rather than the initial down transition.
 * @returns void — the alert send and any resulting state update happen asynchronously. Does nothing
 *   if a "down" DM for this component is still in flight.
 */
export function dispatchDownAlert(componentId: string, error: string | null, state: ComponentAlertState, stillDown: boolean): void {
  // A second send must not start while the first is in flight: it would replace the in-flight record
  // the first one settles against. The next cooldown re-alert tries again.
  if (state.inFlight) return;
  const generation = state.generation;
  const label = stillDown ? 'is still down' : 'is down';
  // Dropped if the component has moved past this failure episode while the send waited for
  // Discord or the owner lookup — otherwise a recovery in that window (which sends no "recovered" DM, since no down
  // DM had been delivered yet) would leave the owner looking at a stale "down" DM.
  const stillCurrent = (): boolean => state.generation === generation;
  const outage: InFlightOutage = { from: state.failingSince, error, endedAt: null, isStillDown: () => state.failing };
  state.inFlight = outage;
  // A failed send is retried only while this episode is still current and still wants a "down" DM, and
  // never once shutdown has begun (stopping does not bump the generation).
  const shouldRetry = (): boolean => !isShuttingDown() && isDownRetryDue(state, generation);
  void sendOwnerAlert(`🔴 ${componentId} ${label}: ${error ?? 'unknown error'}`, stillCurrent, componentId).then((delivered) => {
    settleDownSend(state, delivered, stillCurrent, shouldRetry, () => attemptDownAlert(componentId, state, generation, error, stillDown));
    // After shutdown begins a failed send must not start a catch-up report; a delivered one still gets its recovered DM.
    if (delivered || !isShuttingDown()) settleInFlightOutage(componentId, outage, delivered, getStillDownUndelivered);
    reportIfDelivered(delivered);
  });
}

/**
 * Makes one attempt at a component's "down" DM: the grace timer's first attempt, or a retry of a failed
 * one. Does nothing if the component has left the failure episode it was scheduled for (recovered, or
 * recovered and failed again — see {@link ComponentAlertState.generation}) or is no longer tracked. Otherwise it
 * re-derives the error from a fresh health snapshot (falling back to `fallbackError`, in case the
 * snapshot no longer has one for the component), records the attempt, and dispatches the DM.
 * @param componentId - The component's stable id (see `deriveComponentOks`).
 * @param state - The component's alert state.
 * @param generation - The failure episode this attempt was scheduled for.
 * @param fallbackError - The error as read when the attempt was scheduled.
 * @param stillDown - Whether this is a "still down" DM rather than the first "down" one.
 * @returns void.
 */
export function attemptDownAlert(componentId: string, state: ComponentAlertState, generation: number, fallbackError: string | null, stillDown: boolean): void {
  // Also a no-op for a state the map no longer holds (removed, or replaced when the baseline was seeded).
  if (componentStates.get(componentId) !== state || state.generation !== generation) return;
  state.pendingDownTimer = null;
  const latestError = deriveComponentOks(getHealthSnapshot()).get(componentId)?.error ?? fallbackError;
  state.downAlertAttempted = true;
  state.lastError = latestError;
  dispatchDownAlert(componentId, latestError, state, stillDown);
}

/**
 * Lists the components still failing whose "down" DM never reached the owner, for the catch-up report.
 * @returns The still-down components (see {@link collectStillDownUndelivered} in `ownerAlertReport.ts`).
 */
function getStillDownUndelivered(): StillDownEpisode[] {
  return collectStillDownUndelivered(componentStates);
}

/**
 * Tries to send the catch-up report for undelivered outages. After a deliberate shutdown there is
 * nothing left to report (see `stopOwnerAlertWatcher` in `ownerAlertWatcher.ts`), so this sends nothing.
 * @returns void — the send happens asynchronously.
 */
export function triggerCatchUpReport(): void {
  void sendCatchUpReport(getStillDownUndelivered);
}

/**
 * Follow-up for any alert DM: once one is delivered the channel works, so try the catch-up report.
 * @param delivered - Whether the DM just sent was delivered.
 * @returns void.
 */
export function reportIfDelivered(delivered: boolean): void {
  if (delivered) triggerCatchUpReport();
}
