import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { setPauseRewardsOffline, setRewardOfflinePauseOptOut } from '../../db';
import { requestOfflinePauseCheck, unpauseOptedOutRewardNow, isStreamerReward } from '../../twitch/rewardOfflinePauseRequests';
import { parseRewardIdParam, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { NOT_A_STREAMER_REDIRECT } from './channelPointsAdminShared';

const log = createLogger('ChannelPointsAdminOfflinePause');
export const router = Router();

/**
 * POST /channel-points/settings/offline-pause — turns the streamer's offline reward pause on or off. The setting is saved
 * first. Turning it off then hands the unpause of what the bot paused to the pause controller without waiting for it (the
 * unpause can sit behind a slow Twitch call), so the page doesn't hang and a Twitch failure is logged and retried later.
 * @param req - Express request; reads the `enabled` checkbox from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=offline_pause_saved` on success, or to
 *   `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`) or saving fails (`offline_pause_failed`).
 */
router.post('/settings/offline-pause', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const enabled = parseCheckboxField((req.body as Record<string, string | string[] | undefined>).enabled);
    await setPauseRewardsOffline(streamer.id, enabled);
    if (!enabled) requestOfflinePauseCheck(streamer.twitch_name);

    res.redirect('/channel-points?success=offline_pause_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Offline pause setting save error:', err, basePath: '/channel-points', errorCode: 'offline_pause_failed' });
  }
});

/**
 * POST /channel-points/rewards/:twitchRewardId/offline-pause — includes a reward in the offline pause or opts it out. The
 * choice is saved first; opting out then hands the unpause of that reward (when the bot paused it) to the pause controller
 * without waiting for it. Opting out first checks with Twitch that the reward is one of theirs. A reward the streamer paused themselves is never unpaused: the controller checks the ledger.
 * @param req - Express request; reads the `twitchRewardId` route param and the `pause` checkbox (checked = pause this reward).
 * @param res - Express response; redirects to `/channel-points?success=offline_pause_saved` on success, or to
 *   `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`), the reward ID isn't a valid UUID
 *   (`invalid_reward_id`), it isn't one of
 *   their rewards (`reward_not_found`), or checking or saving fails (`offline_pause_failed`).
 */
router.post('/rewards/:twitchRewardId/offline-pause', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const parsedId = parseRewardIdParam(req.params.twitchRewardId);
    if (parsedId === null) return redirectWithError(res, '/channel-points', 'invalid_reward_id');
    // Twitch ids are lowercase; the ledger is compared in code with a case-sensitive Set, so the stored id must match.
    const twitchRewardId = parsedId.toLowerCase();

    const optedOut = !parseCheckboxField((req.body as Record<string, string | string[] | undefined>).pause);
    if (optedOut && !(await isStreamerReward(streamer, twitchRewardId))) {
      return redirectWithError(res, '/channel-points', 'reward_not_found');
    }
    await setRewardOfflinePauseOptOut(streamer.id, twitchRewardId, optedOut);
    if (optedOut) unpauseOptedOutRewardNow(streamer.id, twitchRewardId);

    res.redirect('/channel-points?success=offline_pause_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Offline pause opt-out save error:', err, basePath: '/channel-points', errorCode: 'offline_pause_failed' });
  }
});
