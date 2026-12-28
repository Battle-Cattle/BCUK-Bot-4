import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../shared/logger';
import {
  API_KEY_LIMIT, ApiKeyLimitError, ApiKeyNotFoundError, StaleKeyFormError,
  createApiKey, getGuildStatusForKey, isApiKeyVersionCurrent, listApiKeys, regenerateApiKey,
  revokeAllApiKeys, revokeApiKeyById, updateApiKey,
  type ApiKeySettings, type ManagedApiKeys, type NewKeySecret, type StreamdeckKeyGuildStatusRow,
} from '../../db';
import { API_PERMISSIONS, API_PERMISSION_LABELS, isApiPermission, type ApiPermission } from '../../shared/apiPermissions';
import { runUserMutation } from '../../shared/userMutationQueue';
import { TimeoutError, withTimeout } from '../../shared/withTimeout';
import { csrfProtection } from '../csrf';
import { getCurrentGuildId, getSessionUser } from '../session';
import { disconnectCompanionKeys } from './companionEvents';
import { logAndRedirectError } from './errorHandling';
import { filterQueryParam } from './validation';
import { renderError, renderView } from './viewHelpers';

const log = createLogger('Web');
const router = Router();

/** The inactivity limits a key can have, in days. */
const INACTIVITY_DAYS = [30, 90, 180];
const NAME_MAX = 100;
const READ_TIMEOUT_MS = 5_000;

const KNOWN_ERRORS = new Set([
  'invalid_name', 'invalid_permissions', 'invalid_key', 'key_limit', 'already_created', 'already_regenerated',
  'create_failed', 'edit_failed', 'regenerate_failed', 'revoke_failed', 'outcome_unknown', 'request_failed',
  'request_denied', 'guild_changed',
]);

// ─── Show-once secrets ───────────────────────────────────────────────────────

// A double click sends a form twice. For a short time the same form gets the same secret back,
// rather than an error page that hides the only copy. After that, the form's marker refuses it.
const RESHOW_WINDOW_MS = 10_000;
const recentSecrets = new Map<string, NewKeySecret>();

/** Test-only: forgets every just-made secret. */
export function __resetRecentSecretsForTests(): void {
  recentSecrets.clear();
}

/**
 * Keeps a just-made secret for {@link RESHOW_WINDOW_MS}.
 * @param form - Identifies the owner and the form that made it.
 * @param made - The secret to re-show.
 */
function rememberSecret(form: string, made: NewKeySecret): void {
  recentSecrets.set(form, made);
  setTimeout(() => {
    if (recentSecrets.get(form) === made) recentSecrets.delete(form);
  }, RESHOW_WINDOW_MS).unref();
}

/**
 * Makes a secret once per form: a repeat within the window gets the same one back, as long as the key
 * still has it. Call only inside the user's mutation queue.
 * @param discordId - Discord snowflake of the key owner.
 * @param form - Identifies the form that was submitted.
 * @param make - Creates or replaces the secret.
 * @returns The secret to show.
 */
async function secretOnce(discordId: string, form: string, make: () => Promise<NewKeySecret>): Promise<NewKeySecret> {
  const cacheKey = `${discordId}:${form}`;
  const recent = recentSecrets.get(cacheKey);
  if (recent && await isApiKeyVersionCurrent(discordId, recent.id, recent.version)) return recent;
  const made = await make();
  rememberSecret(cacheKey, made);
  return made;
}

// ─── The page ────────────────────────────────────────────────────────────────

/** What one render of the page shows. */
interface PageData {
  /** The user's keys, or null when they couldn't be read. */
  list: ManagedApiKeys | null;
  /** The owner's approval row for the current server. */
  access: StreamdeckKeyGuildStatusRow | null;
}

/**
 * Reads what the page shows.
 * @param req - Express request of a signed-in user.
 * @returns The keys and the current server's approval row.
 */
