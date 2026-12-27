// Server access for API keys: a person's request to use their keys in a server, and the Admins'
// approval of it. One approval covers all of that person's keys.
import { Router } from 'express';
import { createLogger } from '../../shared/logger';
import {
  approveApiKey, denyApiKey, getAllApiKeys, getGuildStatusForKey, getPendingRequests, GrantChangedError,
  requestServerAccess, revokeApiKey, revokeApiKeyAsAdmin,
} from '../../db';
import { runStreamdeckKeyGrant, runStreamdeckKeyRevoke, streamdeckKeyRevokeCount } from '../../shared/streamdeckKeyQueue';
import { runUserMutation } from '../../shared/userMutationQueue';
import { TimeoutError } from '../../shared/withTimeout';
import { csrfProtection } from '../csrf';
import { requireFormGuild, GUILD_CHANGED_ERROR } from '../formGuild';
import { readCurrentAccessLevel } from '../guildAccess';
import { requireAdmin } from '../middleware';
import { getCurrentGuildId, getSessionUser } from '../session';
import { logAndRedirectError } from './errorHandling';
import { filterQueryParam, normalizeDiscordId } from './validation';
import { renderError, renderView } from './viewHelpers';

const log = createLogger('Web');
const router = Router();

/** This server's earlier request was denied by an Admin, so the user can't re-request it. */
class RequestDeniedError extends Error {}

/**
 * The banner code for a failed change. A timeout isn't a failure: the change may still happen.
 * @param err - What the change rejected with.
 * @param failureCode - Code for a change that definitely didn't happen.
 * @returns `outcome_unknown` for a timeout, otherwise `failureCode`.
 */
function changeErrorCode(err: unknown, failureCode: string): string {
  return err instanceof TimeoutError ? 'outcome_unknown' : failureCode;
}

// ─── The user's own access (any signed-in user) ──────────────────────────────

const requireApiKeysPageGuild = requireFormGuild('/api-keys');

/**
 * Records a request to use keys in a server. Call only inside the user's mutation queue.
 * @param discordId - Requesting user's Discord snowflake.
 * @param guildId - The server.
 * @param since - `streamdeckKeyRevokeCount` from when the request was made: a revoke since then wins.
 */
async function applyAccessRequest(discordId: string, guildId: string, since: number): Promise<void> {
  // Read here, not from the session: a demotion or removal may have committed while this waited.
  const accessLevel = await readCurrentAccessLevel(discordId, guildId);
  if (accessLevel === null) throw new Error('API access request rejected: no longer a member of this server');
  const status = await runStreamdeckKeyGrant(discordId, guildId, since, () => requestServerAccess(discordId, accessLevel, guildId));
  if (status === 'denied') throw new RequestDeniedError('API access request rejected: previous request was denied');
}

router.post('/api-keys/access/request', csrfProtection, requireApiKeysPageGuild, async (req, res) => {
  const { discordId } = getSessionUser(req);
  const guildId = getCurrentGuildId(req);
  try {
    const since = streamdeckKeyRevokeCount(discordId, guildId);
    await runUserMutation(discordId, () => applyAccessRequest(discordId, guildId, since));
    res.redirect('/api-keys');
  } catch (err) {
    const errorCode = err instanceof RequestDeniedError ? 'request_denied' : changeErrorCode(err, 'request_failed');
    logAndRedirectError({ res, log, logLabel: 'API access request error:', err, basePath: '/api-keys', errorCode });
  }
});

router.post('/api-keys/access/revoke', csrfProtection, requireApiKeysPageGuild, async (req, res) => {
  try {
    const { discordId } = getSessionUser(req);
    const guildId = getCurrentGuildId(req);
    // Written at once, ahead of any queued request (see `runStreamdeckKeyRevoke`).
    await runStreamdeckKeyRevoke(discordId, guildId, () => revokeApiKey(discordId, guildId));
    res.redirect('/api-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'API access revoke error:', err, basePath: '/api-keys', errorCode: changeErrorCode(err, 'revoke_failed') });
  }
});

// ─── Admin routes ────────────────────────────────────────────────────────────

const ADMIN_KNOWN_ERRORS = new Set([
  'approve_failed', 'deny_failed', 'revoke_failed', 'grant_changed', 'outcome_unknown', 'invalid_discord_id', GUILD_CHANGED_ERROR,
]);

// The approve/deny/revoke forms carry the guild they were rendered for; see formGuild.ts.
const requireAccessPageGuild = requireFormGuild('/admin/streamdeck-keys');

router.get('/admin/streamdeck-keys', requireAdmin, csrfProtection, async (req, res) => {
  try {
    const guildId = getCurrentGuildId(req);
    const [pending, all] = await Promise.all([getPendingRequests(guildId), getAllApiKeys(guildId)]);
    renderView(res, 'streamdeck-keys-admin', {
      user: req.session.user,
      csrfToken: req.csrfToken(),
      pending,
      all,
      error: filterQueryParam(req.query.error, ADMIN_KNOWN_ERRORS),
    });
  } catch (err) {
    log.error('API access admin page error:', err);
    renderError(res, 500, 'Failed to load API access management.', req.session.user);
  }
});

router.post('/admin/streamdeck-keys/approve', requireAdmin, csrfProtection, requireAccessPageGuild, async (req, res) => {
  const validId = normalizeDiscordId((req.body as { discord_id?: string }).discord_id);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    await approveApiKey(validId, getSessionUser(req).discordId, getCurrentGuildId(req));
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'API access approve error:', err, basePath: '/admin/streamdeck-keys', errorCode: 'approve_failed' });
  }
});

router.post('/admin/streamdeck-keys/deny', requireAdmin, csrfProtection, requireAccessPageGuild, async (req, res) => {
  const validId = normalizeDiscordId((req.body as { discord_id?: string }).discord_id);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    await denyApiKey(validId, getCurrentGuildId(req));
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'API access deny error:', err, basePath: '/admin/streamdeck-keys', errorCode: 'deny_failed' });
  }
});

router.post('/admin/streamdeck-keys/revoke', requireAdmin, csrfProtection, requireAccessPageGuild, async (req, res) => {
  const { discord_id: rawId, requested_at: requestedAt } = req.body as { discord_id?: string; requested_at?: unknown };
  const validId = normalizeDiscordId(rawId);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    const guildId = getCurrentGuildId(req);
    const actor = getSessionUser(req);
    // Nothing to revoke without a row here, and going on would let this server's Admin mark a
    // revoke against a user they have no say over.
    if (!(await getGuildStatusForKey(validId, guildId))) return res.redirect('/admin/streamdeck-keys');
    const revoke = () => revokeApiKeyAsAdmin(actor.discordId, validId, guildId, typeof requestedAt === 'string' ? requestedAt : '');
    // requireAdmin is not enough: the admin may have been demoted since.
    if (!(await runStreamdeckKeyRevoke(validId, guildId, revoke))) {
      throw new Error('API access revoke rejected: no longer an Admin of this server');
    }
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    const errorCode = err instanceof GrantChangedError ? 'grant_changed' : changeErrorCode(err, 'revoke_failed');
    logAndRedirectError({ res, log, logLabel: 'API access admin revoke error:', err, basePath: '/admin/streamdeck-keys', errorCode });
  }
});

export default router;
