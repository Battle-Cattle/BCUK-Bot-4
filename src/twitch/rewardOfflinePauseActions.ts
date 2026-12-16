// The Twitch and ledger work behind the offline reward pause (#1485): pausing a streamer's rewards and unpausing what
// the bot paused. Kept apart from `rewardOfflinePause.ts`, which decides when to do it. The ledger row is written
// before each pause call and cleared once the reward is unpaused, so a restart can unpause what the bot paused.
import {
  listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot, type DbStreamerEventSub,
} from '../db';
import { getValidToken } from './twitchUserTokens';
import { getCustomRewards, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from './twitchRewardsApi';

/** Reports a failure a pass carries on after; the caller decides how often to log it. */
export type WarnFn = (message: string, err: unknown) => void;

/**
 * Whether a failed call definitely wasn't applied by Twitch: it refused the request (401, 403 or another 4xx). Anything
 * else (a network error, a 5xx, a lost response) may still have been applied, so its outcome is unknown.
 * @param err - What a pause call threw.
 * @returns True for a refusal.
 */
function isDefiniteRefusal(err: unknown): boolean {
  if (err instanceof TwitchRewardUnsupportedError || err instanceof TwitchRewardAuthError) return true;
  return err instanceof Error && /failed: 4\d\d$/.test(err.message);
}

/**
 * Whether an unpause error means the reward is gone or can't be managed, so its ledger row can be dropped.
 * @param err - What an unpause call threw.
 * @returns True for Twitch's 403 (not this app's reward) or a 404 (deleted).
 */
function rewardIsGone(err: unknown): boolean {
  return err instanceof TwitchRewardUnsupportedError || (err instanceof Error && err.message.endsWith(' 404'));
}

/**
 * Unpauses every reward the bot paused for a streamer. A reward that is gone or can't be managed has its row dropped;
 * any other failure keeps the row, so the next live update tries again, and an invalid token stops the pass.
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param isCurrent - Whether this pass is still the latest decision; it stops early when not (a newer decision, or shutdown).
 * @param warn - Reports a failure that will be retried (the caller limits how often it is logged).
 * @returns True when every row was settled (nothing left to retry).
 */
export async function unpauseRewards(streamer: DbStreamerEventSub, isCurrent: () => boolean, warn: WarnFn): Promise<boolean> {
  const ids = await listBotPausedRewardIds(streamer.id);
  if (ids.length === 0) return true;
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id) return false;
  let settled = true;
  for (const id of ids) {
    if (!isCurrent()) return false;
    try {
      await updateCustomReward(streamer.twitch_user_id, id, token, { is_paused: false });
      await clearRewardPausedByBot(streamer.id, id);
    } catch (err) {
      if (rewardIsGone(err)) { await clearRewardPausedByBot(streamer.id, id); continue; }
      settled = false;
      warn(`Could not unpause reward ${id} for streamer ${streamer.id}, will retry:`, err);
      if (err instanceof TwitchRewardAuthError) break; // the token is no good for any of them
    }
  }
  return settled;
}

/**
 * Pauses the streamer's own rewards that are enabled and not already paused, skipping opted-out ones. The ledger row is
 * written before each call. It is removed again only when Twitch refused the call; when the outcome is unknown the row
 * stays, so the next unpause still finds a reward that may have been paused (unpausing one that isn't does nothing).
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param isCurrent - Whether this pass is still the latest decision; it stops early when not (the stream went live).
 * @param warn - Reports a failed call (the caller limits how often it is logged).
 * @returns True when the pass ran to the end, false when it stopped early or couldn't act (it is retried on the next poll).
 */
export async function pauseRewards(streamer: DbStreamerEventSub, isCurrent: () => boolean, warn: WarnFn): Promise<boolean> {
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id) return false;
  const [rewards, optedOut] = await Promise.all([
    getCustomRewards(streamer.twitch_user_id, token, { onlyManageable: true }),
    listOfflinePauseOptedOutRewardIds(streamer.id),
  ]);
  for (const reward of rewards) {
    if (reward.is_paused || !reward.is_enabled || optedOut.has(reward.id)) continue;
    if (!isCurrent()) return false;
    await markRewardPausedByBot(streamer.id, reward.id);
    try {
      await updateCustomReward(streamer.twitch_user_id, reward.id, token, { is_paused: true });
    } catch (err) {
      if (isDefiniteRefusal(err)) await clearRewardPausedByBot(streamer.id, reward.id);
      warn(`Could not pause reward ${reward.id} for streamer ${streamer.id}:`, err);
      if (err instanceof TwitchRewardAuthError) return false;
    }
  }
  return true;
}
