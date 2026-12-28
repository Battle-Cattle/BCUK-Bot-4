import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import {
  getStreamerById, saveStreamerToken, initEventConfig, initAlertConfigs, deleteRewardOfflinePauseRows, adoptViewerWelcomeAccount, type DbStreamerEventSub,
} from '../../db';
import { withRewardsReleased } from '../../twitch/rewardOfflinePauseRelease';
import { withTokenLock } from '../../twitch/twitchUserTokens';
import { resyncWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { exchangeCode, getUserFromToken } from '../../twitch/twitchUserTokens';
import { TWITCH_EVENTSUB_REDIRECT_URI } from '../../shared/config';
import { reloadEventSubSubscriptions } from '../../twitch/eventsub/twitchEventSub';
import { clearAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { logAndRedirectError } from './errorHandling';
import { oauthStateMatches } from '../csrf';

const log = createLogger('Web');
const router = Router();

type OAuthCallbackCheck =
  | { ok: true; code: string; streamerId: number; redirectUri: string }
  | { ok: false; errorCode: 'eventsub_oauth_denied' | 'eventsub_oauth_state_mismatch' | 'eventsub_config_failed' };

/**
 * Validates the pre-token-exchange parts of the EventSub OAuth callback: Twitch didn't deny
 * authorization, the code/state/session values are all present, the returned state matches the
 * stored one and hasn't expired, and the redirect URI is configured.
 * @param query - The callback's `code`/`state`/`error` query params.
 * @param storedOAuth - The OAuth state stored in the session when the flow started.
 * @param streamerId - The streamer id stored in the session when the flow started.
 * @returns The values needed to continue the flow, or the error code to redirect with.
 */
export function validateOAuthCallback(
  query: { code?: string; state?: string; error?: string },
  storedOAuth: { value: string; expiresAt: number } | undefined,
  streamerId: number | undefined,
): OAuthCallbackCheck {
  if (query.error) {
    log.warn(`EventSub OAuth denied: ${query.error}`);
    return { ok: false, errorCode: 'eventsub_oauth_denied' };
  }
  const { code, state } = query;
  if (!code || !state || !storedOAuth || !streamerId) return { ok: false, errorCode: 'eventsub_oauth_state_mismatch' };
  if (!oauthStateMatches(state, storedOAuth.value) || Date.now() > storedOAuth.expiresAt) {
    return { ok: false, errorCode: 'eventsub_oauth_state_mismatch' };
  }
  if (!TWITCH_EVENTSUB_REDIRECT_URI) {
    log.error('TWITCH_EVENTSUB_REDIRECT_URI is not configured');
    return { ok: false, errorCode: 'eventsub_config_failed' };
  }
  return { ok: true, code, streamerId, redirectUri: TWITCH_EVENTSUB_REDIRECT_URI };
}

/**
 * Checks that the Twitch account that completed OAuth is the streamer's configured channel.
 * @param expectedName - The streamer record's `twitch_name`, or null if unset.
 * @param actualLogin - The login of the Twitch account the token belongs to.
 * @returns True only if the streamer has a Twitch name and it matches `actualLogin` (case-insensitive).
 */
export function isExpectedTwitchAccount(expectedName: string | null, actualLogin: string): boolean {
  return !!expectedName && expectedName.toLowerCase() === actualLogin.toLowerCase();
}

/**
 * Picks the scopes to store with a freshly connected token.
 * @param validated - Scopes the validate call reported, or null when it listed none.
 * @param issued - Scopes the token response listed, if any.
 * @returns The granted scopes, or null (never undefined) when neither lists any, so a reconnect can't inherit the old token's scopes.
 */
function grantedScopes(validated: string[] | null, issued: string[] | undefined): string[] | null {
  return validated ?? issued ?? null;
}

/**
 * Saves a new connection's tokens. When the row was connected to a different Twitch account, the rewards the offline
 * pause paused on that account are unpaused with its token first, and its ledger rows are then dropped, unless rewards left
 * paused couldn't be logged.
 * A connect that started before the streamer moved to another channel saves nothing: the row is read again
 * before any reward is released, and the save itself only matches the channel it is for.
 * @param streamer - The streamer row as it is before the save.
 * @param login - Login of the account being connected.
 * @param token - The new connection's tokens.
 * @returns False when the streamer's channel is no longer that account's, so nothing was saved.
 */
async function saveConnection(
  streamer: DbStreamerEventSub, login: string, token: Parameters<typeof saveStreamerToken>[1],
): Promise<boolean> {
  const current = await getStreamerById(streamer.id);
  if (!current || !isExpectedTwitchAccount(current.twitch_name, login)) return false;
  const save = (): Promise<boolean> => withTokenLock(streamer.id, () => saveStreamerToken(streamer.id, token, login));
  // The row as it is now: another callback may have connected an account since the one passed in was read.
  if (!current.twitch_user_id || current.twitch_user_id === token.twitchUserId) return save();
  let saved = false;
  await withRewardsReleased([streamer.id], async (recorded) => {
    saved = await save();
    if (!saved) return;
    if (!recorded) return log.warn(`Kept the old account's offline pause rows of streamer ${streamer.id}: they couldn't be logged.`);
    await deleteRewardOfflinePauseRows(streamer.id).catch((err: unknown) => {
      log.error(`Could not drop the old account's offline pause rows of streamer ${streamer.id}:`, err);
    });
  });
  return saved;
}

/**
 * Deletes the viewer welcomes of any other Twitch account the row held them for. Connecting again retries a failure.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the account just connected.
 */
async function retireOtherAccountsWelcomes(streamerId: number, twitchUserId: string): Promise<void> {
  if (await adoptViewerWelcomeAccount(streamerId, twitchUserId)) {
    log.info(`Deleted the old Twitch account's viewer welcomes of streamer ${streamerId}`);
  }
}

/**
 * Sets up everything a newly saved connection needs.
 * @param streamerId - The streamer's `streamer.id`.
 * @param account - Login and Twitch user ID of the account connected.
 */
async function activateConnection(streamerId: number, account: { login: string; id: string }): Promise<void> {
  await initEventConfig(streamerId);
  await initAlertConfigs(streamerId);
  clearAuthFailedSubs(account.login.toLowerCase());
  reloadEventSubSubscriptions();
  // Last, so a failure here leaves the new connection fully set up.
  await retireOtherAccountsWelcomes(streamerId, account.id);
  // Not awaited: it can take several Twitch calls, and the streamer is waiting for the redirect.
  void resyncWelcomeReward(streamerId);
}

// GET /auth/twitch/eventsub/callback
// No requireAuth — Twitch redirects here outside the normal session flow.
// CSRF is handled via the session state set during OAuth initiation.

/**
 * GET /auth/twitch/eventsub/callback — completes the Twitch OAuth flow started by
 * `/user/twitch-connect`. Validates the OAuth state and streamer ownership, exchanges
 * the code for tokens, verifies the connecting Twitch account matches the expected
 * streamer login, saves the token, initializes the chat-message EventSub config and the
 * alerts-overlay config (`initAlertConfigs`), and reloads subscriptions.
 * @param req - Express request; reads `code`/`state`/`error` query params and the
 *   stored `eventsubOAuthState`/`eventsubStreamerId` session values.
 * @param res - Express response; redirects to `/user/settings?success=twitch_connected`
 *   on success, or to `/user/settings?error=<code>` if Twitch denied authorization
 *   (`error=eventsub_oauth_denied`), the OAuth state/streamer is missing or mismatched
 *   (`error=eventsub_oauth_state_mismatch`), config is missing (`error=eventsub_config_failed`),
 *   the streamer record can't be found (`error=invalid_id`), the token exchange fails
 *   (`error=eventsub_token_invalid`), the connecting account doesn't match the expected
 *   streamer (`error=eventsub_wrong_account`), or any other error occurs
 *   (`error=eventsub_config_failed`).
 */
router.get('/twitch/eventsub/callback', async (req, res) => {
  const { code, state, error } = req.query as Record<string, string | undefined>;

  const storedOAuth = req.session.eventsubOAuthState;
  const streamerId = req.session.eventsubStreamerId;

  // Clear state from session immediately to prevent replay — even on OAuth errors.
  delete req.session.eventsubOAuthState;
  delete req.session.eventsubStreamerId;

  const checked = validateOAuthCallback({ code, state, error }, storedOAuth, streamerId);
  if (!checked.ok) return res.redirect(`/user/settings?error=${checked.errorCode}`);

  try {
    const streamer = await getStreamerById(checked.streamerId);
    if (!streamer) return res.redirect('/user/settings?error=invalid_id');

    // If there is an authenticated session user, verify they own this streamer record before
    // consuming the one-time OAuth code. Prevents a shared-browser scenario where a different
    // user completes another's OAuth flow.
    const sessionUser = req.session.user;
    if (sessionUser && streamer.discord_id !== sessionUser.discordId) {
      log.warn(`EventSub OAuth user mismatch: session user ${sessionUser.discordId} does not own streamer ${checked.streamerId}`);
      return res.redirect('/user/settings?error=eventsub_oauth_state_mismatch');
    }

    const tokens = await exchangeCode(checked.code, checked.redirectUri);
    const twitchUser = await getUserFromToken(tokens.access_token);
    if (!twitchUser) return res.redirect('/user/settings?error=eventsub_token_invalid');

    if (!isExpectedTwitchAccount(streamer.twitch_name, twitchUser.login)) {
      log.warn(`EventSub OAuth mismatch: expected ${streamer.twitch_name ?? 'unknown'}, got ${twitchUser.login}`);
      return res.redirect(`/user/settings?error=eventsub_wrong_account&expected=${encodeURIComponent(streamer.twitch_name ?? '')}`);
    }

    const expiryMs = tokens.expires_in != null ? Date.now() + tokens.expires_in * 1000 - 60_000 : null;
    const saved = await saveConnection(streamer, twitchUser.login, {
      twitchUserId: twitchUser.id,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiryMs,
      scopes: grantedScopes(twitchUser.scopes, tokens.scope),
    });
    if (saved) {
      await activateConnection(checked.streamerId, twitchUser);
      log.info(`EventSub OAuth connected for ${streamer.twitch_name}`);
      res.redirect('/user/settings?success=twitch_connected');
    } else {
      log.warn(`EventSub OAuth for streamer ${checked.streamerId} is out of date: its channel changed meanwhile`);
      res.redirect('/user/settings?error=eventsub_wrong_account');
    }
  } catch (err) {
    logAndRedirectError({
      res, log, logLabel: 'EventSub OAuth callback error:', err, basePath: '/user/settings', errorCode: 'eventsub_config_failed',
    });
  }
});

export default router;
