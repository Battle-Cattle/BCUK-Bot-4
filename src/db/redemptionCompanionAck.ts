// Companion confirmation for channel-point rewards: `reward_companion_confirmation` says which
// rewards wait for the streamer's companion app to confirm, and `redemption_companion_ack` is the
// per-redemption ledger. A pending row is claimed exactly once, under a row lock, so a late
// acknowledgement and a timeout can't both act on the same redemption.
import mysql from 'mysql2/promise';
import { getPool, withTransactionOrNotFound } from './pool';
import { retryOnLockTimeout, withShortLockTimeout } from './shortLockTimeout';

/**
 * `refunding` is a refund claimed but not yet finished on Twitch: the row stays in it while the
 * cancel call is in flight, so a crash there leaves a row the startup sweep still picks up.
 */
export type RedemptionAckStatus = 'pending' | 'fulfilled' | 'refunding' | 'refunded' | 'refund_failed';
export type RedemptionRefundReason = 'no_companion' | 'companion_error' | 'no_ack' | 'restart';

/** A redemption waiting for its companion confirmation, as recorded by {@link recordPendingRedemptionAck}. */
export interface PendingRedemptionAck {
  redemptionId: string;
  streamerId: number;
  twitchRewardId: string;
  rewardTitle: string;
  userLogin: string;
  /** When the redemption was handled (epoch ms) — the dynamic-pricing revert decays its increment from here. */
  redeemedAtMs: number;
  /**
   * Set by {@link claimRedemptionAck} when the row was already `refunding`: an earlier refund
   * attempt got as far as claiming it (and may have reached Twitch) before a crash.
   */
  resumed?: boolean;
}

/** Longest error text stored from a companion app's failed acknowledgement. */
const MAX_ERROR_MESSAGE_LENGTH = 255;

/**
 * Lists the rewards of a streamer that require companion confirmation.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Their Twitch reward ids.
 */
export async function listCompanionConfirmationRewardIds(streamerId: number): Promise<Set<string>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT twitch_reward_id FROM reward_companion_confirmation WHERE streamer_id = ?',
    [streamerId],
  );
  return new Set(rows.map((r) => r.twitch_reward_id as string));
}

/**
 * Whether one reward requires companion confirmation.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 * @returns True if it does.
 */
export async function isCompanionConfirmationRequired(streamerId: number, twitchRewardId: string): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT 1 FROM reward_companion_confirmation WHERE streamer_id = ? AND twitch_reward_id = ?',
    [streamerId, twitchRewardId],
  );
  return rows.length > 0;
}

/**
 * Turns companion confirmation on or off for a reward. Idempotent either way.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 * @param required - True to require confirmation, false to stop requiring it.
 * @returns Resolves once written.
 */
export async function setCompanionConfirmationRequired(streamerId: number, twitchRewardId: string, required: boolean): Promise<void> {
  const sql = required
    ? `INSERT INTO reward_companion_confirmation (streamer_id, twitch_reward_id) VALUES (?, ?) AS new_row
       ON DUPLICATE KEY UPDATE twitch_reward_id = new_row.twitch_reward_id`
    : 'DELETE FROM reward_companion_confirmation WHERE streamer_id = ? AND twitch_reward_id = ?';
  // A short lock wait: this runs inside the reward's slot, which a held row must not keep for the server's default 50s.
  // Retried: when turning it on, Twitch's queue is already switched on and must not be left without this row.
  await retryOnLockTimeout(() => withShortLockTimeout((conn) => conn.execute(sql, [streamerId, twitchRewardId])));
}

/**
 * Records a redemption as waiting for companion confirmation. A retry of the same redemption
 * leaves the existing row (and whatever it was resolved to) alone.
 * @param ack - The redemption.
 * @returns True if the redemption is pending (newly recorded, or recorded before and still
 *   unresolved); false if an earlier attempt's row has already been resolved (fulfilled or refunded).
 */
export async function recordPendingRedemptionAck(ack: PendingRedemptionAck): Promise<boolean> {
  await getPool().execute(
    `INSERT INTO redemption_companion_ack
       (redemption_id, streamer_id, twitch_reward_id, reward_title, user_login, redeemed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE redemption_id = new_row.redemption_id`,
    [ack.redemptionId, ack.streamerId, ack.twitchRewardId, ack.rewardTitle, ack.userLogin, ack.redeemedAtMs],
  );
  // Read the stored status rather than trusting affectedRows: mysql2 sets CLIENT_FOUND_ROWS by
  // default, so a no-op duplicate-key update reports affectedRows 1, the same as a fresh insert.
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT status FROM redemption_companion_ack WHERE redemption_id = ?',
    [ack.redemptionId],
  );
  return rows[0]?.status === 'pending';
}

/**
 * Claims a redemption for one resolver, moving it to `fulfilled` or `refunding` in one
 * transaction: the row is locked and read, then updated, so a failure reading it back rolls the
 * claim back and leaves the row as it was. Only a `pending` row matches, so only one caller ever
 * wins a redemption; the rest get null. A refund claim leaves `resolved_at` empty until
 * {@link finishRedemptionRefund} (the prune only deletes resolved rows, never a `refunding` one).
 * With `recovering` (the startup sweep only), a row already `refunding` also matches: a crash left
 * it mid-refund, so it is claimed again keeping the reason and error text it already has, and the
 * returned redemption is marked `resumed`.
 * @param redemptionId - Twitch's redemption id.
 * @param outcome - The new status, plus (for `refunding`) the refund reason and the companion app's error text.
 * @returns The redemption, or null if it wasn't claimable (already resolved, or unknown).
 */
