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

const log = createLogger('RewardOfflinePause');

/** How long a stream must keep reading offline before its rewards are paused (matches the monitor's `OFFLINE_GRACE_MS`). */
export const OFFLINE_PAUSE_GRACE_MS = 5 * 60 * 1000;

/** The least time between two logged failures for one login, so a broken token doesn't log on every 60s poll. */
const ERROR_LOG_INTERVAL_MS = 10 * 60 * 1000;

/** What the bot has applied to one login's rewards, as far as this process knows. */
interface LoginState {
  /** When the stream was first seen offline in the current stretch, or null while live (or not yet seen). */
  offlineSince: number | null;
  /** True once the rewards are paused, false once unpaused, null when this process hasn't applied either yet (a restart) or a pass is under way. */
  paused: boolean | null;
  /** Bumped by each pause or unpause decision, so a pass that is no longer the latest stops early. */
  generation: number;
  /** When a failure was last logged for this login. */
  lastErrorLoggedAt: number;
}

/** What to do for one login after a stats update. */
export type PauseAction = 'pause' | 'unpause' | 'none';

const states = new Map<string, LoginState>();
const queue = createMutationQueue();
const inFlight = new Set<Promise<void>>();
let running = false;
/** Last generation handed out. Module-wide, so a login dropped and re-added never reuses a number a queued pass still holds. */
let lastGeneration = 0;
/** Whether the stats listener is registered; it can't be removed, so it is added once and checks `running`. */
let registered = false;

/**
 * Decides what an update means for one login, and updates its offline timer.
 * @param state - The login's state; `offlineSince` is set or cleared here.
 * @param live - Whether the stream is live now.
 * @param enabled - Whether the streamer has the offline pause turned on (and their bot is enabled).
 * @param now - Current time in epoch milliseconds.
 * @returns `unpause` when live or switched off and the rewards may still be paused (or it isn't known yet), `pause` once
 *   the stream has been offline for the grace period and they aren't paused, otherwise `none`.
 */
export function decidePauseAction(state: Pick<LoginState, 'offlineSince' | 'paused'>, live: boolean, enabled: boolean, now: number): PauseAction {
  if (live) state.offlineSince = null;
  else state.offlineSince ??= now;
  if ((live || !enabled) && state.paused !== false) return 'unpause';
  if (live || !enabled || state.paused === true) return 'none';
  return now - (state.offlineSince ?? now) >= OFFLINE_PAUSE_GRACE_MS ? 'pause' : 'none';
}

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
 * Runs one pause or unpause for a login, serialised with the others for that login, and records the outcome.
 * @param login - Lowercased Twitch login.
 * @param streamer - The streamer behind the login.
 * @param action - Which pass to run.
 * @param generation - The login's generation when this was decided.
 * @returns Resolves once the pass has finished (it never rejects).
 */
function applyAction(login: string, streamer: DbOfflinePauseStreamer, action: 'pause' | 'unpause', generation: number): Promise<void> {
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
      if (states.get(login)?.generation === generation) {
        if (done) state.paused = action === 'pause';
        else logPassFailure(login, state, action, new Error('the pass did not finish: no usable token, or Twitch refused a call'), Date.now());
      }
    } catch (err) {
      logPassFailure(login, state, action, err, Date.now());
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
 * Reacts to one batch of stream stats updates: decides per login and starts the passes.
 * @param logins - Lowercased logins whose stats were just written (or dropped).
 * @param now - Current time in epoch milliseconds.
 * @returns Resolves once every pass this batch started has settled.
 */
export async function processStatsUpdate(logins: string[], now: number = Date.now()): Promise<void> {
  if (!running) return;
  // Only streamers with the switch on or rewards still paused come back, so this is a small query on every poll.
  const streamers = await listOfflinePauseStreamers();
  if (!isRunning()) return; // stopped while the query was out: start nothing during teardown
  const byLogin = new Map(streamers.filter((s) => s.twitch_name).map((s) => [(s.twitch_name as string).toLowerCase(), s]));
  const passes: Promise<void>[] = [];
  for (const login of logins) {
    const streamer = byLogin.get(login);
    if (!streamer) {
      states.delete(login);
      continue;
    }
    const state = states.get(login) ?? { offlineSince: null, paused: null, generation: 0, lastErrorLoggedAt: 0 };
    states.set(login, state);
    // A login no longer monitored has no stats: treat it as live, so its rewards are unpaused rather than left behind.
    const action = decidePauseAction(state, getStreamStats(login)?.live ?? true, streamer.pause_rewards_offline && streamer.bot_enabled, now);
    if (action === 'none') continue;
    state.generation = ++lastGeneration;
    // Not known to be unpaused any more, whatever it was: if the stream goes live mid-pass, the next update must unpause.
    if (action === 'pause') state.paused = null;
    passes.push(applyAction(login, streamer, action, state.generation));
  }
  await Promise.all(passes);
}

/** Starts reacting to stream stats updates. No-ops when already running. */
export function startRewardOfflinePause(): void {
  if (running) return;
  running = true;
  states.clear();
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
 * @returns Resolves once the passes that were running have finished.
 */
export async function stopRewardOfflinePause(): Promise<void> {
  running = false;
  states.clear();
  await Promise.allSettled([...inFlight]);
}
