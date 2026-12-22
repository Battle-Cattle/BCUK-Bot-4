import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { getAllSfxTriggers, getAllCategories, getSfxFileById, AccessLevel } from '../../db';
import { csrfProtection } from '../csrf';
import { requireGuildContext } from '../middleware';
import { SFX_FOLDER, SFX_MAX_FILE_MB, OPENAI_API_KEY } from '../../shared/config';
import { safeResolve, realPathWithin } from '../../shared/pathUtils';
import { replySendFailure } from './streamerFileServing';
import { filterQueryParam, parsePositiveIntId } from './validation';
import { renderView } from './viewHelpers';
import { renderOrError } from './errorHandling';
import { CHUNKED_UPLOAD_ERROR_CODES } from './chunkedUploadRoutes';

const log = createLogger('Web');
const router = Router();

const KNOWN_ERRORS = new Set([
  'missing_fields',
  'invalid_id',
  'invalid_file',
  'invalid_path',
  'invalid_weight',
  'file_too_large',
  'command_taken',
  'add_failed',
  'update_failed',
  'remove_failed',
  'upload_failed',
  ...CHUNKED_UPLOAD_ERROR_CODES,
]);

const KNOWN_SUCCESS = new Set([
  'trigger_added',
  'trigger_updated',
  'trigger_removed',
  'file_uploaded',
  'file_updated',
  'file_removed',
  'category_added',
  'category_updated',
  'category_removed',
]);

/**
 * Render the SFX page with all triggers and categories. Visible to any logged-in
 * user; management controls are only rendered for Mod+ (canManage), matching the
 * server-side requireMod guard on every mutation route. The "Suggest description"
 * button (canSuggestDescriptions) is further restricted to the bot owner while that
 * feature is being trialled, and hidden entirely when OPENAI_API_KEY isn't set,
 * matching the server-side requireOwnerJson guard on its route. Runs `requireGuildContext`
 * first so both flags come from a freshly re-read access level and owner flag, not the
 * session's login-time cache — otherwise a demoted Mod would keep seeing controls whose
 * POSTs now 403.
 */
router.get('/sfx', requireGuildContext, csrfProtection, async (req, res) => {
  await renderOrError({ res, log, logLabel: 'SFX error:', sessionUser: req.session.user, errorMessage: 'Failed to load SFX data.' }, async () => {
    const [triggers, categories] = await Promise.all([getAllSfxTriggers(), getAllCategories()]);
    const canManage = (req.session.user?.accessLevel ?? 0) >= AccessLevel.MOD;
    const canSuggestDescriptions = !!req.session.user?.isOwner && OPENAI_API_KEY !== '';
    renderView(res, 'sfx', {
      user: req.session.user,
      triggers,
      categories,
      canManage,
      canSuggestDescriptions,
      maxUploadMb: SFX_MAX_FILE_MB,
      csrfToken: req.csrfToken(),
      error: filterQueryParam(req.query.error, KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESS),
    });
  });
});

/**
 * GET /sfx/file/:id/audio — streams a sound file's audio bytes for in-browser
 * playback on the SFX management page. Reachable by any logged-in user (this
 * router is mounted behind `requireAuth`, matching the read-only visibility of
 * the sounds table on the page itself). Resolves the DB row's stored filename
 * against `SFX_FOLDER` via `safeResolve` before touching the filesystem, then
 * follows symlinks and re-checks the real path is still inside it
 * (`realPathWithin`), so neither a crafted stored path nor a link under the
 * folder can be used to read files outside it.
 * @param req - Express request; reads the `id` route param (an `sfx` row id).
 * @param res - Express response; streams the file with `Content-Disposition:
 *   inline` on success, or replies 400/404 if the id is invalid or unresolved,
 *   or 404 if the file is missing or its real path is outside `SFX_FOLDER`.
 */
router.get('/sfx/file/:id/audio', async (req, res) => {
  const id = parsePositiveIntId(req.params.id);
  if (id === null) { res.status(400).end(); return; }

  let row;
  try {
    row = await getSfxFileById(id);
  } catch (err) {
    log.error('SFX audio lookup error:', err);
    res.status(500).end();
    return;
  }
  if (!row) { res.status(404).end(); return; }

  const resolved = safeResolve(SFX_FOLDER, row.file);
  if (!resolved) { res.status(404).end(); return; }

  // Also follow symlinks and re-check containment (see the same check in overlaySource.ts):
  // safeResolve is purely lexical and sendFile would follow a link out of the folder.
  let realPath: string | null;
  try {
    realPath = await realPathWithin(SFX_FOLDER, resolved);
  } catch {
    realPath = null;
  }
  if (!realPath) { res.status(404).end(); return; }

  res.sendFile(realPath, { headers: { 'Content-Disposition': 'inline' } }, (err) => {
    if (err && !res.headersSent) {
      replySendFailure(res, err);
    }
  });
});

export default router;
