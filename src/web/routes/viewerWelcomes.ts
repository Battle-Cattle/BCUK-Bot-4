// Streamer moderation of viewers' welcome messages (#1513): the /welcome-messages page.
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getStreamerByDiscordId, listViewerWelcomes, updateViewerWelcomeMessage, deleteViewerWelcome } from '../../db';
import { getSessionUser } from '../session';
import { checkWelcomeMessage } from '../../twitch/welcome/welcomeMessageValidation';
import { filterQueryParam } from './validation';
import { requireStreamer, renderError, renderView } from './viewHelpers';
import { logAndRedirectError, redirectWithError } from './errorHandling';

const log = createLogger('ViewerWelcomes');
const router = Router();

const PAGE = '/welcome-messages';
const NOT_A_STREAMER_REDIRECT = `${PAGE}?error=not_a_streamer`;
const KNOWN_ERRORS = new Set(['not_a_streamer', 'welcome_invalid', 'welcome_not_found', 'welcome_save_failed']);
const KNOWN_SUCCESSES = new Set(['welcome_saved', 'welcome_removed']);

// Twitch user IDs are digits; the column holds up to 50 characters.
const TWITCH_USER_ID = /^\d{1,50}$/;

/**
 * Resolves the requester's streamer record, the `:twitchUserId` route param and the `shown` form field (the message
 * the page displayed), redirecting when any is unusable.
 * @param req - Request carrying the session user, the route param and the form body.
 * @param res - Response used for the redirect.
 * @returns The streamer's ID, the viewer's Twitch ID and the shown message, or null once a redirect has been sent.
 */
async function resolveWelcomeTarget(req: Request, res: Response): Promise<{ streamerId: number; twitchUserId: string; shown: string } | null> {
  const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
  if (!streamer) return null;
  const twitchUserId = String(req.params.twitchUserId);
  const { shown } = req.body as Record<string, unknown>;
  if (!TWITCH_USER_ID.test(twitchUserId) || typeof shown !== 'string') {
    redirectWithError(res, PAGE, 'welcome_not_found');
    return null;
  }
  return { streamerId: streamer.id, twitchUserId, shown };
}

/**
 * GET /welcome-messages — the requester's own viewers' welcome messages, to edit or remove. Anyone who isn't a
 * streamer gets the page with a notice and no list.
 * @param req - Express request; reads `req.session.user` and the `error` and `success` query params.
 * @param res - Express response; renders the `viewerWelcomes` view, or a 500 error page on failure.
 */
router.get('/', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await getStreamerByDiscordId(getSessionUser(req).discordId);
    renderView(res, 'viewerWelcomes', {
      user: req.session.user,
      csrfToken: req.csrfToken(),
      streamer: streamer ?? null,
      welcomes: streamer ? await listViewerWelcomes(streamer.id) : [],
      error: filterQueryParam(req.query.error, KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
    });
  } catch (err) {
    log.error('Welcome messages page error:', err);
    renderError(res, 500, 'Failed to load welcome messages.', req.session.user, req.csrfToken());
  }
});

/**
 * POST /welcome-messages/:twitchUserId — replaces a viewer's welcome message on the requester's own channel.
 * @param req - Express request; reads the `twitchUserId` route param and the `message` and `shown` form fields.
 * @param res - Express response; redirects to `/welcome-messages?success=welcome_saved`, or to `?error=<code>` when the
 *   requester isn't a streamer (`not_a_streamer`), the message breaks a rule (`welcome_invalid`), the viewer's
 *   message is no longer the shown one (`welcome_not_found`) or saving fails (`welcome_save_failed`).
 */
router.post('/:twitchUserId', requireAuth, csrfProtection, async (req, res) => {
  try {
    const target = await resolveWelcomeTarget(req, res);
    if (!target) return;

    const input = (req.body as Record<string, string | string[] | undefined>).message;
    const check = checkWelcomeMessage(typeof input === 'string' ? input : '');
    if (!check.ok) return redirectWithError(res, PAGE, 'welcome_invalid');

    if (!(await updateViewerWelcomeMessage(target.streamerId, target.twitchUserId, check.message, target.shown))) {
      return redirectWithError(res, PAGE, 'welcome_not_found');
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} edited for streamer ${target.streamerId}`);
    res.redirect(`${PAGE}?success=welcome_saved`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome message edit error:', err, basePath: PAGE, errorCode: 'welcome_save_failed' });
  }
});

/**
 * POST /welcome-messages/:twitchUserId/delete — removes a viewer's welcome message from the requester's own
 * channel. The redemption that set it isn't refunded: Twitch only refunds redemptions that are still unfulfilled.
 * @param req - Express request; reads the `twitchUserId` route param and the `shown` form field.
 * @param res - Express response; redirects to `/welcome-messages?success=welcome_removed`, or to `?error=<code>` when the
 *   requester isn't a streamer (`not_a_streamer`), the viewer's message is no longer the shown one
 *   (`welcome_not_found`) or removing fails (`welcome_save_failed`).
 */
router.post('/:twitchUserId/delete', requireAuth, csrfProtection, async (req, res) => {
  try {
    const target = await resolveWelcomeTarget(req, res);
    if (!target) return;

    if (!(await deleteViewerWelcome(target.streamerId, target.twitchUserId, target.shown))) {
      return redirectWithError(res, PAGE, 'welcome_not_found');
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} removed for streamer ${target.streamerId}`);
    res.redirect(`${PAGE}?success=welcome_removed`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Welcome message removal error:', err, basePath: PAGE, errorCode: 'welcome_save_failed' });
  }
});

export default router;
