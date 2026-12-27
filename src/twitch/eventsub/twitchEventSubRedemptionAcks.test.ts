import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({
  claimRedemptionAck: vi.fn(),
  releaseRedemptionAck: vi.fn(),
  finishRedemptionRefund: vi.fn(),
  listPendingRedemptionAcks: vi.fn(),
  isCompanionConfirmationRequired: vi.fn(),
  recordPendingRedemptionAck: vi.fn(),
  getStreamerById: vi.fn(),
}));
vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../twitchRewardsApi', () => {
  class TwitchRedemptionNotFoundError extends Error {}
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return { updateRedemptionStatus: vi.fn(), TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError, TwitchRewardAuthError };
});
vi.mock('../pricing/rewardPricingService', () => ({ revertRedemptionPricing: vi.fn() }));

import {
  claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund, listPendingRedemptionAcks,
  isCompanionConfirmationRequired, recordPendingRedemptionAck, getStreamerById,
} from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { updateRedemptionStatus, TwitchRedemptionNotFoundError } from '../twitchRewardsApi';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
import { registerEventSubCompanionRuntime, registerEventSubTwitchRuntime } from './twitchEventSubRuntime';
import {
  REDEMPTION_ACK_TIMEOUT_MS, prepareRedemptionConfirmation, refundRedemption, trackRedemptionAck,
  pushRedemptionForConfirmation, acknowledgeRedemption, sweepPendingRedemptionAcks, clearRedemptionAcks,
  extendRedemptionAck,
} from './twitchEventSubRedemptionAcks';
import { ACK_MAX_HOLD_MS } from '../../shared/ackHold';
import { recheckCompanionAcks, registerConnectedCompanionKeys } from '../../shared/companionAckRecipients';
import { flushMicrotasks } from '../../test-utils/flushMicrotasks';

const send = vi.fn();
const pushCompanionEvent = vi.fn();
const hasCompanionConnection = vi.fn();
const CLAIMED = {
  redemptionId: 'red1', streamerId: 3, twitchRewardId: 'rwd1', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: 1_000,
};
const EVENT = {
  type: 'channel_points_redemption' as const, id: 'red1', rewardId: 'rwd1', rewardTitle: 'Lights',
  userLogin: 'alice', userName: 'Alice', userInput: '', ackRequired: true, redeemedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  send.mockResolvedValue(undefined);
  hasCompanionConnection.mockReturnValue(true);
  registerEventSubTwitchRuntime({ send });
  registerEventSubCompanionRuntime({ pushCompanionEvent, hasCompanionConnection });
  vi.mocked(claimRedemptionAck).mockResolvedValue(CLAIMED);
  vi.mocked(getStreamerById).mockResolvedValue({ id: 3, twitch_user_id: 'bc1' } as any);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(updateRedemptionStatus).mockResolvedValue(undefined);
  vi.mocked(revertRedemptionPricing).mockResolvedValue(undefined);
  vi.mocked(recordPendingRedemptionAck).mockResolvedValue(true);
});

afterEach(() => {
  clearRedemptionAcks();
  vi.useRealTimers();
});

