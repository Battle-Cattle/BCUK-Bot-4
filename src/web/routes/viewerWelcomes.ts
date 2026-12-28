// The /welcome-messages page (#1513): the streamer's welcome switch and moderation of viewers' messages.
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getStreamerByDiscordId, listViewerWelcomes, updateViewerWelcomeMessage, deleteViewerWelcome } from '../../db';
import { getSessionUser } from '../session';
import { checkWelcomeMessage } from '../../twitch/welcome/welcomeMessageValidation';
import { filterQueryParam, parseIntField } from './validation';
import { router as welcomeSettingsRouter, loadWelcomePanel } from './viewerWelcomesSettings';
import { requireStreamer, renderError, renderView } from './viewHelpers';

const log = createLogger('ViewerWelcomes');
const router = Router();

const PAGE = '/welcome-messages';
const NOT_A_STREAMER_REDIRECT = `${PAGE}?error=not_a_streamer`;
const KNOWN_ERRORS = new Set([
  'not_a_streamer', 'welcome_invalid', 'welcome_not_found', 'welcome_save_failed',
  'welcome_invalid_cost', 'welcome_reconnect', 'welcome_not_owner', 'welcome_unsupported',
  'welcome_create_refused', 'welcome_reward_pending', 'welcome_hide_failed', 'welcome_switch_failed',
]);
const KNOWN_SUCCESSES = new Set(['welcome_saved', 'welcome_removed', 'welcome_on', 'welcome_off', 'welcome_dismissed']);

/** Stored messages shown per page. */
const WELCOMES_PER_PAGE = 50;
/** Highest page asked of the database; keeps the row offset a small integer. */
const MAX_PAGE = 100_000;

// Twitch user IDs are digits; the column holds up to 50 characters.
const TWITCH_USER_ID = /^\d{1,50}$/;

/**
 * Reads a page number from a query or form field.
 * @param value - The raw field.
 * @returns The page, from 1; 1 when the field is missing or not a page number.
 */
function parsePage(value: unknown): number {
  return Math.min(parseIntField(value, 1) ?? 1, MAX_PAGE);
}

/**
 * Redirects back to the page of messages the form was posted from, with a result code.
 * @param res - Response to redirect.
 * @param page - The page of messages to return to.
 * @param result - The `error` or `success` query parameter to set.
 */
function redirectToPage(res: Response, page: number, result: Record<string, string>): void {
  res.redirect(`${PAGE}?${new URLSearchParams(page > 1 ? { page: String(page), ...result } : result).toString()}`);
}

/**
 * Resolves the requester's streamer record, the `:twitchUserId` route param and the `shown` form field (the message
 * the page displayed), redirecting when any is unusable.
 * @param req - Request carrying the session user, the route param and the form body.
 * @param res - Response used for the redirect.
 * @returns The streamer's ID, the viewer's Twitch ID, the shown message and the page posted from, or null once a redirect
 *   has been sent.
 */
async function resolveWelcomeTarget(req: Request, res: Response): Promise<{ streamerId: number; twitchUserId: string; shown: string; page: number } | null> {
  const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
  if (!streamer) return null;
  const twitchUserId = String(req.params.twitchUserId);
  const { shown, page: from } = req.body as Record<string, unknown>;
  const page = parsePage(from);
  if (!TWITCH_USER_ID.test(twitchUserId) || typeof shown !== 'string') {
    redirectToPage(res, page, { error: 'welcome_not_found' });
    return null;
  }
  return { streamerId: streamer.id, twitchUserId, shown, page };
}

/**
 * GET /welcome-messages — the requester's welcome switch and their own viewers' welcome messages, a page at a time, to
 * edit or remove. Anyone who isn't a streamer gets the page with a notice and neither.
 * @param req - Express request; reads `req.session.user` and the `page`, `error` and `success` query params.
 * @param res - Express response; renders the `viewerWelcomes` view, or a 500 error page on failure.
 */
router.get('/', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await getStreamerByDiscordId(getSessionUser(req).discordId);
    const page = parsePage(req.query.page);
    // One row more than a page shows, to tell whether there is another.
    const rows = streamer ? await listViewerWelcomes(streamer.id, WELCOMES_PER_PAGE + 1, (page - 1) * WELCOMES_PER_PAGE) : [];
    // A settings read that fails mustn't take the removal forms with it.
    const welcome = await loadWelcomePanel(streamer).catch((err: unknown) => {
      log.error('Welcome settings read error:', err);
      return undefined;
    });
    renderView(res, 'viewerWelcomes', {
      user: req.session.user,
      csrfToken: req.csrfToken(),
      streamer: streamer ?? null,
      welcome: welcome ?? null,
      welcomeFailed: welcome === undefined,
      welcomes: rows.slice(0, WELCOMES_PER_PAGE),
      page,
      hasNextPage: rows.length > WELCOMES_PER_PAGE,
      error: filterQueryParam(req.query.error, KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
    });
  } catch (err) {
    log.error('Welcome messages page error:', err);
    renderError(res, 500, 'Failed to load welcome messages.', req.session.user);
  }
});

// The switch's `/settings` and `/reward-dismissed` posts go ahead of `/:twitchUserId`, which would otherwise take them.
router.use(welcomeSettingsRouter);

/**
 * POST /welcome-messages/:twitchUserId — replaces a viewer's welcome message on the requester's own channel.
 * @param req - Express request; reads the `twitchUserId` route param and the `message`, `shown` and `page` form fields.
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
    if (!check.ok) return redirectToPage(res, target.page, { error: 'welcome_invalid' });

    if (!(await updateViewerWelcomeMessage(target.streamerId, target.twitchUserId, check.message, target.shown))) {
      return redirectToPage(res, target.page, { error: 'welcome_not_found' });
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} edited for streamer ${target.streamerId}`);
    redirectToPage(res, target.page, { success: 'welcome_saved' });
  } catch (err) {
    log.error('Welcome message edit error:', err);
    redirectToPage(res, parsePage((req.body as Record<string, unknown> | undefined)?.page), { error: 'welcome_save_failed' });
  }
});

/**
 * POST /welcome-messages/:twitchUserId/delete — removes a viewer's welcome message from the requester's own
 * channel. The redemption that set it isn't refunded: Twitch only refunds redemptions that are still unfulfilled.
 * @param req - Express request; reads the `twitchUserId` route param and the `shown` and `page` form fields.
 * @param res - Express response; redirects to `/welcome-messages?success=welcome_removed`, or to `?error=<code>` when the
 *   requester isn't a streamer (`not_a_streamer`), the viewer's message is no longer the shown one
 *   (`welcome_not_found`) or removing fails (`welcome_save_failed`).
 */
router.post('/:twitchUserId/delete', requireAuth, csrfProtection, async (req, res) => {
  try {
    const target = await resolveWelcomeTarget(req, res);
    if (!target) return;

    if (!(await deleteViewerWelcome(target.streamerId, target.twitchUserId, target.shown))) {
      return redirectToPage(res, target.page, { error: 'welcome_not_found' });
    }
    log.info(`Welcome message of viewer ${target.twitchUserId} removed for streamer ${target.streamerId}`);
    redirectToPage(res, target.page, { success: 'welcome_removed' });
  } catch (err) {
    log.error('Welcome message removal error:', err);
    redirectToPage(res, parsePage((req.body as Record<string, unknown> | undefined)?.page), { error: 'welcome_save_failed' });
  }
});

export default router;
