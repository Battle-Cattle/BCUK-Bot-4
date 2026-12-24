import { createLogger } from '../../shared/logger';
import { DbStreamerFull } from '../../db';
import { TwitchStream } from '../twitchApi';
import { LiveState } from './twitchMonitorTypes';
import { postAnnouncement, editAnnouncement } from './twitchMonitorAnnouncements';
import { cancelOfflineTimersForLogin, handleStreamOffline } from './twitchMonitorOffline';
import { setTwitchChannelLive } from '../../shared/statusStore';
import { withLoginLock, claimSnapshot, isSnapshotStale } from './twitchMonitorLoginLock';

const log = createLogger('TwitchMonitor');

// withLoginLock originated here but now lives in its own module (see twitchMonitorLoginLock.ts
// for the full rationale/doc) so twitchMonitorOffline.ts can also route its deferred
// offline-check callback through the same per-login lock. Re-exported so existing importers
// (twitchMonitor.ts, this file's tests) don't need to change their import path.

/** Params bundle for {@link handleLiveStreamer} — groups the per-streamer poll context into a single argument. */
interface LiveStreamerParams {
  liveStates: Map<string, LiveState>;
  streamer: DbStreamerFull;
  loginKey: string;
  existing: LiveState | undefined;
  pollStream: TwitchStream;
  /** See {@link withLoginLock} — false once a newer operation has superseded this one. */
  isCurrent: () => boolean;
}

/**
 * Posts, edits, or no-ops the Discord announcement for a streamer who is currently live.
 * @param params - See {@link LiveStreamerParams}.
 * @returns Resolves once the announcement (if any) has been sent/edited, or once this call
 *   notices — after its own `await` — that it's been superseded and stops without acting further.
 */
async function handleLiveStreamer(params: LiveStreamerParams): Promise<void> {
  const { liveStates, streamer, loginKey, existing, pollStream, isCurrent } = params;
  if (!existing?.messageId) {
    // Went live (no state yet), or state exists with no Discord message (e.g. Discord wasn't
    // ready at startup). Every isCurrent() check below guards against acting after being
    // superseded while awaiting — a newer op already owns this login's state.
    await postAnnouncement(liveStates, streamer, pollStream, isCurrent);
    if (!existing && isCurrent()) log.info(`${loginKey} went live in group ${streamer.group.name}`);
    return;
  }

  if (existing.currentGame !== pollStream.game_name) {
    // Game changed
    await editAnnouncement(liveStates, existing, pollStream, 'new_game_message', isCurrent);
    if (isCurrent()) log.info(`${loginKey} game changed to ${pollStream.game_name}`);
  } else if (existing.title !== pollStream.title) {
    // Title-only change — refresh the existing post without re-announcing a game change
    await editAnnouncement(liveStates, existing, pollStream, 'live_message', isCurrent);
    if (isCurrent()) log.info(`${loginKey} title changed`);
  } else if (isCurrent()) {
    // Still live, nothing changed — keep currentStream in sync (e.g. thumbnail refresh)
    existing.currentGame = pollStream.game_name;
    existing.title = pollStream.title;
    existing.currentStream = pollStream;
  }
}

/**
 * Records the stream just seen on every group's state for the login before any Discord work is awaited, so
 * nothing reads the channel as live with an ended stream's start time.
 * @param liveStates - Shared per-streamer live-state map.
 * @param loginKey - Normalized Twitch login.
 * @param stream - The live stream from this poll.
 * @param isCurrent - See {@link withLoginLock}; a superseded poll records nothing.
 */
function refreshCurrentStream(
  liveStates: Map<string, LiveState>, loginKey: string, stream: TwitchStream, isCurrent: () => boolean,
): void {
  if (!isCurrent()) return;
  for (const state of liveStates.values()) {
    if (state.login === loginKey) state.currentStream = stream;
  }
}

/**
 * Applies the live/offline/game/title transition for one streamer based on the latest poll result.
 * @param liveStates - Shared per-streamer live-state map, keyed by streamer ID.
 * @param loginToUserId - Resolved Twitch login → user ID map for the current poll batch.
 * @param streamer - The streamer row being processed.
 * @param liveByUserId - Currently-live streams from the poll, keyed by Twitch user ID.
 * @param isCurrent - See {@link withLoginLock}; checked after each `await` so a resumption that's
 *   been superseded by a newer same-login operation stops instead of racing it.
 * @returns Resolves once the transition (if any) has been applied, or once this call notices it's
 *   been superseded and stops.
 */
