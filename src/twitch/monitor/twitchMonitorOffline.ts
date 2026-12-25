import { createLogger } from '../../shared/logger';
import { getStreams, type TwitchStream } from '../twitchApi';

const log = createLogger('TwitchMonitor');
import { LiveState } from './twitchMonitorTypes';
import { deleteAnnouncement, postAnnouncement } from './twitchMonitorAnnouncements';
import { refreshAnnouncement } from './twitchMonitorRefresh';
import { setTwitchChannelLive } from '../../shared/statusStore';
import { withLoginLock } from './twitchMonitorLoginLock';
import { nextSnapshot, applyAnswers, newestStream, applyWhileOpen } from './twitchMonitorSnapshots';

const OFFLINE_GRACE_MS = 5 * 60 * 1000;

/**
 * Cancels and clears any pending offline-grace timers for every `liveStates` entry
 * belonging to `loginKey` (e.g. because the streamer was confirmed live again).
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param loginKey Normalized Twitch login whose timers should be cancelled.
 */
export function cancelOfflineTimersForLogin(liveStates: Map<string, LiveState>, loginKey: string): void {
  for (const state of liveStates.values()) {
    if (state.login !== loginKey) continue;
    state.offline = false;
    if (state.offlineTimer) {
      clearTimeout(state.offlineTimer);
      state.offlineTimer = null;
    }
  }
}

/**
 * Records that `key` turned out to be live at the end of its grace period, for every group it belongs to.
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param key Normalized Twitch login.
 * @param stream The live stream just seen, which may be a successor of the one that ended.
 */
function markStreamLive(liveStates: Map<string, LiveState>, key: string, stream: TwitchStream): void {
  cancelOfflineTimersForLogin(liveStates, key);
  for (const state of liveStates.values()) {
    if (state.login === key) state.currentStream = stream;
  }
}

/**
 * Posts or updates the login's announcements from a live grace-period answer. That answer may have displaced a poll or
 * immediate check that would have done so, so it is not left to the next poll.
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param key Normalized Twitch login.
 * @param stream The live stream.
 * @param isCurrent See {@link withLoginLock}; false once a newer operation has superseded this one.
 * @returns Resolves once every announcement is up to date.
 */
async function refreshAnnouncements(
  liveStates: Map<string, LiveState>, key: string, stream: TwitchStream, isCurrent: () => boolean,
): Promise<void> {
  for (const state of liveStates.values()) {
    // Stop once superseded: editAnnouncement records the stream before it checks ownership.
    if (!isCurrent()) return;
    if (state.login !== key) continue;
    if (state.messageId) {
      await refreshAnnouncement(liveStates, state, stream, isCurrent);
    } else {
      // Nothing was posted yet (Discord wasn't ready), and the check that would have posted it may have been dropped.
      await postAnnouncement(liveStates, { id: state.streamerId, group: state.group }, stream, isCurrent);
    }
  }
}

/**
 * Ends a grace period on the newest Helix answer for the login, which may be from a later read than the grace check's.
 * Call it inside the login's lock.
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param stateKey Group-scoped state key for the entry that scheduled the check.
 * @param key Normalized Twitch login.
 * @param ownedTimer The grace timer the check belongs to.
 * @param isCurrent See {@link withLoginLock}; false once a newer operation has superseded this one.
 * @returns Resolves once the stream is marked live, or its announcement is cleaned up.
 */
async function finishOfflineCheck(
  liveStates: Map<string, LiveState>,
  stateKey: string,
  key: string,
  ownedTimer: LiveState['offlineTimer'],
  isCurrent: () => boolean,
): Promise<void> {
  const state = liveStates.get(stateKey);
  if (!state || !isCurrent()) return;
  // The stream came back and ended again while this check was waiting: the newer grace period owns the cleanup.
  if (state.offlineTimer && state.offlineTimer !== ownedTimer) return;
  const stream = newestStream(key);
  if (stream) {
    markStreamLive(liveStates, key, stream);
    setTwitchChannelLive(key, true);
    await refreshAnnouncements(liveStates, key, stream, isCurrent);
    return;
  }
  setTwitchChannelLive(key, false);
  // isCurrent is passed through so a caller superseded mid-delete (e.g. this lock timed out and a newer poll
  // re-confirmed the streamer live while Discord/DB calls were still in flight) stops before clearing state the newer
  // operation now owns — see deleteAnnouncement's own doc comment.
  await deleteAnnouncement(liveStates, stateKey, isCurrent);
  if (isCurrent()) log.info(`${state.login} confirmed offline — announcement removed`);
}