describe('prepareRedemptionConfirmation', () => {
  const redemption = { id: 'red1', rewardId: 'rwd1', rewardTitle: 'Lights', userLogin: 'alice' };

  it('records nothing when the reward does not require confirmation', async () => {
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValueOnce(false);
    expect(await prepareRedemptionConfirmation(redemption, 3, 'streamer')).toBe('none');
    expect(recordPendingRedemptionAck).not.toHaveBeenCalled();
  });

  it('arms the refund timer as soon as the pending row is recorded', async () => {
    vi.useFakeTimers();
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValueOnce(true);
    await prepareRedemptionConfirmation(redemption, 3, 'streamer');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
    expect(send).toHaveBeenCalledWith('streamer', expect.stringContaining("didn't respond"));
  });

  it('arms no timer when recording the pending row fails', async () => {
    vi.useFakeTimers();
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValueOnce(true);
    vi.mocked(recordPendingRedemptionAck).mockRejectedValueOnce(new Error('db down'));
    await expect(prepareRedemptionConfirmation(redemption, 3, 'streamer')).rejects.toThrow('db down');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
  });

  it('reports an already-resolved retry and arms no timer for it', async () => {
    vi.useFakeTimers();
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValueOnce(true);
    vi.mocked(recordPendingRedemptionAck).mockResolvedValueOnce(false);
    expect(await prepareRedemptionConfirmation(redemption, 3, 'streamer')).toBe('resolved');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
  });

  it('records the redemption as pending when the reward requires confirmation', async () => {
    vi.mocked(isCompanionConfirmationRequired).mockResolvedValueOnce(true);
    expect(await prepareRedemptionConfirmation(redemption, 3, 'streamer')).toBe('pending');
    expect(isCompanionConfirmationRequired).toHaveBeenCalledWith(3, 'rwd1');
    expect(recordPendingRedemptionAck).toHaveBeenCalledWith({
      redemptionId: 'red1', streamerId: 3, twitchRewardId: 'rwd1', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: expect.any(Number),
    });
  });
});

