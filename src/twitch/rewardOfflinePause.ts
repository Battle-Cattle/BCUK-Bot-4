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
import { queueForStreamer, isHeld, runPass, waitForPasses, clearPassQueue } from './rewardOfflinePauseQueue';
import {
  states, nextGeneration, createPassWarn, logPassFailure, recordOutcome, accountMismatch,
} from './rewardOfflinePauseState';
import { getStreamStats, getStreamUserId, onStreamStatsUpdated } from './monitor/streamStatsStore';
import { decidePauseAction } from './rewardOfflinePauseDecision';

const log = createLogger('RewardOfflinePause');

/** The longest shutdown waits for passes under way: a hung write or query must not use up the 25s shutdown deadline. */
const STOP_WAIT_MS = 5000;

/** What the monitor said about a login when an update was taken. */
interface Reading {
  live: boolean;
  /** The Twitch user ID the login resolved to, or undefined when it isn't monitored. */
  userId?: string;
}

let running = false;
/** Last update number handed out, in the order updates arrived. */
let lastUpdate = 0;
/** The newest update number that named each login, so an older update stuck on its lookup can't apply after a newer one. */
const latestUpdate = new Map<string, number>();
/** Whether the stats listener is registered; it can't be removed, so it is added once and checks `running`. */
let registered = false;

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
    const warn = createPassWarn(state);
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
      state.generation = nextGeneration(); // the pass stops at its next check; its ledger rows stay for the unpause to clear
      state.pending = null;
    }
  }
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
  state.generation = nextGeneration();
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
  // A pass is cut short at its next reward (its generation is gone). Shutdown has already cancelled Twitch reads
  // (`abortTwitchReads`), but a write can still take its 10s timeout, so the wait is bounded. A call still out then
  // finishes into a login nobody tracks.
  await waitForPasses(STOP_WAIT_MS);
}
