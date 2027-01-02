import { createLogger } from '../../shared/logger';
import { getAllStreamersWithGroups, DbStreamerFull } from '../../db';
import { getUsers, getStreams } from '../twitchApi';
import { LiveStateMap } from './twitchMonitorTypes';
import {
  DiscordMessagePreview,
  buildMessagePreview,
  getStreamUrl,
} from './twitchMonitorEmbed';
import {
  MultiTwitchPreview,
  MultiTwitchGroupInfo,
  buildMultiTwitchContext,
  getMultitwitchPreview,
} from './twitchMonitorMultitwitch';
import { deleteAnnouncement } from './twitchMonitorAnnouncements';
import { performStartupLiveCheck } from './twitchMonitorStartup';
import { applyPollAnswer, dispatchStreamerPolls } from './twitchMonitorPoll';
import { retryWithNothingWatched } from './twitchMonitorStaleMessages';
import { nextSnapshot, applyAnswers, holdImmediateChecks, startupSettled, applyWhileOpen, closeChecks } from './twitchMonitorSnapshots';
import { recordMonitorPoll, normalizeError } from '../../shared/healthStore';
import { setTwitchChannelLive, markTwitchChannelsLiveChecked } from '../../shared/statusStore';
import { createMutationQueue } from '../../shared/mutationQueue';
import { dropUnmonitoredStreamStats, notifyStreamStatsPollWithoutStats } from './streamStatsStore';
import { BackoffRetry } from '../eventsub/backoffRetry';

const log = createLogger('TwitchMonitor');

// ─── Module-level state ──────────────────────────────────────────────────────

/** Keyed by streamer DB row id; also indexed by login via {@link LiveStateMap.getByLogin}. */
const liveStates = new LiveStateMap();
let loginToUserId = new Map<string, string>();
let streamersData: DbStreamerFull[] = [];

const POLL_INTERVAL_MS = 60_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollRunning = false;
let currentPollPromise: Promise<void> = Promise.resolve();

/** Runs starts and restarts one at a time, so a restart during the boot start can't load over it or add a second timer. */
const lifecycle = createMutationQueue();
/** Counts stops, so that a start asked for before one gives up instead of bringing the monitor back. */
let stops = 0;

/** Retries a start or restart that failed, for as long as it takes: nothing else would bring the monitor back. */
const loadRetry = new BackoffRetry(5_000, 60_000, Number.POSITIVE_INFINITY);

// ─── Polling ───────────────────────────────────────────────────────────────

/**
 * Polls the Twitch API for all monitored streamers' live status, dispatches the results, and
 * records the poll's success/failure into `healthStore`. No-ops if a poll is already in flight.
 * With no streamers configured there is nothing to ask, and the tick is recorded as a success.
 * @returns Resolves once the poll (and its dispatch) completes.
 */
async function pollStreams(): Promise<void> {
  if (pollRunning) return;
  if (streamersData.length === 0) {
    // Keeps the health entry from going stale, or staying failed after a retried start.
    recordMonitorPoll(true);
    return;
  }
  pollRunning = true;
  currentPollPromise = (async () => {
    try {
      const userIds = Array.from(loginToUserId.values());
      if (userIds.length === 0) {
        // streamersData is non-empty (checked above) but no login resolved to a Twitch user ID —
        // e.g. every configured twitch_name is currently invalid, or getUsers failed at startup/reload.
        // Record this as a failed poll so the ops dashboard's health signal doesn't go stale/silent.
        recordMonitorPoll(false, 'No Twitch user IDs resolved for any configured streamer.');
        // Nothing was written, but listeners that retry on every poll (the offline reward pause) still need the tick.
        notifyStreamStatsPollWithoutStats();
        return;
      }

      const snapshot = nextSnapshot();
      const liveStreams = await getStreams(userIds);
      // Helix answered for every login in the batch: each is now known live or offline, whether or not that changed. A
      // failed `getStreams` throws above, so a stalled monitor leaves this time behind (the dashboard can show it as stale).
      markTwitchChannelsLiveChecked(loginToUserId.keys());
      const liveByUserId = new Map(
        liveStreams.filter((s) => s.type === 'live').map((s) => [s.user_id, s]),
      );
      await applyPollAnswer(liveStates, loginToUserId, streamersData, liveByUserId, snapshot);
      recordMonitorPoll(true);
    } catch (err) {
      log.error('Poll error:', err);
      recordMonitorPoll(false, normalizeError(err));
    } finally {
      pollRunning = false;
    }
  })();
  await currentPollPromise;
}