async function readPage(req: Request): Promise<PageData> {
  const { discordId } = getSessionUser(req);
  const guildId = getCurrentGuildId(req);
  const [list, access] = await Promise.all([listApiKeys(discordId, guildId), getGuildStatusForKey(discordId, guildId)]);
  return { list, access };
}

/**
 * Renders the API Keys page. Never cached, as it can carry a secret.
 * @param req - Express request of a signed-in user.
 * @param res - Express response.
 * @param data - The keys and server access to show.
 * @param extra - The just-made secret to show once, and the error banner's code.
 * @param extra.newSecret - Plaintext secret, or null.
 * @param extra.error - Known error code, or null.
 */
function renderPage(req: Request, res: Response, data: PageData, extra: { newSecret: string | null; error: string | null }): void {
  res.set('Cache-Control', 'no-store');
  renderView(res, 'api-keys', {
    user: req.session.user,
    csrfToken: req.csrfToken(),
    keys: data.list?.keys ?? null,
    createMarker: data.list?.createMarker ?? null,
    access: data.access,
    permissions: API_PERMISSIONS,
    permissionLabels: API_PERMISSION_LABELS,
    inactivityOptions: INACTIVITY_DAYS,
    keyLimit: API_KEY_LIMIT,
    ...extra,
  });
}

router.get('/api-keys', csrfProtection, async (req, res) => {
  try {
    const data = await readPage(req);
    renderPage(req, res, data, { newSecret: null, error: filterQueryParam(req.query.error, KNOWN_ERRORS) });
  } catch (err) {
    log.error('API keys page error:', err);
    renderError(res, 500, 'Failed to load your API keys.', req.session.user);
  }
});

// The pages this one replaced: bookmarks and links in the apps still use them.
router.get(['/streamdeck-key', '/companion-key'], (_req, res) => res.redirect('/api-keys'));

// ─── Forms ───────────────────────────────────────────────────────────────────

/** A field of a posted form. */
type Body = Record<string, unknown>;

/**
 * Reads the key settings of a create or edit form.
 * @param body - The posted form.
 * @returns The settings, or the error code for the first field that is wrong.
 */
function parseSettings(body: Body): ApiKeySettings | 'invalid_name' | 'invalid_permissions' | 'invalid_key' {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name === '' || name.length > NAME_MAX) return 'invalid_name';
  const submitted = [body.permissions ?? []].flat();
  const permissions = submitted.filter((p): p is ApiPermission => typeof p === 'string' && isApiPermission(p));
  if (permissions.length === 0 || permissions.length !== submitted.length) return 'invalid_permissions';
  const inactivityDays = Number(body.inactivity_days);
  if (!INACTIVITY_DAYS.includes(inactivityDays)) return 'invalid_key';
  return { name, permissions: [...new Set(permissions)], inactivityDays };
}

/**
 * A positive whole number from a form field or path segment.
 * @param value - The submitted value.
 * @returns The number, or null when it isn't one.
 */
function parseCount(value: unknown): number | null {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : null;
}

/** Banner codes for the errors a key change can reject with. */
const ERROR_CODES: [new (message: string) => Error, string][] = [
  [ApiKeyLimitError, 'key_limit'],
  [ApiKeyNotFoundError, 'invalid_key'],
  [TimeoutError, 'outcome_unknown'],
];

/**
 * Redirects back to the page with the banner for a failed change.
 * @param res - Express response.
 * @param err - What the change rejected with.
 * @param codes - The code for a stale form, and for any unexpected failure.
 * @param codes.stale - Code when the form no longer matches the keys.
 * @param codes.failed - Code for anything else.
 */
function redirectFailure(res: Response, err: unknown, codes: { stale: string; failed: string }): void {
  const known = ERROR_CODES.find(([type]) => err instanceof type)?.[1];
  const errorCode = err instanceof StaleKeyFormError ? codes.stale : (known ?? codes.failed);
  logAndRedirectError({ res, log, logLabel: 'API key change error:', err, basePath: '/api-keys', errorCode });
}

