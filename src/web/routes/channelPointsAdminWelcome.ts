// Streamer moderation of viewers' welcome messages (#1513): edit and remove on the Channel Points page.
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { updateViewerWelcomeMessage, deleteViewerWelcome } from '../../db';
import { checkWelcomeMessage } from '../../twitch/welcome/welcomeMessageValidation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';
import { NOT_A_STREAMER_REDIRECT } from './channelPointsAdminShared';

const log = createLogger('ChannelPointsAdminWelcome');
export const router = Router();

// Twitch user IDs are digits; the column holds up to 50 characters.
const TWITCH_USER_ID = /^\d{1,50}$/;

/**
 * Resolves the requester's streamer record and the `:twitchUserId` route param, redirecting when either is unusable.
 * @param req - Request carrying the session user and the `:twitchUserId` route param.
 * @param res - Response used for the redirect.
 * @returns The streamer's ID and the viewer's Twitch ID, or null once a redirect has been sent.
 */
async function resolveWelcomeTarget(req: Request, res: Response): Promise<{ streamerId: number; twitchUserId: string } | null> {
  const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
  if (!streamer) return null;
  const twitchUserId = String(req.params.twitchUserId);
  if (!TWITCH_USER_ID.test(twitchUserId)) {
    redirectWithError(res, '/channel-points', 'welcome_not_found');
    return null;
  }
  return { streamerId: streamer.id, twitchUserId };
}

/**
 * POST /channel-points/welcome/:twitchUserId — replaces a viewer's welcome message on the requester's own channel.
 * @param req - Express request; reads the `twitchUserId` route param and the `message` form field.
 * @param res - Express response; redirects to `/channel-points?success=welcome_saved`, or to `?error=<code>` when the
 *   requester isn't a streamer (`not_a_streamer`), the message breaks a rule (`welcome_invalid`), the streamer has no
 *   message stored for that viewer (`welcome_not_found`) or saving fails (`welcome_save_failed`).
 */
router.post('/welcome/:twitchUserId', requireAuth, csrfProtection, async (req, res) => {
  try {
    const target = await resolveWelcomeTarget(req, res);
    if (!target) return;

    const input = (req.body as Record<string, string | string[] | undefined>).message;
    const check = checkWelcomeMessage(typeof input === 'string' ? input : '');
    if (!check.ok) return redirectWithError(res, '/channel-points', 'welcome_invalid');

    if (!(await updateViewerWelcomeMessage(target.streamerId, target.twitchUserId, check.message))) {
      return redirectWithError(res, '/channel-points', 'welcome_not_found');
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} edited for streamer ${target.streamerId}`);
    res.redirect('/channel-points?success=welcome_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome message edit error:', err, basePath: '/channel-points', errorCode: 'welcome_save_failed' });
  }
});

/**
 * POST /channel-points/welcome/:twitchUserId/delete — removes a viewer's welcome message from the requester's own
 * channel. The redemption that set it isn't refunded: Twitch only refunds redemptions that are still unfulfilled.
 * @param req - Express request; reads the `twitchUserId` route param.
 * @param res - Express response; redirects to `/channel-points?success=welcome_removed`, or to `?error=<code>` when the
 *   requester isn't a streamer (`not_a_streamer`), the streamer has no message stored for that viewer
 *   (`welcome_not_found`) or removing fails (`welcome_save_failed`).
 */
router.post('/welcome/:twitchUserId/delete', requireAuth, csrfProtection, async (req, res) => {
  try {
    const target = await resolveWelcomeTarget(req, res);
    if (!target) return;

    if (!(await deleteViewerWelcome(target.streamerId, target.twitchUserId))) {
      return redirectWithError(res, '/channel-points', 'welcome_not_found');
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} removed for streamer ${target.streamerId}`);
    res.redirect('/channel-points?success=welcome_removed');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome message removal error:', err, basePath: '/channel-points', errorCode: 'welcome_save_failed' });
  }
});
