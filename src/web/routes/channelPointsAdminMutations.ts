import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { setCompanionConfirmationRequired, type DbStreamerEventSub } from '../../db';
import { runRewardExclusive } from './channelPointsAdminRewardQueue';
import { createCustomReward, updateCustomReward, TwitchRewardUnsupportedError } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { parseRewardIdParam, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import {
  parseRewardFields, handleRewardDeleteAction,
  NOT_A_STREAMER_REDIRECT,
} from './channelPointsAdminShared';
import { deleteRewardAndPricing } from '../../twitch/pricing/rewardPricingService';
import { isWelcomeReward, runWelcomeExclusive } from '../../twitch/welcome/welcomeRewardGuard';

const log = createLogger('ChannelPointsAdminMutations');
export const router = Router();

/**
 * POST /channel-points/rewards — creates a new custom reward on Twitch.
 * @param req - Express request; reads the full reward field set (see `parseRewardFields`) from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=reward_created` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   a field is invalid (`invalid_reward_fields`), or creation fails (`create_failed`, including
 *   a 403/401 from Twitch — e.g. channel points unavailable, or the connection needs reconnecting).
 */
router.post('/rewards', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const input = parseRewardFields(req.body as Record<string, string | string[] | undefined>);
    if (!input) return redirectWithError(res, '/channel-points', 'invalid_reward_fields');

    const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
    if (!streamer.twitch_user_id || !token) return redirectWithError(res, '/channel-points', 'create_failed');

    await createCustomReward(streamer.twitch_user_id, token, input);

    res.redirect('/channel-points?success=reward_created');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Reward create error:', err, basePath: '/channel-points', errorCode: 'create_failed' });
  }
});

/**
 * Deletes a reward and its pricing config, unless the welcome switch manages it. Shares the reward's slot with edits and
 * pricing saves, so a setup under way can't store a pricing config for the reward after this has deleted it.
 * @param streamer - The requesting streamer.
 * @param twitchRewardId - Twitch UUID of the reward.
 * @returns The error code when the delete is refused, otherwise undefined.
 */
function deleteUnlessWelcomeReward(streamer: DbStreamerEventSub, twitchRewardId: string): Promise<string | undefined> {
  return runWelcomeExclusive(streamer.id, () => runRewardExclusive(streamer.id, twitchRewardId, async () => {
    if (await isWelcomeReward(streamer.id, twitchRewardId)) return 'welcome_reward_managed';
    await deleteRewardAndPricing(streamer.id, twitchRewardId);
    return undefined;
  }));
}

/**
 * POST /channel-points/rewards/:twitchRewardId/delete — deletes a custom reward from Twitch
 * entirely (see `deleteRewardAndPricing`), along with any dynamic pricing config for it. Only
 * succeeds for rewards created by this app — Twitch returns 403 otherwise. Use
 * `/rewards/:twitchRewardId/pricing/delete` instead to turn off dynamic pricing while keeping
 * the reward itself on Twitch.
 * @param req - Express request; reads the `twitchRewardId` route param.
 * @param res - Express response; redirects to `/channel-points?success=reward_deleted` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), or the delete fails (`delete_failed`).
 */
router.post('/rewards/:twitchRewardId/delete', requireAuth, csrfProtection, (req, res) =>
  handleRewardDeleteAction(
    req, res, deleteUnlessWelcomeReward,
    { log, successCode: 'reward_deleted', errorLogLabel: 'Reward delete error:', errorCode: 'delete_failed' },
  ));

/**
 * POST /channel-points/rewards/:twitchRewardId/companion-confirmation — turns companion
 * confirmation on or off for a reward. When on, each redemption waits for the streamer's
 * companion app to confirm it ran the reward's actions; an unconfirmed redemption is cancelled
 * (refunding the viewer) and its dynamic-pricing increment taken back off. Twitch can only cancel
 * a redemption that's still in the request queue, of a reward this app created, so turning it on
 * first stops the reward skipping the queue — which fails with a 403 for a reward made elsewhere.
 * @param req - Express request; reads the `twitchRewardId` route param and the `enabled` checkbox.
 * @param res - Express response; redirects to `/channel-points?success=confirmation_saved` on
 *   success, or to `/channel-points?error=<code>` if the requester isn't a streamer
 *   (`not_a_streamer`), the reward ID isn't a valid UUID (`invalid_reward_id`), the reward wasn't
 *   created by the bot (`confirmation_unsupported`), or anything else fails (`confirmation_failed`).
 */
router.post('/rewards/:twitchRewardId/companion-confirmation', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return redirectWithError(res, '/channel-points', 'invalid_reward_id');

    const required = parseCheckboxField((req.body as Record<string, string | string[] | undefined>).enabled);
    // Shares the reward's slot with edits, so an edit can't read the queue setting between the Twitch change and the saved
    // requirement below, and put auto-fulfilment back on.
    const saved = await runWelcomeExclusive(streamer.id, () => runRewardExclusive(streamer.id, twitchRewardId, async () => {
      // A welcome redemption is never held for the companion app, so the setting would do nothing.
      if (required && await isWelcomeReward(streamer.id, twitchRewardId)) return 'welcome';
      if (required) {
        const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
        if (!streamer.twitch_user_id || !token) return false;
        await updateCustomReward(streamer.twitch_user_id, twitchRewardId, token, { should_redemptions_skip_request_queue: false });
      }
      await setCompanionConfirmationRequired(streamer.id, twitchRewardId, required);
      return true;
    }));
    if (saved === 'welcome') return redirectWithError(res, '/channel-points', 'welcome_reward_managed');
    if (!saved) return redirectWithError(res, '/channel-points', 'confirmation_failed');

    res.redirect('/channel-points?success=confirmation_saved');
  } catch (err) {
    if (err instanceof TwitchRewardUnsupportedError) return redirectWithError(res, '/channel-points', 'confirmation_unsupported');
    logAndRedirectError({ res, log, logLabel: 'Companion confirmation save error:', err, basePath: '/channel-points', errorCode: 'confirmation_failed' });
  }
});

// Pricing config and pricing-settings routes live in their own module to keep this file scoped
// to reward CRUD — see channelPointsAdminPricingMutations.ts.
