// Unpauses what the offline reward pause paused before a streamer is removed, disconnected or connected to another
// Twitch account (#1493): afterwards the ledger row is gone, or the token can no longer manage the old rewards.
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { getStreamerById } from '../db';
import { holdPauses, resumePauses } from './rewardOfflinePauseState';
import { queueForStreamer } from './rewardOfflinePauseQueue';
import { unpauseRewards } from './rewardOfflineUnpausePass';

const log = createLogger('RewardOfflinePause');

/** The longest a change waits for one streamer's rewards to be unpaused: a web request is waiting on it. */
const RELEASE_WAIT_MS = 8000;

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
      log.warn(`Streamer ${streamerId} may still have rewards paused on Twitch; they need unpausing by hand.`);
    }
  } catch (err) {
    log.warn(`Could not unpause the rewards of streamer ${streamerId} before the change; they may need unpausing by hand:`, err);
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
