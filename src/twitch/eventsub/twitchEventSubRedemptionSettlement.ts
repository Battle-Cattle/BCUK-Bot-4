// Settles a redemption that was waiting on companion confirmation (see
// twitchEventSubRedemptionAcks.ts, which decides when): marks it FULFILLED on Twitch, or cancels
// it (refunding the viewer) and takes its increment back off the reward's dynamic price.
// `claimRedemptionAck` only matches a pending row, so the first resolution wins and the rest are
// no-ops. A refund holds the row as `refunding` until Twitch has answered, so a crash mid-refund
// leaves it for the startup sweep.
//
// Twitch only lets an app fulfil or cancel redemptions of rewards it created, and only while
// they're UNFULFILLED, so these rewards must not skip the request queue (the Channel Points page
// turns that off when confirmation is switched on).
import {
  claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund, getStreamerById,
  type PendingRedemptionAck, type RedemptionRefundReason,
} from '../../db';
import { createLogger } from '../../shared/logger';
import { getValidToken } from '../twitchUserTokens';
import { updateRedemptionStatus, TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError, TwitchRewardAuthError } from '../twitchRewardsApi';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
import { twitchRuntimeRegistry } from './twitchEventSubRuntime';

const log = createLogger('RedemptionSettlement');

/** Delay between attempts to mark a confirmed redemption FULFILLED on Twitch. */
const FULFIL_RETRY_DELAY_MS = 30_000;

/** Chat wording for each refund reason. */
const REFUND_REASON_TEXT: Record<RedemptionRefundReason, string> = {
  no_companion: "the streamer's companion app isn't connected",
  companion_error: "the streamer's companion app couldn't run it",
  no_ack: "the streamer's companion app didn't respond",
  restart: 'the bot restarted',
};

/**
 * Looks up the broadcaster's Twitch id and a valid token for a redemption's streamer.
 * @param ack - The claimed redemption.
 * @returns The broadcaster's Twitch user id and token, or null when there's no usable token.
 * @throws If the streamer or token lookup fails.
 */
async function getBroadcasterAuth(ack: PendingRedemptionAck): Promise<{ broadcasterId: string; token: string } | null> {
  const streamer = await getStreamerById(ack.streamerId);
  const token = streamer ? await getValidToken(streamer) : null;
  if (!streamer?.twitch_user_id || !token) return null;
  return { broadcasterId: streamer.twitch_user_id, token };
}

/**
 * Sets a claimed redemption's status on Twitch.
 * @param ack - The claimed redemption.
 * @param status - `FULFILLED` or `CANCELED`.
 * @param notFoundMeansDone - Count Twitch's "no longer unfulfilled" answer as success, for a refund
 *   resumed after a crash, where the first attempt may already have cancelled it.
 * @param onRequestSent - Called just before the status request goes to Twitch, after the streamer
 *   and token lookups, so the caller can tell a request whose outcome is unknown from a lookup
 *   that failed before anything was sent.
 * @returns Null on success, or why Twitch refused for good (no usable broadcaster token, the
 *   reward wasn't created by this app, or the redemption is no longer unfulfilled).
 * @throws On a transient failure (network, 5xx), so the caller can retry (releasing a fresh claim first).
 */
async function setTwitchRedemptionStatus(
  ack: PendingRedemptionAck,
  status: 'FULFILLED' | 'CANCELED',
  notFoundMeansDone = false,
  onRequestSent?: () => void,
): Promise<string | null> {
  const auth = await getBroadcasterAuth(ack);
  if (!auth) return 'No valid broadcaster token';
  try {
    onRequestSent?.();
    await updateRedemptionStatus(auth.broadcasterId, ack.twitchRewardId, ack.redemptionId, status, auth.token);
    return null;
  } catch (err) {
    if (notFoundMeansDone && err instanceof TwitchRedemptionNotFoundError) {
      log.info(`Redemption ${ack.redemptionId} is no longer unfulfilled on Twitch; treating the recovered ${status} as done`);
      return null;
    }
    const permanent = err instanceof TwitchRedemptionNotFoundError
      || err instanceof TwitchRewardUnsupportedError
      || err instanceof TwitchRewardAuthError;
    if (permanent) return err.message;
    throw err;
  }
}