/**
 * Immediately re-checks a single streamer's live status against the Twitch API,
 * bypassing the poll interval. Used by EventSub stream.online/offline notifications
 * to react faster than the 60s poll while reusing the same announcement and
 * offline-grace-period logic as the poller. The per-login `withLoginLock` ensures this
 * never runs concurrently with a 60s poll tick (or another immediate check) for the same
 * login, so the two triggers can't race on the same `liveStates` entry. A check made while the monitor is starting waits
 * for the startup live-check, which alone decides what happens to the announcements stored before a restart.
 *
 * @param login - Twitch login name of the streamer to check.
 */
export async function triggerImmediateLiveCheck(login: string): Promise<void> {
  const loginKey = login.toLowerCase();
  const startup = startupSettled();
  if (startup) await startup;
  const userIds = loginToUserId;
  const userId = userIds.get(loginKey);
  if (!userId) return;
  const matching = streamersData.filter((s) => s.twitch_name?.toLowerCase() === loginKey);
  if (matching.length === 0) return;

  try {
    const snapshot = nextSnapshot();
    const streams = await getStreams([userId]);
    // A restart may have happened while getStreams was in flight: this answer belongs to the run that asked, and could
    // write a removed channel's stats back after the restart pruned them.
    if (loginToUserId !== userIds || userIds.get(loginKey) !== userId) return;
    const liveByUserId = new Map(
      streams.filter((s) => s.type === 'live').map((s) => [s.user_id, s]),
    );
    // A later read has already answered, which makes this answer out of date.
    if (!applyAnswers(new Map([[loginKey, userId]]), liveByUserId, snapshot).has(loginKey)) return;
    await applyWhileOpen(() => dispatchStreamerPolls(liveStates, loginToUserId, matching, liveByUserId));
  } catch (err) {
    log.error(`Immediate live check failed for ${loginKey}:`, err);
  }
}

// ─── Internal teardown ────────────────────────────────────────────────────────

/**
 * Stops the poll timer, waits for any in-flight poll, immediate check or grace-period check to finish, and clears every pending
 * offline timer.
 * @returns Resolves once neither is running.
 */
