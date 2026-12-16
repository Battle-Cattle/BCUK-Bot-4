import { createLogger } from '../../shared/logger';
import { createMutationQueue } from '../../shared/mutationQueue';
import { withTimeout } from '../../shared/withTimeout';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { updatePricingCooldownForReward, isCompanionConfirmationRequired } from '../../db';
import { getCustomReward, updateCustomReward } from '../../twitch/twitchRewardsApi';
import type { CustomRewardInput, TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { parseRewardIdParam } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { effectiveCooldownSeconds, NOT_A_STREAMER_REDIRECT } from './channelPointsAdminShared';
import { parseRewardEdit } from './channelPointsAdminEdit';

const log = createLogger('ChannelPointsAdminEditMutations');
export const router = Router();

/** Serialises edits of one reward, so an edit can't write a Twitch snapshot read before a newer edit finished (see the route). */
const rewardEditQueue = createMutationQueue();

/** Longest the best-effort pricing cooldown write may hold a reward's queue slot (the queue has no timeout of its own). */
const COOLDOWN_SYNC_TIMEOUT_MS = 5000;

/**
 * Works out what an edit changes: reads the reward's current state from Twitch, merges the form over
 * it (see `parseRewardEdit`) and always sends the request-queue flag off for a reward that requires
 * companion confirmation. A failed read throws, so an edit never falls back to a full update.
 * @param streamerId - Database ID of the streamer who owns the reward.
 * @param reward - The reward to edit: its broadcaster's Twitch user ID, its Twitch UUID and the broadcaster's user token.
 * @param body - Parsed edit form body.
 * @returns The fields to send to Twitch (empty when nothing changed and no companion confirmation applies) with the reward's current state, or the redirect error code when
 *   the reward no longer exists (`reward_not_found`) or a supplied field is invalid (`invalid_reward_fields`).
 */
async function prepareRewardEdit(
  streamerId: number, reward: { broadcasterId: string; twitchRewardId: string; token: string }, body: Record<string, string | string[] | undefined>,
): Promise<{ changes: Partial<CustomRewardInput>; current: TwitchCustomReward } | { error: string }> {
  const current = await getCustomReward(reward.broadcasterId, reward.twitchRewardId, reward.token);
  if (!current) return { error: 'reward_not_found' };
  const changes = parseRewardEdit(body, current);
  if (!changes) return { error: 'invalid_reward_fields' };
  // Twitch can only refund a redemption still in the request queue, so a reward that requires
  // companion confirmation must never skip it. Always sent, even when the snapshot above shows the
  // queue on: the confirmation setting may have been switched on after a write that skipped it.
  if (await isCompanionConfirmationRequired(streamerId, reward.twitchRewardId)) changes.should_redemptions_skip_request_queue = false;
  return { changes, current };
}

/**
 * Reads, updates and mirrors one reward edit: sends only the changed fields to Twitch (none when nothing changed) and then
 * syncs the pricing cooldown best-effort, also when nothing changed, so an identical retry repairs a sync that failed after
 * Twitch accepted the first edit.
 * @param streamer - The streamer's database ID and Twitch user ID.
 * @param twitchRewardId - Twitch UUID of the reward being edited.
 * @param token - The broadcaster's valid user token.
 * @param body - Parsed edit form body.
 * @returns The redirect error code when the edit was refused (see `prepareRewardEdit`), or null once it was applied.
 */
async function applyRewardEdit(
  streamer: { id: number; twitchUserId: string }, twitchRewardId: string, token: string, body: Record<string, string | string[] | undefined>,
): Promise<string | null> {
  const prepared = await prepareRewardEdit(streamer.id, { broadcasterId: streamer.twitchUserId, twitchRewardId, token }, body);
  if ('error' in prepared) return prepared.error;
  const { changes, current } = prepared;
  const updated = Object.keys(changes).length === 0 ? current : await updateCustomReward(streamer.twitchUserId, twitchRewardId, token, changes);
  // Best-effort: keep any existing pricing config's cooldown_seconds mirroring the reward's Twitch
  // cooldown (no-ops if no pricing config exists for this reward).
  try {
    await withTimeout(
      updatePricingCooldownForReward(streamer.id, twitchRewardId, effectiveCooldownSeconds(updated)), COOLDOWN_SYNC_TIMEOUT_MS, 'pricing cooldown sync',
    );
  } catch (err) {
    log.warn('Failed to sync pricing cooldown after reward edit:', err);
  }
  return null;
}

/**
 * POST /channel-points/rewards/:twitchRewardId — updates an existing custom reward on Twitch as a
 * partial update (see `parseRewardEdit`): the reward's current state is read from Twitch, blank
 * fields keep their current value, and only the fields that changed are sent. Only succeeds for
 * rewards created by this app: Twitch hides any other from the read (`reward_not_found`). A reward that requires companion
 * confirmation always keeps its redemptions in the request queue.
 * @param req - Express request; reads the `twitchRewardId` route param and the reward edit form
 *   fields (see `parseRewardEdit`) from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=reward_updated` on success
 *   (including when nothing changed, which sends no Twitch update but still syncs the pricing cooldown), or to `/channel-points?error=<code>`
 *   if the requester isn't a streamer (`not_a_streamer`), the reward ID isn't a valid UUID
 *   (`invalid_reward_id`), a supplied field is invalid (`invalid_reward_fields`), Twitch has no such
 *   reward, or none this app created (`reward_not_found`), or reading or updating it fails (`update_failed`, including a 403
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

    // One edit of a reward at a time: an edit that read the reward before a newer one finished must not
    // mirror its stale cooldown into pricing afterwards.
    const failure = await rewardEditQueue.run(`${streamer.id}:${twitchRewardId}`, () => applyRewardEdit(
      { id: streamer.id, twitchUserId: streamer.twitch_user_id as string }, twitchRewardId, token, req.body as Record<string, string | string[] | undefined>,
    ));
    if (failure) return redirectWithError(res, '/channel-points', failure);

    res.redirect('/channel-points?success=reward_updated');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Reward update error:', err, basePath: '/channel-points', errorCode: 'update_failed' });
  }
});
