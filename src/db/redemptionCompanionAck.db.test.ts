import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import {
  recordPendingRedemptionAck, claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund,
  listPendingRedemptionAcks, pruneResolvedRedemptionAcks,
} from './redemptionCompanionAck';
import { insertRow } from '../test-utils/realDbRows';

// The redemption refund ledger against a real MySQL (npm run test:db): migration 0013's
// 'refunding' status, the locked claim, and the sweep and prune treating a row left mid-refund as
// unresolved, which only a real server's ENUM and FOR UPDATE show.

let counter = 0;

/**
 * Records a fresh pending redemption for a new streamer.
 * @returns The redemption's id.
 */
async function newPendingRedemption(): Promise<string> {
  const streamerId = Number((await insertRow('streamer')).id);
  const redemptionId = `red-${streamerId}-${counter++}`;
  await recordPendingRedemptionAck({
    redemptionId, streamerId, twitchRewardId: 'rwd', rewardTitle: 'Lights', userLogin: 'viewer', redeemedAtMs: 1_700_000_000_000,
  });
  return redemptionId;
}

/**
 * Reads a redemption's stored status columns.
 * @param redemptionId - Twitch's redemption id.
 * @returns The row's status, refund reason, error text and whether it has a resolved_at.
 */
async function stored(redemptionId: string): Promise<{ status: string; refundReason: string | null; errorMessage: string | null; resolved: boolean }> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT status, refund_reason, error_message, resolved_at FROM redemption_companion_ack WHERE redemption_id = ?',
    [redemptionId],
  );
  const row = rows[0]!; // every caller passes an id it just recorded
  return { status: row.status, refundReason: row.refund_reason, errorMessage: row.error_message, resolved: row.resolved_at !== null };
}

