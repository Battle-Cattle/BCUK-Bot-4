// Cache-invalidating wrappers for viewerWelcome.ts's writes, re-exported by the db.ts facade. The claim and the
// message edit have no wrapper: neither changes who has a message or who has welcomes on.
import {
  saveRedeemedViewerWelcome as saveRedeemedViewerWelcomeRecord,
  deleteViewerWelcome as deleteViewerWelcomeRecord,
  enableViewerWelcomes as enableViewerWelcomesRecord,
  disableViewerWelcomes as disableViewerWelcomesRecord,
  adoptViewerWelcomeAccount as adoptViewerWelcomeAccountRecord,
  type RedeemedViewerWelcome,
} from './viewerWelcome';
import { invalidateViewerWelcomeCache } from './viewerWelcomeCache';
import { withInvalidation } from './withInvalidation';

/**
 * Stores the message from a redemption and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param welcome - The viewer, their message and when they redeemed it.
 * @param accountId - Twitch user ID of the channel it was redeemed in.
 * @returns False when the streamer has since moved to another account, so nothing was stored.
 */
export async function saveRedeemedViewerWelcome(streamerId: number, welcome: RedeemedViewerWelcome, accountId: string): Promise<boolean> {
  return withInvalidation(() => saveRedeemedViewerWelcomeRecord(streamerId, welcome, accountId), invalidateViewerWelcomeCache);
}

/**
 * Removes a viewer's message and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param shown - The message being removed, as the streamer saw it.
 * @returns False when the viewer's message is no longer that one, or there is none.
 */
export async function deleteViewerWelcome(streamerId: number, twitchUserId: string, shown: string): Promise<boolean> {
  return withInvalidation(() => deleteViewerWelcomeRecord(streamerId, twitchUserId, shown), invalidateViewerWelcomeCache);
}

/**
 * Switches welcomes on with their reward and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param rewardId - Twitch reward UUID of the welcome reward.
 * @param accountId - Twitch user ID of the account the reward belongs to.
 * @returns False when the streamer is on another account or it hasn't taken the welcomes over, so nothing changed.
 */
export async function enableViewerWelcomes(streamerId: number, rewardId: string, accountId: string): Promise<boolean> {
  return withInvalidation(() => enableViewerWelcomesRecord(streamerId, rewardId, accountId), invalidateViewerWelcomeCache);
}

/**
 * Switches welcomes off and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 */
export async function disableViewerWelcomes(streamerId: number): Promise<void> {
  await withInvalidation(() => disableViewerWelcomesRecord(streamerId), invalidateViewerWelcomeCache);
}

/**
 * Records the Twitch account a streamer's welcomes belong to and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the account being connected.
 * @returns True when another account's welcomes were retired.
 */
export async function adoptViewerWelcomeAccount(streamerId: number, twitchUserId: string): Promise<boolean> {
  return withInvalidation(() => adoptViewerWelcomeAccountRecord(streamerId, twitchUserId), invalidateViewerWelcomeCache);
}
