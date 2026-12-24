// The welcome message switch and cost on the Channel Points page (#1518).
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getViewerWelcomeSettings } from '../../db';
import type { TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { enableWelcomeReward, disableWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { parsePositiveIntId, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { NOT_A_STREAMER_REDIRECT } from './channelPointsAdminShared';

const log = createLogger('ChannelPointsAdminWelcome');
export const router = Router();

/** The cost the form starts from before there is a reward. */
const DEFAULT_WELCOME_COST = 1000;

/** What the welcome section of the page shows. */
export interface WelcomePanel {
  enabled: boolean;
  /** Twitch reward UUID, or null when none has been created. */
  rewardId: string | null;
  ownsWelcomes: boolean;
  /** The cost to fill the form with, or null to leave it blank because the reward's own cost couldn't be read. */
  cost: number | null;
  /** What is wrong with the reward on Twitch, if anything: a `welcome_*` warning key, or null. */
  warning: 'not_redeemable' | 'still_visible' | null;
}

/**
 * How the reward on Twitch disagrees with the switch.
 * @param enabled - Whether welcomes are on.
 * @param reward - The reward as listed, or undefined when it wasn't found.
 * @returns The warning, or null when they agree.
 */
function rewardWarning(enabled: boolean, reward: TwitchCustomReward | undefined): WelcomePanel['warning'] {
  if (!enabled) return reward?.is_enabled ? 'still_visible' : null;
  const usable = reward?.is_enabled && reward.is_user_input_required && !reward.should_redemptions_skip_request_queue;
  return usable ? null : 'not_redeemable';
}

/**
 * Reads the welcome section's state.
 * @param streamer - The signed-in user's streamer row, or nothing when they aren't a streamer.
 * @param connection - Whether their Twitch account is connected and whether it needs reconnecting.
 * @param rewards - Their rewards as listed on Twitch; ignored when the connection can't list them.
 * @returns The state, or null for a non-streamer.
 */
export async function loadWelcomePanel(
  streamer: { id: number } | null | undefined, connection: { isConnected: boolean; needsReconnect: boolean }, rewards: TwitchCustomReward[],
): Promise<WelcomePanel | null> {
  const settings = streamer ? await getViewerWelcomeSettings(streamer.id) : null;
  if (!settings) return null;
  const { enabled, rewardId, ownsWelcomes } = settings;
  const reward = rewards.find((r) => r.id === rewardId);
  const listed = connection.isConnected && !connection.needsReconnect;
  return {
    enabled, rewardId, ownsWelcomes,
    // A default in place of a cost that couldn't be read would overwrite it on the next save.
    cost: reward?.cost ?? (rewardId ? null : DEFAULT_WELCOME_COST),
    warning: listed ? rewardWarning(enabled, reward) : null,
  };
}

/**
 * POST /channel-points/settings/welcome — switches the streamer's welcome messages on (creating or updating the
 * reward with the submitted cost) or off.
 * @param req - Express request; reads the `enabled` checkbox and, when it is ticked, `cost`.
 * @param res - Express response; redirects to `/channel-points?success=welcome_on` or `welcome_off`, or to
 *   `/channel-points?error=<code>`: `not_a_streamer`, `welcome_invalid_cost`, `welcome_switch_failed`, or a
 *   code from `enableWelcomeReward` / `disableWelcomeReward`.
 */
router.post('/settings/welcome', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const body = req.body as Record<string, string | string[] | undefined>;
    const enabled = parseCheckboxField(body.enabled);
    const cost = enabled ? parsePositiveIntId(body.cost) : null;
    if (enabled && cost === null) return redirectWithError(res, '/channel-points', 'welcome_invalid_cost');

    const failure = cost === null ? await disableWelcomeReward(streamer.id) : await enableWelcomeReward(streamer.id, cost);
    if (failure) return redirectWithError(res, '/channel-points', failure);
    res.redirect(`/channel-points?success=${enabled ? 'welcome_on' : 'welcome_off'}`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome switch error:', err, basePath: '/channel-points', errorCode: 'welcome_switch_failed' });
  }
});