describe('refundRedemption', () => {
  it('cancels the redemption on Twitch, reverts its pricing and tells the viewer', async () => {
    expect(await refundRedemption('red1', 'no_ack', { channel: 'streamer' })).toBe(true);

    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ status: 'refunding', refundReason: 'no_ack', recovering: undefined }));
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refunded', null);
    expect(updateRedemptionStatus).toHaveBeenCalledWith('bc1', 'rwd1', 'red1', 'CANCELED', 'user-token');
    expect(revertRedemptionPricing).toHaveBeenCalledWith(3, 'rwd1', 1_000);
    expect(send).toHaveBeenCalledWith('streamer', expect.stringContaining('@alice your "Lights" redemption was refunded'));
  });

  it('does nothing when the redemption was already resolved', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await refundRedemption('red1', 'no_ack', { channel: 'streamer' })).toBe(false);
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
    expect(revertRedemptionPricing).not.toHaveBeenCalled();
  });

  it('records refund_failed (still reverting pricing, but sending no notice) when Twitch refuses for good', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'companion_error', { channel: 'streamer' })).toBe(true);

    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'not unfulfilled');
    expect(revertRedemptionPricing).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('records refund_failed when the streamer has no usable token', async () => {
    vi.mocked(getValidToken).mockResolvedValueOnce(null);
    expect(await refundRedemption('red1', 'restart')).toBe(true);
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'No valid broadcaster token');
  });

  it('writes the final status before reverting pricing, so a recovery can never revert it twice', async () => {
    const order: string[] = [];
    vi.mocked(finishRedemptionRefund).mockImplementationOnce(async () => { order.push('finish'); });
    vi.mocked(revertRedemptionPricing).mockImplementationOnce(async () => { order.push('revert'); });
    await refundRedemption('red1', 'no_ack');
    expect(order).toEqual(['finish', 'revert']);
  });

  it('leaves the row refunding and reverts nothing when the final status write fails', async () => {
    vi.mocked(finishRedemptionRefund).mockRejectedValueOnce(new Error('db down'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('db down');
    expect(releaseRedemptionAck).not.toHaveBeenCalled();
    expect(revertRedemptionPricing).not.toHaveBeenCalled();
  });

  it('for a row an earlier attempt had claimed, counts Twitch\'s "no longer unfulfilled" as already refunded, not refund_failed', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce({ ...CLAIMED, resumed: true });
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'restart', { recovering: true })).toBe(true);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ recovering: true }));
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refunded', null);
    expect(revertRedemptionPricing).toHaveBeenCalled();
  });

  it('for a pending row that never reached Twitch, still records refund_failed on a 404 (the streamer may have fulfilled it by hand)', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'restart', { recovering: true })).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'not unfulfilled');
  });

  it('when recovering, still records refund_failed for a refusal that is not a 404', async () => {
    vi.mocked(getValidToken).mockResolvedValueOnce(null);
    expect(await refundRedemption('red1', 'restart', { recovering: true })).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'No valid broadcaster token');
  });

  it('releases the claim and rethrows on a transient Twitch failure, without reverting pricing', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('503');
    expect(releaseRedemptionAck).toHaveBeenCalledWith('red1');
    expect(revertRedemptionPricing).not.toHaveBeenCalled();
  });

  it('still throws the Twitch error when releasing the claim fails too', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503'));
    vi.mocked(releaseRedemptionAck).mockRejectedValueOnce(new Error('db blip'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('503');
  });

  it('counts a 404 on the retry as refunded when an earlier cancel threw and its claim was released', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('timeout'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('timeout');
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'no_ack')).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refunded', null);
  });

  it('does not treat a retry\'s 404 as refunded when the earlier failure came before any cancel was sent', async () => {
    vi.mocked(getValidToken).mockRejectedValueOnce(new Error('token lookup failed'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('token lookup failed');
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'no_ack')).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'not unfulfilled');
  });

  it('does not turn a retry\'s 404 into refunded when the token lookup and the claim release both failed before any cancel was sent', async () => {
    vi.mocked(getValidToken).mockRejectedValueOnce(new Error('token lookup failed'));
    vi.mocked(releaseRedemptionAck).mockRejectedValueOnce(new Error('db blip'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('token lookup failed');
    // The row is still `refunding`, so the recovering retry reclaims it as resumed.
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce({ ...CLAIMED, resumed: true });
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'no_ack', { recovering: true })).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'not unfulfilled');
  });

  it('keeps a crashed run\'s cancel uncertainty when a lookup fails before this process sends anything', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValue({ ...CLAIMED, resumed: true });
    vi.mocked(getValidToken).mockRejectedValueOnce(new Error('token lookup failed'));
    await expect(refundRedemption('red1', 'restart', { recovering: true })).rejects.toThrow('token lookup failed');
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'restart', { recovering: true })).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenLastCalledWith('red1', 'refunded', null);
  });

  it('keeps the cancel marker of an in-flight refund when a call that cannot claim the row returns', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('timeout'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('timeout');
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await refundRedemption('red1', 'no_ack')).toBe(false);
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    expect(await refundRedemption('red1', 'no_ack')).toBe(true);
    expect(finishRedemptionRefund).toHaveBeenLastCalledWith('red1', 'refunded', null);
  });

  it('retries a failed final write with the outcome Twitch already gave, without asking Twitch again', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));
    vi.mocked(finishRedemptionRefund).mockRejectedValueOnce(new Error('db down'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('db down');
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);

    vi.mocked(claimRedemptionAck).mockResolvedValueOnce({ ...CLAIMED, resumed: true });
    expect(await refundRedemption('red1', 'no_ack', { recovering: true })).toBe(true);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);
    expect(finishRedemptionRefund).toHaveBeenLastCalledWith('red1', 'refund_failed', 'not unfulfilled');
  });

  it('leaves a resumed claim refunding, not pending, on a transient Twitch failure, so its retry still knows it may already be cancelled', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce({ ...CLAIMED, resumed: true });
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503'));
    await expect(refundRedemption('red1', 'restart', { recovering: true })).rejects.toThrow('503');
    expect(releaseRedemptionAck).not.toHaveBeenCalled();
    expect(finishRedemptionRefund).not.toHaveBeenCalled();
    expect(revertRedemptionPricing).not.toHaveBeenCalled();
  });

  it('survives a failed pricing revert and a failed chat notice', async () => {
    vi.mocked(revertRedemptionPricing).mockRejectedValueOnce(new Error('db down'));
    send.mockRejectedValueOnce(new Error('offline'));
    await expect(refundRedemption('red1', 'no_ack', { channel: 'streamer' })).resolves.toBe(true);
  });
});

