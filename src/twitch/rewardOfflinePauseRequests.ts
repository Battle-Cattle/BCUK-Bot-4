// What the web panel asks of the offline reward pause (#1486): act at once on a change the streamer just made, instead of
// at the next poll. Kept apart from `rewardOfflinePause.ts`, which holds the per-login state and decides when to pause.
import { createLogger } from '../shared/logger';
import { getStreamerById, type DbStreamerEventSub } from '../db';
import { processStatsUpdate, isRunning } from './rewardOfflinePause';
import { queueForStreamer } from './rewardOfflinePauseQueue';
import { unpauseOptedOutReward } from './rewardOfflinePauseActions';
import { getValidToken } from './twitchUserTokens';
import { getCustomReward } from './twitchRewardsApi';

const log = createLogger('RewardOfflinePause');

/**
 * Acts at once on a change to the streamer's switch, instead of at the next poll: turning it off unpauses what the bot
 * paused. Not awaited by callers (the pass can sit behind a slow Twitch call); a failure is logged and the next poll
 * decides again. Does nothing while the pause is stopped, or for a streamer without a Twitch name.
 * @param twitchName - The streamer's Twitch login, as stored (any case); null when they have none.
 */
export function requestOfflinePauseCheck(twitchName: string | null): void {
  if (!twitchName) return;
  processStatsUpdate([twitchName.toLowerCase()]).catch((err: unknown) => { log.error('Offline reward pause check failed:', err); });
}

/**
 * Unpauses one reward the streamer just opted out, in the streamer's queue so it runs after a pass that may be pausing that
 * reward right now. The streamer is read again when its turn comes, so a connection removed meanwhile isn't used. Not
 * awaited by callers; a failure is logged and leaves the ledger row for the next pass. Does nothing while stopped.
 * @param streamerId - The streamer's `streamer.id`.
 * @param rewardId - Twitch reward UUID that was opted out.
 */
export function unpauseOptedOutRewardNow(streamerId: number, rewardId: string): void {
  if (!isRunning()) return;
  const warn = (message: string, err: unknown): void => { log.warn(message, err); };
  queueForStreamer(streamerId, async () => {
    const streamer = isRunning() ? await getStreamerById(streamerId) : null;
    if (streamer) await unpauseOptedOutReward(streamer, rewardId, warn);
  }).catch((err: unknown) => { log.error(`Unpausing opted-out reward ${rewardId} failed for streamer ${streamerId}:`, err); });
}

/**
 * Whether a reward is one of the streamer's that this app manages, so only those can be given an opt-out row.
 * @param streamer - The streamer, with the token to read their rewards.
 * @param rewardId - Twitch reward UUID.
 * @returns True or false as Twitch answered.
 * @throws When there is no usable Twitch connection, or Twitch can't be asked.
 */
export async function isStreamerReward(streamer: DbStreamerEventSub, rewardId: string): Promise<boolean> {
  const token = await getValidToken(streamer);
  if (!token || !streamer.twitch_user_id) throw new Error(`No usable Twitch connection to check reward ${rewardId}`);
  return (await getCustomReward(streamer.twitch_user_id, rewardId, token)) !== null;
}
