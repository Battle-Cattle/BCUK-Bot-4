// Keeps the generic channel point reward actions from breaking the welcome reward (#1518). Separate from
// welcomeReward.ts so the routes' tests don't load the Twitch calls.
import { getViewerWelcomeSettings } from '../../db';
import type { CustomRewardInput } from '../twitchRewardsApi';

/**
 * Whether a reward is the streamer's welcome reward, switched on or off.
 * @param streamerId - The streamer's `streamer.id`.
 * @param rewardId - Twitch reward UUID, in any case.
 * @returns True for the welcome reward.
 * @throws If the settings can't be read, so a guarded action fails rather than going ahead.
 */
export async function isWelcomeReward(streamerId: number, rewardId: string): Promise<boolean> {
  const settings = await getViewerWelcomeSettings(streamerId);
  return settings?.rewardId?.toLowerCase() === rewardId.toLowerCase();
}

/**
 * Drops what an edit of the welcome reward may not change and forces what a refund depends on.
 * @param changes - The edit's changes; altered in place. Enabled and cost belong to the welcome switch.
 */
export function lockWelcomeFields(changes: Partial<CustomRewardInput>): void {
  delete changes.is_enabled;
  delete changes.cost;
  changes.is_user_input_required = true;
  changes.should_redemptions_skip_request_queue = false;
}
