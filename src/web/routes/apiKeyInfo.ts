// GET /api/key: what the calling API key is and can do, so an app can hide the actions it can't run.
import { Router } from 'express';
import { getApiKeyDetails, getApiKeyServers, touchApiKeys } from '../../db';
import { createLogger } from '../../shared/logger';
import { authenticateApiKey } from '../apiKeyAuth';
import { keyInfoAuthFailureLimiter, keyInfoLimiter } from '../rateLimits';

const log = createLogger('ApiKeys');
const router = Router();

/**
 * GET /api/key — any valid key, whatever its permissions. Always `Cache-Control: no-store`, set
 * before authentication so a 401 carries it too.
 * @param req - Express request; authenticated by `authenticateApiKey`.
 * @param res - `{ ok: true, name, permissions, expiresAt, owner: { displayName }, servers: [{ guildId,
 *   name, status, regenerateRequired }] }`, 401 for an unknown or revoked key, or 500 on a DB error.
 *   `expiresAt` is when the key expires if it isn't used again after this request (ISO 8601); if this
 *   request's use couldn't be written, it is the earlier date still enforced.
 */
router.get(
  '/key',
  (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  keyInfoAuthFailureLimiter,
  keyInfoLimiter,
  authenticateApiKey,
  async (req, res) => {
    const { id, hash, permissions } = req.apiKey!;
    try {
      // In this order: the key still having the caller's secret afterwards means the servers,
      // whose approval is judged against that secret's age, described it too.
      const servers = await getApiKeyServers(id);
      // Waited for, unlike authentication's own write, so the date read next is the one enforced. If
      // it fails, the stored date is still that one.
      await touchApiKeys([id]).catch((err: unknown) => log.warn('Failed to record API key use:', err));
      const details = await getApiKeyDetails(id, hash);
      // Revoked, or its secret replaced, since authentication.
      if (!details) {
        res.status(401).json({ ok: false, error: 'Unauthorized' });
        return;
      }
      res.json({
        ok: true,
        name: details.name,
        permissions,
        expiresAt: details.expiresAt.toISOString(),
        owner: { displayName: details.ownerName },
        servers,
      });
    } catch (err) {
      log.error('Failed to read API key details:', err);
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  },
);

export default router;
