// Watches component health (`healthStore`) and DMs the bot owner, via `sendOwnerAlert`, when a
// component goes down for longer than a grace period, stays down past a cooldown, or recovers
// after a delivered "down" DM. Edge-triggered per component, and silent during a deliberate
// shutdown.
import { getHealthSnapshot, onHealthChanged } from '../shared/healthStore';
import type { BackoffRetry } from '../twitch/eventsub/backoffRetry';
import { deriveComponentOks } from './ownerAlertHealth';
import { sendOwnerAlert, resolveOwnerDiscordId } from './ownerAlerts';
import { primeOwnerPushSender } from '../push/ownerPushSender';
import {
  collectStillDownUndelivered,
  recordMissedEpisode,
  sendCatchUpReport,
  settleInFlightOutage,
  discardMissedEpisodes,
  __resetOwnerAlertReportForTests,
  type InFlightOutage,
  type StillDownEpisode,
} from './ownerAlertReport';
import { clearAlertTimers, createDownAlertRetry, isDownRetryDue, settleDownSend } from './ownerAlertRetry';

/** How long a component may keep re-alerting while it stays in the failing state, before this watcher sends another notification. */
const REALERT_COOLDOWN_MS = 30 * 60_000;

/**
 * How long a component must stay failing before this watcher sends a "down" DM at all — a
 * quick reconnect (e.g. a brief EventSub WebSocket blip) that resolves within this window never
 * generates a "down"/"recovered" DM pair.
 */
export const DOWN_ALERT_GRACE_MS = 60_000;

