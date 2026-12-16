import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { updatePricingCooldownForReward, isCompanionConfirmationRequired, setCompanionConfirmationRequired } from '../../db';
import { createCustomReward, getCustomReward, updateCustomReward, TwitchRewardUnsupportedError } from '../../twitch/twitchRewardsApi';
import type { CustomRewardInput } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { parseRewardIdParam, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import {
  parseRewardFields, parseRewardEdit, effectiveCooldownSeconds, handleRewardDeleteAction,
  NOT_A_STREAMER_REDIRECT,
} from './channelPointsAdminShared';
import { deleteRewardAndPricing } from '../../twitch/pricing/rewardPricingService';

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
 * Works out what an edit changes: reads the reward's current state from Twitch, merges the form over
 * it (see `parseRewardEdit`) and keeps a reward that requires companion confirmation in the request
 * queue. A failed read throws, so an edit never falls back to a full update.
 * @param streamerId - Database ID of the streamer who owns the reward.
 * @param reward - The reward to edit: its broadcaster's Twitch user ID, its Twitch UUID and the broadcaster's user token.
 * @param body - Parsed edit form body.
 * @returns The fields to send to Twitch (empty when nothing changed), or the redirect error code when
 *   the reward no longer exists (`reward_not_found`) or a supplied field is invalid (`invalid_reward_fields`).
 */
async function prepareRewardEdit(
  streamerId: number, reward: { broadcasterId: string; twitchRewardId: string; token: string }, body: Record<string, string | string[] | undefined>,
): Promise<{ changes: Partial<CustomRewardInput> } | { error: string }> {
  const current = await getCustomReward(reward.broadcasterId, reward.twitchRewardId, reward.token);
  if (!current) return { error: 'reward_not_found' };
  const changes = parseRewardEdit(body, current);
  if (!changes) return { error: 'invalid_reward_fields' };
  // Twitch can only refund a redemption still in the request queue, so a reward that requires
  // companion confirmation must never skip it.
  if (await isCompanionConfirmationRequired(streamerId, reward.twitchRewardId)) {
    if (current.should_redemptions_skip_request_queue) changes.should_redemptions_skip_request_queue = false;
    else delete changes.should_redemptions_skip_request_queue;
  }
  return { changes };
}

/**
 * POST /channel-points/rewards/:twitchRewardId — updates an existing custom reward on Twitch as a
 * partial update (see `parseRewardEdit`): the reward's current state is read from Twitch, blank
 * fields keep their current value, and only the fields that changed are sent. Only succeeds for
 * rewards created by this app — Twitch returns 403 otherwise. A reward that requires companion
 * confirmation always keeps its redemptions in the request queue.
 * @param req - Express request; reads the `twitchRewardId` route param and the reward edit form
 *   fields (see `parseRewardEdit`) from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=reward_updated` on success
 *   (including when nothing changed, which sends no Twitch update), or to `/channel-points?error=<code>`
 *   if the requester isn't a streamer (`not_a_streamer`), the reward ID isn't a valid UUID
 *   (`invalid_reward_id`), a supplied field is invalid (`invalid_reward_fields`), Twitch has no such
 *   reward (`reward_not_found`), or reading or updating it fails (`update_failed`, including a 403
 *   for a reward this app didn't create, or a 401 needing reconnection).
 */
router.post('/rewards/:twitchRewardId', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return redirectWithError(res, '/channel-points', 'invalid_reward_id');

    const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
    if (!streamer.twitch_user_id || !token) return redirectWithError(res, '/channel-points', 'update_failed');

    const prepared = await prepareRewardEdit(streamer.id, { broadcasterId: streamer.twitch_user_id, twitchRewardId, token }, req.body as Record<string, string | string[] | undefined>);
    if ('error' in prepared) return redirectWithError(res, '/channel-points', prepared.error);
    const { changes } = prepared;
    if (Object.keys(changes).length === 0) return res.redirect('/channel-points?success=reward_updated');

    const updated = await updateCustomReward(streamer.twitch_user_id, twitchRewardId, token, changes);

    // Best-effort: if the reward's Twitch cooldown changed, keep any existing pricing config's
    // cooldown_seconds mirroring it (no-ops if no pricing config exists for this reward).
    try {
      await updatePricingCooldownForReward(streamer.id, twitchRewardId, effectiveCooldownSeconds(updated));
    } catch (err) {
      log.warn('Failed to sync pricing cooldown after reward edit:', err);
    }

    res.redirect('/channel-points?success=reward_updated');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Reward update error:', err, basePath: '/channel-points', errorCode: 'update_failed' });
  }
});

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
    req, res,
    (streamer, twitchRewardId) => deleteRewardAndPricing(streamer.id, twitchRewardId),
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
    if (required) {
      const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
      if (!streamer.twitch_user_id || !token) return redirectWithError(res, '/channel-points', 'confirmation_failed');
      await updateCustomReward(streamer.twitch_user_id, twitchRewardId, token, { should_redemptions_skip_request_queue: false });
    }
    await setCompanionConfirmationRequired(streamer.id, twitchRewardId, required);

    res.redirect('/channel-points?success=confirmation_saved');
  } catch (err) {
    if (err instanceof TwitchRewardUnsupportedError) return redirectWithError(res, '/channel-points', 'confirmation_unsupported');
    logAndRedirectError({ res, log, logLabel: 'Companion confirmation save error:', err, basePath: '/channel-points', errorCode: 'confirmation_failed' });
  }
});

// Pricing config and pricing-settings routes live in their own module to keep this file scoped
// to reward CRUD — see channelPointsAdminPricingMutations.ts.
