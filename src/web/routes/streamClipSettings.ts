import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { upsertClipConfig, getClipConfigForGuild, CLIP_ROLES } from '../../db';
import type { ClipRole } from '../../db';
import { csrfProtection } from '../csrf';
import { requireManager } from '../middleware';
import { getCurrentGuildId } from '../session';
import { parseCheckboxField } from './validation';
import { redirectStreamsInvalid, redirectStreamsFailure } from './streamsErrors';
import { checkGuildTextChannel } from './guildTextChannel';

const log = createLogger('Web');
const router = Router();

/**
 * Narrows a form value to a `!clip` role.
 * @param value - Raw `min_role` form value.
 * @returns The role when it is one of {@link CLIP_ROLES}, otherwise null.
 */
function parseClipRole(value: unknown): ClipRole | null {
  return CLIP_ROLES.find((role) => role === value) ?? null;
}

/**
 * POST /streams/clip-settings — saves the session's current guild's `!clip` settings: whether the
 * command is on, the lowest chat role that may use it and the Discord channel each created clip is
 * posted to (blank for none). The guild always comes from the session, never from the form. A
 * channel equal to the saved one is not checked against Discord again.
 * @param req - Express request; reads `enabled` (checkbox), `min_role` and `discord_channel`
 *   from `req.body`.
 * @param res - Express response; redirects to `/admin/streams?success=clip_settings_saved` on
 *   success, or to `/admin/streams?error=<code>` for an unknown role (`invalid_clip_role`), a
 *   channel that isn't a text channel in the current guild (`invalid_channel`), the Discord bot
 *   not being connected (`discord_unavailable`), or a DB/Discord failure (`update_clip_settings_failed`).
 */
router.post('/streams/clip-settings', requireManager, csrfProtection, async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const minRole = parseClipRole(body.min_role);
  if (!minRole) return redirectStreamsInvalid(res, 'invalid_clip_role');
  const channelInput = typeof body.discord_channel === 'string' ? body.discord_channel.trim() : '';

  try {
    const guildId = getCurrentGuildId(req);
    // The form is pre-filled with the saved channel: only a new one is checked against Discord, so a
    // manager can still switch !clip off or change the role while the bot is disconnected.
    if (channelInput && channelInput !== (await getClipConfigForGuild(guildId)).discord_channel_id) {
      const channelError = await checkGuildTextChannel(guildId, channelInput);
      if (channelError) return redirectStreamsInvalid(res, channelError);
    }
    await upsertClipConfig(guildId, {
      enabled: parseCheckboxField(body.enabled as string | string[] | undefined),
      min_role: minRole,
      discord_channel_id: channelInput || null,
    });
  } catch (err) {
    return redirectStreamsFailure(res, log, 'Update clip settings error:', err, 'update_clip_settings_failed');
  }
  res.redirect('/admin/streams?success=clip_settings_saved');
});

export default router;