async function teardown(): Promise<void> {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  // Wait for any in-flight poll or check to complete before callers mutate liveStates.
  const checks = closeChecks();
  await currentPollPromise;
  await checks;
  for (const state of liveStates.values()) {
    if (state.offlineTimer) clearTimeout(state.offlineTimer);
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Starts the Twitch live/offline poller, after any start or restart already running (see {@link loadAndPoll}).
 * @returns Resolves once the initial state sync has completed and polling has started.
 */
export function startTwitchMonitor(): Promise<void> {
  const asked = stops;
  return lifecycle.run('monitor', () => loadOrRetry(() => stops !== asked));
}

/**
 * Runs {@link loadAndPoll} and, when it fails, records a failed poll (so the owner is alerted) and schedules another
 * try with backoff.
 * @param stopped - True once the monitor has been stopped since the start was asked for.
 * @returns Resolves once polling has started or the start has given up because of a stop; rejects when this attempt failed.
 */
async function loadOrRetry(stopped: () => boolean): Promise<void> {
  try {
    await loadAndPoll(stopped);
  } catch (err) {
    if (!stopped()) scheduleLoadRetry(stopped, err);
    throw err;
  }
}

/**
 * Records a failed start and queues the next attempt behind any start or restart then running.
 * @param stopped - True once the monitor has been stopped since the start was asked for.
 * @param failure - What the failed attempt threw.
 */
function scheduleLoadRetry(stopped: () => boolean, failure: unknown): void {
  recordMonitorPoll(false, `Monitor failed to start: ${normalizeError(failure)}`);
  // The stats listeners are not ticked: with nothing read yet, the offline reward pause would take every channel to be
  // live and unpause its rewards.
  const delayMs = loadRetry.schedule(() => {
    lifecycle.run('monitor', async () => {
      // A restart that ran in the meantime has already started polling.
      if (!pollTimer) await loadOrRetry(stopped);
    }).catch((err: unknown) => log.error('Retrying the monitor start failed:', err));
  });
  // Never null: the attempts are unlimited.
  log.warn(`Monitor start failed — retrying in ${delayMs! / 1000}s`);
}

/**
 * Loads streamer/group config, resolves Twitch user IDs, reconciles live state against anything
 * that changed while the bot was down, then begins the recurring poll loop.
 * @param stopped - True once the monitor has been stopped since this start was asked for.
 * @returns Resolves once polling has started, or once the start has given up because of a stop.
 */
async function loadAndPoll(stopped: () => boolean): Promise<void> {
  if (stopped()) return;
  const loaded = await getAllStreamersWithGroups();
  if (stopped()) return;
  streamersData = loaded;
  // Straight after the authoritative list loads, so a later failure (e.g. getUsers) can't skip it.
  clearLiveFlagForUnmonitored();
  // Likewise the stream stats of a removed login, before getUsers can fail and leave the start half-done.
  dropUnmonitoredStreamStats(monitoredLogins());
  if (streamersData.length === 0) {
    log.warn('No streamers configured in DB — nothing to monitor');
  }

  const logins = streamersData.map((s) => s.twitch_name).filter((n): n is string => n !== null);
  const users = await getUsers(logins);
  if (stopped()) return;
  const userIds = new Map(users.map((u) => [u.login.toLowerCase(), u.id]));
  // A login no longer watched must not keep serving its last stats.
  dropUnmonitoredStreamStats(userIds.keys());

  // Startup live-check: sync with any streams that went live/offline while bot was down
  await holdImmediateChecks(performStartupLiveCheck(liveStates, userIds, streamersData));
  if (stopped()) return;
  // Published only once the check has succeeded: until then the stored messages haven't been taken over, and an
  // immediate check would post a second announcement beside one.
  loginToUserId = userIds;

  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    retryWithNothingWatched(liveStates, loginToUserId.size);
    pollStreams().catch((err: unknown) => log.error('Poll error:', err));
  }, POLL_INTERVAL_MS);
  loadRetry.reset();
  // Clears a failed start now: the first interval poll comes after the owner alert's grace period has run out.
  // With streamers configured but none resolved, that poll decides.
  if (userIds.size > 0 || streamersData.length === 0) recordMonitorPoll(true);
  log.info(`Polling ${loginToUserId.size} streamer(s) every ${POLL_INTERVAL_MS / 1000}s`);
}

/**
 * Stops the monitor on process exit without touching Discord messages.
 * The startup live-check on next boot will re-sync any stale announcements.
 */
export async function stopTwitchMonitor(): Promise<void> {
  stops++;
  loadRetry.reset();
  await teardown();
  liveStates.clear();
  loginToUserId.clear();
  streamersData = [];
  log.info('Stopped — Discord messages preserved for restart sync');
}

/**
 * Shuts down the monitor and deletes all live Discord announcement messages.
 * Only call this if you intentionally want to clear all announcements (e.g. disabling the feature permanently).
 */
