import { createLogger } from '../../shared/logger';
import { Router, type Request, type Response } from 'express';
import {
  hasApiKey,
  createApiKeyAndRequestGuildAccess,
  requestGuildAccessForExistingKey,
  rotateApiKey,
  getApiKeyVersion,
  getGuildStatusForKey,
  revokeApiKey,
  revokeApiKeyAsAdmin,
  approveApiKey,
  denyApiKey,
  getAllApiKeys,
  getPendingRequests,
  type StreamdeckKeyGuildStatusRow,
} from '../../db';
import { csrfProtection } from '../csrf';
import { requireFormGuild, GUILD_CHANGED_ERROR } from '../formGuild';
import { requireAdmin } from '../middleware';
import { getSessionUser, getCurrentGuildId } from '../session';
import { normalizeDiscordId, filterQueryParam } from './validation';
import { renderError, renderView } from './viewHelpers';
import { logAndRedirectError } from './errorHandling';
import {
  runStreamdeckKeyChange,
  runStreamdeckKeyGrant,
  runStreamdeckKeyRevoke,
  streamdeckKeyRevokeCount,
} from '../../shared/streamdeckKeyQueue';
import { TimeoutError, withTimeout } from '../../shared/withTimeout';
import { readCurrentAccessLevel } from '../guildAccess';

const log = createLogger('Web');
const router = Router();

/** What the key status page shows: the guild's status row, a key to display once, and an error banner. */
interface KeyStatusView {
  /** The current (possibly just-created/rotated) guild-status row, or null. */
  keyRow: StreamdeckKeyGuildStatusRow | null;
  /** Freshly generated plaintext key to display once, or null if none. */
  newKey: string | null;
  /** Marker for the user's current key (see `keyVersionFromHash`), embedded in the rotate form. */
  keyVersion: string | null;
  /** Known `error` query-param code to show a banner for, or null. */
  error?: string | null;
}

/**
 * Renders the current user's Streamdeck key status page, shared by
 * GET /streamdeck-key and the success paths of the request/rotate POST
 * handlers below. Sent with `Cache-Control: no-store`, since it can carry a
 * plaintext key that must not be kept in the browser's (or any proxy's) cache.
 * @param req - Express request; reads `req.session.user` and `req.csrfToken()`.
 * @param res - Express response.
 * @param view - The status row, one-time key, key marker and error banner to render.
 */
function renderKeyStatus(req: Request, res: Response, view: KeyStatusView): void {
  res.set('Cache-Control', 'no-store');
  renderView(res, 'streamdeck-keys', {
    user: req.session.user,
    csrfToken: req.csrfToken(),
    keyRow: view.keyRow,
    newKey: view.newKey,
    keyVersion: view.keyVersion,
    error: view.error ?? null,
  });
}

/** This guild's earlier request was denied by an Admin, so the user can't re-request it. */
class RequestDeniedError extends Error {}

/** The rotate form was rendered for a key that has since been replaced (e.g. a resubmitted form). */
class KeyAlreadyRotatedError extends Error {}

/**
 * The banner code for a failed key change. A timeout isn't a failure: the change is still queued
 * or running, so it is reported as unresolved.
 * @param err - What the key change rejected with.
 * @param failureCode - Code for a change that definitely didn't happen.
 * @returns `outcome_unknown` for a timeout, otherwise `failureCode`.
 */
function keyChangeErrorCode(err: unknown, failureCode: string): string {
  return err instanceof TimeoutError ? 'outcome_unknown' : failureCode;
}

// ─── User routes (any authenticated user) ────────────────────────────────────

const USER_KNOWN_ERRORS = new Set(['request_failed', 'request_denied', 'rotate_failed', 'already_rotated', 'revoke_failed', 'outcome_unknown']);

/**
 * Renders the current user's Streamdeck API key status page for their current guild.
 * @param req - Express request; reads `req.session.user` and `req.query.error`.
 * @param res - Express response; renders the `streamdeck-keys` view, or a 500 error page on failure.
 * @returns A promise that resolves once the view (or error page) has been rendered.
 */
