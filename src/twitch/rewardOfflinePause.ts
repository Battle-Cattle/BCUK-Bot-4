// Pauses a streamer's channel point rewards while their stream is offline, and unpauses them when it goes live
// (#1485). It is driven by the stream stats the monitor already records on every poll (`onStreamStatsUpdated`), so it
// makes no Helix call of its own to find out whether the stream is live.
//
// State is kept per login (the monitor's key, or `#<streamer id>` for a row with no name), and the Twitch work is
// queued per streamer id. Each pass reads the streamer's credentials again when its turn comes.
//
// A reward is paused with `is_paused`, never `is_enabled`: the edit form never sends `is_paused`, so the bot's offline
// state can't collide with the streamer's own Enabled checkbox, and a reward the streamer disabled or paused stays as
// they left it. Only rewards this app created can be touched at all (`only_manageable_rewards`).
//
// The `reward_offline_pause` ledger is written before each pause call and cleared once the reward is unpaused, so a
// restart can unpause what the bot paused and nothing else. Off by default per streamer (`streamer.pause_rewards_offline`).
// In memory and per process, like the rest of the monitor state (see CLAUDE.md, "Single instance only").
//
// Removing, disconnecting or replacing a streamer unpauses first (`rewardOfflinePauseRelease.ts`).
//
// Known limits: a bot that is down for a whole stream leaves rewards paused until the next live update after it is back;
// a connection Twitch revoked can't be unpaused until the same account connects again; and a streamer who pauses a reward
// between the bot reading it and pausing it has that pause reversed.
import { createLogger } from '../shared/logger';
import { listOfflinePauseStreamers, type DbOfflinePauseStreamer } from '../db';
import { queueForStreamer, addHold, removeHold, isHeld, runPass, waitForPasses, clearPassQueue } from './rewardOfflinePauseQueue';
import { getStreamStats, getStreamUserId, onStreamStatsUpdated } from './monitor/streamStatsStore';
import { decidePauseAction, type PauseDecisionState } from './rewardOfflinePauseDecision';

const log = createLogger('RewardOfflinePause');

/** The longest shutdown waits for passes under way: a hung Twitch request must not use up the 25s shutdown deadline. */
const STOP_WAIT_MS = 5000;

/** The least time between two logged failures for one login, so a broken token doesn't log on every 60s poll. */
const ERROR_LOG_INTERVAL_MS = 10 * 60 * 1000;

