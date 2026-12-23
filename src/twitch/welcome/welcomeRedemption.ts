// Turns a redemption of a streamer's welcome reward (#1513) into a stored message, or a refund. Called from
// `handleRedemption`: the verdict is reached before the dashboard record is written, so rejected text stays off
// the feed, and it is carried out before the redemption is marked handled.
import { getViewerWelcomeSettings, saveRedeemedViewerWelcome, getStreamerById } from '../../db';
import { createLogger } from '../../shared/logger';
import { getValidToken } from '../twitchUserTokens';
import {
  updateRedemptionStatus, TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError, TwitchRewardAuthError,
} from '../twitchRewardsApi';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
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
}

/** The verdict on one welcome reward redemption: the message to store, or why to refund it. */
export type WelcomeVerdict = WelcomeMessageCheck | { ok: false; problem: WelcomeMessageProblem | 'disabled' };

/**
 * Decides what to do with a redemption, without changing anything.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Null when the redemption isn't of the streamer's welcome reward, else the verdict.
 */
export async function assessWelcomeRedemption(event: WelcomeRedemptionEvent, streamerId: number): Promise<WelcomeVerdict | null> {
  const settings = await getViewerWelcomeSettings(streamerId);
  if (settings?.rewardId !== event.reward.id) return null;
  if (!settings.enabled) return { ok: false, problem: 'disabled' };
  return checkWelcomeMessage(event.user_input);
}

/**
 * Carries out a verdict: stores an accepted message and fulfils the redemption, or cancels a rejected one,
 * which refunds the viewer.
 * @param verdict - What {@link assessWelcomeRedemption} decided; null does nothing.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @throws If the message can't be stored, or a refund fails in a way a retry could fix.
 */
export async function settleWelcomeRedemption(verdict: WelcomeVerdict | null, event: WelcomeRedemptionEvent, streamerId: number): Promise<void> {
  if (!verdict) return;
  if (!verdict.ok) {
    log.info(`Refunding welcome redemption ${event.id} from ${event.user_login}: ${verdict.problem}`);
    await refund(event, streamerId);
    return;
  }
  await saveRedeemedViewerWelcome(streamerId, {
    twitchUserId: event.user_id,
    twitchLogin: event.user_login,
    displayName: event.user_name,
    message: verdict.message,
    redeemedAt: redeemedAt(event),
  });
  // Best-effort: the message is stored, so a redemption left in the queue costs the viewer nothing.
  try {
    await setStatus(event, streamerId, 'FULFILLED');
  } catch (err) {
    log.warn(`Could not mark welcome redemption ${event.id} fulfilled:`, err);
  }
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
  if (!streamer?.twitch_user_id || !token) throw new Error(`No usable broadcaster token for streamer ${streamerId}`);
  await updateRedemptionStatus(streamer.twitch_user_id, event.reward.id, event.id, status, token);
}

/**
 * Cancels a rejected redemption and takes its increment back off the reward's dynamic price. A redemption that
 * is no longer unfulfilled (a retry after an earlier cancel, or one resolved by hand) is left as it is.
 * @param event - The redemption.
 * @param streamerId - The streamer's `streamer.id`.
 * @throws On a failure a retry could fix.
 */
async function refund(event: WelcomeRedemptionEvent, streamerId: number): Promise<void> {
  try {
    await setStatus(event, streamerId, 'CANCELED');
  } catch (err) {
    if (err instanceof TwitchRedemptionNotFoundError) return;
    // Twitch refuses these for good, so retrying would only hold up the redemption's other effects.
    if (err instanceof TwitchRewardUnsupportedError || err instanceof TwitchRewardAuthError) {
      log.error(`Could not refund welcome redemption ${event.id}:`, err);
      return;
    }
    throw err;
  }
  try {
    await revertRedemptionPricing(streamerId, event.reward.id, redeemedAt(event).getTime());
  } catch (err) {
    log.error(`Failed to revert dynamic pricing for refunded redemption ${event.id}:`, err);
  }
}
