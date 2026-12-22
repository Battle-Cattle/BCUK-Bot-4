import { createLogger } from '../../shared/logger';
import { TWITCH_OAUTH_SCOPE } from '../../twitch/twitchScopes';
import { Router } from 'express';
import { randomBytes } from 'crypto';
import { findUser, getStreamerByDiscordId, saveEventConfig, clearStreamerToken, listPasskeysForUser, EventSubConfig, DbStreamerEventSub } from '../../db';
import { withRewardsReleased } from '../../twitch/rewardOfflinePauseRelease';
import { withTokenLock } from '../../twitch/twitchUserTokens';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getSessionUser } from '../session';
import { signOutOtherSessions } from '../loginSession';
import { trimField, filterQueryParam, parseCheckboxField } from './validation';
import { renderError, renderView, getFriendlyErrorMessage } from './viewHelpers';
import { logAndRedirectError } from './errorHandling';
import { reloadEventSubSubscriptions } from '../../twitch/eventsub/twitchEventSub';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { missingScopeLabels } from '../../twitch/twitchScopeBackfill';
import { TWITCH_CLIENT_ID, TWITCH_EVENTSUB_REDIRECT_URI, EVENTSUB_TOKEN_SECRET } from '../../shared/config';

const log = createLogger('Web');
const router = Router();


const KNOWN_ERRORS = new Set([
  'no_streamer_record',
  'eventsub_not_bot_enabled',
  'eventsub_config_failed',
  'eventsub_disconnect_failed',
  'eventsub_oauth_denied',
  'eventsub_oauth_state_mismatch',
  'eventsub_token_invalid',
  'eventsub_wrong_account',
  'invalid_id',
  'passkey_register_failed',
  'passkey_exists',
  'passkey_limit',
  'passkey_delete_failed',
  'passkey_code_invalid',
  'passkey_code_expired',
  'passkey_dm_failed',
  'sign_out_others_failed',
  'passkey_removed_sign_out_failed',
]);
const KNOWN_SUCCESSES = new Set(['twitch_connected', 'passkey_added', 'passkey_removed', 'passkey_reauthed', 'signed_out_others']);

const ERROR_MESSAGES: Record<string, string> = {
  no_streamer_record:            'You are not configured as a monitored streamer.',
  eventsub_not_bot_enabled:      'The Twitch bot must be enabled for your channel before you can configure notifications. Contact a Manager or Admin.',
  eventsub_config_failed:        'Failed to save notification config. Please try again.',
  eventsub_disconnect_failed:    'Failed to disconnect Twitch account. Please try again.',
  eventsub_oauth_denied:         'Twitch authorization was denied.',
  eventsub_oauth_state_mismatch: 'Authorization failed — please try connecting again.',
  eventsub_token_invalid:        'Could not verify the Twitch account. Please try again.',
  eventsub_wrong_account:        'Wrong Twitch account — please authorize with your own broadcaster account.',
  invalid_id:                    'Invalid request — please try again.',
  passkey_register_failed:       'Could not add the passkey. Please try again.',
  passkey_exists:                'That passkey is already registered.',
  passkey_limit:                 'You have reached the maximum number of passkeys. Remove one before adding another.',
  passkey_delete_failed:         'Could not remove the passkey. Please try again.',
  passkey_code_invalid:          'That confirmation code was incorrect. Please try adding the passkey again.',
  passkey_code_expired:          'The confirmation code expired or had too many wrong attempts. Please try adding the passkey again.',
  passkey_dm_failed:             'The bot could not DM you the confirmation code. Allow direct messages from members of a server the bot is in, then try again.',
  sign_out_others_failed:        'Could not sign out your other sessions. Please try again.',
  passkey_removed_sign_out_failed: 'Passkey removed, but your other sessions could not be signed out. Use "Sign out other sessions" below to try again.',
};

/**
 * Looks up a `userSettings` page error code in {@link ERROR_MESSAGES}, for use as an EJS template helper.
 * @param key - Error code from the `error` query param.
 * @returns The friendly message, or a generic "An error occurred (<key>)." for an unknown code.
 */
