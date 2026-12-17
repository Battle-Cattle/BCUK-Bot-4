// What the web panel asks of the offline reward pause (#1486): act at once on a change the streamer just made, instead of
// at the next poll. Kept apart from `rewardOfflinePause.ts`, which holds the per-login state and decides when to pause.
import { createLogger } from '../shared/logger';
import type { DbStreamerEventSub } from '../db';
import { processStatsUpdate, runInLoginQueue } from './rewardOfflinePause';
import { unpauseOptedOutReward } from './rewardOfflinePauseActions';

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
 * Unpauses one reward the streamer just opted out, in the login's queue so it runs after a pass that may be pausing that
 * reward right now. Not awaited by callers; a failure is logged and leaves the ledger row, so the next unpause settles it.
 * @param streamer - The streamer, with the token to manage their rewards.
 * @param rewardId - Twitch reward UUID that was opted out.
 */
export function unpauseOptedOutRewardNow(streamer: DbStreamerEventSub, rewardId: string): void {
  if (!streamer.twitch_name) return;
  const warn = (message: string, err: unknown): void => { log.warn(message, err); };
  runInLoginQueue(streamer.twitch_name.toLowerCase(), () => unpauseOptedOutReward(streamer, rewardId, warn), `Unpausing opted-out reward ${rewardId}`);
}
