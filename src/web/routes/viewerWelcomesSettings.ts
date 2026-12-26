// The welcome message switch and cost on the Welcome Messages page (#1518, #1633).
import { createLogger } from '../../shared/logger';
import { withTimeout } from '../../shared/withTimeout';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getViewerWelcomeSettings, type DbStreamerEventSub } from '../../db';
import type { TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { enableWelcomeReward, disableWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { parsePositiveIntId, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { fetchStreamerRewards } from './streamerRewards';

const log = createLogger('ViewerWelcomesSettings');
export const router = Router();

const PAGE = '/welcome-messages';
const NOT_A_STREAMER_REDIRECT = `${PAGE}?error=not_a_streamer`;

/** The cost the form starts from before there is a reward. */
const DEFAULT_WELCOME_COST = 1000;

/** How long the page waits for Twitch to list the rewards: the stored messages below must stay removable. */
const REWARD_LOOKUP_TIMEOUT_MS = 3000;

/** How long the page waits for the welcome settings, for the same reason. */
const SETTINGS_READ_TIMEOUT_MS = 3000;

/** What the welcome section of the page shows. */
export interface WelcomePanel {
  enabled: boolean;
  /** Whether Twitch is connected with a working authorisation, so the reward can be read and changed. */
  connected: boolean;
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
 * Reads the welcome section's state, listing the streamer's rewards on Twitch when their connection allows it.
 * @param streamer - The signed-in user's streamer row, or nothing when they aren't a streamer.
 * @returns The state, or null for a non-streamer.
 * @throws {TimeoutError} If the settings aren't read in time.
 */
export async function loadWelcomePanel(streamer: DbStreamerEventSub | null | undefined): Promise<WelcomePanel | null> {
  const settings = streamer
    ? await withTimeout(getViewerWelcomeSettings(streamer.id), SETTINGS_READ_TIMEOUT_MS, 'Welcome settings read')
    : null;
  if (!streamer || !settings) return null;
  const { enabled, rewardId, ownsWelcomes } = settings;
  const connected = !!streamer.eventsub_access_token && !(streamer.twitch_name && hasAuthFailedSubs(streamer.twitch_name));
  const rewards = connected
    ? await withTimeout(fetchStreamerRewards(streamer, log), REWARD_LOOKUP_TIMEOUT_MS, 'Welcome reward lookup')
      .catch((err: unknown) => { log.warn('Welcome reward lookup gave up:', err); return []; })
    : [];
  const reward = rewards.find((r) => r.id === rewardId);
  return {
    enabled, connected, rewardId, ownsWelcomes,
    // A default in place of a cost that couldn't be read would overwrite it on the next save.
    cost: reward?.cost ?? (rewardId ? null : DEFAULT_WELCOME_COST),
    warning: connected ? rewardWarning(enabled, reward) : null,
  };
}

/**
 * POST /welcome-messages/settings — switches the streamer's welcome messages on (creating or updating the
 * reward with the submitted cost) or off.
 * @param req - Express request; reads the `enabled` checkbox and, when it is ticked, `cost`.
 * @param res - Express response; redirects to `/welcome-messages?success=welcome_on` or `welcome_off`, or to
 *   `/welcome-messages?error=<code>`: `not_a_streamer`, `welcome_invalid_cost`, `welcome_switch_failed`, or a
 *   code from `enableWelcomeReward` / `disableWelcomeReward`.
 */
router.post('/settings', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const body = req.body as Record<string, string | string[] | undefined>;
    const enabled = parseCheckboxField(body.enabled);
    const cost = enabled ? parsePositiveIntId(body.cost) : null;
    if (enabled && cost === null) return redirectWithError(res, PAGE, 'welcome_invalid_cost');

    const failure = cost === null ? await disableWelcomeReward(streamer.id) : await enableWelcomeReward(streamer.id, cost);
    if (failure) return redirectWithError(res, PAGE, failure);
    res.redirect(`${PAGE}?success=${enabled ? 'welcome_on' : 'welcome_off'}`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome switch error:', err, basePath: PAGE, errorCode: 'welcome_switch_failed' });
  }
});