/**
 * Takes a refunded redemption's increment back off the reward's dynamic price. Best-effort: a
 * failure is logged, and the price simply decays back down over time.
 * @param ack - The refunded redemption.
 */
async function revertPricing(ack: PendingRedemptionAck): Promise<void> {
  try {
    await revertRedemptionPricing(ack.streamerId, ack.twitchRewardId, ack.redeemedAtMs);
  } catch (err) {
    log.error(`Failed to revert dynamic pricing for refunded redemption ${ack.redemptionId}:`, err);
  }
}

/** What this process knows about a refund it has started, kept until the refund's final status is written. */
interface RefundAttempt {
  /**
   * A CANCELED request may have been applied without its response being seen: this process sent
   * one, or the row was left `refunding` by a crash whose process may have. Only then does Twitch's
   * "no longer unfulfilled" answer mean refunded.
   */
  cancelSent: boolean;
  /** Twitch's final answer (null: cancelled; text: refused for good), kept so a failed final write is retried without asking Twitch again. */
  outcome?: { refusal: string | null };
}

/**
 * In-process refund attempts by redemption id. A refund this process has already attempted is judged
 * by that record; the first attempt on a row starts from what the claim says (a row found
 * `refunding` was left by a crash, whose process may have cancelled it).
 */
const refundAttempts = new Map<string, RefundAttempt>();

/**
 * Gets a claimed redemption's refund outcome from Twitch: the one kept from an earlier attempt
 * whose final write failed, or a fresh CANCELED request.
 * @param ack - The claimed redemption.
 * @returns Null if Twitch cancelled it (or already had), else why it refused for good.
 * @throws On a transient Twitch failure; the attempt is remembered, so a retry knows whether a cancel may have gone out.
 */
async function requestRefundOutcome(ack: PendingRedemptionAck): Promise<string | null> {
  const attempt: RefundAttempt = refundAttempts.get(ack.redemptionId) ?? { cancelSent: ack.resumed === true };
  refundAttempts.set(ack.redemptionId, attempt);
  if (attempt.outcome) return attempt.outcome.refusal;
  // A fresh pending row's 404 may be a streamer who fulfilled it by hand, which is not a refund; a
  // failed streamer or token lookup before any request leaves cancelSent as it was.
  const refusal = await setTwitchRedemptionStatus(ack, 'CANCELED', attempt.cancelSent, () => { attempt.cancelSent = true; });
  attempt.outcome = { refusal };
  return refusal;
}

/**
 * Cancels a pending redemption on Twitch, refunding the viewer, takes its increment back off the
 * reward's dynamic price, and tells the viewer in chat when a channel is known. The row is held as
 * `refunding` until Twitch answers, so a crash in between leaves it for the startup sweep. The
 * pricing revert happens even when Twitch refuses the refund for good (recorded as
 * `refund_failed`), since the redemption didn't happen either way, and only after the final
 * status is written, so a recovery can't revert it twice. A transient Twitch failure puts a
 * fresh claim back to pending, and leaves a resumed one `refunding`, then rethrows so the caller can
 * retry (a resumed row's retry runs in recovery mode).
 * @param redemptionId - Twitch's redemption id.
 * @param reason - Why it's being refunded.
 * @param options - The channel for the chat notice, the companion app's error text, and
 *   `recovering` (startup recovery only): also claim a row left `refunding` by a crash; for such a
 *   resumed row, Twitch's "no longer unfulfilled" answer counts as already refunded.
 * @returns True if this call resolved it; false if it was already resolved.
 */
