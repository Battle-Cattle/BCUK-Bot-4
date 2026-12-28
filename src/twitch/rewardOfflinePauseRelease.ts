// Unpauses what the offline reward pause paused before a streamer is removed, disconnected or connected to another
// Twitch account (#1493): afterwards the ledger row is gone, or the token can no longer manage the old rewards.
// The welcome reward is hidden first for the same reason, and repaired afterwards (#1630).
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { getStreamerById, listBotPausedRewardIds, listLiveWelcomeRewards } from '../db';
import { holdPauses, resumePauses } from './rewardOfflinePauseState';
import { queueForStreamer } from './rewardOfflinePauseQueue';
import { unpauseRewards } from './rewardOfflineUnpausePass';
import { hideWelcomeReward, resyncWelcomeReward } from './welcome/welcomeReward';

const log = createLogger('RewardOfflinePause');

/** The longest a change waits on the unpause: a web request is waiting. A token refresh it started is bounded by its own timeout. */
const RELEASE_WAIT_MS = 8000;
/** The longest it waits to list the rewards left paused, for the log. */
const LIST_WAIT_MS = 2000;

/**
 * Logs the rewards still recorded as paused by the bot: the change about to be made can erase that record.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns False when they couldn't be listed, so the ledger is still their only record. Never rejects.
 */
async function logStranded(streamerId: number): Promise<boolean> {
  try {
    // Bounded too: a stalled database must not hang the change.
    const ids = await withTimeout(listBotPausedRewardIds(streamerId), LIST_WAIT_MS, 'Listing paused rewards');
    // An error, so no log level hides what may be the only record once the rows are dropped.
    if (ids.length > 0) log.error(`Rewards of streamer ${streamerId} still paused on Twitch, to unpause by hand: ${ids.join(', ')}`);
    return true;
  } catch (err) {
    log.error(`Could not list the rewards still paused for streamer ${streamerId}:`, err);
    return false;
  }
}

/**
 * Unpauses what the bot paused for one streamer, best-effort and bounded. Never rejects.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns True when the rewards were unpaused or their ids logged, so the ledger is safe to drop.
 */
async function releaseRewards(streamerId: number): Promise<boolean> {
  let expired = false;
  const warn = (message: string, err: unknown): void => { log.warn(message, err); };
  const unpaused = queueForStreamer(streamerId, async () => {
    const streamer = expired ? null : await getStreamerById(streamerId);
    return streamer ? unpauseRewards(streamer, () => !expired, warn) : true;
  });
  try {
    if (!(await withTimeout(unpaused, RELEASE_WAIT_MS, 'Unpausing rewards'))) {
      // Before listing, so the unpause pass starts no more requests that would make the list stale.
      expired = true;
      return await logStranded(streamerId);
    }
    return true;
  } catch (err) {
    log.warn(`Could not unpause the rewards of streamer ${streamerId} before the change:`, err);
    expired = true;
    return await logStranded(streamerId);
  } finally {
    expired = true;
  }
}

/**
 * Disables one streamer's welcome reward while their token can still manage it, bounded. Never rejects.
 * @param streamerId - The streamer's `streamer.id`.
 */
async function hideWelcome(streamerId: number): Promise<void> {
  try {
    await withTimeout(hideWelcomeReward(streamerId), RELEASE_WAIT_MS, 'Hiding the welcome reward');
  } catch (err) {
    log.warn(`Could not hide the welcome reward of streamer ${streamerId} before the change:`, err);
  }
  await logLiveWelcomeRewards(streamerId);
}

/**
 * Logs the welcome rewards that may still be redeemable: removing the streamer deletes the only other record.
 * @param streamerId - The streamer's `streamer.id`.
 */
async function logLiveWelcomeRewards(streamerId: number): Promise<void> {
  try {
    const live = await withTimeout(listLiveWelcomeRewards(streamerId), LIST_WAIT_MS, 'Listing live welcome rewards');
    for (const { accountId, rewardId } of live) {
      log.error(`Welcome reward ${rewardId} of streamer ${streamerId} may still be redeemable on Twitch account ${accountId}`);
    }
  } catch (err) {
    log.error(`Could not list the welcome rewards still live for streamer ${streamerId}:`, err);
  }
}

/**
 * Makes a change that removes or replaces streamers' credentials, unpausing their rewards first while the old token still
 * works, disabling their welcome reward, and holding their pauses until the change is made. The change is made even when
 * either fails. Afterwards, without waiting, the welcome reward is brought back in line with whatever the change left
 * connected, so a refused or failed change doesn't leave it hidden.
 * @param streamerIds - `streamer.id` of each streamer the change affects; the caller has checked it may change them.
 * @param change - The removal, disconnect or replacement. It is told whether every streamer's rewards were unpaused or
 *   logged; when false, it must not delete ledger rows itself.
 * @returns What the change returned.
 */
export async function withRewardsReleased<T>(streamerIds: number[], change: (recorded: boolean) => Promise<T>): Promise<T> {
  streamerIds.forEach(holdPauses);
  try {
    const [recorded] = await Promise.all([
      Promise.all(streamerIds.map(releaseRewards)), Promise.all(streamerIds.map(hideWelcome)),
    ]);
    return await change(recorded.every(Boolean));
  } finally {
    streamerIds.forEach(resumePauses);
    // After the holds are gone, or it would do nothing.
    streamerIds.forEach((id) => { void resyncWelcomeReward(id); });
  }
}