export async function handlePollStreamer(
  liveStates: Map<string, LiveState>,
  loginToUserId: Map<string, string>,
  streamer: DbStreamerFull,
  liveByUserId: Map<string, TwitchStream>,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const loginKey = streamer.twitch_name?.toLowerCase();
  if (!loginKey) return;
  const stateKey = String(streamer.id);
  const userId = loginToUserId.get(loginKey);
  if (!userId) return;

  const pollStream = liveByUserId.get(userId);
  const existing = liveStates.get(stateKey);

  if (pollStream) {
    if (existing?.offlineTimer || existing?.offline) {
      // Came back during grace period — cancel offline timers for all groups this login belongs to
      cancelOfflineTimersForLogin(liveStates, loginKey);
      log.info(`${loginKey} came back — offline timer(s) cancelled`);
    }
    refreshCurrentStream(liveStates, loginKey, pollStream, isCurrent);
    setTwitchChannelLive(loginKey, true);
    await handleLiveStreamer({ liveStates, streamer, loginKey, existing, pollStream, isCurrent });
  } else if (existing && !existing.offlineTimer) {
    // Appears offline — start grace period (handleStreamOffline handles all groups for this login)
    handleStreamOffline(liveStates, loginToUserId, loginKey);
  }
}

/**
 * Groups streamer rows by lowercased Twitch login, leaving out rows without one.
 * @param streamers - Every monitored streamer row.
 * @returns Login → the rows sharing it, in their original order.
 */
function groupByLogin(streamers: DbStreamerFull[]): Map<string, DbStreamerFull[]> {
  const byLogin = new Map<string, DbStreamerFull[]>();
  for (const streamer of streamers) {
    const key = streamer.twitch_name?.toLowerCase() ?? '';
    if (!key) continue;
    const existing = byLogin.get(key);
    if (existing) existing.push(streamer);
    else byLogin.set(key, [streamer]);
  }
  return byLogin;
}

/**
 * Applies a poll answer to one login's rows, one after another, each behind the login's lock.
 * @param loginKey - The lowercased Twitch login the rows share.
 * @param group - The streamer rows for that login.
 * @param snapshot - The `nextSnapshot` number of the request behind the answer.
 * @param apply - Handles one row; `isCurrent` is the lock's supersession check.
 */
async function dispatchLoginGroup(
  loginKey: string,
  group: DbStreamerFull[],
  snapshot: number,
  apply: (streamer: DbStreamerFull, isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  for (const streamer of group) {
    if (isSnapshotStale(loginKey, snapshot)) return;
    try {
      await withLoginLock(loginKey, async (isCurrent) => {
        if (claimSnapshot(loginKey, snapshot)) await apply(streamer, isCurrent);
      });
    } catch (err) {
      log.error(`Error handling streamer poll for ${loginKey} in group ${streamer.group.name}:`, err);
    }
  }
}

/**
 * Dispatches poll results to each streamer, serializing same-login rows (shared offline-timer state) and parallelizing across logins.
 * @param liveStates - Shared per-streamer live-state map, keyed by streamer ID.
 * @param loginToUserId - Resolved Twitch login (lowercased) → user ID map for the current poll batch.
 * @param streamers - Every monitored streamer row; rows without a Twitch name are skipped.
 * @param liveByUserId - Currently-live streams from the poll, keyed by Twitch user ID.
 * @param snapshot - The `nextSnapshot` number of the request behind `liveByUserId`; a login a later request has
 *   already been applied to is skipped.
 */
export async function dispatchStreamerPolls(
  liveStates: Map<string, LiveState>,
  loginToUserId: Map<string, string>,
  streamers: DbStreamerFull[],
  liveByUserId: Map<string, TwitchStream>,
  snapshot: number,
): Promise<void> {
  const apply = (streamer: DbStreamerFull, isCurrent: () => boolean) =>
    handlePollStreamer(liveStates, loginToUserId, streamer, liveByUserId, isCurrent);
  await Promise.allSettled(
    Array.from(groupByLogin(streamers), ([loginKey, group]) => dispatchLoginGroup(loginKey, group, snapshot, apply)),
  );
}
