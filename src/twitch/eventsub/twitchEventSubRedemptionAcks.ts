// Companion confirmation for channel-point redemptions. A reward can require the streamer's
// companion app to confirm it ran the reward's actions: its redemptions are recorded `pending`
// and pushed with `ackRequired`, and the app acknowledges over `POST /api/companion/rewards/ack`.
// Success marks the redemption FULFILLED on Twitch. A failure, a missing companion app, or no
// acknowledgement within REDEMPTION_ACK_TIMEOUT_MS cancels it on Twitch (refunding the viewer)
// and takes its increment back off the reward's dynamic price. `claimRedemptionAck` only matches
// a pending row, so whichever of those happens first wins and the rest are no-ops. A refund holds
// the row as `refunding` until Twitch has answered, so a crash mid-refund leaves it for the sweep. While the app is
// still running a long reward's actions it can send progress pings
// (`POST /api/companion/rewards/progress`), each restarting the timeout, up to ACK_MAX_HOLD_MS.
//
// Twitch only lets an app fulfil or cancel redemptions of rewards it created, and only while
// they're UNFULFILLED, so these rewards must not skip the request queue (the Channel Points page
// turns that off when confirmation is switched on).
//
// The timers live in memory (single bot instance, see CLAUDE.md); anything still pending at
// startup (or left `refunding`) lost its timer in the restart and is refunded by
// `sweepPendingRedemptionAcks`.
import {
  claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund, listPendingRedemptionAcks,
  isCompanionConfirmationRequired, recordPendingRedemptionAck, getStreamerById,
  type PendingRedemptionAck, type RedemptionRefundReason,
} from '../../db';
import { ackTimerDelayMs, canExtendAckHold } from '../../shared/ackHold';
import { expectCompanionAcks, forgetCompanionAcks, isFinalCompanionFailure, recordCompanionSuccess } from '../../shared/companionAckRecipients';
import { createLogger } from '../../shared/logger';
import { sweepPendingAcks } from '../../shared/pendingAckSweep';
import { getValidToken } from '../twitchUserTokens';
import { updateRedemptionStatus, TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError, TwitchRewardAuthError } from '../twitchRewardsApi';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
import { companionRuntimeRegistry, twitchRuntimeRegistry, type CompanionRedemptionEvent } from './twitchEventSubRuntime';

const log = createLogger('RedemptionAcks');

/**
 * How long a companion app has to confirm a redemption before the viewer is refunded. The app only
 * acknowledges once every mapped action has finished, and actions can take a while (Delay actions,
 * slow devices), so this is generous. It only applies while an app is connected but silent: no app
 * connected, or a failure the app reports, refunds straight away.
 */
export const REDEMPTION_ACK_TIMEOUT_MS = 3 * 60_000;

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
 * A pending acknowledgement or refund retry: its timer, refund reason and notice channel (if known).
 * `armedAt` (when its acknowledgement timer was first armed) is set only while the redemption still
 * awaits the companion app's acknowledgement; a refund retry has none, so progress pings can't
 * postpone it.
 */
interface PendingAck {
  timer: ReturnType<typeof setTimeout>;
  reason: RedemptionRefundReason;
  channel: string | undefined;
  armedAt?: number;
}

/** Pending acknowledgements and refund retries, by redemption id. */
const pendingAcks = new Map<string, PendingAck>();

/** The redemption fields needed to start waiting for its confirmation. */
export interface ConfirmableRedemption {
  id: string;
  rewardId: string;
  rewardTitle: string;
  userLogin: string;
}

/**
 * Where a redemption stands on companion confirmation: `none` (its reward doesn't require it),
 * `pending` (waiting for the companion app), or `resolved` (a retry of a redemption whose earlier
 * attempt was already fulfilled or refunded — it must not be pushed to the companion app again).
 */
export type RedemptionConfirmation = 'none' | 'pending' | 'resolved';

/**
 * If the redemption's reward requires companion confirmation, records the redemption as pending and
 * arms its refund timer straight away, so every pending row has a timer even if a later step of
 * `handleRedemption` (such as the `handled` write) keeps failing and the redemption is never pushed.
 * Part of `handleRedemption`'s required chain (a DB failure here retries the redemption), and runs
 * after the pricing increment, so a refund always has an increment to take back off. A retry of a
 * redemption already recorded keeps its existing row: still pending, it re-arms the timer; already
 * resolved (e.g. refunded by the timer while the `handled` write kept failing), it arms nothing.
 * @param redemption - The redemption.
 * @param streamerId - DB row id of the streamer.
 * @param channel - The streamer's channel, for the refund notice.
 * @returns Where the redemption stands on confirmation.
 */
