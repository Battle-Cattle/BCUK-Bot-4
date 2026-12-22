// The pause side of the offline reward pause (#1485): pausing a streamer's rewards, after settling the opted-out ones.
// Kept apart from `rewardOfflinePause.ts`, which decides when to do it; the unpause side is `rewardOfflineUnpausePass.ts`.
// The ledger row is written before each pause call, so a restart can unpause what the bot paused.
import {
  listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
  deleteRewardOfflinePauseRow, type DbStreamerEventSub,
} from '../db';
import { getValidToken } from './twitchUserTokens';
import {
  getCustomRewards, getCustomReward, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError,
  type TwitchCustomReward,
} from './twitchRewardsApi';
import { unpauseOptedOutReward, type WarnFn } from './rewardOfflineUnpausePass';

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
 * Pauses the streamer's own rewards that are enabled and not already paused, skipping opted-out ones, after settling the
 * opted-out ones (see {@link reconcileOptedOut}). The ledger row is written before each call. It is removed again only when Twitch refused the call; when the outcome is unknown the row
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
  // The opt-outs are read first: a reward created and opted out while the list is out must not look deleted.
  const optedOut = await listOfflinePauseOptedOutRewardIds(streamer.id);
  const rewards = await getCustomRewards(streamer.twitch_user_id, token, { onlyManageable: true });
  let complete = await reconcileOptedOut(streamer, optedOut, rewards, isCurrent, warn);
  for (const reward of rewards) {
    if (reward.is_paused || !reward.is_enabled || optedOut.has(reward.id)) continue;
    const outcome = await pauseOne(streamer, token, reward.id, isCurrent, warn);
    if (outcome === 'stop') return false;
    if (outcome === 'owed') complete = false; // a 5xx or a lost response: a later poll tries this reward again
  }
  return complete;
}

/**
 * Settles the streamer's opted-out rewards during a pause pass: unpauses one the bot still has paused (its queued unpause
 * was lost), and drops the row of one that no longer exists on Twitch. An empty list drops nothing, since Twitch also
 * answers that way when channel points are unavailable.
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param optedOut - Twitch reward UUIDs the streamer excluded from being paused.
 * @param rewards - The streamer's rewards this app manages.
 * @param isCurrent - Whether the pass is still the latest decision; nothing is changed once it isn't.
 * @param warn - Reports a failed call.
 * @returns False when an unpause stays owed, so a later poll runs the pass again.
 */
async function reconcileOptedOut(
  streamer: DbStreamerEventSub, optedOut: Set<string>, rewards: TwitchCustomReward[], isCurrent: () => boolean, warn: WarnFn,
): Promise<boolean> {
  if (optedOut.size === 0) return true;
  const existing = new Set(rewards.map((r) => r.id));
  const botPaused = new Set(await listBotPausedRewardIds(streamer.id));
  let settled = true;
  for (const id of optedOut) {
    if (!isCurrent()) return false;
    if (existing.size > 0 && !existing.has(id)) await deleteRewardOfflinePauseRow(streamer.id, id);
    else if (botPaused.has(id) && !(await unpauseOptedOutReward(streamer, id, warn, isCurrent))) settled = false;
  }
  return settled;
}

/**
 * Reads one reward again just before it is paused, so a pause the streamer made since the list was read isn't recorded
 * as the bot's and reversed later.
 * @param streamer - The streamer, with the Twitch user id the reward belongs to.
 * @param token - The streamer's Twitch user token.
 * @param rewardId - Twitch reward UUID.
 * @returns True when the reward still exists, is enabled and isn't paused.
 */
async function stillPausable(streamer: DbStreamerEventSub, token: string, rewardId: string): Promise<boolean> {
  const reward = await getCustomReward(streamer.twitch_user_id as string, rewardId, token); // checked by the caller
  return reward !== null && reward.is_enabled && !reward.is_paused;
}

/**
 * Checks that a reward can still be paused by this pass.
 * @param streamer - The streamer, with the Twitch user id the reward belongs to.
 * @param token - The streamer's Twitch user token.
 * @param rewardId - Twitch reward UUID.
 * @param warn - Reports a failed read.
 * @returns Null to go on, otherwise what the pause of this reward came to (see {@link pauseOne}).
 */
async function skipReason(
  streamer: DbStreamerEventSub, token: string, rewardId: string, warn: WarnFn,
): Promise<'paused' | 'owed' | 'stop' | null> {
  try {
    return (await stillPausable(streamer, token, rewardId)) ? null : 'paused';
  } catch (err) {
    warn(`Could not read reward ${rewardId} of streamer ${streamer.id} before pausing it:`, err);
    return err instanceof TwitchRewardAuthError || err instanceof TwitchRewardUnsupportedError ? 'stop' : 'owed';
  }
}

/**
 * What a failed pause call means for the pass.
 * @param err - What the call threw.
 * @param refused - Whether Twitch definitely didn't apply it.
 * @returns `stop` for an invalid token, `paused` (nothing left to do) for a refusal, otherwise `owed`.
 */
function afterFailedPause(err: unknown, refused: boolean): 'paused' | 'owed' | 'stop' {
  if (err instanceof TwitchRewardAuthError) return 'stop';
  return refused ? 'paused' : 'owed';
}

/**
 * Pauses one reward: reads it again, writes the ledger row, then makes the Twitch call.
 * @param streamer - The streamer, with the Twitch user id the reward belongs to.
 * @param token - The streamer's Twitch user token.
 * @param rewardId - Twitch reward UUID.
 * @param isCurrent - Whether the pass is still the latest decision.
 * @param warn - Reports a failed call.
 * @returns `paused` when there is nothing left to do (paused, not pausable or refused for good), `owed` when it failed
 *   without a refusal (retry later), `stop` when the pass was superseded or the token is no good, so it must end.
 */
async function pauseOne(
  streamer: DbStreamerEventSub, token: string, rewardId: string, isCurrent: () => boolean, warn: WarnFn,
): Promise<'paused' | 'owed' | 'stop'> {
  // A superseded pass reads nothing; one superseded during the read writes nothing.
  const skipped = isCurrent() ? await skipReason(streamer, token, rewardId, warn) : 'stop';
  if (skipped !== null || !isCurrent()) return skipped ?? 'stop';
  await markRewardPausedByBot(streamer.id, rewardId);
  if (!isCurrent()) {
    await clearRewardPausedByBot(streamer.id, rewardId); // nothing was sent to Twitch
    return 'stop';
  }
  try {
    await updateCustomReward(streamer.twitch_user_id as string, rewardId, token, { is_paused: true }); // checked by the caller
    return 'paused';
  } catch (err) {
    const refused = isDefiniteRefusal(err);
    if (refused) await clearRewardPausedByBot(streamer.id, rewardId);
    warn(`Could not pause reward ${rewardId} for streamer ${streamer.id}:`, err);
    return afterFailedPause(err, refused);
  }
}
