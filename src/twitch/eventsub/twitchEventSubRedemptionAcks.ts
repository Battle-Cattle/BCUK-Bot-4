// Companion confirmation for channel-point redemptions. A reward can require the streamer's
// companion app to confirm it ran the reward's actions: its redemptions are recorded `pending`
// and pushed with `ackRequired`, and the app acknowledges over `POST /api/companion/rewards/ack`.
// Success marks the redemption FULFILLED on Twitch. A failure, a missing companion app, or no
// acknowledgement within REDEMPTION_ACK_TIMEOUT_MS cancels it (refunding the viewer). While the
// app is still running a long reward's actions it can send progress pings
// (`POST /api/companion/rewards/progress`), each restarting the timeout, up to ACK_MAX_HOLD_MS.
// This file decides when a redemption resolves; twitchEventSubRedemptionSettlement.ts does it.
//
// The timers live in memory (single bot instance, see CLAUDE.md); anything still pending at
// startup (or left `refunding`) lost its timer in the restart and is refunded by
// `sweepPendingRedemptionAcks`.
import {
  listPendingRedemptionAcks, isCompanionConfirmationRequired, recordPendingRedemptionAck,
  type RedemptionRefundReason,
} from '../../db';
import { ackTimerDelayMs, canExtendAckHold } from '../../shared/ackHold';
import { expectCompanionAcks, forgetCompanionAcks, hasCompanionSuccess, isFinalCompanionFailure, recordCompanionSuccess } from '../../shared/companionAckRecipients';
import { createLogger } from '../../shared/logger';
import { sweepPendingAcks } from '../../shared/pendingAckSweep';
import { companionRuntimeRegistry, type CompanionRedemptionEvent } from './twitchEventSubRuntime';
import { refundRedemption, fulfilRedemption, clearRefundAttempts } from './twitchEventSubRedemptionSettlement';

const log = createLogger('RedemptionAcks');

/**
 * How long a companion app has to confirm a redemption before the viewer is refunded. The app only
 * acknowledges once every mapped action has finished, and actions can take a while (Delay actions,
 * slow devices), so this is generous. It only applies while an app is connected but silent: no app
 * connected, or a failure the app reports, refunds straight away.
 */
export const REDEMPTION_ACK_TIMEOUT_MS = 3 * 60_000;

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

/** Pending acknowledgements and refund retries, by redemption id in lower case (see {@link keyOf}). */
const pendingAcks = new Map<string, PendingAck>();

/**
 * The timer key for a redemption. The companion routes lower-case the ids they are sent, so this
 * ignores case too; settlement still uses the id the database holds.
 * @param redemptionId - Twitch's redemption id.
 * @returns The id in lower case.
 */
const keyOf = (redemptionId: string): string => redemptionId.toLowerCase();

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
 * Settles a redemption whose timer ran out: fulfils it if a companion has said it ran it (its
 * success arrived while a refund that then failed held the row), otherwise refunds it.
 * @param redemptionId - Twitch's redemption id.
 * @param reason - The refund reason to record.
 * @param channel - The streamer's channel for the refund notice, if known.
 * @param recovering - Whether the refund may also claim a row left `refunding`.
 * @returns Resolves once settled, after forgetting the recipients; rejects with the state kept.
 */
async function settleOnTimeout(
  redemptionId: string, reason: RedemptionRefundReason, channel: string | undefined, recovering: boolean,
): Promise<void> {
  // A row still `refunding` can't be fulfilled, so that falls through to the refund.
  if (!(hasCompanionSuccess(redemptionId) && (await fulfilRedemption(redemptionId)))) {
    await refundRedemption(redemptionId, reason, { channel, recovering });
  }
  forgetCompanionAcks(redemptionId);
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
  const existing = pendingAcks.get(keyOf(redemptionId));
  if (existing) clearTimeout(existing.timer);
  const delay = armedAt === undefined ? REDEMPTION_ACK_TIMEOUT_MS : ackTimerDelayMs(REDEMPTION_ACK_TIMEOUT_MS, armedAt);
  const timer = setTimeout(() => {
    pendingAcks.delete(keyOf(redemptionId));
    settleOnTimeout(redemptionId, reason, channel, recovering).catch((err: unknown) => {
      log.error(`Failed to refund redemption ${redemptionId} (${reason}); retrying:`, err);
      // Always a recovering retry: this process made the claim that just failed, and it may have
      // left the row `refunding` (a failed release or final write), which only a recovering claim matches.
      scheduleRefund(redemptionId, reason, channel, undefined, true);
    });
  }, delay);
  timer.unref();
  pendingAcks.set(keyOf(redemptionId), { timer, reason, channel, armedAt });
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
  const pending = pendingAcks.get(keyOf(redemptionId));
  if (pending) clearTimeout(pending.timer);
  pendingAcks.delete(keyOf(redemptionId));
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
  const pending = pendingAcks.get(keyOf(redemptionId));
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
    if (!pendingAcks.has(keyOf(event.id))) return;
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
  // False can mean a refund still holds the row and may yet release it, so the state stays; whoever
  // settles the row (or its timeout) forgets it.
  if (resolved) forgetCompanionAcks(redemptionId);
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
    isTracked: (id) => pendingAcks.has(keyOf(id)),
    refund: (id) => refundRedemption(id, 'restart', { recovering: true }),
    onFailure: (id, err) => {
      log.error(`Failed to refund pending redemption ${id} at startup; retrying:`, err);
      scheduleRefund(id, 'restart', undefined, undefined, true);
    },
  });
  if (resolved > 0) log.info(`Refunded ${resolved} redemption(s) left waiting for companion confirmation by a restart`);
  return resolved;
}

/**
 * Cancels every pending acknowledgement timer and forgets in-process refund attempts (tests); the redemptions stay pending in the DB.
 * @internal
 */
export function clearRedemptionAcks(): void {
  for (const [redemptionId, { timer }] of pendingAcks) {
    clearTimeout(timer);
    forgetCompanionAcks(redemptionId);
  }
  pendingAcks.clear();
  clearRefundAttempts();
}