export async function claimRedemptionAck(
  redemptionId: string,
  outcome: {
    status: 'fulfilled' | 'refunding';
    refundReason?: RedemptionRefundReason;
    errorMessage?: string | null;
    recovering?: boolean;
  },
): Promise<PendingRedemptionAck | null> {
  const claimable = outcome.recovering ? ['pending', 'refunding'] : ['pending'];
  return withTransactionOrNotFound(async (conn, notFound) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      `SELECT redemption_id, streamer_id, twitch_reward_id, reward_title, user_login, redeemed_at_ms, status
       FROM redemption_companion_ack
       WHERE redemption_id = ? AND status IN (${claimable.map(() => '?').join(', ')}) FOR UPDATE`,
      [redemptionId, ...claimable],
    );
    const row = rows[0];
    if (!row) return notFound();
    // COALESCE keeps the reason and error text a row already has (a recovered `refunding` row, or
    // one released after a transient failure); a fresh `pending` row has none, so a normal claim
    // just sets them. A fulfilment is not a refund, so it clears whatever an earlier attempt left.
    const refund = outcome.status === 'refunding';
    await conn.execute(
      `UPDATE redemption_companion_ack
       SET status = ?,
           refund_reason = ${refund ? 'COALESCE(refund_reason, ?)' : 'NULL'},
           error_message = ${refund ? 'COALESCE(error_message, ?)' : 'NULL'},
           resolved_at = ${refund ? 'NULL' : 'CURRENT_TIMESTAMP'}
       WHERE redemption_id = ?`,
      refund
        ? [outcome.status, outcome.refundReason ?? null, outcome.errorMessage?.slice(0, MAX_ERROR_MESSAGE_LENGTH) ?? null, redemptionId]
        : [outcome.status, redemptionId],
    );
    return {
      redemptionId: row.redemption_id,
      streamerId: row.streamer_id,
      twitchRewardId: row.twitch_reward_id,
      rewardTitle: row.reward_title,
      userLogin: row.user_login,
      // BIGINT epoch ms — safe to coerce, won't exceed MAX_SAFE_INTEGER until year 275760.
      redeemedAtMs: Number(row.redeemed_at_ms),
      ...(row.status === 'refunding' ? { resumed: true } : {}),
    };
  });
}

/**
 * Puts a claimed refund back to `pending`, after the Twitch call that was meant to finish it
 * failed transiently, so a retry can claim it again. Keeps the refund reason and error text, so a
 * retry (which may use a different reason) still records the original cause. Only touches a
 * `refunding` row.
 * @param redemptionId - Twitch's redemption id.
 * @returns Resolves once written.
 */
export async function releaseRedemptionAck(redemptionId: string): Promise<void> {
  await getPool().execute(
    `UPDATE redemption_companion_ack
     SET status = 'pending', resolved_at = NULL
     WHERE redemption_id = ? AND status = 'refunding'`,
    [redemptionId],
  );
}

/**
 * Finishes a claimed refund once Twitch has answered: `refunded` when it cancelled the redemption,
 * `refund_failed` when it refused for good (the reason goes in `error_message`; a successful
 * refund leaves the companion app's error text alone). Only touches a `refunding` row.
 * @param redemptionId - Twitch's redemption id.
 * @param status - The final status.
 * @param refusal - Why Twitch refused, for `refund_failed`.
 * @returns Resolves once written.
 */
export async function finishRedemptionRefund(
  redemptionId: string,
  status: 'refunded' | 'refund_failed',
  refusal: string | null,
): Promise<void> {
  if (status === 'refund_failed') {
    await getPool().execute(
      `UPDATE redemption_companion_ack SET status = ?, error_message = ?, resolved_at = CURRENT_TIMESTAMP
       WHERE redemption_id = ? AND status = 'refunding'`,
      [status, refusal?.slice(0, MAX_ERROR_MESSAGE_LENGTH) ?? null, redemptionId],
    );
    return;
  }
  await getPool().execute(
    `UPDATE redemption_companion_ack SET status = ?, resolved_at = CURRENT_TIMESTAMP
     WHERE redemption_id = ? AND status = 'refunding'`,
    [status, redemptionId],
  );
}

/**
 * Looks up which streamer a redemption belongs to, so the acknowledgement route can refuse a
 * companion app acknowledging another streamer's redemption.
 * @param redemptionId - Twitch's redemption id.
 * @returns The owning `streamer.id`, or null if no confirmation is recorded for it.
 */
export async function getRedemptionAckStreamerId(redemptionId: string): Promise<number | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT streamer_id FROM redemption_companion_ack WHERE redemption_id = ?',
    [redemptionId],
  );
  return rows[0]?.streamer_id ?? null;
}

/**
 * Lists every redemption still waiting for confirmation, or left mid-refund (`refunding`). Called
 * once at startup: the timers live in memory, so anything pending then has lost its timer, and a
 * `refunding` row is a refund that never finished.
 * @returns The unresolved redemption ids.
 */
export async function listPendingRedemptionAcks(): Promise<string[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    "SELECT redemption_id FROM redemption_companion_ack WHERE status IN ('pending', 'refunding') ORDER BY created_at",
  );
  return rows.map((r) => r.redemption_id as string);
}

/**
 * Deletes resolved rows older than `retentionMs`. Pending and `refunding` rows are kept whatever
 * their age.
 * @param retentionMs - Age (ms) since resolution beyond which rows are deleted.
 * @returns How many rows were deleted.
 */
export async function pruneResolvedRedemptionAcks(retentionMs: number): Promise<number> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    "DELETE FROM redemption_companion_ack WHERE status NOT IN ('pending', 'refunding') AND resolved_at < (NOW() - INTERVAL ? SECOND)",
    [Math.ceil(retentionMs / 1000)],
  );
  return result.affectedRows;
}
