// Watches component health (`healthStore`) and DMs the bot owner, via `sendOwnerAlert`, when a
// component goes down for longer than a grace period, stays down past a cooldown, or recovers
// after a delivered "down" DM. Edge-triggered per component, and silent during a deliberate
// shutdown.
import { getHealthSnapshot, onHealthChanged } from '../shared/healthStore';
import { deriveComponentOks } from './ownerAlertHealth';
import { sendOwnerAlert, resolveOwnerDiscordId } from './ownerAlerts';
import { primeOwnerPushSender } from '../push/ownerPushSender';
import { recordMissedEpisode, discardMissedEpisodes, __resetOwnerAlertReportForTests } from './ownerAlertReport';
import { clearAlertTimers } from './ownerAlertRetry';
import {
  __resetOwnerAlertStateForTests,
  attemptDownAlert,
  componentStates,
  dispatchDownAlert,
  markShuttingDown,
  isShuttingDown,
  newComponentState,
  reportIfDelivered,
  triggerCatchUpReport,
  type ComponentAlertState,
} from './ownerAlertState';

/** How long a component may keep re-alerting while it stays in the failing state, before this watcher sends another notification. */
const REALERT_COOLDOWN_MS = 30 * 60_000;

/**
 * How long a component must stay failing before this watcher sends a "down" DM at all — a
 * quick reconnect (e.g. a brief EventSub WebSocket blip) that resolves within this window never
 * generates a "down"/"recovered" DM pair.
 */
export const DOWN_ALERT_GRACE_MS = 60_000;

let watcherStarted = false;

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
  if (isShuttingDown()) return;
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
  markShuttingDown();
  discardMissedEpisodes();
  for (const state of componentStates.values()) {
    // Nothing still failing counts as undelivered any more, so no catch-up report can name it.
    state.downAlertAttempted = false;
    clearAlertTimers(state);
  }
}

/**
 * Test-only: resets all watcher state so each test starts from a clean slate.
 * @internal
 */
export function __resetOwnerAlertWatcherForTests(): void {
  __resetOwnerAlertStateForTests();
  __resetOwnerAlertReportForTests();
  watcherStarted = false;
}
