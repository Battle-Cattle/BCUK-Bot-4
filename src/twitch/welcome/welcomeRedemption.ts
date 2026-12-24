// Turns a redemption of a streamer's welcome reward (#1513) into a stored message, or a refund. Called from
// `handleRedemption`: the verdict is reached before the dashboard record is written, so rejected text stays off
// the feed, and it is carried out before the redemption is marked handled.
import { getViewerWelcomeSettings, saveRedeemedViewerWelcome, getStreamerById, markRedemptionEffect } from '../../db';
import { createLogger } from '../../shared/logger';
import { getValidToken } from '../twitchUserTokens';
import {
  updateRedemptionStatus, TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError,
} from '../twitchRewardsApi';
import { checkWelcomeMessage, type WelcomeMessageCheck, type WelcomeMessageProblem } from './welcomeMessageValidation';

const log = createLogger('WelcomeRedemption');

/** The parts of a redemption this module reads. */
export interface WelcomeRedemptionEvent {
  id: string;
  user_id: string;
  user_login: string;
  user_name: string;
  reward: { id: string };
  user_input: string;
  /** ISO 8601 time the viewer redeemed the reward. */
  redeemed_at: string;
  /** Twitch user ID of the channel it was redeemed in. */
  broadcaster_user_id: string;
}

/** The verdict on one welcome reward redemption: the message to store, or why to refund it. */
export type WelcomeVerdict =
  | WelcomeMessageCheck
  | { ok: false; problem: WelcomeMessageProblem | 'disabled' | 'refunded_earlier' | 'former_channel' };

/**
 * The verdict that doesn't depend on the switch, reward or validation rules.
 * @param event - The redemption.
 * @param connectedAccountId - The streamer's connected Twitch account, or null while disconnected.
 * @param decided - The verdict an earlier attempt stored, if any.
 * @returns That verdict, or null when one still has to be worked out.
 */
function settledVerdict(
  event: WelcomeRedemptionEvent, connectedAccountId: string | null, decided: 'accepted' | 'refunded' | null,
): WelcomeVerdict | null {
  if (connectedAccountId !== null && connectedAccountId !== event.broadcaster_user_id) return { ok: false, problem: 'former_channel' };
  if (decided === 'accepted') return { ok: true, message: event.user_input.trim() };
  return decided === 'refunded' ? { ok: false, problem: 'refunded_earlier' } : null;
}

/**
 * Decides what to do with a redemption. A welcome reward's verdict is stored before it is returned, so a retry
 * reaches the same one whatever the switch, reward or validation rules say by then.
 * A redemption from a channel the streamer has moved away from is neither stored nor refunded, whichever
 * reward it is of: the old welcome reward is forgotten by then, and its text must not be shown unchecked.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @param decided - The verdict an earlier attempt stored, if any.
 * @returns Null when the redemption isn't of the streamer's welcome reward, else the verdict.
 * @throws If a new verdict can't be stored.
 */
export async function assessWelcomeRedemption(
  event: WelcomeRedemptionEvent,
  streamerId: number,
  decided: 'accepted' | 'refunded' | null = null,
): Promise<WelcomeVerdict | null> {
  const settings = await getViewerWelcomeSettings(streamerId);
  if (!settings) return null;
  const settled = settledVerdict(event, settings.connectedAccountId, decided);
  if (settled) return settled;
  if (settings.rewardId !== event.reward.id) return null;
  // Welcomes the connected account hasn't taken over can't be posted, so the viewer gets their points back.
  const verdict: WelcomeVerdict = settings.enabled && settings.ownsWelcomes ? checkWelcomeMessage(event.user_input) : { ok: false, problem: 'disabled' };
  await markRedemptionEffect(event.id, streamerId, verdict.ok ? 'welcome_accepted' : 'welcome_refunded');
  return verdict;
}

/**
 * Carries out a verdict: stores an accepted message and fulfils the redemption, or cancels a rejected one,
 * which refunds the viewer. Nothing is stored or sent to Twitch once the streamer has changed account.
 * @param verdict - What {@link assessWelcomeRedemption} decided; null does nothing.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns True when the redemption's live effects (overlay, companion app) may follow.
 * @throws If the message can't be stored, or a refund fails in a way a retry could fix.
 */
export async function settleWelcomeRedemption(
  verdict: WelcomeVerdict | null, event: WelcomeRedemptionEvent, streamerId: number,
): Promise<boolean> {
  if (!verdict) return true;
  if (!verdict.ok) {
    if (verdict.problem === 'former_channel') {
      log.warn(`Redemption ${event.id} is from a channel the streamer has since left; leaving it in that queue`);
      return false;
    }
    log.info(`Refunding welcome redemption ${event.id} from ${event.user_login}: ${verdict.problem}`);
    await refund(event, streamerId);
    return false;
  }
  const saved = await saveRedeemedViewerWelcome(streamerId, {
    twitchUserId: event.user_id,
    twitchLogin: event.user_login,
    displayName: event.user_name,
    message: verdict.message,
    redeemedAt: redeemedAt(event),
  }, event.broadcaster_user_id);
  if (!saved) {
    log.warn(`Welcome redemption ${event.id} was not stored: the streamer changed Twitch account`);
    return false;
  }
  // Best-effort: the message is stored, so a redemption left in the queue costs the viewer nothing.
  try {
    await setStatus(event, streamerId, 'FULFILLED');
  } catch (err) {
    log.warn(`Could not mark welcome redemption ${event.id} fulfilled:`, err);
  }
  return true;
}

/**
 * Reads when the viewer redeemed. An unreadable time counts as now: only a live notification can carry one
 * (reconciliation skips such rows), and that redemption has just happened.
 * @param event - The redemption.
 * @returns When it was redeemed.
 */
function redeemedAt(event: WelcomeRedemptionEvent): Date {
  const at = Date.parse(event.redeemed_at);
  if (Number.isFinite(at)) return new Date(at);
  log.warn(`Redemption ${event.id} has no readable redeemed_at; using the current time`);
  return new Date();
}

/**
 * Sets the redemption's status on Twitch.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @param status - `FULFILLED`, or `CANCELED` to refund.
 * @throws If there is no usable broadcaster token, or Twitch refuses or can't be reached.
 */
async function setStatus(event: WelcomeRedemptionEvent, streamerId: number, status: 'FULFILLED' | 'CANCELED'): Promise<void> {
  const streamer = await getStreamerById(streamerId);
  const token = streamer ? await getValidToken(streamer) : null;
  // A token for another account than the redemption's channel is no use for it.
  if (streamer?.twitch_user_id !== event.broadcaster_user_id || !token) throw new Error(`No usable broadcaster token for streamer ${streamerId}`);
  await updateRedemptionStatus(streamer.twitch_user_id, event.reward.id, event.id, status, token);
}

/**
 * Cancels a rejected redemption. One that is no longer unfulfilled (a retry after an earlier cancel, or one
 * resolved by hand) is left as it is.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @throws On a failure a retry could fix.
 */
async function refund(event: WelcomeRedemptionEvent, streamerId: number): Promise<void> {
  try {
    await setStatus(event, streamerId, 'CANCELED');
  } catch (err) {
    if (err instanceof TwitchRedemptionNotFoundError) return;
    // A 403 is for good, so retrying would only hold up the redemption's other effects. A 401 is retried:
    // reconnecting the account fixes it.
    if (err instanceof TwitchRewardUnsupportedError) {
      log.error(`Could not refund welcome redemption ${event.id}:`, err);
      return;
    }
    throw err;
  }
}
