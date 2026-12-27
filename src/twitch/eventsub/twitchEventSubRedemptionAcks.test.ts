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
  REDEMPTION_ACK_TIMEOUT_MS, prepareRedemptionConfirmation, trackRedemptionAck,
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

  it('remembers a success that arrives while another refund holds the row', async () => {
    await pushRedemptionForConfirmation('d1', EVENT);
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await acknowledgeRedemption('red1', { ok: true, keyId: 2 })).toBe(false);

    expect(await acknowledgeRedemption('red1', { ok: false, keyId: 1 })).toBe(false);

    expect(claimRedemptionAck).toHaveBeenCalledTimes(1);
  });

  it('fulfils, not refunds, a success that arrived during a refund Twitch then failed', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    await pushRedemptionForConfirmation('d1', EVENT);
    let failCancel!: (err: Error) => void;
    vi.mocked(updateRedemptionStatus).mockImplementationOnce(() => new Promise((_resolve, reject) => { failCancel = reject; }));
    await acknowledgeRedemption('red1', { ok: false, keyId: 1 });
    leaveConnected(1);
    await flushMicrotasks();
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    expect(await acknowledgeRedemption('red1', { ok: true, keyId: 2 })).toBe(false);

    failCancel(new Error('503'));
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);

    expect(updateRedemptionStatus).toHaveBeenLastCalledWith('bc1', 'rwd1', 'red1', 'FULFILLED', 'user-token');
    expect(finishRedemptionRefund).not.toHaveBeenCalled();
  });

  it('still refunds after a recorded success if the row can no longer be fulfilled', async () => {
    vi.useFakeTimers();
    trackRedemptionAck('red1', 'streamer');
    await pushRedemptionForConfirmation('d1', EVENT);
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);
    await acknowledgeRedemption('red1', { ok: true, keyId: 2 });
    trackRedemptionAck('red1', 'streamer');
    vi.mocked(claimRedemptionAck).mockResolvedValueOnce(null);

    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);

    expect(claimRedemptionAck).toHaveBeenLastCalledWith('red1', expect.objectContaining({ status: 'refunding' }));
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

describe('clearRedemptionAcks', () => {
  it('also forgets refund attempts, so a later 404 is a refusal', async () => {
    vi.mocked(updateRedemptionStatus)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new TwitchRedemptionNotFoundError('gone'));
    await expect(acknowledgeRedemption('red1', { ok: false })).rejects.toThrow('timeout');

    clearRedemptionAcks();
    await acknowledgeRedemption('red1', { ok: false });

    expect(finishRedemptionRefund).toHaveBeenCalledExactlyOnceWith('red1', 'refund_failed', 'gone');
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

describe('a redemption id in upper case', () => {
  it('still finds its timer from the lower-cased id the companion routes pass on', () => {
    trackRedemptionAck('RED1', 'streamer');

    expect(extendRedemptionAck('red1')).toBe(true);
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
    await vi.advanceTimersByTimeAsync(REDEMPTION_ACK_TIMEOUT_MS);
    expect(releaseRedemptionAck).toHaveBeenCalledWith('red1');

    expect(extendRedemptionAck('red1')).toBe(false);
    vi.advanceTimersByTime(REDEMPTION_ACK_TIMEOUT_MS);
    await flushMicrotasks();
    expect(claimRedemptionAck).toHaveBeenCalledTimes(2);
  });
});
