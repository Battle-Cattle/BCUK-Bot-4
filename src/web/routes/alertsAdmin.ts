import { createLogger } from '../../shared/logger';
import { Router, type Response } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getSessionUser } from '../session';
import { getStreamerByDiscordId, getAlertConfigsForStreamer, ALERT_EVENT_TYPES, ALERT_TEXT_ANIMATIONS } from '../../db';
import { ALERT_TYPES } from '../../shared/alertTypes';
import { PUBLIC_URL, ALERT_STATUS_MAX_SSE_PER_STREAMER } from '../../shared/config';
import { filterQueryParam } from './validation';
import { renderView } from './viewHelpers';
import { renderOrError } from './errorHandling';
import { router as mutationsRouter } from './alertsAdminMutations';
import { router as assetMutationsRouter, MAX_IMAGE_MB, MAX_SOUND_MB } from './alertsAssetMutations';
import { connections as alertsSourceConnections } from './alertsOverlaySource';
import { createOverlayStatusEventsHandler } from './sseEventsHandlers';
import { CHUNKED_UPLOAD_ERROR_CODES } from './chunkedUploadRoutes';

const log = createLogger('AlertsAdmin');
const router = Router();

// How often the settings-page SSE stream re-checks whether the overlay browser source is open.

// In-memory map of active `/settings/events` SSE connections, keyed by streamer ID.
export const statusConnections = new Map<number, Set<Response>>();

const KNOWN_ERRORS = new Set([
  'not_a_streamer', 'invalid_event_type', 'invalid_file', 'invalid_message',
  'upload_failed', 'delete_failed', 'save_failed', 'invalid_path', 'file_too_large',
  ...CHUNKED_UPLOAD_ERROR_CODES,
]);
const KNOWN_SUCCESSES = new Set([
  'image_uploaded', 'sound_uploaded', 'image_deleted', 'sound_deleted', 'config_saved', 'test_sent',
]);

/**
 * GET /alerts/settings — renders the alerts overlay settings page with the user's alert
 * configuration for every event type (follow/sub/resub/giftsub/raid), if they are a
 * monitored streamer.
 * @param req - Express request; reads `req.session.user`, `error`, and `success` query params.
 * @param res - Express response; renders the `alertsAdmin` view, or a 500 error page if
 *   loading settings fails.
 */
router.get('/settings', requireAuth, csrfProtection, async (req, res) => {
  await renderOrError({ res, log, logLabel: 'Alerts settings page error:', sessionUser: req.session.user, errorMessage: 'Failed to load alerts settings.' }, async () => {
    const streamer = await getStreamerByDiscordId(getSessionUser(req).discordId);
    const configs = streamer ? await getAlertConfigsForStreamer(streamer.id) : [];
    const configByType = Object.fromEntries(configs.map((c) => [c.event_type, c]));

    renderView(res, 'alertsAdmin', {
      user: req.session.user,
      csrfToken: req.csrfToken(),
      streamer,
      eventTypes: ALERT_EVENT_TYPES,
      alertTypes: ALERT_TYPES,
      textAnimations: ALERT_TEXT_ANIMATIONS,
      configByType,
      baseUrl: PUBLIC_URL,
      maxImageMb: MAX_IMAGE_MB,
      maxSoundMb: MAX_SOUND_MB,
      error:   filterQueryParam(req.query.error,   KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
    });
  });
});

/**
 * GET /alerts/settings/events — SSE endpoint streaming `{ connected: boolean }` snapshots of
 * whether the logged-in user's own alerts browser source currently has an open connection, so the
 * settings page can show a live status dot instead of the user only finding out something's wrong
 * when an alert never fires. Connection lifecycle and status-push logic (streamer resolution,
 * SSE handshake, broadcast-on-change, and subscription cleanup) is shared with the
 * reward-video overlay via `createOverlayStatusEventsHandler`.
 * @param req - Express request; reads `req.session.user`.
 * @param res - Express response; upgrades to a `text/event-stream` connection kept alive with
 *   periodic pings and torn down (including its overlay-connection subscription) on client disconnect;
 *   replies 403 if the user isn't a monitored streamer with a linked Twitch channel, 500 (logged)
 *   if the streamer lookup fails, or 429 if the connection limit is exceeded.
 */
router.get('/settings/events', requireAuth, createOverlayStatusEventsHandler({
  statusConnections,
  overlayConnections: alertsSourceConnections,
  maxPerChannel: ALERT_STATUS_MAX_SSE_PER_STREAMER,
  log,
}));

router.use(mutationsRouter);
router.use(assetMutationsRouter);

export default router;