/**
 * Fires at the end of a streamer's offline grace period: re-checks Helix directly, and if
 * still offline, marks the channel offline and removes its live announcement.
 *
 * Helix is read before queueing for the login lock: a read slower than the lock's timeout would otherwise free the
 * queue, letting an older poll answer be applied and this newer one be thrown away.
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param loginToUserId Map of normalized login to Twitch user id.
 * @param stateKey Group-scoped state key for the entry that scheduled this check.
 * @param key Normalized Twitch login.
 * @returns Resolves once the check (and any resulting announcement cleanup) completes.
 */
export async function runOfflineCheck(
  liveStates: Map<string, LiveState>,
  loginToUserId: Map<string, string>,
  stateKey: string,
  key: string,
): Promise<void> {
  const state = liveStates.get(stateKey);
  if (!state) return;
  // Captured before any await, so the `finally` below only ever clears the specific timer this call owns, not a newer
  // one a later same-login operation has scheduled on this same LiveState object (e.g. after a flap back offline).
  const ownedTimer = state.offlineTimer;
  try {
    const userId = loginToUserId.get(key);
    if (!userId) return;
    const snapshot = nextSnapshot();
    const streams = await getStreams([userId]);
    if (loginToUserId.get(key) !== userId) return; // a restart removed or remapped the login while we were asking
    const live = streams.filter((s) => s.user_id === userId && s.type === 'live');
    const current = applyAnswers(new Map([[key, userId]]), new Map(live.map((s) => [s.user_id, s])), snapshot);
    // A later read found the stream live and is already queued to apply that: nothing is left to clean up.
    if (!current.has(key) && newestStream(key)) return;
    // Otherwise, out of date or not, the check finishes the grace period on whichever answer is newest.
    await applyWhileOpen(() => withLoginLock(key, async (isCurrent) => {
      // A restart may have removed or remapped the login while this waited for its turn.
      if (loginToUserId.get(key) !== userId) return;
      // A teardown that stopped waiting clears the map: a post still sending then is discarded, not left behind for a
      // streamer the restart may have removed.
      await finishOfflineCheck(liveStates, stateKey, key, ownedTimer, () => isCurrent() && loginToUserId.has(key));
    }));
  } finally {
    if (state.offlineTimer === ownedTimer) state.offlineTimer = null;
  }
}

/**
 * Starts the offline grace period for every `liveStates` entry belonging to `login`: after
 * {@link OFFLINE_GRACE_MS}, {@link runOfflineCheck} re-confirms the streamer is actually
 * offline before tearing down its announcement.
 * @param liveStates Live-state map keyed by group-scoped state key.
 * @param loginToUserId Map of normalized login to Twitch user id.
 * @param login Twitch login that went offline.
 * @returns Nothing — the grace-period timers are (re)scheduled synchronously.
 */
export function handleStreamOffline(
  liveStates: Map<string, LiveState>,
  loginToUserId: Map<string, string>,
  login: string,
): void {
  const key = login.toLowerCase();
  // Collect all state entries for this login (one per group they belong to)
  const matchingEntries = Array.from(liveStates.entries()).filter(([, s]) => s.login === key);
  if (matchingEntries.length === 0) return;

  for (const [stateKey, state] of matchingEntries) {
    if (state.offlineTimer) clearTimeout(state.offlineTimer);
    state.offline = true;
    state.offlineTimer = setTimeout(async () => {
      try {
        await runOfflineCheck(liveStates, loginToUserId, stateKey, key);
      } catch (err) {
        log.error(`Offline-check failed for ${key} (${stateKey}):`, err);
      }
    }, OFFLINE_GRACE_MS);
  }

  log.info(`${login} went offline — grace period started`);
}