function getFriendlyError(key: string): string {
  return getFriendlyErrorMessage(ERROR_MESSAGES, key);
}

// GET /user/settings

/**
 * GET /user/settings — renders the logged-in user's settings page, including their
 * Twitch connection status, EventSub config, registered passkeys, and any
 * `error`/`success` query-param banner from a prior redirect.
 * @param req - Express request; reads `req.session.user`, `error`, `success`, and
 *   `expected` query params.
 * @param res - Express response; renders the `userSettings` view, or a 500 error
 *   page if loading the user/streamer record fails.
 */
router.get('/', requireAuth, csrfProtection, async (req, res) => {
  try {
    const discordId = getSessionUser(req).discordId;
    const [dbUser, streamer, passkeys] = await Promise.all([
      findUser(discordId),
      getStreamerByDiscordId(discordId),
      listPasskeysForUser(discordId),
    ]);

    const errorKey = filterQueryParam(req.query.error, KNOWN_ERRORS);
    const expectedAccount = (() => {
      if (errorKey !== 'eventsub_wrong_account') return undefined;
      const expected = req.query.expected;
      return typeof expected === 'string' && streamer?.twitch_name?.toLowerCase() === expected.toLowerCase() ? streamer.twitch_name : undefined;
    })();

    // Strip decrypted OAuth tokens — the template only needs a boolean.
    const isConnected = !!(streamer?.eventsub_access_token);
    const safeStreamer = streamer
      ? { ...streamer, eventsub_access_token: null, eventsub_refresh_token: null }
      : null;

    const needsReconnect = isConnected && !!streamer.twitch_name && hasAuthFailedSubs(streamer.twitch_name);
    // Separate from needsReconnect: a token that only lacks, say, `clips:edit` still manages rewards and notifications.
    const missingScopes = isConnected ? await missingScopeLabels(streamer) : [];

    renderView(res, 'userSettings', {
      user: req.session.user,
      dbUser,
      streamer: safeStreamer,
      isConnected,
      needsReconnect,
      missingScopes,
      passkeys,
      csrfToken: req.csrfToken(),
      error: errorKey,
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
      successExpectedAccount: expectedAccount,
      getFriendlyError,
    });
  } catch (err) {
    log.error('User settings page error:', err);
    renderError(res, 500, 'Failed to load settings page.', req.session.user);
  }
});

/**
 * Loads the streamer record for a Discord user and checks they're allowed to manage
 * EventSub, i.e. they have a streamer record and the Twitch bot is enabled for them.
 * @param discordId - The logged-in user's Discord ID.
 * @returns The streamer on success, or the `?error=` code to redirect with
 *   (`no_streamer_record` or `eventsub_not_bot_enabled`).
 */
export async function findBotEnabledStreamer(
  discordId: string,
): Promise<{ streamer: DbStreamerEventSub } | { error: 'no_streamer_record' | 'eventsub_not_bot_enabled' }> {
  const [dbUser, streamer] = await Promise.all([
    findUser(discordId),
    getStreamerByDiscordId(discordId),
  ]);

  if (!streamer) return { error: 'no_streamer_record' };
  if (!dbUser?.is_twitch_bot_enabled) return { error: 'eventsub_not_bot_enabled' };
  return { streamer };
}

// GET /user/twitch-connect — initiates Twitch OAuth for the logged-in user

/**
 * GET /user/twitch-connect — starts the Twitch OAuth flow for the logged-in user's
 * streamer record. Stores the OAuth state and streamer ID on the session, then
 * redirects to Twitch's authorize URL.
 * @param req - Express request; reads `req.session.user` and writes
 *   `eventsubOAuthState` and `eventsubStreamerId` to the session for the callback.
 * @param res - Express response; redirects to id.twitch.tv's OAuth2 authorize endpoint
 *   on success, or to `/user/settings?error=<code>` if the user has no streamer record,
 *   the Twitch bot isn't enabled for them, EventSub config is missing, or an
 *   unexpected error occurs (`error=eventsub_config_failed`).
 */
