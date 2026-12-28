// The consent page of an app login: what the app is asking for, with Allow and Cancel. Reached only
// with `session.companionConsent`, which the Discord callback sets; it gives no panel session.
import { Router, type Request, type Response } from 'express';
import type { SessionData } from 'express-session';
import { createLogger } from '../../shared/logger';
import {
  API_KEY_LIMIT, countActiveApiKeys, createCode, findUser, getGuildStatusForKey, type DbGuild,
} from '../../db';
import { API_PERMISSION_LABELS, COMPANION_PERMISSION, type ApiPermission } from '../../shared/apiPermissions';
import { streamdeckKeyRevokeCount } from '../../shared/streamdeckKeyQueue';
import { runUserMutation } from '../../shared/userMutationQueue';
import { appKeyName } from '../companionLoginRequest';
import { csrfProtection } from '../csrf';
import { resolveAccessibleGuilds } from '../loginSession';
import { consentLimiter } from '../rateLimits';
import { applyAccessRequest } from '../serverAccessRequest';
import { filterQueryParam, isLoopbackRedirectUri } from './validation';
import { renderError, renderView } from './viewHelpers';

const log = createLogger('CompanionConsent');
const router = Router();

const CONSENT_PATH = '/companion/consent';
const KNOWN_ERRORS = new Set(['no_permissions', 'key_limit', 'stale', 'failed']);

/** A login waiting for an answer. */
type Consent = NonNullable<SessionData['companionConsent']>;

/** One of the user's servers, as the server access block lists it. */
interface ConsentGuild {
  guildId: string;
  name: string;
  /** `none` covers no request yet and a revoked one: both can be asked for. */
  status: 'none' | 'pending' | 'approved' | 'denied';
}

/**
 * The login waiting on this session, if it hasn't expired.
 * @param req - Express request.
 * @returns The pending login, or undefined.
 */
function pendingConsent(req: Request): Consent | undefined {
  const consent = req.session.companionConsent;
  // The URI was checked at /companion/login; checked again where it is used.
  return consent && Date.now() <= consent.expiresAt && isLoopbackRedirectUri(consent.redirectUri) ? consent : undefined;
}

/**
 * Answers a request with no login waiting.
 * @param res - Express response.
 */
function renderExpired(res: Response): void {
  renderError(res, 400, 'This login has expired or is already finished. Start it again from the app.', undefined);
}

/**
 * Lets this page's form end at the app: browsers apply `form-action` to the redirect that answers a
 * form, so the app's loopback origin has to be allowed on this one response.
 * @param res - Express response, after helmet has set the policy.
 * @param redirectUri - The validated loopback redirect URI.
 * @throws If the policy has no `form-action 'self'` to add to, rather than serving a form that fails.
 */
function allowFormRedirect(res: Response, redirectUri: string): void {
  const header = 'Content-Security-Policy';
  const policy = String(res.getHeader(header) ?? '');
  const directive = "form-action 'self'";
  if (!policy.includes(directive)) throw new Error('Content-Security-Policy has no form-action directive');
  res.setHeader(header, policy.replace(directive, `${directive} ${new URL(redirectUri).origin}`));
}

/**
 * The user's servers and where their request to use keys in each stands.
 * @param discordId - Discord snowflake of the user.
 * @param guilds - Servers the user belongs to.
 * @returns One entry per server.
 */
async function readGuildAccess(discordId: string, guilds: DbGuild[]): Promise<ConsentGuild[]> {
  return Promise.all(guilds.map(async (guild) => {
    const row = await getGuildStatusForKey(discordId, guild.guild_id);
    const status = !row || row.status === 'revoked' ? 'none' : row.status;
    return { guildId: guild.guild_id, name: guild.name, status };
  }));
}

/**
 * Whether the app asks for anything that acts in a server.
 * @param permissions - The requested permissions.
 * @returns True for anything besides companion events.
 */
const actsInServers = (permissions: readonly ApiPermission[]): boolean =>
  permissions.some((permission) => permission !== COMPANION_PERMISSION);

/**
 * The user's servers, or null when the user can no longer use the panel.
 * @param discordId - Discord snowflake of the user.
 * @returns The servers, or null.
 */
async function currentGuilds(discordId: string): Promise<DbGuild[] | null> {
  const dbUser = await findUser(discordId);
  if (!dbUser) return null;
  const guilds = await resolveAccessibleGuilds(dbUser);
  return guilds.length > 0 ? guilds : null;
}

/**
 * Renders the consent page for a pending login.
 * @param req - Express request; the signed-in panel user and `?error=` are read from it.
 * @param res - Express response.
 * @param consent - The login waiting for an answer.
 * @returns Resolves once the response is sent.
 */