router.get('/streamdeck-key', csrfProtection, async (req, res) => {
  try {
    const discordId = getSessionUser(req).discordId;
    const [keyRow, keyVersion] = await Promise.all([
      getGuildStatusForKey(discordId, getCurrentGuildId(req)),
      getApiKeyVersion(discordId),
    ]);
    renderKeyStatus(req, res, { keyRow, newKey: null, keyVersion, error: filterQueryParam(req.query.error, USER_KNOWN_ERRORS) });
  } catch (err) {
    log.error('Streamdeck key page error:', err);
    renderError(res, 500, 'Failed to load Streamdeck key status.', req.session.user);
  }
});

/** A freshly issued key: its plaintext, shown once, and its marker for the rotate form. */
interface IssuedKey {
  /** The plaintext key; only its hash is stored. */
  plain: string;
  /** The key's `keyVersionFromHash` marker. */
  version: string;
}

interface RecentRotation {
  key: IssuedKey;
  rotatedAt: number;
}

// Tracks a just-completed rotation per discordId (not per guild — the key
// secret itself is global to the user, only its per-guild approval status
// differs) for a short window, so a rapid duplicate POST (rotate, or a
// re-request after a revoke, which also rotates) reuses the plaintext already
// rendered instead of rotating again and silently invalidating the key the
// user was just shown. Keying this by discordId alone (rather than also
// guildId) matters: a user switching between two guilds they belong to and
// clicking "Lost your key?" in each within the window must get back the
// *same* key, not a second, silently-invalidating rotation — the guild's
// approval status is always read fresh per request instead, so it's never
// served stale across guilds. Entries both expire lazily by age (like the rest
// of this codebase's TTL caches) and are actively evicted via a guarded timer
// once expired, so a plaintext key never lingers in process memory longer
// than the dedupe window. A resubmission *after* the window is caught by the
// rotate form's key marker instead (see `POST /streamdeck-key/rotate`).
const ROTATE_DEDUPE_WINDOW_MS = 10_000;
const recentRotations = new Map<string, RecentRotation>();

/** Test-only: clears the rotate dedupe cache so each test starts from a clean slate. */
export function __resetRecentRotationsForTests(): void {
  recentRotations.clear();
}

/**
 * The key from this user's rotation within the dedupe window, if there was one.
 * @param discordId - Key owner's Discord snowflake.
 * @returns The key from a rotation within `ROTATE_DEDUPE_WINDOW_MS`, or null when there is none.
 */
function recentRotationKey(discordId: string): IssuedKey | null {
  const recent = recentRotations.get(discordId);
  return recent && Date.now() - recent.rotatedAt < ROTATE_DEDUPE_WINDOW_MS ? recent.key : null;
}

/**
 * Rotates the user's key and remembers it for the dedupe window. Call only inside
 * `runStreamdeckKeyChange` for this user.
 * @param discordId - Key owner's Discord snowflake; must already have a key.
 * @returns The new key's plaintext and marker.
 */
async function rotateAndRemember(discordId: string): Promise<IssuedKey> {
  const { plain, version } = await rotateApiKey(discordId);
  const result: RecentRotation = { key: { plain, version }, rotatedAt: Date.now() };
  recentRotations.set(discordId, result);
  setTimeout(() => {
    if (recentRotations.get(discordId) === result) recentRotations.delete(discordId);
  }, ROTATE_DEDUPE_WINDOW_MS).unref();
  return result.key;
}

/**
 * Applies a request for Streamdeck access in `guildId` and returns the key to show, if any. Call
 * only inside `runStreamdeckKeyChange` for this user.
 * - No key yet: mints one (shown once).
 * - Key from another guild, no row here: requests access with that key (no plaintext to show,
 *   since only its hash is stored).
 * - Revoked here: requests access again *and* rotates the key, so a key revoked because it
 *   leaked can't come back to life; the new key is shown.
 * - Pending/approved here: an idempotent no-op, so a duplicate submission never invalidates a
 *   key the user was just shown (it re-shows a rotation from the dedupe window, if any).
 * - Denied here: throws {@link RequestDeniedError}; only an Admin can reverse a denial.
 * - Revoked here since the request was made: grants nothing.
 * @param discordId - Requesting user's Discord snowflake.
 * @param guildId - The guild to request access for.
 * @param since - `streamdeckKeyRevokeCount` from when the request was made.
 * @returns The key to show (a new or rotated key, or one re-shown from the dedupe window), or null when there is none to show.
 */
