// Cache-invalidating wrappers for viewerWelcome.ts's writes, re-exported by the db.ts facade. The claim and the
// message edit have no wrapper: neither changes who has a message or who has welcomes on.
import {
  saveRedeemedViewerWelcome as saveRedeemedViewerWelcomeRecord,
  deleteViewerWelcome as deleteViewerWelcomeRecord,
  setViewerWelcomeSettings as setViewerWelcomeSettingsRecord,
  type RedeemedViewerWelcome,
  type ViewerWelcomeSettings,
} from './viewerWelcome';
import { invalidateViewerWelcomeCache } from './viewerWelcomeCache';
import { withInvalidation } from './withInvalidation';

/**
 * Stores the message from a redemption and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param welcome - The viewer, their message and when they redeemed it.
 */
export async function saveRedeemedViewerWelcome(streamerId: number, welcome: RedeemedViewerWelcome): Promise<void> {
  await withInvalidation(() => saveRedeemedViewerWelcomeRecord(streamerId, welcome), invalidateViewerWelcomeCache);
}

/**
 * Removes a viewer's message and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @returns False when the streamer has no message stored for that viewer.
 */
export async function deleteViewerWelcome(streamerId: number, twitchUserId: string): Promise<boolean> {
  return withInvalidation(() => deleteViewerWelcomeRecord(streamerId, twitchUserId), invalidateViewerWelcomeCache);
}

/**
 * Saves a streamer's welcome message settings and invalidates the viewer welcome cache.
 * @param streamerId - The streamer's `streamer.id`.
 * @param settings - Whether welcomes are on, and the reward that sets them.
 */
export async function setViewerWelcomeSettings(streamerId: number, settings: ViewerWelcomeSettings): Promise<void> {
  await withInvalidation(() => setViewerWelcomeSettingsRecord(streamerId, settings), invalidateViewerWelcomeCache);
}