async function showConsent(req: Request, res: Response, consent: Consent): Promise<void> {
  const guilds = await currentGuilds(consent.discordId);
  if (!guilds) return renderError(res, 403, 'You no longer have access to any server.', undefined);
  const [keyCount, access] = await Promise.all([
    countActiveApiKeys(consent.discordId),
    actsInServers(consent.permissions) ? readGuildAccess(consent.discordId, guilds) : [],
  ]);
  res.set('Cache-Control', 'no-store');
  allowFormRedirect(res, consent.redirectUri);
  renderView(res, 'companionConsent', {
    csrfToken: req.csrfToken(),
    consent,
    labels: API_PERMISSION_LABELS,
    guilds: access,
    atKeyLimit: keyCount >= API_KEY_LIMIT,
    keyLimit: API_KEY_LIMIT,
    signedInHere: req.session.user?.discordId === consent.discordId,
    error: filterQueryParam(req.query.error, KNOWN_ERRORS),
  });
}

router.get(CONSENT_PATH, consentLimiter, csrfProtection, async (req, res) => {
  const consent = pendingConsent(req);
  if (!consent) return renderExpired(res);
  try {
    await showConsent(req, res, consent);
  } catch (err) {
    log.error('Consent page error:', err);
    renderError(res, 500, 'Failed to load the login page. Please try again.', undefined);
  }
});

/**
 * A form field that may be sent once or many times.
 * @param value - The posted value.
 * @returns The strings sent.
 */
function fieldList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Sends the browser back to the app with the outcome.
 * @param res - Express response.
 * @param consent - The login being answered.
 * @param params - Query parameters to add to the app's redirect URI, besides `state`.
 */
function redirectToApp(res: Response, consent: Consent, params: Record<string, string>): void {
  const url = new URL(consent.redirectUri);
  for (const [name, value] of Object.entries({ ...params, state: consent.appState })) url.searchParams.set(name, value);
  res.redirect(303, url.toString());
}

/**
 * Sends the requests to use keys in the ticked servers. A failure is logged and doesn't stop the
 * login: the API Keys page can send it again.
 * @param discordId - Discord snowflake of the user.
 * @param guildIds - The ticked servers, already limited to ones the user belongs to.
 * @returns Resolves once every request has been tried.
 */
async function requestAccess(discordId: string, guildIds: string[]): Promise<void> {
  for (const guildId of guildIds) {
    try {
      const since = streamdeckKeyRevokeCount(discordId, guildId);
      await runUserMutation(discordId, () => applyAccessRequest(discordId, guildId, since));
    } catch (err) {
      log.warn('Access request from the consent page failed:', err);
    }
  }
}

/**
 * Carries out an Allow: makes the one-time code for exactly what was both asked for and left ticked.
 * @param req - Express request with the posted form.
 * @param res - Express response; redirected to the app, or back to the page with `?error=`.
 * @param consent - The login being answered.
 * @returns Resolves once the response is sent.
 */
async function allow(req: Request, res: Response, consent: Consent): Promise<void> {
  const body = req.body as { permissions?: unknown; guild_ids?: unknown };
  const ticked = new Set(fieldList(body.permissions));
  const permissions = consent.permissions.filter((permission) => ticked.has(permission));
  if (permissions.length === 0) return res.redirect(`${CONSENT_PATH}?error=no_permissions`);
  const guilds = await currentGuilds(consent.discordId);
  if (!guilds) return renderError(res, 403, 'You no longer have access to any server.', undefined);
  if ((await countActiveApiKeys(consent.discordId)) >= API_KEY_LIMIT) return res.redirect(`${CONSENT_PATH}?error=key_limit`);

  if (actsInServers(permissions)) {
    const wanted = new Set(fieldList(body.guild_ids));
    await requestAccess(consent.discordId, guilds.map((g) => g.guild_id).filter((id) => wanted.has(id)));
  }
  // Last, as the code only lasts a minute.
  const code = await createCode({
    discordId: consent.discordId,
    codeChallenge: consent.codeChallenge,
    keyName: appKeyName(consent),
    permissions,
  });
  delete req.session.companionConsent;
  redirectToApp(res, consent, { code });
}

router.post(CONSENT_PATH, consentLimiter, csrfProtection, async (req, res) => {
  const consent = pendingConsent(req);
  if (!consent) return renderExpired(res);
  const body = (req.body ?? {}) as { request_id?: unknown; action?: unknown };
  // The form of an earlier login, left open in another tab, must not answer a later one.
  if (body.request_id !== consent.requestId) return res.redirect(`${CONSENT_PATH}?error=stale`);
  try {
    if (body.action !== 'allow') {
      delete req.session.companionConsent;
      return redirectToApp(res, consent, { error: 'access_denied', error_description: 'Login cancelled' });
    }
    await allow(req, res, consent);
  } catch (err) {
    log.error('Consent answer failed:', err);
    res.redirect(`${CONSENT_PATH}?error=failed`);
  }
});

export default router;
