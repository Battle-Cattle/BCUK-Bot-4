import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({
  claimRedemptionAck: vi.fn(),
  releaseRedemptionAck: vi.fn(),
  finishRedemptionRefund: vi.fn(),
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

import { claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund, getStreamerById } from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { updateRedemptionStatus, TwitchRedemptionNotFoundError } from '../twitchRewardsApi';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
import { registerEventSubTwitchRuntime } from './twitchEventSubRuntime';
import { refundRedemption, fulfilRedemption, clearRefundAttempts } from './twitchEventSubRedemptionSettlement';

const send = vi.fn();
const CLAIMED = {
  redemptionId: 'red1', streamerId: 3, twitchRewardId: 'rwd1', rewardTitle: 'Lights', userLogin: 'alice', redeemedAtMs: 1_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  send.mockResolvedValue(undefined);
  registerEventSubTwitchRuntime({ send });
  vi.mocked(claimRedemptionAck).mockResolvedValue(CLAIMED);
  vi.mocked(getStreamerById).mockResolvedValue({ id: 3, twitch_user_id: 'bc1' } as any);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(updateRedemptionStatus).mockResolvedValue(undefined);
  vi.mocked(revertRedemptionPricing).mockResolvedValue(undefined);
});

afterEach(() => {
  clearRefundAttempts();
  vi.useRealTimers();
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

describe('fulfilRedemption', () => {
  it('does nothing when the redemption was already resolved', async () => {
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await fulfilRedemption('red1')).toBe(false);
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });

  it('retries a transient failure to mark it fulfilled, never refunding (the actions ran)', async () => {
    vi.useFakeTimers();
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503')).mockRejectedValueOnce(new Error('503'));

    expect(await fulfilRedemption('red1')).toBe(true);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);
    // Fulfilment retries are 30s apart, far shorter than the acknowledgement timeout.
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
    await fulfilRedemption('red1');
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(3);

    vi.mocked(updateRedemptionStatus).mockReset().mockRejectedValueOnce(new TwitchRedemptionNotFoundError('gone'));
    expect(await fulfilRedemption('red1')).toBe(true);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(updateRedemptionStatus).toHaveBeenCalledTimes(1);
  });

  it('drops an earlier refund attempt that lost the race to it', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('timeout'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('timeout');

    await fulfilRedemption('red1');
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new TwitchRedemptionNotFoundError('gone'));
    await refundRedemption('red1', 'no_ack');

    expect(finishRedemptionRefund).toHaveBeenCalledWith('red1', 'refund_failed', 'gone');
  });
});

describe('clearRefundAttempts', () => {
  it('forgets that a cancel may have gone out, so a later 404 is a refusal', async () => {
    vi.mocked(updateRedemptionStatus)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new TwitchRedemptionNotFoundError('gone'));
    await expect(refundRedemption('red1', 'no_ack')).rejects.toThrow('timeout');

    clearRefundAttempts();
    await refundRedemption('red1', 'no_ack');

    expect(finishRedemptionRefund).toHaveBeenCalledExactlyOnceWith('red1', 'refund_failed', 'gone');
  });
});