router.get('/twitch-connect', requireAuth, async (req, res) => {
  try {
    const result = await findBotEnabledStreamer(getSessionUser(req).discordId);
    if ('error' in result) return res.redirect(`/user/settings?error=${result.error}`);
    const { streamer } = result;

    if (!TWITCH_CLIENT_ID || !TWITCH_EVENTSUB_REDIRECT_URI || !EVENTSUB_TOKEN_SECRET) {
      log.error('TWITCH_CLIENT_ID, TWITCH_EVENTSUB_REDIRECT_URI, or EVENTSUB_TOKEN_SECRET is not configured');
      return res.redirect('/user/settings?error=eventsub_config_failed');
    }

    const state = randomBytes(16).toString('hex');
    req.session.eventsubOAuthState = { value: state, expiresAt: Date.now() + 10 * 60 * 1000 };
    req.session.eventsubStreamerId = streamer.id;

    const params = new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      redirect_uri: TWITCH_EVENTSUB_REDIRECT_URI,
      response_type: 'code',
      scope: TWITCH_OAUTH_SCOPE,
      state,
      force_verify: 'true',
    });

    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params.toString()}`);
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Twitch connect error:', err, basePath: '/user/settings', errorCode: 'eventsub_config_failed' });
  }
});

// POST /user/twitch-disconnect

/**
 * POST /user/twitch-disconnect — clears the logged-in user's stored Twitch OAuth
 * token and reloads EventSub subscriptions so the disconnect takes effect immediately.
 * @param req - Express request; reads `req.session.user.discordId`.
 * @param res - Express response; redirects to `/user/settings` on success, or to
 *   `/user/settings?error=<code>` if the user has no streamer record
 *   (`error=no_streamer_record`) or the token clear fails (`error=eventsub_disconnect_failed`).
 */
router.post('/twitch-disconnect', requireAuth, csrfProtection, async (req, res) => {
  try {
    const discordId = getSessionUser(req).discordId;
    const streamer = await getStreamerByDiscordId(discordId);
    if (!streamer) return res.redirect('/user/settings?error=no_streamer_record');

    await withRewardsReleased([streamer.id], () => withTokenLock(streamer.id, () => clearStreamerToken(streamer.id)));
    reloadEventSubSubscriptions();
    res.redirect('/user/settings');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'EventSub disconnect error:', err, basePath: '/user/settings', errorCode: 'eventsub_disconnect_failed' });
  }
});

// POST /user/settings/sign-out-other-sessions

/**
 * POST /user/settings/sign-out-other-sessions — ends every other web panel session of the signed-in
 * user (#1058), keeping this one signed in under a new session ID (see `signOutOtherSessions`).
 * @param req - Express request; requires an authenticated session and CSRF token.
 * @param res - Express response; redirects to `/user/settings?success=signed_out_others`, or to
 *   `/user/settings?error=sign_out_others_failed` if the sign-out fails.
 */
router.post('/sign-out-other-sessions', requireAuth, csrfProtection, async (req, res) => {
  try {
    await signOutOtherSessions(req);
    res.redirect('/user/settings?success=signed_out_others');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Sign out other sessions error:', err, basePath: '/user/settings', errorCode: 'sign_out_others_failed' });
  }
});

const EVENTSUB_MESSAGE_MAX_LENGTH = 500;
const EVENTSUB_MESSAGE_FIELDS = ['follow_message', 'sub_message', 'resub_message', 'giftsub_message', 'raid_message'] as const;

/**
 * Checks whether any submitted EventSub message template exceeds the length limit.
 * @param body - The parsed `POST /user/eventsub-config` form body.
 * @returns True if at least one message field is longer than {@link EVENTSUB_MESSAGE_MAX_LENGTH} once trimmed.
 */
export function hasOverlongMessage(body: Record<string, string | undefined>): boolean {
  return EVENTSUB_MESSAGE_FIELDS.some((field) => trimField(body[field]).length > EVENTSUB_MESSAGE_MAX_LENGTH);
}

/**
 * Builds the EventSub config to save from a submitted form body. Inputs are disabled in the UI
 * when Twitch is disconnected, so those keys are absent from the POST body — any field missing
 * from `body` falls back to the existing saved config (then to a default) instead of being wiped.
 * When connected, the checkboxes are enabled and an unticked one is simply omitted from the body,
 * so a missing checkbox key then means unchecked rather than "keep the saved value". A message
 * that is present but blank falls back to its default.
 * @param body - The parsed `POST /user/eventsub-config` form body.
 * @param current - The streamer's currently saved config, or null if none exists yet.
 * @param isConnected - Whether the streamer has a Twitch connection, i.e. whether the form's
 *   inputs were enabled when it was submitted.
 * @returns The merged config.
 */
export function buildEventSubConfig(
  body: Record<string, string | undefined>, current: EventSubConfig | null, isConnected: boolean,
): EventSubConfig {
  /**
   * Checkbox value if the form's inputs were enabled (a missing key is unticked), else the saved value, else unchecked.
   * @param key - Boolean config field to resolve.
   * @returns Whether the field is enabled.
   */
  const flag = (key: keyof EventSubConfig): boolean =>
    key in body || isConnected ? parseCheckboxField(body[key]) : Boolean(current?.[key]);
  /**
   * Resolves a message field. When the key was submitted, its trimmed value is used, or
   * `fallback` if it was blank. When the key is absent, the saved message is kept, or
   * `fallback` if none was saved.
   * @param key - Message config field to resolve.
   * @param fallback - Default message used when nothing usable was submitted or saved.
   * @returns The message to save.
   */
  const msg = (key: keyof EventSubConfig, fallback: string): string =>
    key in body ? (trimField(body[key]) || fallback) : ((current?.[key] as string | undefined) ?? fallback);

  return {
    follow_enabled:  flag('follow_enabled'),
    follow_message:  msg('follow_message',  'Thanks {display_name} for the follow!'),
    sub_enabled:     flag('sub_enabled'),
    sub_message:     msg('sub_message',     'Thanks {display_name} for subscribing! ({tier_name})'),
    resub_message:   msg('resub_message',   'Thanks {display_name} for {months} months! ({tier_name})'),
    giftsub_message: msg('giftsub_message', '{gifter_display} gifted {count} sub(s) to the community!'),
    raid_enabled:    flag('raid_enabled'),
    raid_message:    msg('raid_message',    'Welcome raiders from {from_display}! Thank you for the {viewers} person raid!'),
    raid_shoutout_enabled: flag('raid_shoutout_enabled'),
  };
}

// POST /user/eventsub-config

/**
 * POST /user/eventsub-config — saves the logged-in user's EventSub notification
 * config (follow/sub/resub/giftsub/raid toggles, the independent raid-shoutout
 * toggle, and message templates), falling back to existing values for any field
 * omitted from the body, then reloads EventSub subscriptions.
 * @param req - Express request; reads `req.session.user.discordId` and the
 *   notification-config fields from `req.body`.
 * @param res - Express response; redirects to `/user/settings` on success, or to
 *   `/user/settings?error=<code>` if the user has no streamer record
 *   (`error=no_streamer_record`), the Twitch bot isn't enabled for them
 *   (`error=eventsub_not_bot_enabled`), a message field exceeds the length limit, or
 *   saving fails (`error=eventsub_config_failed`).
 */
router.post('/eventsub-config', requireAuth, csrfProtection, async (req, res) => {
  try {
    const result = await findBotEnabledStreamer(getSessionUser(req).discordId);
    if ('error' in result) return res.redirect(`/user/settings?error=${result.error}`);
    const { streamer } = result;

    const body = req.body as Record<string, string | undefined>;
    if (hasOverlongMessage(body)) return res.redirect('/user/settings?error=eventsub_config_failed');

    const config = buildEventSubConfig(body, streamer.config, !!streamer.eventsub_access_token);
    await saveEventConfig(streamer.id, config);
    reloadEventSubSubscriptions();
    res.redirect('/user/settings');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'EventSub config save error:', err, basePath: '/user/settings', errorCode: 'eventsub_config_failed' });
  }
});

export default router;
