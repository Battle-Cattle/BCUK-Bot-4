// The welcome message switch and cost on the Welcome Messages page (#1518, #1633).
import { createLogger } from '../../shared/logger';
import { withTimeout } from '../../shared/withTimeout';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import {
  getViewerWelcomeSettings, getStreamerById, listLiveWelcomeRewards, markWelcomeRewardHidden,
  type DbStreamerEventSub, type LiveWelcomeReward,
} from '../../db';
import type { TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { enableWelcomeReward, disableWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { runWelcomeExclusive } from '../../twitch/welcome/welcomeRewardGuard';
import { parsePositiveIntId, parseCheckboxField, parseRewardIdParam } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { listStreamerRewards } from './streamerRewards';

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

/** A live reward the panel warns about. */
type StrandedReward = LiveWelcomeReward & { current: boolean; dismissible: boolean };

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
  /** What is wrong with the reward on Twitch, if anything, or `unknown` when it couldn't be checked. */
  warning: 'not_redeemable' | 'still_visible' | 'unknown' | null;
  /** Rewards that may still be redeemable on an account that isn't usably connected, so nothing here can hide them. */
  stranded: StrandedReward[];
}

/**
 * How the reward on Twitch disagrees with the switch.
 * @param enabled - Whether welcomes are on.
 * @param reward - The reward as listed, or undefined when it wasn't found.
 * @returns The warning, or null when they agree.
 */
function rewardWarning(enabled: boolean, reward: TwitchCustomReward | undefined): 'not_redeemable' | 'still_visible' | null {
  if (!enabled) return reward?.is_enabled ? 'still_visible' : null;
  const usable = reward?.is_enabled && reward.is_user_input_required && !reward.should_redemptions_skip_request_queue;
  return usable ? null : 'not_redeemable';
}

/**
 * The warning to show about the reward.
 * @param connected - Whether the reward could be asked about at all.
 * @param enabled - Whether welcomes are on.
 * @param failed - Whether listing the rewards failed.
 * @param reward - The reward as listed, or undefined when it wasn't found.
 * @returns The warning, or null.
 */
function panelWarning(
  connected: boolean, enabled: boolean, failed: boolean, reward: TwitchCustomReward | undefined,
): WelcomePanel['warning'] {
  if (!connected) return null;
  return failed ? 'unknown' : rewardWarning(enabled, reward);
}

/**
 * Whether the streamer's Twitch connection can be used to read and change their reward.
 * @param streamer - The streamer's row.
 * @returns False while disconnected or their authorisation has failed.
 */
function isUsablyConnected(streamer: DbStreamerEventSub): boolean {
  return !!streamer.eventsub_access_token && !(streamer.twitch_name && hasAuthFailedSubs(streamer.twitch_name));
}

/**
 * The streamer's row as it is now.
 * @param streamer - The row read earlier.
 * @returns The fresh row, or the earlier one when it can't be read in time, so the page still shows.
 */
async function rereadStreamer(streamer: DbStreamerEventSub): Promise<DbStreamerEventSub> {
  try {
    return await withTimeout(getStreamerById(streamer.id), SETTINGS_READ_TIMEOUT_MS, 'Streamer re-read') ?? streamer;
  } catch (err) {
    log.warn('Could not re-read the streamer after a failed reward lookup:', err);
    return streamer;
  }
}

/**
 * Drops the record of a reward, unless it is on the account now usably connected. Queued with the reward's other
 * changes and read afresh, so it can't undo a repair that has just shown the reward.
 * @param streamerId - The streamer's `streamer.id`.
 * @param account - Twitch user ID of the account the reward is on.
 * @param rewardId - Twitch reward UUID.
 * @returns False when refused.
 */
function dismissReward(streamerId: number, account: string, rewardId: string): Promise<boolean> {
  return runWelcomeExclusive(streamerId, async () => {
    const streamer = await getStreamerById(streamerId);
    if (streamer && isUsablyConnected(streamer) && streamer.twitch_user_id === account) return false;
    await markWelcomeRewardHidden(streamerId, account, rewardId);
    return true;
  });
}

/**
 * The live rewards to warn about: all but the one the welcome section's own status already covers.
 * @param live - Rewards that may still be redeemable.
 * @param connectedId - Twitch user ID of the usably connected account, or null.
 * @param accountId - Twitch user ID on the streamer's row, connected or not.
 * @param welcomeAccountId - Twitch user ID of the account the welcomes belong to.
 * @returns Each with whether it is the streamer's current channel, and whether its warning can be dismissed.
 */
function strandedOf(
  live: LiveWelcomeReward[], connectedId: string | null, accountId: string | null, welcomeAccountId: string | null,
): StrandedReward[] {
  return live.filter((r) => r.accountId !== connectedId || r.accountId !== welcomeAccountId)
    .map((r) => ({
      ...r, current: r.accountId === (accountId ?? welcomeAccountId), dismissible: r.accountId !== connectedId,
    }));
}

/**
 * Reads the welcome section's state, listing the streamer's rewards on Twitch when their connection allows it.
 * @param streamer - The signed-in user's streamer row, or nothing when they aren't a streamer.
 * @returns The state, or null for a non-streamer.
 * @throws {TimeoutError} If the settings aren't read in time.
 */
export async function loadWelcomePanel(streamer: DbStreamerEventSub | null | undefined): Promise<WelcomePanel | null> {
  const [settings, live] = streamer
    ? await withTimeout(
      Promise.all([getViewerWelcomeSettings(streamer.id), listLiveWelcomeRewards(streamer.id)]),
      SETTINGS_READ_TIMEOUT_MS, 'Welcome settings read',
    )
    : [null, []];
  if (!streamer || !settings) return null;
  const { enabled, rewardId, ownsWelcomes, welcomeAccountId } = settings;
  const listed = isUsablyConnected(streamer)
    ? await withTimeout(listStreamerRewards(streamer, log), REWARD_LOOKUP_TIMEOUT_MS, 'Welcome reward lookup')
      .catch((err: unknown) => { log.warn('Welcome reward lookup gave up:', err); return null; })
    : [];
  // A lookup fails when the token refresh is refused, which clears the credentials the row passed in still shows.
  const current = listed === null ? await rereadStreamer(streamer) : streamer;
  const connected = isUsablyConnected(current);
  const reward = listed?.find((r) => r.id === rewardId);
  return {
    enabled, connected, rewardId, ownsWelcomes,
    stranded: strandedOf(live, connected ? current.twitch_user_id : null, current.twitch_user_id, welcomeAccountId),
    // A default in place of a cost that couldn't be read would overwrite it on the next save.
    cost: reward?.cost ?? (rewardId ? null : DEFAULT_WELCOME_COST),
    warning: panelWarning(connected, enabled, listed === null, reward),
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

// Twitch user IDs are digits; the column holds up to 50 characters.
const TWITCH_ACCOUNT_ID = /^\d{1,50}$/;

/**
 * POST /welcome-messages/reward-dismissed — drops the warning about a reward that may still be redeemable, for a
 * streamer who has disabled or deleted it on Twitch themselves. Nothing is sent to Twitch.
 * @param req - Express request; reads the `account` and `reward` form fields.
 * @param res - Express response; redirects to `/welcome-messages?success=welcome_dismissed`, or to
 *   `/welcome-messages?error=<code>`: `not_a_streamer`, or `welcome_switch_failed` for a bad field or a failed save.
 */
router.post('/reward-dismissed', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const { account, reward } = req.body as Record<string, unknown>;
    const rewardId = typeof reward === 'string' ? parseRewardIdParam(reward) : null;
    if (typeof account !== 'string' || !TWITCH_ACCOUNT_ID.test(account) || rewardId === null) {
      return redirectWithError(res, PAGE, 'welcome_switch_failed');
    }
    // A page loaded before a reconnect still offers this, and by now the reward may be shown on purpose.
    if (!(await dismissReward(streamer.id, account, rewardId))) return redirectWithError(res, PAGE, 'welcome_switch_failed');
    res.redirect(`${PAGE}?success=welcome_dismissed`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome reward dismiss error:', err, basePath: PAGE, errorCode: 'welcome_switch_failed' });
  }
});
