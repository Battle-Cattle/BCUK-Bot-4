import type { Logger } from 'winston';
import type { DbStreamerEventSub } from '../../db';
import { getCustomRewards, type TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';

/**
 * Lists a streamer's live Twitch custom channel-point rewards, keeping "couldn't be read" apart from "has none".
 * A missing token, a token refresh error or a Helix error is logged.
 * @param streamer - The streamer whose rewards to list.
 * @param log - Logger for the warning on failure.
 * @returns The streamer's rewards, an empty list for a streamer with no linked Twitch account, or null on failure.
 */
export async function listStreamerRewards(streamer: DbStreamerEventSub, log: Logger): Promise<TwitchCustomReward[] | null> {
  if (!streamer.twitch_user_id) return [];
  try {
    const token = await getValidToken(streamer);
    if (!token) return null;
    return await getCustomRewards(streamer.twitch_user_id, token);
  } catch (err) {
    log.warn('Failed to fetch Twitch custom rewards:', err);
    return null;
  }
}

/**
 * The same list for an admin page's reward picker, where a failure is just an empty list so the page still renders.
 * Shared by the Channel Points and Overlay admin pages.
 * @param streamer - The streamer whose rewards to list.
 * @param log - Logger for the warning on failure.
 * @returns The streamer's rewards, or an empty list.
 */
export async function fetchStreamerRewards(streamer: DbStreamerEventSub, log: Logger): Promise<TwitchCustomReward[]> {
  return (await listStreamerRewards(streamer, log)) ?? [];
}