describe('trackRedemptionAck', () => {
  it('gives the companion app minutes, not seconds, so slow actions are not refunded mid-run', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
  });

  it('refunds once the timeout passes without an acknowledgement', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS - 1);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack', recovering: false }));
  });

  it('retries a failed live refund as a recovering one, so it can reclaim a row left refunding', async () => {
    vi.useFakeTimers();
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503'));
    vi.mocked(releaseRedemptionAck).mockRejectedValueOnce(new Error('db blip'));
    trackRedemptionAck('red1', 'streamer');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ recovering: true }));
  });

  it('retries a refund that failed after another timeout', async () => {
    vi.useFakeTimers();
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('db down'));
    trackRedemptionAck('red1', 'streamer');

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    await flushMicrotasks();
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenCalledTimes(2);
    expect(updateRedemptionStatus).toHaveBeenCalledWith('bc1', 'rwd1', 'red1', 'CANCELED', 'user-token');
  });
});

describe('pushRedemptionForConfirmation', () => {
  it('pushes the event when a companion app is connected', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);
    expect(hasCompanionConnection).toHaveBeenCalledWith('d1');
    expect(pushCompanionEvent).toHaveBeenCalledWith('d1', EVENT);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
  });

  it('refunds straight away (cancelling the timer) when no companion app is connected', async () => {
    vi.useFakeTimers();
    hasCompanionConnection.mockReturnValue(false);
    trackRedemptionAck('red1', 'streamer');

    await pushRedemptionForConfirmation('d1', EVENT);

    expect(pushCompanionEvent).not.toHaveBeenCalled();
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_companion', recovering: undefined }));
    expect(send).toHaveBeenCalledWith('streamer', expect.stringContaining("companion app isn't connected"));
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });
});

describe('two companions sent the same redemption', () => {
  let connected: Set<number>;

  /** Closes every stream but the given keys'. */
  const leaveConnected = (...keyIds: number[]) => {
    connected = new Set(keyIds);
    recheckCompanionAcks('d1');
  };

  beforeEach(() => {
    connected = new Set([1, 2]);
    registerConnectedCompanionKeys(() => connected);
    pushCompanionEvent.mockReturnValue([1, 2]);
    trackRedemptionAck('red1', 'streamer');
  });

  it('fulfils when one fails and the other succeeds', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);

    expect(await acknowledgeRedemption('red1', { ok: false, keyId: 1 })).toBe(false);
    expect(claimRedemptionAck).not.toHaveBeenCalled();
    expect(await acknowledgeRedemption('red1', { ok: true, keyId: 2 })).toBe(true);
    expect(claimRedemptionAck).toHaveBeenCalledExactlyOnceWith('red1', { status: 'fulfilled' });
  });

  it('ignores a failure that follows the other\'s success', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);
    await acknowledgeRedemption('red1', { ok: true, keyId: 2 });
    vi.mocked(claimRedemptionAck).mockResolvedValue(null);

    expect(await acknowledgeRedemption('red1', { ok: false, keyId: 1 })).toBe(false);
    expect(updateRedemptionStatus).not.toHaveBeenCalledWith('bc1', 'rwd1', 'red1', 'CANCELED', 'user-token');
  });

  it('never refunds after a success that could not be saved', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('DB down'));
    await expect(acknowledgeRedemption('red1', { ok: true, keyId: 2 })).rejects.toThrow('DB down');

    expect(await acknowledgeRedemption('red1', { ok: false, keyId: 1 })).toBe(false);
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });

  it('refunds once, as unanswered, when one fails and the other stays silent', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    await pushRedemptionForConfirmation('d1', EVENT);
    await acknowledgeRedemption('red1', { ok: false, keyId: 1 });
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS - 1);
    expect(claimRedemptionAck).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(claimRedemptionAck).toHaveBeenCalledExactlyOnceWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
  });

  it('refunds once when both fail', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);

    await acknowledgeRedemption('red1', { ok: false, keyId: 1 });
    await acknowledgeRedemption('red1', { ok: false, keyId: 2 });

    expect(claimRedemptionAck).toHaveBeenCalledExactlyOnceWith('red1', expect.objectContaining({ refundReason: 'companion_error' }));
  });

  it('refunds when the other disconnects after a failure', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);
    await acknowledgeRedemption('red1', { ok: false, keyId: 1, error: 'no lamp' });

    leaveConnected(1);
    await flushMicrotasks();

    expect(claimRedemptionAck).toHaveBeenCalledExactlyOnceWith('red1', expect.objectContaining({ errorMessage: 'no lamp' }));
  });

  it('logs a failed refund after a disconnect', async () => {
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('DB down'));
    await pushRedemptionForConfirmation('d1', EVENT);
    await acknowledgeRedemption('red1', { ok: false, keyId: 1 });

    leaveConnected();

    await expect(flushMicrotasks()).resolves.not.toThrow();
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });

  it('waits for no one when the redemption is already resolved', async () => {
    await acknowledgeRedemption('red1', { ok: true });

    await pushRedemptionForConfirmation('d1', EVENT);

    vi.mocked(claimRedemptionAck).mockClear();
    await acknowledgeRedemption('red1', { ok: false, keyId: 1 });
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });
});