/** Per-component edge-trigger state tracked across health-changed notifications. */
interface ComponentAlertState {
  failing: boolean;
  lastAlertAt: number;
  /**
   * Whether a "down" DM has actually been sent for the current failure. A component seeded as
   * failing at startup (e.g. `twitchChat`, before `startTwitchBot()` has run — see
   * {@link primeOwnerAlertBaseline}) starts with this false, so its eventual recovery doesn't fire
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
   * Handle for the pending {@link DOWN_ALERT_GRACE_MS} grace-period timer started on an ok→fail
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
   * Backoff handle for retrying a failed "down" DM ahead of the {@link REALERT_COOLDOWN_MS} re-alert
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
function newComponentState(failing: boolean, now: number): ComponentAlertState {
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

const componentStates = new Map<string, ComponentAlertState>();

let watcherStarted = false;

/**
 * Set by {@link stopOwnerAlertWatcher} once this process has started its own deliberate shutdown.
 * Checked at the top of {@link handleHealthChanged} so the disconnects that shutdown itself
 * causes (Twitch chat, Discord, EventSub, etc. all going down as components are stopped in turn)
 * are never mistaken for real outages — there's nothing useful to alert the owner about "the bot
 * is disconnecting because it's being restarted".
 */
let shuttingDown = false;

/**
 * Sends a "down" (or, for a cooldown re-notification, "still down") DM for a component — dropped
 * if the component has left this failure episode before the send goes out — and, only once
 * delivery is confirmed, marks {@link ComponentAlertState.downAlertSent} — so a component
 * whose down DM never reached the owner (no runtime, owner lookup failure, or a rejected send)
 * doesn't later fire a false "recovered" DM. Guards against a delayed delivery result from an
 * earlier failure episode incorrectly marking a newer one, via {@link ComponentAlertState.generation}.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param error - The component's current error message, if any.
 * @param state - The component's tracked alert state, mutated in place once delivery resolves.
 * @param stillDown - Whether this is a cooldown re-notification for an already-failing component,
 *   rather than the initial down transition.
 * @returns void — the alert send and any resulting state update happen asynchronously. Does nothing
 *   if a "down" DM for this component is still in flight.
 */
function dispatchDownAlert(componentId: string, error: string | null, state: ComponentAlertState, stillDown: boolean): void {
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
  const shouldRetry = (): boolean => !shuttingDown && isDownRetryDue(state, generation);
  void sendOwnerAlert(`🔴 ${componentId} ${label}: ${error ?? 'unknown error'}`, stillCurrent, componentId).then((delivered) => {
    settleDownSend(state, delivered, stillCurrent, shouldRetry, () => attemptDownAlert(componentId, state, generation, error, stillDown));
    // After shutdown begins a failed send must not start a catch-up report; a delivered one still gets its recovered DM.
    if (delivered || !shuttingDown) settleInFlightOutage(componentId, outage, delivered, getStillDownUndelivered);
    reportIfDelivered(delivered);
  });
}

/**
 * Makes one attempt at a component's "down" DM: the grace timer's first attempt, or a retry of a failed
 * one. Does nothing if the component has left the failure episode it was scheduled for (recovered, or
 * recovered and failed again — see {@link ComponentAlertState.generation}) or is no longer tracked. Otherwise it
 * re-derives the error from a fresh health snapshot (falling back to `fallbackError`, in case the
 * snapshot no longer has one for the component), records the attempt, and dispatches the DM.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param state - The component's alert state.
 * @param generation - The failure episode this attempt was scheduled for.
 * @param fallbackError - The error as read when the attempt was scheduled.
 * @param stillDown - Whether this is a "still down" DM rather than the first "down" one.
 * @returns void.
 */
function attemptDownAlert(componentId: string, state: ComponentAlertState, generation: number, fallbackError: string | null, stillDown: boolean): void {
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
 * nothing left to report (see {@link stopOwnerAlertWatcher}), so this sends nothing.
 * @returns void — the send happens asynchronously.
 */
function triggerCatchUpReport(): void {
  void sendCatchUpReport(getStillDownUndelivered);
}

/**
 * Follow-up for any alert DM: once one is delivered the channel works, so try the catch-up report.
 * @param delivered - Whether the DM just sent was delivered.
 * @returns void.
 */
function reportIfDelivered(delivered: boolean): void {
  if (delivered) triggerCatchUpReport();
}

/**
 * Records a component seen for the first time: stored (not alerted on) if it starts out healthy,
 * matching the "nothing was wrong before" baseline. A component that starts out failing is
 * handed to {@link handleNewFailure} so it goes through the same {@link DOWN_ALERT_GRACE_MS}
 * grace period as any other ok→fail transition — otherwise a brief blip on a newly-added
 * component (e.g. a streamer's EventSub connection right after setup) would DM the owner
 * immediately while the identical blip on a pre-existing component would be suppressed.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param ok - Whether the component is currently healthy.
 * @param error - The component's current error message, if failing.
 * @returns void.
 */
function handleFirstSeenComponent(componentId: string, ok: boolean, error: string | null): void {
  const state = newComponentState(false, 0);
  componentStates.set(componentId, state);
  if (!ok) {
    handleNewFailure(componentId, error, state, Date.now());
  }
}

/**
 * Handles a fail→ok transition: cancels a still-pending grace-period timer (the component
 * recovered before it ever fired, so this was a quick reconnect — no "down" DM was sent, and
 * none will be now), then announces the recovery only if a "down" DM was actually delivered for
 * this failure — otherwise this is a component that was merely seeded as failing at startup
 * (e.g. twitchChat, before startTwitchBot() has run), whose down DM never reached the owner, or
 * that recovered within the grace period, finishing its normal startup/blip rather than
 * undergoing a real recovery.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param existing - The component's tracked alert state, mutated in place.
 * @param now - The current timestamp, as already read by the caller.
 * @returns void.
 */
function handleRecovery(componentId: string, existing: ComponentAlertState, now: number): void {
  existing.failing = false;
  existing.lastAlertAt = now;
  clearAlertTimers(existing);
  const wasAlerted = existing.downAlertSent;
  // A "down" DM still being sent settles this outage itself once it resolves, so it isn't missed yet.
  const wasMissed = existing.downAlertAttempted && !wasAlerted && existing.inFlight === null;
  if (existing.inFlight && !wasAlerted) existing.inFlight.endedAt = now;
  existing.downAlertSent = false;
  existing.downAlertAttempted = false;
  existing.inFlight = null;
  // Bump the generation so a still-in-flight down-DM delivery from this now-ended episode can't
  // resurrect downAlertSent (via dispatchDownAlert's delayed .then()) after this recovery.
  existing.generation += 1;
  if (wasAlerted) {
    // Drop the notice if the component fails again before a channel sends it (push can wait on its subscription lookup).
    const recoveryGeneration = existing.generation;
    const stillRecovered = (): boolean => existing.generation === recoveryGeneration;
    void sendOwnerAlert(`✅ ${componentId} recovered`, stillRecovered, componentId).then((delivered) => {
      reportIfDelivered(delivered);
    });
  }
  if (wasMissed) recordMissedEpisode({ componentId, error: existing.lastError, from: existing.failingSince, to: now });
  // Discord coming back is the moment a report can finally get out; so is any missed outage ending.
  if (wasMissed || componentId === 'discord') triggerCatchUpReport();
}

/**
 * Handles an ok→fail transition: marks the component failing and schedules its "down" DM after
 * {@link DOWN_ALERT_GRACE_MS} rather than sending immediately — a component that recovers before
 * this timer fires (see {@link handleRecovery}, which cancels it) was just a quick reconnect, and
 * gets no DM at all. The error message is re-derived from a fresh health snapshot when the timer
 * fires (see {@link attemptDownAlert}), in case it changed during the grace window.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param error - The component's error message as of this transition, used as a fallback if a
 *   fresh snapshot read (once the timer fires) no longer has one for this component.
 * @param existing - The component's tracked alert state, mutated in place.
 * @param now - The current timestamp, as already read by the caller.
 * @returns void.
 */
function handleNewFailure(componentId: string, error: string | null, existing: ComponentAlertState, now: number): void {
  clearAlertTimers(existing);
  existing.failing = true;
  existing.lastAlertAt = now;
  existing.downAlertSent = false;
  existing.downAlertAttempted = false;
  existing.inFlight = null;
  existing.failingSince = now;
  existing.lastError = error;
  existing.generation += 1;
  const generation = existing.generation;
  existing.pendingDownTimer = setTimeout(() => attemptDownAlert(componentId, existing, generation, error, false), DOWN_ALERT_GRACE_MS);
}

/**
 * Reacts to one component's latest ok/fail state against its previously tracked state: sends an
 * edge-triggered DM alert on a fail→ok or ok→fail transition (see {@link handleRecovery} and
 * {@link handleNewFailure}), or a "still down" DM once the {@link REALERT_COOLDOWN_MS} cooldown
 * has elapsed for a component that's stayed failing.
 * @param componentId - The component's stable id (see {@link deriveComponentOks}).
 * @param ok - Whether the component is currently healthy.
 * @param error - The component's current error message, if failing.
 * @param existing - The component's previously tracked alert state, mutated in place.
 * @returns void.
 */
function handleTrackedComponent(componentId: string, ok: boolean, error: string | null, existing: ComponentAlertState): void {
  const now = Date.now();

  if (ok && existing.failing) {
    handleRecovery(componentId, existing, now);
  } else if (!ok && !existing.failing) {
    handleNewFailure(componentId, error, existing, now);
  } else if (!ok && existing.failing && now - existing.lastAlertAt > REALERT_COOLDOWN_MS) {
    existing.lastAlertAt = now;
    existing.downAlertAttempted = true;
    existing.lastError = error;
    dispatchDownAlert(componentId, error, existing, true);
  }
}

/**
 * Reacts to one health-changed notification: derives every tracked component's ok/fail state
 * from the latest snapshot and dispatches each one to {@link handleFirstSeenComponent} or
 * {@link handleTrackedComponent} depending on whether it's been seen before.
 * @returns void.
 */
function handleHealthChanged(): void {
  if (shuttingDown) return;
  const snapshot = getHealthSnapshot();
  const componentOks = deriveComponentOks(snapshot);

  for (const [componentId, { ok, error }] of componentOks) {
    const existing = componentStates.get(componentId);
    if (existing) {
      handleTrackedComponent(componentId, ok, error, existing);
    } else {
      handleFirstSeenComponent(componentId, ok, error);
    }
  }
  forgetRemovedComponents(componentOks);
}

/**
 * Drops the tracked state of every component no longer in the health snapshot (e.g. an EventSub
 * streamer whose connection was stopped for good), cancelling any pending "down" DM for it — the
 * component was removed on purpose, so alerting on it later would be a false alarm, and its
 * state would otherwise never be cleared.
 * @param componentOks - The components in the current health snapshot.
 * @returns void.
 */
function forgetRemovedComponents(componentOks: Map<string, unknown>): void {
  for (const [componentId, state] of componentStates) {
    if (componentOks.has(componentId)) continue;
    clearAlertTimers(state);
    // Bump the generation so a "down" DM already waiting on Discord or the owner lookup is dropped too.
    state.generation += 1;
    componentStates.delete(componentId);
  }
}

/**
 * Seeds this watcher's baseline component state and owner-ID cache from the current health
 * snapshot, without sending any alerts. Call once from `index.ts`, after
 * `registerOwnerAlertRuntime` (in `ownerAlerts.ts`) and before {@link startOwnerAlertWatcher} — otherwise the
 * watcher's first health-changed notification would compare against an empty baseline and fire
 * false "down" alerts for components still mid-startup (e.g. Twitch chat, before
 * `startTwitchBot()` has run). Also resolves and caches the owner's Discord ID up front (via
 * {@link resolveOwnerDiscordId}) so the very first real failure — e.g. a DB outage — doesn't skip
 * its alert because the owner-ID cache in `ownerAlerts.ts` was never populated yet, and likewise
 * loads the owner's Web Push subscriptions (see `primeOwnerPushSender`) when push is configured.
 * Resolves the owner ID *before* taking the health snapshot — the watcher isn't listening yet
 * at this point, so nothing here reacts to concurrent health changes, but a snapshot taken
 * before that await could still go stale (e.g. Discord finishing its connect) by the time this
 * function returns and the caller starts the watcher, seeding a baseline that's already wrong.
 * @returns Resolves once both owner-ID resolution and baseline seeding have completed.
 */
export async function primeOwnerAlertBaseline(): Promise<void> {
  await resolveOwnerDiscordId();
  // Also gets Web Push ready (loads the owner's subscriptions, starts the change listener); never rejects.
  await primeOwnerPushSender();
  const snapshot = getHealthSnapshot();
  const componentOks = deriveComponentOks(snapshot);
  const now = Date.now();
  for (const [componentId, { ok }] of componentOks) {
    // downAlertSent starts false even for a component seeded as already-failing (e.g. twitchChat,
    // before startTwitchBot() has run) — no "down" DM was actually sent for this baseline state,
    // so its later recovery must not fire a "recovered" DM either. See handleHealthChanged.
    componentStates.set(componentId, newComponentState(!ok, now));
  }
}

/**
 * Subscribes to `healthStore.onHealthChanged` and starts sending owner DM alerts on
 * component health transitions. Call once from `index.ts`, after {@link primeOwnerAlertBaseline}.
 * Idempotent — a second call is a no-op, so it can never register a duplicate listener.
 * @returns void.
 */
export function startOwnerAlertWatcher(): void {
  if (watcherStarted) return;
  watcherStarted = true;
  onHealthChanged(handleHealthChanged);
}

/**
 * Marks this process as deliberately shutting down, so every disconnect that follows (Twitch
 * chat, Discord, EventSub, etc. going down as `index.ts`'s `shutdown()` stops each component in
 * turn) is ignored by {@link handleHealthChanged} instead of being treated as a real outage.
 * Call once, as the very first step of `shutdown()` — before any component is actually stopped —
 * so no disconnect it causes can start a grace-period timer (see {@link DOWN_ALERT_GRACE_MS})
 * that might otherwise still be pending when the process exits, or (on a slow shutdown) fire
 * before it does. There's no matching "resume" — a process that's shutting down never un-shuts-down;
 * the next process boots with its own fresh module state instead.
 * Also cancels any grace-period timer already pending for a component that failed moments before
 * shutdown began, for the same reason — that alert is about to become moot. Likewise it drops the
 * held catch-up report outages and stops any still-failing component counting as an undelivered
 * outage, so no catch-up report is sent once shutdown has begun.
 * @returns void.
 */
export function stopOwnerAlertWatcher(): void {
  shuttingDown = true;
  discardMissedEpisodes();
  for (const state of componentStates.values()) {
    // Nothing still failing counts as undelivered any more, so no catch-up report can name it.
    state.downAlertAttempted = false;
    clearAlertTimers(state);
  }
}

/** Test-only: resets all watcher state so each test starts from a clean slate. */
export function __resetOwnerAlertWatcherForTests(): void {
  for (const state of componentStates.values()) clearAlertTimers(state);
  componentStates.clear();
  __resetOwnerAlertReportForTests();
  watcherStarted = false;
  shuttingDown = false;
}
