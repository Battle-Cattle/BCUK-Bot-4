// The unpause side of the offline reward pause (#1485): unpausing what the bot paused, and deciding what a failed
// unpause means for the ledger row. The pause side is `rewardOfflinePausePass.ts`.
import {
  listBotPausedRewardIds, clearRewardPausedByBot, getRewardOfflinePauseRow, deleteRewardOfflinePauseRow, type DbStreamerEventSub,
} from '../db';
import { createLogger } from '../shared/logger';
import { getValidToken } from './twitchUserTokens';
import { getCustomReward, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from './twitchRewardsApi';

const log = createLogger('RewardOfflinePause');

/** Reports a failure a pass carries on after; the caller decides how often to log it. */
export type WarnFn = (message: string, err: unknown) => void;

/** The reward a failed unpause was for, with what is needed to ask Twitch about it. */
interface FailedUnpause {
  streamerId: number;
  broadcasterId: string;
  rewardId: string;
  token: string;
}

/** What became of one failed unpause: its row was dropped, it stays for a later try, or the pass can't go on. */
type UnpauseOutcome = 'done' | 'retry' | 'stop';

/**
 * Unpauses every reward the bot paused for a streamer. A reward that is gone or isn't this app's has its row dropped;
 * any other failure keeps the row, so the next live update tries again. An invalid token, or channel points being
 * unavailable for the channel, stops the pass.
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
      const outcome = await settleFailedUnpause({ streamerId: streamer.id, broadcasterId: streamer.twitch_user_id, rewardId: id, token }, err, warn);
      if (outcome !== 'done') settled = false;
      if (outcome === 'stop') break; // the same failure would hit every other reward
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
 * @param isCurrent - Whether the caller still wants the change; checked just before the Twitch call.
 * @returns True when there was nothing to do or the reward was settled; false when it stays paused for a later try.
 */
export async function unpauseOptedOutReward(
  streamer: DbStreamerEventSub, rewardId: string, warn: WarnFn, isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const row = await getRewardOfflinePauseRow(streamer.id, rewardId);
  if (!row?.pausedByBot || !row.optedOut) return true;
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id || !isCurrent()) return false;
  try {
    await updateCustomReward(streamer.twitch_user_id, rewardId, token, { is_paused: false });
    await clearRewardPausedByBot(streamer.id, rewardId);
    return true;
  } catch (err) {
    const failed = { streamerId: streamer.id, broadcasterId: streamer.twitch_user_id, rewardId, token };
    return (await settleFailedUnpause(failed, err, warn)) === 'done';
  }
}

/**
 * Handles one failed unpause: drops the row of a reward that is gone or isn't this app's, and otherwise keeps it for the
 * next live update. A failed ledger write is reported and leaves the row, so it never ends the pass.
 * @param failed - The reward the unpause was for.
 * @param err - What the unpause call (or its ledger clear) threw.
 * @param warn - Reports a failure that will be retried.
 * @returns `done` when the row was dropped, `retry` when it stays for a later try, `stop` when the pass can't go on.
 */
async function settleFailedUnpause(failed: FailedUnpause, err: unknown, warn: WarnFn): Promise<UnpauseOutcome> {
  const { streamerId, rewardId } = failed;
  const outcome = await unpauseOutcome(failed, err);
  if (outcome !== 'done') {
    warn(`Could not unpause reward ${rewardId} for streamer ${streamerId}, will retry:`, err);
    return outcome;
  }
  try {
    // An error, so no log level hides the id: after an account replacement it may be paused on the former account.
    log.error(`Dropping the record of reward ${rewardId} for streamer ${streamerId}: Twitch says it is gone or not this app's`);
    await deleteRewardOfflinePauseRow(streamerId, rewardId); // an opt-out of a reward that is gone goes with it
    return 'done';
  } catch (deleteErr) {
    warn(`Could not clear the ledger row of reward ${rewardId} for streamer ${streamerId}, will retry:`, deleteErr);
    return 'retry';
  }
}

/**
 * Decides what a failed unpause means. A 404 is a deleted reward. Twitch answers 403 both for a reward this app didn't
 * create and for a channel without channel points, where the bot may still have the reward paused, so the reward is
 * read back to tell them apart.
 * @param failed - The reward the unpause was for.
 * @param err - What the unpause call threw.
 * @returns `done` when the reward is gone or isn't this app's, `retry` or `stop` when the row must be kept.
 */
async function unpauseOutcome(failed: FailedUnpause, err: unknown): Promise<UnpauseOutcome> {
  if (err instanceof TwitchRewardAuthError) return 'stop';
  if (err instanceof Error && err.message.endsWith(' 404')) return 'done';
  if (!(err instanceof TwitchRewardUnsupportedError)) return 'retry';
  try {
    return (await getCustomReward(failed.broadcasterId, failed.rewardId, failed.token)) ? 'retry' : 'done';
  } catch (readErr) {
    return readErr instanceof TwitchRewardUnsupportedError || readErr instanceof TwitchRewardAuthError ? 'stop' : 'retry';
  }
}