export async function shutdownTwitchMonitor(): Promise<void> {
  stops++;
  loadRetry.reset();
  await teardown();

  // Delete all live announcements and clear DB state
  const stateKeys = Array.from(liveStates.keys());
  let failedDeletes = 0;
  for (const key of stateKeys) {
    try {
      await deleteAnnouncement(liveStates, key);
    } catch (err) {
      failedDeletes++;
      log.error('Shutdown: failed to delete announcement:', err);
    }
  }

  liveStates.clear();
  loginToUserId.clear();
  streamersData = [];
  if (failedDeletes === 0) {
    log.info('Shutdown complete — all live messages deleted');
  } else {
    log.warn(`Shutdown complete with ${failedDeletes} failed delete(s) — some announcements may remain`);
  }
}

/**
 * Restarts the monitor without deleting live messages.
 * The startup live-check will re-sync with any posts made before the restart, and sets each
 * watched login's live flag; logins no longer watched have theirs cleared as soon as the new
 * streamer list loads (see {@link clearLiveFlagForUnmonitored}).
 * @returns Resolves once the monitor has restarted.
 */
export function restartTwitchMonitor(): Promise<void> {
  const asked = stops;
  return lifecycle.run('monitor', () => reload(() => stops !== asked));
}

/**
 * Tears the running monitor down and starts it again.
 * @param stopped - True once the monitor has been stopped since the restart was asked for.
 * @returns Resolves once the monitor has restarted, or once the restart has given up because of a stop.
 */
async function reload(stopped: () => boolean): Promise<void> {
  if (stopped()) return;
  log.info('Restarting...');
  // This restart replaces any retry still waiting, and starts the backoff over.
  loadRetry.reset();
  await teardown();
  for (const login of monitoredLogins()) loginsToRecheck.add(login);

  // Don't delete messages — startup live-check handles re-syncing
  liveStates.clear();
  loginToUserId.clear();
  streamersData = [];

  await loadOrRetry(stopped);
}

/**
 * Logins watched before a restart whose live flag still needs checking against the new list. Kept
 * until a start has loaded the streamer list, so a restart that fails before then (the DB read
 * itself) doesn't lose them: the next start clears them instead.
 */
const loginsToRecheck = new Set<string>();

/**
 * The lowercased Twitch logins the monitor currently watches.
 * @returns The logins of `streamersData`.
 */
function monitoredLogins(): Set<string> {
  return new Set(streamersData.flatMap((s) => (s.twitch_name ? [s.twitch_name.toLowerCase()] : [])));
}

/**
 * Clears the live flag of logins the monitor watched before a restart and no longer does (a
 * streamer removed, possibly while live). Nothing else would ever clear it, because the offline
 * check only runs for logins it watches (#1013). The startup check sets the flag for every login
 * still watched. Called by {@link startTwitchMonitor} as soon as `streamersData` holds the new list.
 * The pending set is emptied only once every flag is cleared, so if a status listener throws part
 * way, the next start retries the whole set.
 */
function clearLiveFlagForUnmonitored(): void {
  const current = monitoredLogins();
  for (const login of loginsToRecheck) {
    if (!current.has(login)) setTwitchChannelLive(login, false);
  }
  loginsToRecheck.clear();
}

/**
 * Returns whether `login`'s stream is currently tracked as live by the monitor. Used by timer
 * commands' `require_live` gate.
 * @param login - Twitch login name to check.
 * @returns True if the monitor currently holds a live state for that login (case-insensitive).
 */
export function isChannelLive(login: string): boolean {
  return liveStates.getByLogin(login.toLowerCase()) !== undefined;
}

/**
 * Returns true while `login`'s stream has ended but the monitor is still holding it in case it comes back.
 * {@link isChannelLive} and {@link getChannelStreamStart} still report that stream during the wait.
 * @param login - Twitch login name to check.
 * @returns True during the offline grace period, and after it while its final check has failed and the stream
 *   hasn't been seen live since.
 */
