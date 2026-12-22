// The offline reward pause's state for each login (#1485): what has been applied, the generation that lets a superseded
// pass stop early, the holds on a streamer whose credentials are changing, and the shared limit on what a login logs.
import { createLogger } from '../shared/logger';
import type { DbOfflinePauseStreamer } from '../db';
import type { PauseDecisionState } from './rewardOfflinePauseDecision';
import { addHold, removeHold } from './rewardOfflinePauseQueue';

const log = createLogger('RewardOfflinePause');

/** The least time between two logged failures for one login, so a broken token doesn't log on every 60s poll. */
const ERROR_LOG_INTERVAL_MS = 10 * 60 * 1000;

/** What the bot has applied to one login's rewards, as far as this process knows. */
export interface LoginState extends PauseDecisionState {
  /** When a pause pass last ran to the end, so the offline stretch is scanned again for rewards enabled or created since. */
  scannedAt: number;
  /** Bumped by each pause or unpause decision, so a pass that is no longer the latest stops early. */
  generation: number;
  /** Which pass is queued or running for this login, so a repeated live poll doesn't start (and cancel) another unpause. */
  pending: 'pause' | 'unpause' | null;
  /** When a failure was last logged for this login. */
  lastErrorLoggedAt: number;
  /** The `streamer.id` behind the login. */
  streamerId: number;
}

/** Each monitored login's state, by login key. */
export const states = new Map<string, LoginState>();

/** Last generation handed out. Module-wide, so a login dropped and re-added never reuses a number a queued pass still holds. */
let lastGeneration = 0;

/**
 * Hands out the next generation number.
 * @returns A number no earlier caller was given.
 */
export function nextGeneration(): number {
  lastGeneration += 1;
  return lastGeneration;
}

/**
 * Takes the login's next log slot, so everything a login logs about its passes shares one limit.
 * @param state - The login's state, which remembers when it last logged.
 * @param now - Current time in epoch milliseconds.
 * @returns True when enough time has passed since the last log, and the slot is now taken.
 */
function claimLogSlot(state: LoginState, now: number): boolean {
  if (now - state.lastErrorLoggedAt < ERROR_LOG_INTERVAL_MS) return false;
  state.lastErrorLoggedAt = now;
  return true;
}

/**
 * Logs a failed pass at most once per interval for a login.
 * @param login - Lowercased Twitch login.
 * @param state - The login's state, which remembers when it last logged.
 * @param action - Which pass failed.
 * @param err - What it threw.
 * @param now - Current time in epoch milliseconds.
 */
export function logPassFailure(login: string, state: LoginState, action: string, err: unknown, now: number): void {
  if (!claimLogSlot(state, now)) return;
  log.error(`Offline reward ${action} failed for ${login} (logged at most every ${ERROR_LOG_INTERVAL_MS / 60_000} minutes):`, err);
}

/**
 * Builds the function a pass reports its failures with, under the login's log limit.
 * @param state - The login's state.
 * @returns The reporting function.
 */
export function createPassWarn(state: LoginState): (message: string, err: unknown) => void {
  return (message, err) => {
    if (claimLogSlot(state, Date.now())) log.warn(`${message} (logged at most every ${ERROR_LOG_INTERVAL_MS / 60_000} minutes)`, err);
  };
}

/**
 * Records how a pass ended on the login's state.
 * @param login - Lowercased Twitch login.
 * @param state - The login's state.
 * @param action - Which pass ran.
 * @param done - Whether it ran to the end.
 * @param now - Current time in epoch milliseconds, when the pass was decided.
 */
export function recordOutcome(login: string, state: LoginState, action: 'pause' | 'unpause', done: boolean, now: number): void {
  if (!done) {
    logPassFailure(login, state, action, new Error('the pass did not finish: no usable token, or Twitch refused a call'), Date.now());
    return;
  }
  state.paused = action === 'pause';
  if (action === 'pause') state.scannedAt = now;
}

/**
 * Whether the login the monitor reads now belongs to another Twitch account than the row's token (an admin changed the
 * channel name), so its readings must not pause that account's rewards.
 * @param login - The login's key.
 * @param state - The login's state, which limits how often this is logged.
 * @param streamer - The streamer behind the login.
 * @param userId - The Twitch user ID the login resolved to, if monitored.
 * @param now - Current time in epoch milliseconds.
 * @returns True when the two are known and differ.
 */
export function accountMismatch(login: string, state: LoginState, streamer: DbOfflinePauseStreamer, userId: string | undefined, now: number): boolean {
  if (!userId || !streamer.twitch_user_id || userId === streamer.twitch_user_id) return false;
  if (claimLogSlot(state, now)) log.warn(`Not pausing rewards for ${login}: the connected Twitch account is a different one; it needs reconnecting.`);
  return true;
}

/**
 * Stops a streamer's pauses while their credentials are removed or replaced: a pause under way stops at its next check,
 * and no new one starts until {@link resumePauses}.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function holdPauses(streamerId: number): void {
  addHold(streamerId);
  for (const state of states.values()) {
    if (state.streamerId !== streamerId || state.pending !== 'pause') continue;
    state.generation = nextGeneration();
    state.pending = null;
  }
}

/**
 * Ends a hold, and forgets what was applied so the next update decides again.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function resumePauses(streamerId: number): void {
  removeHold(streamerId);
  for (const state of states.values()) {
    if (state.streamerId === streamerId) state.paused = null;
  }
}
