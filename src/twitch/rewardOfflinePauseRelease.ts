// Unpauses what the offline reward pause paused before a streamer is removed, disconnected or connected to another
// Twitch account (#1493): afterwards the ledger row is gone, or the token can no longer manage the old rewards.
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { getStreamerById, listBotPausedRewardIds } from '../db';
import { holdPauses, resumePauses } from './rewardOfflinePauseState';
import { queueForStreamer } from './rewardOfflinePauseQueue';
import { unpauseRewards } from './rewardOfflineUnpausePass';

const log = createLogger('RewardOfflinePause');

/** The longest a change waits on the unpause: a web request is waiting. A token refresh it started is bounded by its own timeout. */
const RELEASE_WAIT_MS = 8000;
/** The longest it waits to list the rewards left paused, for the log. */
const LIST_WAIT_MS = 2000;

/**
 * Logs the rewards still recorded as paused by the bot: the change about to be made can erase that record.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Resolves once logged. Never rejects.
 */
async function logStranded(streamerId: number): Promise<void> {
  try {
    // Bounded too: a stalled database must not hang the change.
    const ids = await withTimeout(listBotPausedRewardIds(streamerId), LIST_WAIT_MS, 'Listing paused rewards');
    if (ids.length > 0) log.warn(`Rewards of streamer ${streamerId} still paused on Twitch, to unpause by hand: ${ids.join(', ')}`);
  } catch (err) {
    log.warn(`Could not list the rewards still paused for streamer ${streamerId}:`, err);
  }
}

/**
 * Unpauses what the bot paused for one streamer, best-effort and bounded. Never rejects.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Resolves once unpaused, failed or timed out.
 */
async function releaseRewards(streamerId: number): Promise<void> {
  let expired = false;
  const warn = (message: string, err: unknown): void => { log.warn(message, err); };
  const unpaused = queueForStreamer(streamerId, async () => {
    const streamer = expired ? null : await getStreamerById(streamerId);
    return streamer ? unpauseRewards(streamer, () => !expired, warn) : true;
  });
  try {
    if (!(await withTimeout(unpaused, RELEASE_WAIT_MS, 'Unpausing rewards'))) {
      await logStranded(streamerId);
    }
  } catch (err) {
    log.warn(`Could not unpause the rewards of streamer ${streamerId} before the change:`, err);
    await logStranded(streamerId);
  } finally {
    expired = true;
  }
}

/**
 * Makes a change that removes or replaces streamers' credentials, unpausing their rewards first while the old token still
 * works, and holding their pauses until the change is made. The change is made even when the unpause fails.
 * @param streamerIds - `streamer.id` of each streamer the change affects; the caller has checked it may change them.
 * @param change - The removal, disconnect or replacement.
 * @returns What the change returned.
 */
export async function withRewardsReleased<T>(streamerIds: number[], change: () => Promise<T>): Promise<T> {
  streamerIds.forEach(holdPauses);
  try {
    await Promise.all(streamerIds.map(releaseRewards));
    return await change();
  } finally {
    streamerIds.forEach(resumePauses);
  }
}