describe('redemption_companion_ack refunds (real MySQL)', () => {
  it('records a new redemption as pending, the column default, with no resolved_at', async () => {
    const id = await newPendingRedemption();

    expect(await stored(id)).toEqual({ status: 'pending', refundReason: null, errorMessage: null, resolved: false });
  });

  it('claims a refund as refunding, once, leaving resolved_at empty', async () => {
    const id = await newPendingRedemption();

    expect(await claimRedemptionAck(id, { status: 'refunding', refundReason: 'no_ack', errorMessage: 'bulb offline' })).toMatchObject({ redemptionId: id });
    expect(await claimRedemptionAck(id, { status: 'refunding', refundReason: 'no_ack' })).toBeNull();
    expect(await claimRedemptionAck(id, { status: 'fulfilled' })).toBeNull();

    expect(await stored(id)).toEqual({ status: 'refunding', refundReason: 'no_ack', errorMessage: 'bulb offline', resolved: false });
  });

  it('rolls the claim back, leaving the row pending, when the claim fails after locking it', async () => {
    const id = await newPendingRedemption();

    // A refund reason longer than refund_reason's VARCHAR(64) makes the UPDATE fail in strict mode,
    // after the SELECT ... FOR UPDATE has already locked the row.
    await expect(claimRedemptionAck(id, { status: 'refunding', refundReason: 'r'.repeat(100) as never })).rejects.toThrow();

    expect(await stored(id)).toEqual({ status: 'pending', refundReason: null, errorMessage: null, resolved: false });
    expect(await claimRedemptionAck(id, { status: 'refunding', refundReason: 'no_ack' })).toMatchObject({ redemptionId: id });
  });

  it('lets only the recovering claim take a row left refunding, keeping its reason, and lists it for the sweep', async () => {
    const id = await newPendingRedemption();
    await claimRedemptionAck(id, { status: 'refunding', refundReason: 'companion_error', errorMessage: 'bulb offline' });

    expect(await listPendingRedemptionAcks()).toContain(id);
    expect(await claimRedemptionAck(id, { status: 'refunding', refundReason: 'restart', recovering: true })).toMatchObject({ redemptionId: id });

    expect(await stored(id)).toMatchObject({ status: 'refunding', refundReason: 'companion_error', errorMessage: 'bulb offline' });
  });

  it('finishes a refund as refunded, or refund_failed with the refusal, only from refunding', async () => {
    const refunded = await newPendingRedemption();
    const failed = await newPendingRedemption();
    await claimRedemptionAck(refunded, { status: 'refunding', refundReason: 'no_ack', errorMessage: 'kept' });
    await claimRedemptionAck(failed, { status: 'refunding', refundReason: 'no_ack' });

    await finishRedemptionRefund(refunded, 'refunded', null);
    await finishRedemptionRefund(failed, 'refund_failed', 'No valid broadcaster token');

    expect(await stored(refunded)).toEqual({ status: 'refunded', refundReason: 'no_ack', errorMessage: 'kept', resolved: true });
    expect(await stored(failed)).toEqual({ status: 'refund_failed', refundReason: 'no_ack', errorMessage: 'No valid broadcaster token', resolved: true });
    expect(await listPendingRedemptionAcks()).not.toContain(refunded);

    const pending = await newPendingRedemption();
    await finishRedemptionRefund(pending, 'refunded', null);
    expect((await stored(pending)).status).toBe('pending');
  });

  it('releases a refunding claim back to pending, keeping its reason, so a retry records the original cause', async () => {
    const id = await newPendingRedemption();
    await claimRedemptionAck(id, { status: 'refunding', refundReason: 'companion_error', errorMessage: 'bulb offline' });

    await releaseRedemptionAck(id);

    expect(await stored(id)).toEqual({ status: 'pending', refundReason: 'companion_error', errorMessage: 'bulb offline', resolved: false });
    expect(await claimRedemptionAck(id, { status: 'refunding', refundReason: 'no_ack' })).toMatchObject({ redemptionId: id });
    expect(await stored(id)).toMatchObject({ refundReason: 'companion_error', errorMessage: 'bulb offline' });
  });

  it('clears a released refund\'s reason when a late acknowledgement fulfils the redemption instead', async () => {
    const id = await newPendingRedemption();
    await claimRedemptionAck(id, { status: 'refunding', refundReason: 'no_ack' });
    await releaseRedemptionAck(id);

    expect(await claimRedemptionAck(id, { status: 'fulfilled' })).toMatchObject({ redemptionId: id });

    expect(await stored(id)).toEqual({ status: 'fulfilled', refundReason: null, errorMessage: null, resolved: true });
  });

  it('marks a claim of a row left refunding as resumed, and a claim of a pending row as not', async () => {
    const pending = await newPendingRedemption();
    const stranded = await newPendingRedemption();
    await claimRedemptionAck(stranded, { status: 'refunding', refundReason: 'no_ack' });

    expect(await claimRedemptionAck(pending, { status: 'refunding', refundReason: 'restart', recovering: true })).not.toHaveProperty('resumed');
    expect(await claimRedemptionAck(stranded, { status: 'refunding', refundReason: 'restart', recovering: true })).toHaveProperty('resumed', true);
  });

  it('never prunes a row left refunding, however old', async () => {
    const stranded = await newPendingRedemption();
    await claimRedemptionAck(stranded, { status: 'refunding', refundReason: 'no_ack' });
    const done = await newPendingRedemption();
    await claimRedemptionAck(done, { status: 'fulfilled' });
    await getPool().execute(
      'UPDATE redemption_companion_ack SET created_at = NOW() - INTERVAL 1 DAY, resolved_at = NOW() - INTERVAL 1 DAY WHERE redemption_id = ?',
      [done],
    );

    await pruneResolvedRedemptionAcks(60_000);

    expect((await stored(stranded)).status).toBe('refunding');
    const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT 1 FROM redemption_companion_ack WHERE redemption_id = ?', [done]);
    expect(rows).toHaveLength(0);
  });
});