describe('acknowledgeRedemption', () => {
  it('fulfils the redemption on success and cancels the timeout', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');

    expect(await acknowledgeRedemption('red1', { ok: true })).toBe(true);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', { status: 'fulfilled' });
    expect(updateRedemptionStatus).toHaveBeenCalledWith('bc1', 'rwd1', 'red1', 'FULFILLED', 'user-token');
    expect(revertRedemptionPricing).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });

  it('retries a transient failure to mark it fulfilled, never refunding (the actions ran)', async () => {
    vi.useFakeTimers();
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503')).mockRejectedValueOnce(new Error('503'));

    expect(await acknowledgeRedemption('red1', { ok: true })).toBe(true);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);
    // Fulfilment retries are 30s apart, independent of the (much longer) acknowledgement timeout.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(3);
    expect(updateRedemptionStatus).toHaveBeenLastCalledWith('bc1', 'rwd1', 'red1', 'FULFILLED', 'user-token');

    expect(releaseRedemptionAck).not.toHaveBeenCalled();
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });

  it('gives up after three failed attempts, and does not retry a permanent refusal', async () => {
    vi.useFakeTimers();
    vi.mocked(updateRedemptionStatus).mockRejectedValue(new Error('503'));
    await acknowledgeRedemption('red1', { ok: true });
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS * 5);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(3);

    vi.mocked(updateRedemptionStatus).mockReset().mockRejectedValueOnce(new TwitchRedemptionNotFoundError('gone'));
    expect(await acknowledgeRedemption('red1', { ok: true })).toBe(true);
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS * 2);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);
  });

  it('refunds with the companion error on failure, noticing in the tracked channel', async () => {
    trackRedemptionAck('red1', 'streamer');
    expect(await acknowledgeRedemption('red1', { ok: false, error: 'bulb offline' })).toBe(true);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ status: 'refunding', refundReason: 'companion_error', errorMessage: 'bulb offline' }));
    expect(send).toHaveBeenCalledWith('streamer', expect.stringContaining("couldn't run it"));
  });

  it('returns false for a late or duplicate acknowledgement', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await acknowledgeRedemption('red1', { ok: true })).toBe(false);
  });

  it('re-arms the timeout when applying the acknowledgement throws', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('db down'));

    await expect(acknowledgeRedemption('red1', { ok: true })).rejects.toThrow('db down');
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
  });
});