/**
 * Shows a just-made secret. It is the only copy, so a failed or slow read of the page doesn't lose it.
 * @param req - Express request of a signed-in user.
 * @param res - Express response.
 * @param made - The secret to show.
 */
async function showSecret(req: Request, res: Response, made: NewKeySecret): Promise<void> {
  let data: PageData = { list: null, access: null };
  try {
    data = await withTimeout(readPage(req), READ_TIMEOUT_MS, 'API keys read');
  } catch (err) {
    log.warn('API keys read after a change failed:', err);
  }
  renderPage(req, res, data, { newSecret: made.secret, error: null });
}

router.post('/api-keys/create', csrfProtection, async (req, res) => {
  const body = req.body as Body;
  const settings = parseSettings(body);
  const marker = parseCount(body.create_marker);
  if (typeof settings === 'string') return res.redirect(`/api-keys?error=${settings}`);
  if (marker === null) return res.redirect('/api-keys?error=invalid_key');
  const { discordId } = getSessionUser(req);
  try {
    const made = await runUserMutation(discordId, () =>
      secretOnce(discordId, `create:${marker}:${JSON.stringify(settings)}`, () => createApiKey(discordId, settings, marker)));
    await showSecret(req, res, made);
  } catch (err) {
    redirectFailure(res, err, { stale: 'already_created', failed: 'create_failed' });
  }
});

router.post('/api-keys/revoke-all', csrfProtection, async (req, res) => {
  const { discordId } = getSessionUser(req);
  try {
    // Not queued: a stalled change elsewhere in the user's queue must not hold up a revoke.
    disconnectCompanionKeys(discordId, await revokeAllApiKeys(discordId));
    res.redirect('/api-keys');
  } catch (err) {
    redirectFailure(res, err, { stale: 'revoke_failed', failed: 'revoke_failed' });
  }
});

router.post('/api-keys/:id/edit', csrfProtection, async (req, res) => {
  const settings = parseSettings(req.body as Body);
  const keyId = parseCount(req.params.id);
  if (typeof settings === 'string') return res.redirect(`/api-keys?error=${settings}`);
  if (keyId === null) return res.redirect('/api-keys?error=invalid_key');
  const { discordId } = getSessionUser(req);
  try {
    await runUserMutation(discordId, async () => {
      // Closed here, not after the wait, so it still happens if the caller has timed out.
      if ((await updateApiKey(discordId, keyId, settings)).lostEvents) disconnectCompanionKeys(discordId, [keyId]);
    });
    res.redirect('/api-keys');
  } catch (err) {
    redirectFailure(res, err, { stale: 'edit_failed', failed: 'edit_failed' });
  }
});

router.post('/api-keys/:id/regenerate', csrfProtection, async (req, res) => {
  const keyId = parseCount(req.params.id);
  const version = (req.body as Body).key_version;
  if (keyId === null || typeof version !== 'string') return res.redirect('/api-keys?error=invalid_key');
  const { discordId } = getSessionUser(req);
  try {
    const made = await runUserMutation(discordId, () => secretOnce(discordId, `regenerate:${keyId}:${version}`, async () => {
      const replaced = await regenerateApiKey(discordId, keyId, version);
      disconnectCompanionKeys(discordId, [keyId]);
      return replaced;
    }));
    await showSecret(req, res, made);
  } catch (err) {
    redirectFailure(res, err, { stale: 'already_regenerated', failed: 'regenerate_failed' });
  }
});

router.post('/api-keys/:id/revoke', csrfProtection, async (req, res) => {
  const keyId = parseCount(req.params.id);
  if (keyId === null) return res.redirect('/api-keys?error=invalid_key');
  const { discordId } = getSessionUser(req);
  try {
    if (await revokeApiKeyById(discordId, keyId)) disconnectCompanionKeys(discordId, [keyId]);
    res.redirect('/api-keys');
  } catch (err) {
    redirectFailure(res, err, { stale: 'revoke_failed', failed: 'revoke_failed' });
  }
});

export default router;
