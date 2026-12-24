// Keeps the generic channel point reward actions from breaking the welcome reward (#1518). Separate from
// welcomeReward.ts so the routes' tests don't load the Twitch calls.
import { getViewerWelcomeSettings } from '../../db';
import { createMutationQueue } from '../../shared/mutationQueue';
import type { CustomRewardInput } from '../twitchRewardsApi';

/** The title the welcome reward is created with. */
export const WELCOME_REWARD_TITLE = 'Set your welcome message';

const queue = createMutationQueue();

/**
 * Runs `operation` while nothing else is changing which reward is the streamer's welcome reward. A generic reward
 * action checks `isWelcomeReward` and acts inside one call, so a save can't claim the reward in between.
 * @param streamerId - The streamer's `streamer.id`.
 * @param operation - The work; keep it to calls that are bounded.
 * @returns `operation`'s own result.
 */
export function runWelcomeExclusive<T>(streamerId: number, operation: () => Promise<T>): Promise<T> {
  return queue.run(String(streamerId), operation);
}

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