describe('sweepPendingRedemptionAcks', () => {
  it('refunds every pending redemption with the restart reason', async () => {
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1', 'red2']);
    expect(await sweepPendingRedemptionAcks()).toBe(2);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'restart', recovering: true }));
    expect(claimRedemptionAck).toHaveBeenCalledWith('red2', expect.objectContaining({ refundReason: 'restart', recovering: true }));
    expect(send).not.toHaveBeenCalled();
  });

  it('finishes a row left refunding by a crash: re-cancels it, counts Twitch\'s 404 as refunded and reverts pricing once', async () => {
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1']);
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce({ ...CLAIMED, resumed: true });
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));

    expect(await sweepPendingRedemptionAcks()).toBe(1);

    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ status: 'refunding', recovering: true }));
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refunded', null);
    expect(revertRedemptionPricing).toHaveBeenCalledOnce();
  });

  it('skips redemptions with a live timer, and retries one whose refund failed later', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1', 'red2']);
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('db down'));

    expect(await sweepPendingRedemptionAcks()).toBe(0);
    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red2', expect.anything());

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
    expect(claimRedemptionAck).toHaveBeenCalledWith('red2', expect.objectContaining({ refundReason: 'restart' }));
  });

  it('keeps recovery mode when it retries a startup refund whose claim failed, so a refunding row is still reclaimed', async () => {
    vi.useFakeTimers();
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1']);
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('db down'));

    expect(await sweepPendingRedemptionAcks()).toBe(0);
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);

    expect(claimRedemptionAck).toHaveBeenCalledTimes(2);
    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ refundReason: 'restart', recovering: true }));
  });

  it('retries a resumed startup refund that failed transiently in recovery mode, then counts the 404 as refunded', async () => {
    vi.useFakeTimers();
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1']);
    vi.mocked(claimRedemptionAck).mockResolvedValue({ ...CLAIMED, resumed: true });
    vi.mocked(updateRedemptionStatus)
      .mockRejectedValueOnce(new Error('503'))
      .mockRejectedValueOnce(new TwitchRedemptionNotFoundError('not unfulfilled'));

    expect(await sweepPendingRedemptionAcks()).toBe(0);
    expect(releaseRedemptionAck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);

    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ recovering: true }));
    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refunded', null);
  });

  it('keeps recovery mode through repeated retries of a startup refund', async () => {
    vi.useFakeTimers();
    vi.mocked(listPendingRedemptionAcks).mockResolvedValueOnce(['red1']);
    vi.mocked(claimRedemptionAck).mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));

    await sweepPendingRedemptionAcks();
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);

    expect(claimRedemptionAck).toHaveBeenCalledTimes(3);
    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ recovering: true }));
  });
});

describe('extendRedemptionAck', () => {
  afterEach(() => {
    clearRedemptionAcks();
    vi.useRealTimers();
  });

  it('restarts the countdown, so a redemption pinged before the timeout is not refunded', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS - 1_000);
    expect(extendRedemptionAck('red1')).toBe(true);
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS - 1_000);
    await flushMicrotasks();
    expect(claimRedemptionAck).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    await flushMicrotasks();
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
  });

  it('does nothing for a redemption that is not waiting', () => {
    expect(extendRedemptionAck('unknown')).toBe(false);
  });

  it('stops extending once the redemption has been held for ACK_MAX_HOLD_MS', () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS - 1);
    for (let held = REDEMPTION_ACK_TIMEOUT_MS - 1; held < ACK_MAX_HOLD_MS; held += REDEMPTION_ACK_TIMEOUT_MS - 1) {
      expect(extendRedemptionAck('red1')).toBe(true);
      vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS - 1);
    }
    expect(extendRedemptionAck('red1')).toBe(false);
  });
});

describe('extendRedemptionAck at the edges', () => {
  afterEach(() => {
    clearRedemptionAcks();
    vi.useRealTimers();
  });

  it('caps a late ping\'s timer at the time left before the hold boundary', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    let held = 0;
    while (held + REDEMPTION_ACK_TIMEOUT_MS / 2 < ACK_MAX_HOLD_MS - 5_000) {
      vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS / 2);
      held += REDEMPTION_ACK_TIMEOUT_MS / 2;
      expect(extendRedemptionAck('red1')).toBe(true);
    }
    vi.advanceTimersByTime(ACK_MAX_HOLD_MS - 5_000 - held);
    expect(extendRedemptionAck('red1')).toBe(true);

    vi.advanceTimersByTime(4_999);
    await flushMicrotasks();
    expect(claimRedemptionAck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(claimRedemptionAck).toHaveBeenCalledWith('red1', expect.objectContaining({ refundReason: 'no_ack' }));
  });

  it('never postpones a refund retry once the acknowledgement has timed out', async () => {
    vi.useFakeTimers();
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('Twitch 503'));
    trackRedemptionAck('red1', 'streamer');
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS);
    await flushMicrotasks();
    expect(releaseRedemptionAck).toHaveBeenCalledWith('red1');

    expect(extendRedemptionAck('red1')).toBe(false);
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS);
    await flushMicrotasks();
    expect(claimRedemptionAck).toHaveBeenCalledTimes(2);
  });
});
