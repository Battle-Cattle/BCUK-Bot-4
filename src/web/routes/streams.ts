import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import {
  getStreamGroupsForGuild, getStreamersForGuild, getEventSubConnectionStatusForGuild, getGuildMemberUsers,
  getClipConfigForGuild, CLIP_ROLES,
} from '../../db';
import { csrfProtection } from '../csrf';
import { requireManager, requireManagerJson } from '../middleware';
import { getCurrentGuildId } from '../session';
import { getLiveStates } from '../../twitch/monitor/twitchMonitor';
import { AccessLevel } from '../../db';
import { filterQueryParam } from './validation';
import { renderView, renderError, getFriendlyErrorMessage } from './viewHelpers';
import { STREAMS_ERROR_CODES, STREAMS_ERROR_MESSAGES, type StreamsErrorCode } from './streamsErrors';
import groupsRouter from './streamGroups';
import streamersRouter from './streamStreamers';
import clipSettingsRouter from './streamClipSettings';

const log = createLogger('Web');
const router = Router();

const KNOWN_ERRORS: ReadonlySet<StreamsErrorCode> = new Set(STREAMS_ERROR_CODES);
const KNOWN_SUCCESSES = new Set<string>(['clip_settings_saved']);

/** Message for each `success` code the streams page can show. */
const SUCCESS_MESSAGES: Record<string, string> = {
  clip_settings_saved: '!clip settings saved.',
};

/**
 * Looks up a `streams` page error code in {@link STREAMS_ERROR_MESSAGES}, for use as an EJS template helper.
 * @param key - Error code from the `error` query param.
 * @returns The friendly message, or a generic "An error occurred (<key>)." for an unknown code.
 */
function getFriendlyError(key: string): string {
  return getFriendlyErrorMessage(STREAMS_ERROR_MESSAGES, key);
}

// ─── View ─────────────────────────────────────────────────────────────────────

/**
 * GET /streams — renders the streams page with the session's current guild's
 * stream groups, streamers, the guild's members eligible to be added as
 * streamers, and (admin only) whether each of the guild's streamers has connected
 * Twitch for EventSub.
 * @param req - Express request; reads `req.session.user` (including
 *   `currentGuildId`), `error`, and `success` query params.
 * @param res - Express response; renders the `streams` view, or a 500 error page
 *   if loading streams data fails.
 */
router.get('/streams', requireManager, csrfProtection, async (req, res) => {
  try {
    const isAdmin = (req.session.user?.accessLevel ?? 0) >= AccessLevel.ADMIN;
    const guildId = getCurrentGuildId(req);
    const [groups, streamers, eventSubConnected, guildUsers, clipConfig] = await Promise.all([
      getStreamGroupsForGuild(guildId),
      getStreamersForGuild(guildId),
      isAdmin ? getEventSubConnectionStatusForGuild(guildId) : Promise.resolve(new Map<number, boolean>()),
      getGuildMemberUsers(guildId),
      getClipConfigForGuild(guildId),
    ]);

    // EventSub connected flag keyed by streamer row id — admin only. Only booleans reach the
    // view: it shows a badge, so it never needs (and never gets) a streamer's OAuth tokens.
    const eventSubConnectedById: Record<number, boolean> = Object.fromEntries(eventSubConnected);

    // Users eligible to be added as streamers: members of this guild with a Twitch name,
    // not already a streamer
    const existingStreamerIds = new Set(streamers.map((s) => s.discord_id));
    const eligibleUsers = guildUsers.filter(
      (u) => u.twitch_name && !existingStreamerIds.has(u.discord_id),
    );

    renderView(res, 'streams', {
      user: req.session.user,
      groups,
      streamers,
      isAdmin,
      eventSubConnectedById,
      eligibleUsers,
      clipConfig,
      clipRoles: CLIP_ROLES,
      csrfToken: req.csrfToken(),
      error:   filterQueryParam(req.query.error,   KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
      successMessages: SUCCESS_MESSAGES,
      getFriendlyError,
    });
  } catch (err) {
    log.error('Streams page error:', err);
    renderError(res, 500, 'Failed to load streams page.', req.session.user);
  }
});

// ─── Live state snapshot ──────────────────────────────────────────────────────

/**
 * GET /streams/live — JSON snapshot of current live states for the session's
 * current guild, polled by the streams page frontend.
 * @param req - Express request; reads `req.session.user.currentGuildId`.
 * @param res - Express response; returns `{ streams }` from `getLiveStates(guildId)`.
 */
router.get('/streams/live', requireManagerJson, (req, res) => {
  res.json({ streams: getLiveStates(getCurrentGuildId(req)) });
});

router.use(groupsRouter);
router.use(streamersRouter);
router.use(clipSettingsRouter);

export default router;