export async function prepareRedemptionConfirmation(
  redemption: ConfirmableRedemption, streamerId: number, channel: string,
): Promise<RedemptionConfirmation> {
  if (!(await isCompanionConfirmationRequired(streamerId, redemption.rewardId))) return 'none';
  const pending = await recordPendingRedemptionAck({
    redemptionId: redemption.id,
    streamerId,
    twitchRewardId: redemption.rewardId,
    rewardTitle: redemption.rewardTitle,
    userLogin: redemption.userLogin,
    redeemedAtMs: Date.now(),
  });
  if (!pending) return 'resolved';
  trackRedemptionAck(redemption.id, channel);
  return 'pending';
}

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
  refundAttempts.delete(redemptionId);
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
async function fulfilRedemption(redemptionId: string): Promise<boolean> {
  const ack = await claimRedemptionAck(redemptionId, { status: 'fulfilled' });
  if (!ack) return false;
  refundAttempts.delete(redemptionId); // a refund attempt that lost the race to this resolution is over
  await markFulfilledOnTwitch(ack);
  return true;
}

/**
 * Schedules a refund of a pending redemption after REDEMPTION_ACK_TIMEOUT_MS. If that refund fails
 * (the redemption stays pending), it schedules itself again, so a transient error never strands
 * the points.
 * @param redemptionId - Twitch's redemption id.
 * @param reason - The refund reason to record.
 * @param channel - The streamer's channel for the refund notice, if known.
 * @param armedAt - Set while the redemption awaits the companion app's acknowledgement: when its
 *   timer was first armed (epoch ms), so progress pings can extend it but never past
 *   ACK_MAX_HOLD_MS. Omitted for a refund retry, which pings can't extend.
 * @param recovering - Whether the refund may also claim a row left `refunding`. Set for startup
 *   recovery and for every retry after a failure (which may have left the row `refunding`); a
 *   first live timer claims `pending` rows only.
 */
function scheduleRefund(
  redemptionId: string, reason: RedemptionRefundReason, channel: string | undefined, armedAt?: number, recovering = false,
): void {
  const existing = pendingAcks.get(redemptionId);
  if (existing) clearTimeout(existing.timer);
  const delay = armedAt === undefined ? REDEMPTION_ACK_TIMEOUT_MS : ackTimerDelayMs(REDEMPTION_ACK_TIMEOUT_MS, armedAt);
  const timer = setTimeout(() => {
    pendingAcks.delete(redemptionId);
    forgetCompanionAcks(redemptionId);
    refundRedemption(redemptionId, reason, { channel, recovering }).catch((err: unknown) => {
      log.error(`Failed to refund redemption ${redemptionId} (${reason}); retrying:`, err);
      // Always a recovering retry: this process made the claim that just failed, and it may have
      // left the row `refunding` (a failed release or final write), which only a recovering claim matches.
      scheduleRefund(redemptionId, reason, channel, undefined, true);
    });
  }, delay);
  timer.unref();
  pendingAcks.set(redemptionId, { timer, reason, channel, armedAt });
}

/**
 * Stops a redemption's timer and resolves it now with `resolve`. If that throws (the redemption
 * stays pending), the timer is re-armed with `retryReason` so the redemption still gets resolved.
 * @param redemptionId - Twitch's redemption id.
 * @param retryReason - The refund reason a re-armed timer records.
 * @param resolve - Resolves the redemption; gets the channel the timer had, if any.
 * @returns Whatever `resolve` returns.
 */
async function resolveTracked(
  redemptionId: string,
  retryReason: RedemptionRefundReason,
  resolve: (channel: string | undefined) => Promise<boolean>,
): Promise<boolean> {
  const pending = pendingAcks.get(redemptionId);
  if (pending) clearTimeout(pending.timer);
  pendingAcks.delete(redemptionId);
  try {
    return await resolve(pending?.channel);
  } catch (err) {
    if (pending) scheduleRefund(redemptionId, retryReason, pending.channel, undefined, true);
    throw err;
  }
}

/**
 * Starts waiting for the companion app to confirm a redemption; refunds it if none arrives in
 * time. Call before pushing the event, so the redemption is covered even if the push never
 * happens.
 * @param redemptionId - Twitch's redemption id.
 * @param channel - The streamer's channel, for the refund notice.
 */
export function trackRedemptionAck(redemptionId: string, channel: string): void {
  scheduleRefund(redemptionId, 'no_ack', channel, Date.now());
}