async function applyKeyRequest(discordId: string, guildId: string, since: number): Promise<IssuedKey | null> {
  // Read here, not from the session: a demotion or removal may have committed while this waited in the queue.
  const accessLevel = await readCurrentAccessLevel(discordId, guildId);
  if (accessLevel === null) throw new Error('API key request rejected: no longer a member of this server');
  const existing = await getGuildStatusForKey(discordId, guildId);
  if (existing?.status === 'denied') {
    throw new RequestDeniedError('API key request rejected: previous request was denied');
  }
  // Revoked since this was asked for: don't rotate the key every other server uses.
  if (streamdeckKeyRevokeCount(discordId, guildId) !== since) return recentRotationKey(discordId);
  const requestAccess = () =>
    runStreamdeckKeyGrant(discordId, guildId, since, () => requestGuildAccessForExistingKey(discordId, accessLevel, guildId));
  if (existing?.status === 'revoked') {
    // Rotate first: if re-requesting then fails, this guild stays revoked and the old key is
    // already dead, rather than the old (possibly leaked) key being re-enabled unrotated.
    const key = await rotateAndRemember(discordId);
    await requestAccess();
    return key;
  }
  if (existing) return recentRotationKey(discordId);
  if (await hasApiKey(discordId)) {
    await requestAccess();
    return null;
  }
  const created = await runStreamdeckKeyGrant(discordId, guildId, since, () =>
    createApiKeyAndRequestGuildAccess(discordId, accessLevel, guildId));
  return created && { plain: created.plain, version: created.version };
}

/**
 * Requests Streamdeck access for the current guild and renders the result (see
 * {@link applyKeyRequest} for each starting state). The check-then-act sequence is
 * serialized per `discordId` through `runStreamdeckKeyChange` — without it, two concurrent
 * requests from a brand-new user could both see "no existing key" and race on the
 * identity insert. Genuine key rotation (the "lost my key" flow) is a separate
 * explicit action — see `POST /streamdeck-key/rotate` below.
 *
 * @param req - Express request; reads `req.session.user` (discordId, currentGuildId).
 * @param res - Express response; renders the `streamdeck-keys` view with the new/existing key
 *   status on success, or redirects to `/streamdeck-key?error=request_denied` when this guild's
 *   request was denied, `?error=outcome_unknown` when it is still queued or running, or
 *   `?error=request_failed` on any other failure.
 * @returns A promise that resolves once the view has been rendered or the error redirect issued.
 */
router.post('/streamdeck-key/request', csrfProtection, async (req, res) => {
  const { discordId } = getSessionUser(req);
  const guildId = getCurrentGuildId(req);
  try {
    const since = streamdeckKeyRevokeCount(discordId, guildId);
    const key = await runStreamdeckKeyChange(discordId, () => applyKeyRequest(discordId, guildId, since));
    const [keyRow, keyVersion] = await Promise.all([
      getGuildStatusForKey(discordId, guildId),
      key ? key.version : getApiKeyVersion(discordId),
    ]);
    renderKeyStatus(req, res, { keyRow, newKey: key?.plain ?? null, keyVersion });
  } catch (err) {
    const errorCode = err instanceof RequestDeniedError ? 'request_denied' : keyChangeErrorCode(err, 'request_failed');
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key request error:', err, basePath: '/streamdeck-key', errorCode });
  }
});

/**
 * Rotates the user's key for `POST /streamdeck-key/rotate`, or returns the plaintext of a
 * rotation still in the dedupe window. Call only inside `runStreamdeckKeyChange` for this user.
 * @param discordId - Key owner's Discord snowflake.
 * @param submittedVersion - The key marker the rotate form was rendered with, or null if the
 *   form didn't carry one (e.g. a page cached from before markers existed).
 * @returns The new key, or the one from a rotation still within the dedupe window.
 * @throws {KeyAlreadyRotatedError} when the form was rendered for a key that has since been
 *   replaced, so a resubmitted form can't rotate a second time.
 */