export async function refundRedemption(
  redemptionId: string,
  reason: RedemptionRefundReason,
  options: { channel?: string; errorMessage?: string | null; recovering?: boolean } = {},
): Promise<boolean> {
  const ack = await claimRedemptionAck(redemptionId, {
    status: 'refunding', refundReason: reason, errorMessage: options.errorMessage, recovering: options.recovering,
  });
  // A call that can't claim the row leaves refundAttempts alone: another attempt may own it.
  if (!ack) return false;

  let refusal: string | null;
  try {
    refusal = await requestRefundOutcome(ack);
  } catch (err) {
    // A resumed claim stays `refunding` (the retry is a recovering one, so it can reclaim it); a
    // fresh claim goes back to `pending`. If that release fails too, the row stays `refunding`
    // (retries are recovering, so they reclaim it) and the Twitch error must still propagate.
    if (!ack.resumed) {
      try {
        await releaseRedemptionAck(redemptionId);
      } catch (releaseErr) {
        log.error(`Failed to release the refund claim on redemption ${redemptionId}; the retry will reclaim it:`, releaseErr);
      }
    }
    throw err;
  }
  // If this write fails the row stays `refunding` and the error propagates; the retry is a
  // recovering one, reclaims the row and writes the same outcome without asking Twitch again.
  await finishRedemptionRefund(redemptionId, refusal ? 'refund_failed' : 'refunded', refusal);
  refundAttempts.delete(ack.redemptionId);
  await revertPricing(ack);

  if (refusal) {
    log.warn(`Couldn't refund redemption ${redemptionId} of "${ack.rewardTitle}" (${reason}): ${refusal}`);
    return true;
  }
  log.info(`Refunded ${ack.userLogin}'s "${ack.rewardTitle}" redemption (${reason})`);
  const runtime = twitchRuntimeRegistry.get();
  if (options.channel && runtime) {
    const message = `@${ack.userLogin} your "${ack.rewardTitle}" redemption was refunded: ${REFUND_REASON_TEXT[reason]}.`;
    await runtime.send(options.channel, message).catch((err: unknown) => log.error('Failed to send redemption refund notice:', err));
  }
  return true;
}

/** How many times marking a confirmed redemption FULFILLED on Twitch is tried before giving up. */
const FULFIL_ATTEMPTS = 3;

/**
 * Marks a confirmed redemption FULFILLED on Twitch, retrying a transient failure after
 * FULFIL_RETRY_DELAY_MS, up to FULFIL_ATTEMPTS in all. A permanent refusal (e.g. the streamer
 * already fulfilled it by hand) is only logged. The ledger stays `fulfilled` throughout: the
 * actions already ran, so the viewer must never be refunded from here — giving up only leaves the
 * redemption in the streamer's request queue.
 * @param ack - The fulfilled redemption.
 * @param attempt - This attempt's number, starting at 1.
 * @returns Resolves once this attempt has run (a retry runs later, on its own timer).
 */
async function markFulfilledOnTwitch(ack: PendingRedemptionAck, attempt = 1): Promise<void> {
  try {
    const refusal = await setTwitchRedemptionStatus(ack, 'FULFILLED');
    if (refusal) log.warn(`Couldn't mark redemption ${ack.redemptionId} fulfilled on Twitch: ${refusal}`);
  } catch (err) {
    if (attempt >= FULFIL_ATTEMPTS) {
      log.error(`Gave up marking redemption ${ack.redemptionId} fulfilled on Twitch after ${attempt} attempts:`, err);
      return;
    }
    log.warn(`Couldn't mark redemption ${ack.redemptionId} fulfilled on Twitch; retrying:`, err);
    const timer = setTimeout(() => void markFulfilledOnTwitch(ack, attempt + 1), FULFIL_RETRY_DELAY_MS);
    timer.unref();
  }
}

/**
 * Marks a pending redemption fulfilled, here and on Twitch (see {@link markFulfilledOnTwitch}).
 * @param redemptionId - Twitch's redemption id.
 * @returns True if this call resolved it; false if it was already resolved.
 */
export async function fulfilRedemption(redemptionId: string): Promise<boolean> {
  const ack = await claimRedemptionAck(redemptionId, { status: 'fulfilled' });
  if (!ack) return false;
  refundAttempts.delete(ack.redemptionId); // a refund attempt that lost the race to this resolution is over
  await markFulfilledOnTwitch(ack);
  return true;
}

/** Forgets this process's refund attempts (shutdown and tests). */
export function clearRefundAttempts(): void {
  refundAttempts.clear();
}
