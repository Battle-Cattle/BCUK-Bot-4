// The Twitch and ledger work behind the offline reward pause (#1485): pausing a streamer's rewards and unpausing what
// the bot paused. Kept apart from `rewardOfflinePause.ts`, which decides when to do it. The ledger row is written
// before each pause call and cleared once the reward is unpaused, so a restart can unpause what the bot paused.
import {
  listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot, getRewardOfflinePauseRow,
  type DbStreamerEventSub,
} from '../db';
import { getValidToken } from './twitchUserTokens';
import { getCustomRewards, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from './twitchRewardsApi';

/** Reports a failure a pass carries on after; the caller decides how often to log it. */
export type WarnFn = (message: string, err: unknown) => void;

/**
 * Whether a failed call definitely wasn't applied by Twitch: it refused the request (401, 403 or another 4xx). Anything
 * else (a network error, a 5xx, a lost response, a 408 or a 429, which ask for the call to be repeated) may still have
 * been applied or is worth trying again, so its outcome is unknown.
 * @param err - What a pause call threw.
 * @returns True for a refusal.
 */
function isDefiniteRefusal(err: unknown): boolean {
  if (err instanceof TwitchRewardUnsupportedError || err instanceof TwitchRewardAuthError) return true;
  return err instanceof Error && /failed: (?!408$|429$)4\d\d$/.test(err.message);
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
      const outcome = await settleFailedUnpause(streamer.id, id, err, warn);
      if (outcome !== 'done') settled = false;
      if (outcome === 'stop') break; // the token is no good for any of them
    }
  }
  return settled;
}

/**
 * Unpauses one reward the streamer has just opted out, when the bot is the one that paused it. The ledger row is read
 * here, not taken from the request that opted the reward out, so a reward the streamer paused themselves is never touched.
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param rewardId - Twitch reward UUID.
 * @param warn - Reports a failure that leaves the row for the next unpause.
 * @returns True when there was nothing to do or the reward was settled; false when it stays paused for a later try.
 */
export async function unpauseOptedOutReward(streamer: DbStreamerEventSub, rewardId: string, warn: WarnFn): Promise<boolean> {
  const row = await getRewardOfflinePauseRow(streamer.id, rewardId);
  if (!row?.pausedByBot || !row.optedOut) return true;
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id) return false;
  try {
    await updateCustomReward(streamer.twitch_user_id, rewardId, token, { is_paused: false });
    await clearRewardPausedByBot(streamer.id, rewardId);
    return true;
  } catch (err) {
    return (await settleFailedUnpause(streamer.id, rewardId, err, warn)) === 'done';
  }
}

/**
 * Handles one failed unpause: drops the row of a reward that is gone or can't be managed, and otherwise keeps it for the
 * next live update. A failed ledger write is reported and leaves the row, so it never ends the pass.
 * @param streamerId - Database id of the streamer.
 * @param rewardId - Twitch reward UUID.
 * @param err - What the unpause call (or its ledger clear) threw.
 * @param warn - Reports a failure that will be retried.
 * @returns `done` when the row was dropped, `retry` when it stays for a later try, `stop` when the token is invalid.
 */
async function settleFailedUnpause(streamerId: number, rewardId: string, err: unknown, warn: WarnFn): Promise<'done' | 'retry' | 'stop'> {
  if (rewardIsGone(err)) {
    try {
      await clearRewardPausedByBot(streamerId, rewardId);
      return 'done';
    } catch (clearErr) {
      warn(`Could not clear the ledger row of reward ${rewardId} for streamer ${streamerId}, will retry:`, clearErr);
      return 'retry';
    }
  }
  warn(`Could not unpause reward ${rewardId} for streamer ${streamerId}, will retry:`, err);
  return err instanceof TwitchRewardAuthError ? 'stop' : 'retry';
}

/**
 * Pauses the streamer's own rewards that are enabled and not already paused, skipping opted-out ones. The ledger row is
 * written before each call. It is removed again only when Twitch refused the call; when the outcome is unknown the row
 * stays, so the next unpause still finds a reward that may have been paused (unpausing one that isn't does nothing).
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param isCurrent - Whether this pass is still the latest decision; it stops early when not (the stream went live).
 * @param warn - Reports a failed call (the caller limits how often it is logged).
 * @returns True when every eligible reward was paused; false when the pass stopped early, couldn't act, or a call failed
 *   without a refusal (a later poll tries again: rewards already paused are skipped). A refused reward is not retried.
 */
export async function pauseRewards(streamer: DbStreamerEventSub, isCurrent: () => boolean, warn: WarnFn): Promise<boolean> {
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id) return false;
  const [rewards, optedOut] = await Promise.all([
    getCustomRewards(streamer.twitch_user_id, token, { onlyManageable: true }),
    listOfflinePauseOptedOutRewardIds(streamer.id),
  ]);
  let complete = true;
  for (const reward of rewards) {
    if (reward.is_paused || !reward.is_enabled || optedOut.has(reward.id)) continue;
    const outcome = await pauseOne(streamer, token, reward.id, isCurrent, warn);
    if (outcome === 'stop') return false;
    if (outcome === 'owed') complete = false; // a 5xx or a lost response: a later poll tries this reward again
  }
  return complete;
}

/**
 * Pauses one reward: ledger row first, then the Twitch call.
 * @param streamer - The streamer, with the Twitch user id the reward belongs to.
 * @param token - The streamer's Twitch user token.
 * @param rewardId - Twitch reward UUID.
 * @param isCurrent - Whether the pass is still the latest decision.
 * @param warn - Reports a failed call.
 * @returns `paused` when done or refused for good, `owed` when it failed without a refusal (retry later), `stop` when the
 *   pass was superseded or the token is no good, so the pass must end.
 */
async function pauseOne(
  streamer: DbStreamerEventSub, token: string, rewardId: string, isCurrent: () => boolean, warn: WarnFn,
): Promise<'paused' | 'owed' | 'stop'> {
  if (!isCurrent()) return 'stop';
  await markRewardPausedByBot(streamer.id, rewardId);
  if (!isCurrent()) return 'stop'; // superseded while the ledger was written: leave the row, the unpause that follows clears it
  try {
    await updateCustomReward(streamer.twitch_user_id as string, rewardId, token, { is_paused: true }); // twitch_user_id was checked by the caller
    return 'paused';
  } catch (err) {
    const refused = isDefiniteRefusal(err);
    if (refused) await clearRewardPausedByBot(streamer.id, rewardId);
    warn(`Could not pause reward ${rewardId} for streamer ${streamer.id}:`, err);
    if (err instanceof TwitchRewardAuthError) return 'stop';
    return refused ? 'paused' : 'owed';
  }
}