/** What the bot has applied to one login's rewards, as far as this process knows. */
interface LoginState extends PauseDecisionState {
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

/** What the monitor said about a login when an update was taken. */
interface Reading {
  live: boolean;
  /** The Twitch user ID the login resolved to, or undefined when it isn't monitored. */
  userId?: string;
}

const states = new Map<string, LoginState>();
let running = false;
/** Last generation handed out. Module-wide, so a login dropped and re-added never reuses a number a queued pass still holds. */
let lastGeneration = 0;
/** Last update number handed out, in the order updates arrived. */
let lastUpdate = 0;
/** The newest update number that named each login, so an older update stuck on its lookup can't apply after a newer one. */
const latestUpdate = new Map<string, number>();
/** Whether the stats listener is registered; it can't be removed, so it is added once and checks `running`. */
let registered = false;

/**
 * Logs a failed pass at most once per interval for a login.
 * @param login - Lowercased Twitch login.
 * @param state - The login's state, which remembers when it last logged.
 * @param action - Which pass failed.
 * @param err - What it threw.
 * @param now - Current time in epoch milliseconds.
 */
function logPassFailure(login: string, state: LoginState, action: string, err: unknown, now: number): void {
  if (!claimLogSlot(state, now)) return;
  log.error(`Offline reward ${action} failed for ${login} (logged at most every ${ERROR_LOG_INTERVAL_MS / 60_000} minutes):`, err);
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
 * Records how a pass ended on the login's state.
 * @param login - Lowercased Twitch login.
 * @param state - The login's state.
 * @param action - Which pass ran.
 * @param done - Whether it ran to the end.
 * @param now - Current time in epoch milliseconds, when the pass was decided.
 */
function recordOutcome(login: string, state: LoginState, action: 'pause' | 'unpause', done: boolean, now: number): void {
  if (!done) {
    logPassFailure(login, state, action, new Error('the pass did not finish: no usable token, or Twitch refused a call'), Date.now());
    return;
  }
  state.paused = action === 'pause';
  if (action === 'pause') state.scannedAt = now;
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
    state.generation = ++lastGeneration;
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

/**
 * Runs one pause or unpause for a login, serialised with the others for that streamer, and records the outcome.
 * @param login - Lowercased Twitch login.
 * @param streamer - The streamer behind the login.
 * @param action - Which pass to run.
 * @param generation - The login's generation when this was decided.
 * @param now - Current time in epoch milliseconds, when the pass was decided.
 * @returns Resolves once the pass has finished (it never rejects).
 */
function applyAction(login: string, streamer: DbOfflinePauseStreamer, action: 'pause' | 'unpause', generation: number, now: number): Promise<void> {
  return queueForStreamer(streamer.id, async () => {
    const state = states.get(login);
    if (state?.generation !== generation) return;
    const isCurrent = (): boolean => states.get(login)?.generation === generation;
    const warn = (message: string, err: unknown): void => {
      if (claimLogSlot(state, Date.now())) log.warn(`${message} (logged at most every ${ERROR_LOG_INTERVAL_MS / 60_000} minutes)`, err);
    };
    try {
      const done = await runPass(streamer, action, isCurrent, warn);
      if (done !== null && isCurrent()) recordOutcome(login, state, action, done, now);
    } catch (err) {
      logPassFailure(login, state, action, err, Date.now());
    } finally {
      if (state.generation === generation) state.pending = null; // a failed pass is decided again on the next poll
    }
  });
}

/**
 * Whether the pause is running now. Read through a function so a check after an `await` isn't narrowed away.
 * @returns True between start and stop.
 */
export function isRunning(): boolean {
  return running;
}

/**
 * Notes a live reading before the streamer lookup is awaited, so a failed or slow lookup can't leave an old offline
 * start in place (the next offline update would then pause one minute into a new stretch) or let a pause that is queued
 * or running go on while the stream is live. An unpause that is running is left alone.
 * @param logins - Lowercased logins whose stats were just written (or dropped).
 */
function noteLiveReadings(logins: string[]): void {
  for (const login of logins) {
    const state = states.get(login);
    if (!state || !(getStreamStats(login)?.live ?? true)) continue;
    state.offlineSince = null;
    if (state.pending === 'pause') {
      state.generation = ++lastGeneration; // the pass stops at its next check; its ledger rows stay for the unpause to clear
      state.pending = null;
    }
  }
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
function accountMismatch(login: string, state: LoginState, streamer: DbOfflinePauseStreamer, userId: string | undefined, now: number): boolean {
  if (!userId || !streamer.twitch_user_id || userId === streamer.twitch_user_id) return false;
  if (claimLogSlot(state, now)) log.warn(`Not pausing rewards for ${login}: the connected Twitch account is a different one; it needs reconnecting.`);
  return true;
}

/**
 * Starts the pass a decision calls for, unless an unpause is already queued or running for the login (it must not be
 * cancelled and restarted by every live poll, or a slow one would never reach its later rewards).
 * @param login - Lowercased Twitch login, or `#<id>` for a row with no name.
 * @param streamer - The streamer behind the login.
 * @param now - Current time in epoch milliseconds.
 * @param reading - The reading taken at `now` (not a later one: the lookup may have been slow).
 * @returns The pass, or null when nothing needs starting.
 */
function startPassFor(login: string, streamer: DbOfflinePauseStreamer, now: number, reading: Reading): Promise<void> | null {
  const state = states.get(login)
    ?? { offlineSince: null, paused: null, generation: 0, pending: null, scannedAt: 0, lastErrorLoggedAt: 0, streamerId: streamer.id };
  state.streamerId = streamer.id;
  states.set(login, state);
  const enabled = streamer.pause_rewards_offline && streamer.bot_enabled && !accountMismatch(login, state, streamer, reading.userId, now);
  // A login no longer monitored has no stats: treat it as live, so its rewards are unpaused rather than left behind.
  const action = decidePauseAction(state, reading.live, enabled, now);
  if (action === 'none' || state.pending === action || (action === 'pause' && isHeld(streamer.id))) return null;
  state.generation = ++lastGeneration;
  state.pending = action;
  // The last outcome no longer holds once a pass starts, whichever pass it is: a pause may be cut short by the stream going
  // live, and an unpause that changes only some rewards must not leave the previous stretch's scan time ruling the next one.
  state.paused = null;
  return applyAction(login, streamer, action, state.generation, now);
}

/**
 * Starts the pass for one login named by an update, or forgets the login when it is no longer in the list. An update that
 * a newer one has overtaken while its lookup was out starts nothing: the newer one decides.
 * @param login - Lowercased Twitch login.
 * @param streamer - The listed streamer behind the login, or undefined when it isn't listed.
 * @param update - Number of the update that is deciding.
 * @param reading - The reading taken with that update.
 * @param now - Current time in epoch milliseconds.
 * @returns The pass, or null when nothing needs starting.
 */
function startPassForTarget(
  login: string, streamer: DbOfflinePauseStreamer | undefined, update: number, reading: Reading | undefined, now: number,
): Promise<void> | null {
  if (!streamer) {
    states.delete(login);
    return null;
  }
  if ((latestUpdate.get(login) ?? 0) > update) return null;
  return startPassFor(login, streamer, now, reading ?? { live: true });
}

/**
 * Reacts to one batch of stream stats updates: decides per login and starts the passes. A streamer listed with no stats
 * at all (its login stopped resolving) is decided too, so an unpause that failed once is retried on every poll.
 * @param logins - Lowercased logins whose stats were just written (or dropped).
 * @param now - Current time in epoch milliseconds.
 * @returns Resolves once every pass this batch started has settled.
 */
export async function processStatsUpdate(logins: string[], now: number = Date.now()): Promise<void> {
  if (!running) return;
  noteLiveReadings(logins);
  const update = ++lastUpdate;
  for (const login of logins) latestUpdate.set(login, update);
  // Read now, with `now`: after the lookup a newer poll may have replaced the stats, and an older timestamp must not
  // start an offline stretch from a newer reading (the grace period would be cut short).
  const readings = new Map<string, Reading>(
    logins.map((login) => [login, { live: getStreamStats(login)?.live ?? true, userId: getStreamUserId(login) }]),
  );
  // Only streamers with the switch on or rewards still paused come back, so this is a small query on every poll.
  const streamers = await listOfflinePauseStreamers();
  if (!isRunning()) return; // stopped while the query was out: start nothing during teardown
  // A row whose name was cleared is keyed by its id: it gets no stats, so what the bot paused is unpaused.
  const byLogin = new Map(streamers.map((s) => [s.twitch_name?.toLowerCase() || `#${s.id}`, s]));
  for (const key of states.keys()) if (key.startsWith('#') && !byLogin.has(key)) states.delete(key);
  const targets = new Set(logins);
  for (const login of byLogin.keys()) if (!getStreamStats(login)) targets.add(login);
  const passes: Promise<void>[] = [];
  for (const login of targets) {
    const pass = startPassForTarget(login, byLogin.get(login), update, readings.get(login), now);
    if (pass) passes.push(pass);
  }
  await Promise.all(passes);
}

/** Starts reacting to stream stats updates. No-ops when already running. */
export function startRewardOfflinePause(): void {
  if (running) return;
  running = true;
  states.clear();
  latestUpdate.clear();
  clearPassQueue();
  if (!registered) {
    registered = true;
    onStreamStatsUpdated((logins) => {
      processStatsUpdate(logins).catch((err: unknown) => log.error('Offline reward pause update failed:', err));
    });
  }
}

/**
 * Stops reacting to updates and waits for the passes under way. Rewards the bot paused stay paused (a shutdown isn't a
 * stream going live) and are unpaused by the next live update after a restart.
 * @returns Resolves once the passes that were running have finished, or after a few seconds if one is stuck on Twitch.
 */
export async function stopRewardOfflinePause(): Promise<void> {
  running = false;
  states.clear();
  latestUpdate.clear();
  // A pass is cut short at its next reward (its generation is gone), but one Twitch call can take ~36s to time out, so
  // the wait is bounded: the shutdown deadline is 25s. A call still out then finishes into a login nobody tracks.
  await waitForPasses(STOP_WAIT_MS);
}