async function rotateForForm(discordId: string, submittedVersion: string | null): Promise<IssuedKey> {
  const recent = recentRotationKey(discordId);
  if (recent) return recent;
  if (!(await hasApiKey(discordId))) {
    throw new Error('Cannot rotate: no existing Streamdeck API key');
  }
  if (submittedVersion !== null && submittedVersion !== (await getApiKeyVersion(discordId))) {
    throw new KeyAlreadyRotatedError('Rotate form was for a key that has already been replaced');
  }
  return rotateAndRemember(discordId);
}

const STATUS_REFRESH_TIMEOUT_MS = 5_000;

/**
 * Re-reads the guild status after a rotation, which may have waited behind a revoke. The new key
 * can only be shown once, so a failed or stalled read falls back rather than losing it.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild whose status is shown.
 * @param before - The status read before the rotation.
 * @returns The current status row, or `before` when it can't be read in time.
 */
async function refreshKeyStatus(
  discordId: string,
  guildId: string,
  before: StreamdeckKeyGuildStatusRow | null,
): Promise<StreamdeckKeyGuildStatusRow | null> {
  try {
    return await withTimeout(getGuildStatusForKey(discordId, guildId), STATUS_REFRESH_TIMEOUT_MS, 'Key status read');
  } catch (err) {
    log.warn('Streamdeck key status refresh failed:', err);
    return before;
  }
}

/**
 * Rotates the current user's existing Streamdeck API key secret — the
 * explicit "lost my key" action. Every guild's approval state is left
 * untouched; only the key's identity (hash) changes, so the old key
 * immediately stops working everywhere. Distinct from
 * `POST /streamdeck-key/request`, which never rotates a key that's already
 * pending or approved.
 *
 * The guild's approval status is read *before* the key is rotated, so a
 * transient failure of that read never strands an already-rotated (and now
 * unrecoverable — only the hash is ever stored) plaintext key behind a
 * "failed" response. It is read again afterwards, to show a revoke that was queued ahead. Rotation itself is serialized per `discordId` through
 * `runStreamdeckKeyChange`. A rotation within `ROTATE_DEDUPE_WINDOW_MS` of the last
 * one for this user reuses that plaintext; after that, the form's `key_version`
 * marker stops a resubmitted form (refresh, Back then Forward) from rotating
 * again and invalidating the key it already showed.
 *
 * @param req - Express request; reads `req.session.user` and the form's `key_version`.
 * @param res - Express response; renders the `streamdeck-keys` view with the freshly
 *   rotated plaintext key on success, or redirects to `?error=already_rotated` for a stale
 *   form, `?error=outcome_unknown` when it is still queued or running, or `?error=rotate_failed`
 *   if the user has no key yet, the status read fails, or rotation fails.
 * @returns A promise that resolves once the view has been rendered or the error redirect issued.
 */
router.post('/streamdeck-key/rotate', csrfProtection, async (req, res) => {
  const discordId = getSessionUser(req).discordId;
  const guildId = getCurrentGuildId(req);
  const rawVersion = (req.body as { key_version?: unknown } | undefined)?.key_version;
  const submittedVersion = typeof rawVersion === 'string' && rawVersion ? rawVersion : null;
  try {
    const before = await getGuildStatusForKey(discordId, guildId);
    const key = await runStreamdeckKeyChange(discordId, () => rotateForForm(discordId, submittedVersion));
    const keyRow = await refreshKeyStatus(discordId, guildId, before);
    renderKeyStatus(req, res, { keyRow, newKey: key.plain, keyVersion: key.version });
  } catch (err) {
    const errorCode = err instanceof KeyAlreadyRotatedError ? 'already_rotated' : keyChangeErrorCode(err, 'rotate_failed');
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key rotate error:', err, basePath: '/streamdeck-key', errorCode });
  }
});