/**
 * Applies a companion app's progress ping for a redemption whose actions are still running:
 * restarts its REDEMPTION_ACK_TIMEOUT_MS countdown, so long actions (Delay actions) aren't
 * refunded mid-run. The caller has already checked the redemption belongs to the pinging streamer.
 * @param redemptionId - Twitch's redemption id.
 * @returns True if the countdown was restarted; false if the redemption isn't waiting for an
 *   acknowledgement (already resolved, timed out and awaiting a refund retry, or unknown to this
 *   process) or has already been held for ACK_MAX_HOLD_MS.
 */
export function extendRedemptionAck(redemptionId: string): boolean {
  const pending = pendingAcks.get(redemptionId);
  if (pending?.armedAt === undefined || !canExtendAckHold(pending.armedAt)) return false;
  scheduleRefund(redemptionId, pending.reason, pending.channel, pending.armedAt);
  return true;
}

/**
 * Pushes a redemption that needs confirmation to the streamer's companion app, or refunds it
 * straight away when no companion app is connected to receive it. Its refund timer is already
 * armed by {@link prepareRedemptionConfirmation}.
 * @param discordId - The streamer's Discord id (the companion stream key).
 * @param event - The companion event, with `ackRequired` set.
 * @returns Resolves once pushed or refunded.
 */
export async function pushRedemptionForConfirmation(discordId: string, event: CompanionRedemptionEvent): Promise<void> {
  const companion = companionRuntimeRegistry.get();
  if (companion && companion.hasCompanionConnection?.(discordId) !== false) {
    const keyIds = companion.pushCompanionEvent(discordId, event);
    // Already resolved (a re-pushed redemption) means there is nothing left to wait for.
    if (!pendingAcks.has(event.id)) return;
    expectCompanionAcks(event.id, discordId, keyIds, (error) => {
      acknowledgeRedemption(event.id, { ok: false, error })
        .catch((err: unknown) => log.error(`Failed to refund redemption ${event.id} after every companion failed:`, err));
    });
    return;
  }
  await resolveTracked(event.id, 'no_companion', (channel) => refundRedemption(event.id, 'no_companion', { channel }));
}

/**
 * Applies a companion app's acknowledgement: success fulfils the redemption, failure refunds it
 * once no other companion sent the event can still run it. The caller has already checked the redemption belongs to the acknowledging streamer. If applying
 * it throws (the redemption stays pending), the timeout is re-armed so it still gets resolved.
 * @param redemptionId - Twitch's redemption id.
 * @param ack - Whether the companion app's actions succeeded, its error text if not, and the id of
 *   the key that answered.
 * @returns True if the acknowledgement resolved the redemption; false if it was already resolved
 *   (a duplicate, or one that arrived after the timeout) or other companions are still waited on.
 */
export async function acknowledgeRedemption(
  redemptionId: string, ack: { ok: boolean; error?: string | null; keyId?: number },
): Promise<boolean> {
  if (ack.ok) recordCompanionSuccess(redemptionId);
  else if (ack.keyId !== undefined && !isFinalCompanionFailure(redemptionId, ack.keyId, ack.error ?? null)) return false;
  const resolved = await resolveTracked(redemptionId, 'no_ack', (channel) => (ack.ok
    ? fulfilRedemption(redemptionId)
    : refundRedemption(redemptionId, 'companion_error', { channel, errorMessage: ack.error })));
  // Only once saved: until then a recorded success keeps another companion's failure from refunding.
  forgetCompanionAcks(redemptionId);
  return resolved;
}

/**
 * Refunds every redemption still pending (or left mid-refund) from before a restart. Call once at startup, before
 * EventSub starts, so no new pending redemption can be swept by mistake. A refund that fails is
 * retried after a timeout.
 * @returns How many redemptions were resolved.
 */
export async function sweepPendingRedemptionAcks(): Promise<number> {
  const resolved = await sweepPendingAcks({
    pendingIds: await listPendingRedemptionAcks(),
    isTracked: (id) => pendingAcks.has(id),
    refund: (id) => refundRedemption(id, 'restart', { recovering: true }),
    onFailure: (id, err) => {
      log.error(`Failed to refund pending redemption ${id} at startup; retrying:`, err);
      scheduleRefund(id, 'restart', undefined, undefined, true);
    },
  });
  if (resolved > 0) log.info(`Refunded ${resolved} redemption(s) left waiting for companion confirmation by a restart`);
  return resolved;
}

/** Cancels every pending acknowledgement timer and forgets in-process refund attempts (shutdown and tests); the redemptions stay pending in the DB. */
export function clearRedemptionAcks(): void {
  for (const [redemptionId, { timer }] of pendingAcks) {
    clearTimeout(timer);
    forgetCompanionAcks(redemptionId);
  }
  pendingAcks.clear();
  refundAttempts.clear();
}
