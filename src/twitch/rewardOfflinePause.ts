// Pauses a streamer's channel point rewards while their stream is offline, and unpauses them when it goes live
// (#1485). It is driven by the stream stats the monitor already records on every poll (`onStreamStatsUpdated`), so it
// makes no Helix call of its own to find out whether the stream is live.
//
// A reward is paused with `is_paused`, never `is_enabled`: the edit form never sends `is_paused`, so the bot's offline
// state can't collide with the streamer's own Enabled checkbox, and a reward the streamer disabled or paused stays as
// they left it. Only rewards this app created can be touched at all (`only_manageable_rewards`).
//
// The `reward_offline_pause` ledger is written before each pause call and cleared once the reward is unpaused, so a
// restart can unpause what the bot paused and nothing else. Off by default per streamer (`streamer.pause_rewards_offline`).
// In memory and per process, like the rest of the monitor state (see CLAUDE.md, "Single instance only").
//
// Known limits: a bot that is down for a whole stream leaves rewards paused until the next live update after it is back;
// a streamer removed from the bot, or one whose Twitch connection is gone, can't have their rewards unpaused by it.
import { createLogger } from '../shared/logger';
import { createMutationQueue } from '../shared/mutationQueue';
import { listOfflinePauseStreamers, type DbOfflinePauseStreamer } from '../db';
import { pauseRewards, unpauseRewards } from './rewardOfflinePauseActions';
import { getStreamStats, onStreamStatsUpdated } from './monitor/streamStatsStore';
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
}

const states = new Map<string, LoginState>();
const queue = createMutationQueue();
const inFlight = new Set<Promise<void>>();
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
 * Runs one pause or unpause for a login, serialised with the others for that login, and records the outcome.
 * @param login - Lowercased Twitch login.
 * @param streamer - The streamer behind the login.
 * @param action - Which pass to run.
 * @param generation - The login's generation when this was decided.
 * @param now - Current time in epoch milliseconds, when the pass was decided.
 * @returns Resolves once the pass has finished (it never rejects).
 */
function applyAction(login: string, streamer: DbOfflinePauseStreamer, action: 'pause' | 'unpause', generation: number, now: number): Promise<void> {
  const pass = queue.run(login, async () => {
    const state = states.get(login);
    if (state?.generation !== generation) return;
    const isCurrent = (): boolean => states.get(login)?.generation === generation;
    const warn = (message: string, err: unknown): void => {
      if (claimLogSlot(state, Date.now())) log.warn(`${message} (logged at most every ${ERROR_LOG_INTERVAL_MS / 60_000} minutes)`, err);
    };
    try {
      const done = action === 'pause'
        ? await pauseRewards(streamer, isCurrent, warn)
        : await unpauseRewards(streamer, isCurrent, warn);
      if (states.get(login)?.generation === generation) recordOutcome(login, state, action, done, now);
    } catch (err) {
      logPassFailure(login, state, action, err, Date.now());
    } finally {
      if (state.generation === generation) state.pending = null; // a failed pass is decided again on the next poll
    }
  }).finally(() => { inFlight.delete(pass); });
  inFlight.add(pass);
  return pass;
}

/**
 * Whether the pause is running now. Read through a function so a check after an `await` isn't narrowed away.
 * @returns True between start and stop.
 */
function isRunning(): boolean {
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
 * Starts the pass a decision calls for, unless an unpause is already queued or running for the login (it must not be
 * cancelled and restarted by every live poll, or a slow one would never reach its later rewards).
 * @param login - Lowercased Twitch login.
 * @param streamer - The streamer behind the login.
 * @param now - Current time in epoch milliseconds.
 * @param live - Whether the login was live in the reading taken at `now` (not a later one: the lookup may have been slow).
 * @returns The pass, or null when nothing needs starting.
 */
function startPassFor(login: string, streamer: DbOfflinePauseStreamer, now: number, live: boolean): Promise<void> | null {
  const state = states.get(login) ?? { offlineSince: null, paused: null, generation: 0, pending: null, scannedAt: 0, lastErrorLoggedAt: 0 };
  states.set(login, state);
  // A login no longer monitored has no stats: treat it as live, so its rewards are unpaused rather than left behind.
  const action = decidePauseAction(state, live, streamer.pause_rewards_offline && streamer.bot_enabled, now);
  if (action === 'none' || state.pending === action) return null;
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
 * @param live - Whether the login was live in the reading taken with that update.
 * @param now - Current time in epoch milliseconds.
 * @returns The pass, or null when nothing needs starting.
 */
function startPassForTarget(login: string, streamer: DbOfflinePauseStreamer | undefined, update: number, live: boolean, now: number): Promise<void> | null {
  if (!streamer) {
    states.delete(login);
    return null;
  }
  if ((latestUpdate.get(login) ?? 0) > update) return null;
  return startPassFor(login, streamer, now, live);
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
  const readings = new Map(logins.map((login) => [login, getStreamStats(login)?.live ?? true]));
  // Only streamers with the switch on or rewards still paused come back, so this is a small query on every poll.
  const streamers = await listOfflinePauseStreamers();
  if (!isRunning()) return; // stopped while the query was out: start nothing during teardown
  const byLogin = new Map(streamers.filter((s) => s.twitch_name).map((s) => [(s.twitch_name as string).toLowerCase(), s]));
  const targets = new Set(logins);
  for (const login of byLogin.keys()) if (!getStreamStats(login)) targets.add(login);
  const passes: Promise<void>[] = [];
  for (const login of targets) {
    const pass = startPassForTarget(login, byLogin.get(login), update, readings.get(login) ?? true, now);
    if (pass) passes.push(pass);
  }
  await Promise.all(passes);
}

/**
 * Runs a task in a login's queue, after any pass already under way for it, and tracks it so shutdown waits for it. Doesn't
 * touch the login's generation or pending pass, so a pass that is running goes on. Does nothing while stopped.
 * @param login - Lowercased Twitch login.
 * @param task - The work to run; a failure is logged, never thrown.
 * @param label - What the task does, for the log line when it fails.
 */
export function runInLoginQueue(login: string, task: () => Promise<unknown>, label: string): void {
  if (!running) return;
  const pass = queue.run(login, async () => {
    if (isRunning()) await task();
  }).catch((err: unknown) => { log.error(`${label} failed for ${login}:`, err); })
    .finally(() => { inFlight.delete(pass); });
  inFlight.add(pass);
}

/** Starts reacting to stream stats updates. No-ops when already running. */
export function startRewardOfflinePause(): void {
  if (running) return;
  running = true;
  states.clear();
  latestUpdate.clear();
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
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); timer.unref(); });
  await Promise.race([Promise.allSettled([...inFlight]), bound]);
  clearTimeout(timer);
  inFlight.clear(); // a stuck pass is abandoned, so it isn't waited for again
}