export function isChannelInOfflineGrace(login: string): boolean {
  const state = liveStates.getByLogin(login.toLowerCase());
  return !!(state?.offlineTimer || state?.offline);
}

/**
 * Returns when `login`'s current stream went live, as tracked by the monitor. Advanced commands
 * use it to tell one stream from the next for per-stream caps and escalating prices.
 * @param login - Twitch login name to check.
 * @returns The stream's start time, or null if the channel isn't live (or Helix sent no valid
 *   start time).
 */
export function getChannelStreamStart(login: string): Date | null {
  const startedAt = liveStates.getByLogin(login.toLowerCase())?.currentStream.started_at;
  // A missing start time makes an invalid date, handled with a malformed one below.
  const date = new Date(startedAt ?? '');
  return Number.isNaN(date.getTime()) ? null : date;
}

// ─── Multi-twitch URL query (for !multi command) ─────────────────────────────

/**
 * Returns the current multitwitch URL and participant logins for the group that
 * the given channel belongs to, or null if the channel is not live, not in a
 * multitwitch-enabled group, or fewer than two streamers are live in the group.
 * @param login - Twitch login name of the channel asking (case-insensitive).
 * @returns The group's multitwitch URL and live participant logins, or null as described above.
 */
export function getMultiTwitchDataForChannel(login: string): MultiTwitchGroupInfo | null {
  const loginLower = login.toLowerCase();
  const state = liveStates.getByLogin(loginLower);
  if (!state) return null;

  const groupLive = Array.from(liveStates.values()).filter((s) => s.groupId === state.groupId);
  const context = buildMultiTwitchContext(groupLive);
  const preview = getMultitwitchPreview(state, context);

  if (!preview.enabled || !preview.applicable || !preview.url) return null;

  return { url: preview.url, participants: preview.participants };
}

// ─── Live state snapshot (for web panel) ─────────────────────────────────────

export interface LiveStateSnapshot {
  streamerId: number;
  login: string;
  twitchUrl: string;
  groupId: number;
  groupName: string;
  groupDiscordChannelId: string;
  multiTwitchEnabled: boolean;
  deleteOldPosts: boolean;
  currentGame: string;
  title: string;
  messageId: string | null;
  channelId: string | null;
  multiTwitch: MultiTwitchPreview;
  liveMessagePreview: DiscordMessagePreview;
  gameChangePreview: DiscordMessagePreview;
}

/**
 * Returns a snapshot of currently-live streamers scoped to one guild, for the
 * admin web panel. Filtering happens before the multi-twitch context is built
 * so a streamer's "who else is live" grouping never includes another guild's
 * streamers.
 * @param guildId - Guild to return live states for.
 * @returns Live state snapshots for `guildId`'s streamers, sorted by group then login.
 */
export function getLiveStates(guildId: string): LiveStateSnapshot[] {
  const states = Array.from(liveStates.values()).filter((state) => state.group.guild_id === guildId);
  const multiTwitchContext = buildMultiTwitchContext(states);

  return states
    .map((state) => {
      const multiTwitch = getMultitwitchPreview(state, multiTwitchContext);

      return {
        streamerId: state.streamerId,
        login: state.login,
        twitchUrl: getStreamUrl(state.login),
        groupId: state.groupId,
        groupName: state.group.name,
        groupDiscordChannelId: state.group.discord_channel,
        multiTwitchEnabled: state.group.multi_twitch,
        deleteOldPosts: state.group.delete_old_posts,
        currentGame: state.currentGame,
        title: state.title,
        messageId: state.messageId,
        channelId: state.channelId,
        multiTwitch,
        liveMessagePreview: buildMessagePreview(state, 'live_message', multiTwitch),
        gameChangePreview: buildMessagePreview(state, 'new_game_message', multiTwitch),
      };
    })
    .sort((left, right) => {
      const groupCompare = left.groupName.localeCompare(right.groupName);
      if (groupCompare !== 0) return groupCompare;
      return left.login.localeCompare(right.login);
    });
}
