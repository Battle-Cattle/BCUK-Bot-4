// Companion-app API for the streamer's advanced commands: the list (so the app's mappings window
// can offer command names), the progress pings it sends while a command's actions are still
// running, and the acknowledgement it sends after — a failure (or no acknowledgement in time)
// refunds the viewer.
import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { requireApiPermission } from '../apiKeyAuth';
import { getAdvancedCommandUsageStreamerId, getStreamerByDiscordId, listAdvancedCommands } from '../../db';
import { acknowledgeAdvancedCommandUse, extendAdvancedCommandAck } from '../../commands/advancedCommands/advancedCommandRefunds';
import { handleCompanionAck, handleCompanionProgress } from './companionAck';

const log = createLogger('CompanionCommands');
const router = Router();

/**
 * GET /api/companion/commands — bearer-token authenticated via `requireApiPermission`. Lists the
 * authenticated streamer's advanced commands (empty when they aren't a streamer), so the
 * companion app knows which `advanced_command` events to expect.
 * @param req - Express request; `req.apiKey` is set by `requireApiPermission`.
 * @param res - `{ ok, commands: [{ id, name, trigger, pointCost, isEnabled, companionEnabled,
 *   parameters }] }`, or 500 on a DB error.
 */
router.get('/commands', ...requireApiPermission('companion.events'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const streamer = await getStreamerByDiscordId(req.apiKey!.discordId);
    const commands = streamer ? await listAdvancedCommands(streamer.id) : [];
    res.json({
      ok: true,
      commands: commands.map((c) => ({
        id: c.id,
        name: c.name,
        trigger: c.triggerString,
        pointCost: c.pointCost,
        isEnabled: c.isEnabled,
        companionEnabled: c.companionEnabled,
        parameters: Object.fromEntries(c.params.map((p) => [p.key, p.value])),
      })),
    });
  } catch (err) {
    log.error('Failed to list advanced commands:', err);
    res.status(500).json({ ok: false, error: 'Failed to fetch commands' });
  }
});

/**
 * POST /api/companion/commands/ack — the companion app reports whether it ran an
 * `advanced_command` event's actions. Success marks the use succeeded; failure refunds the
 * viewer. The event must belong to the authenticated streamer.
 * @param req - Express request; JSON body `{ eventId, ok, error? }`.
 * @param res - `{ ok: true, resolved }` (`resolved` false when this call didn't resolve the use: it
 *   was already resolved, e.g. after the acknowledgement timeout, or it's a failure and another
 *   companion may still run it), 400 for a malformed body, 404 for an unknown or
 *   another streamer's event, or 500 on an error.
 */
router.post('/commands/ack', ...requireApiPermission('companion.events'), (req, res) => handleCompanionAck(req, res, {
  getOwnerStreamerId: getAdvancedCommandUsageStreamerId,
  acknowledge: acknowledgeAdvancedCommandUse,
  log,
  failureLabel: 'Failed to acknowledge advanced command:',
}));

/**
 * POST /api/companion/commands/progress — the companion app reports it's still running an
 * `advanced_command` event's actions (sent periodically before the acknowledgement), restarting
 * the acknowledgement timeout so long actions aren't refunded mid-run. The event must belong to
 * the authenticated streamer.
 * @param req - Express request; JSON body `{ eventId }`.
 * @param res - `{ ok: true, extended }` (`extended` false once the use is resolved or has been held
 *   as long as allowed), 400 for a malformed body, 404 for an unknown or another streamer's event,
 *   or 500 on an error.
 */
router.post('/commands/progress', ...requireApiPermission('companion.events'), (req, res) => handleCompanionProgress(req, res, {
  getOwnerStreamerId: getAdvancedCommandUsageStreamerId,
  extend: extendAdvancedCommandAck,
  log,
  failureLabel: 'Failed to record advanced command progress:',
}));

export default router;
