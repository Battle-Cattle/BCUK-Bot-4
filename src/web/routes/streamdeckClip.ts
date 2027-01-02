// API for an app to make a Twitch clip of the key owner's own stream, as if they had typed `!clip`
// in their chat.
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { requireStreamdeckPermission } from '../apiKeyAuth';
import { executeClipForApi, type ApiClipResult } from '../../commands/clipApi';
import { resolveStreamerOrRespond } from './streamdeckStreamerResolution';

const log = createLogger('Streamdeck');
const router = Router();

/** HTTP status and error code for each {@link executeClipForApi} failure. */
const CLIP_ERRORS: Record<Exclude<ApiClipResult, 'ok'>, { status: number; error: string }> = {
  offline: { status: 409, error: 'stream_offline' },
  busy: { status: 429, error: 'clip_cooldown' },
  rate_limited: { status: 429, error: 'rate_limited' },
  not_authorised: { status: 409, error: 'clip_not_authorised' },
  failed: { status: 502, error: 'clip_failed' },
};

/**
 * POST /api/streamdeck/clip — makes a clip of the key owner's live stream. The bot announces it in
 * their chat and posts the link there once Twitch has finished it.
 * @param req - Express request; no body.
 * @param res - `{ ok: true }` once Twitch accepts the clip, 403 when the key isn't approved or its
 *   owner isn't a streamer, 409 `stream_offline` / `clip_not_authorised`, 429 `clip_cooldown` (one
 *   is already running or cooling down) / `rate_limited`, 502 `clip_failed`, or 500 on an error.
 */
router.post('/clip', ...requireStreamdeckPermission('clips.create'), async (req, res) => {
  try {
    const streamer = await resolveStreamerOrRespond(req, res);
    if (!streamer) return;
    const result = await executeClipForApi(streamer, req.apiKey!.id);
    if (result === 'ok') {
      res.json({ ok: true });
      return;
    }
    const { status, error } = CLIP_ERRORS[result];
    res.status(status).json({ ok: false, error });
  } catch (err) {
    log.error('Failed to make a clip from the API:', err);
    res.status(500).json({ ok: false, error: 'Failed to make clip' });
  }
});

export default router;