/**
 * Revokes the current user's own Streamdeck access for their current guild only — other guilds' approvals are unaffected.
 * Written at once, ahead of any queued key change (see `runStreamdeckKeyRevoke`). The dedupe window is kept: the key secret is shared by
 * every guild, so dropping it would let a duplicate rotate from another guild replace a key in use.
 * @param req - Express request; reads `req.session.user` (discordId, currentGuildId).
 * @param res - Express response; redirects to `/streamdeck-key` on success, or with
 *   `?error=outcome_unknown` when the revoke is still queued or running, or `?error=revoke_failed`
 *   on failure.
 * @returns A promise that resolves once the redirect has been issued.
 */
router.post('/streamdeck-key/revoke', csrfProtection, async (req, res) => {
  try {
    const { discordId } = getSessionUser(req);
    const guildId = getCurrentGuildId(req);
    await runStreamdeckKeyRevoke(discordId, guildId, () => revokeApiKey(discordId, guildId));
    res.redirect('/streamdeck-key');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key revoke error:', err, basePath: '/streamdeck-key', errorCode: keyChangeErrorCode(err, 'revoke_failed') });
  }
});

// ─── Admin routes ─────────────────────────────────────────────────────────────

const ADMIN_KNOWN_ERRORS = new Set(['approve_failed', 'deny_failed', 'revoke_failed', 'outcome_unknown', 'invalid_discord_id', GUILD_CHANGED_ERROR]);

// The approve/deny/revoke forms carry the guild they were rendered for; see formGuild.ts.
const requireKeysPageGuild = requireFormGuild('/admin/streamdeck-keys');

/** Renders the admin Streamdeck key management page, listing pending and all key requests for the admin's current guild. */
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
    log.error('Streamdeck admin keys error:', err);
    renderError(res, 500, 'Failed to load Streamdeck key management.', req.session.user);
  }
});

/** Approves a pending Streamdeck API key request for the Discord ID in the request body, scoped to the admin's current guild (which the form's `guild_id` must match). */
router.post('/admin/streamdeck-keys/approve', requireAdmin, csrfProtection, requireKeysPageGuild, async (req, res) => {
  const validId = normalizeDiscordId((req.body as { discord_id?: string }).discord_id);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    await approveApiKey(validId, getSessionUser(req).discordId, getCurrentGuildId(req));
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key approve error:', err, basePath: '/admin/streamdeck-keys', errorCode: 'approve_failed' });
  }
});

/** Denies a pending Streamdeck API key request for the Discord ID in the request body, scoped to the admin's current guild (which the form's `guild_id` must match). */
router.post('/admin/streamdeck-keys/deny', requireAdmin, csrfProtection, requireKeysPageGuild, async (req, res) => {
  const validId = normalizeDiscordId((req.body as { discord_id?: string }).discord_id);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    await denyApiKey(validId, getCurrentGuildId(req));
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key deny error:', err, basePath: '/admin/streamdeck-keys', errorCode: 'deny_failed' });
  }
});

/** Revokes the Streamdeck API key for the Discord ID in the request body, scoped to the admin's current guild (which the form's `guild_id` must match). Written at once; the write itself checks the admin's access. */
router.post('/admin/streamdeck-keys/revoke', requireAdmin, csrfProtection, requireKeysPageGuild, async (req, res) => {
  const validId = normalizeDiscordId((req.body as { discord_id?: string }).discord_id);
  if (!validId) return res.redirect('/admin/streamdeck-keys?error=invalid_discord_id');
  try {
    const guildId = getCurrentGuildId(req);
    const actor = getSessionUser(req);
    // Nothing to revoke without a row here, and going on would let this server's Admin mark a
    // revoke against a user they have no say over.
    if (!(await getGuildStatusForKey(validId, guildId))) return res.redirect('/admin/streamdeck-keys');
    // requireAdmin is not enough: the admin may have been demoted since.
    if (!(await runStreamdeckKeyRevoke(validId, guildId, () => revokeApiKeyAsAdmin(actor.discordId, validId, guildId)))) {
      throw new Error('Streamdeck key revoke rejected: no longer an Admin of this server');
    }
    res.redirect('/admin/streamdeck-keys');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Streamdeck key admin revoke error:', err, basePath: '/admin/streamdeck-keys', errorCode: keyChangeErrorCode(err, 'revoke_failed') });
  }
});

export default router;
