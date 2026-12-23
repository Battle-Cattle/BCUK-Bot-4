import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db', () => ({ getViewerWelcomeSettings: vi.fn(), saveRedeemedViewerWelcome: vi.fn(), getStreamerById: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../pricing/rewardPricingService', () => ({ revertRedemptionPricing: vi.fn() }));
vi.mock('../twitchRewardsApi', () => ({
  updateRedemptionStatus: vi.fn(),
  TwitchRedemptionNotFoundError: class extends Error {},
  TwitchRewardUnsupportedError: class extends Error {},
  TwitchRewardAuthError: class extends Error {},
}));

import { getViewerWelcomeSettings, saveRedeemedViewerWelcome, getStreamerById } from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { revertRedemptionPricing } from '../pricing/rewardPricingService';
import {
  updateRedemptionStatus, TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError, TwitchRewardAuthError,
} from '../twitchRewardsApi';
import { assessWelcomeRedemption, settleWelcomeRedemption } from './welcomeRedemption';

const event = {
  id: 'r1',
  user_id: '42',
  user_login: 'viewer',
  user_name: 'Viewer',
  broadcaster_user_login: 'streamer',
  reward: { id: 'welcome', title: 'Set my welcome' },
  user_input: ' hello ',
  redeemed_at: '2026-01-01T10:00:00Z',
};
const accepted = { ok: true, message: 'hello' } as const;
const rejected = { ok: false, problem: 'link' } as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: true, rewardId: 'welcome' });
  vi.mocked(getStreamerById).mockResolvedValue({ twitch_user_id: '900' } as never);
  vi.mocked(getValidToken).mockResolvedValue('token');
});

describe('assessWelcomeRedemption', () => {
  it('accepts the welcome reward with an allowed message', async () => {
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual(accepted);
  });

  it.each([null, { enabled: true, rewardId: 'other' }, { enabled: true, rewardId: null }])(
    'ignores a redemption of any other reward (%o)', async (settings) => {
      vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings);
      await expect(assessWelcomeRedemption(event, 7)).resolves.toBeNull();
    },
  );

  it('rejects the welcome reward while welcomes are off', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: false, rewardId: 'welcome' });
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual({ ok: false, problem: 'disabled' });
  });
});

describe('settleWelcomeRedemption', () => {
  it('does nothing for another reward', async () => {
    await settleWelcomeRedemption(null, event, 7);
    expect(saveRedeemedViewerWelcome).not.toHaveBeenCalled();
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });

  it('stores an accepted message, then fulfils the redemption', async () => {
    await settleWelcomeRedemption(accepted, event, 7);
    expect(saveRedeemedViewerWelcome).toHaveBeenCalledWith(7, {
      twitchUserId: '42', twitchLogin: 'viewer', displayName: 'Viewer', message: 'hello', redeemedAt: new Date(event.redeemed_at),
    });
    expect(updateRedemptionStatus).toHaveBeenCalledWith('900', 'welcome', 'r1', 'FULFILLED', 'token');
    expect(revertRedemptionPricing).not.toHaveBeenCalled();
  });

  it('keeps a stored message when fulfilling fails', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValue(new Error('down'));
    await expect(settleWelcomeRedemption(accepted, event, 7)).resolves.toBeUndefined();
  });

  it('rejects without fulfilling when the message cannot be stored', async () => {
    vi.mocked(saveRedeemedViewerWelcome).mockRejectedValue(new Error('db'));
    await expect(settleWelcomeRedemption(accepted, event, 7)).rejects.toThrow('db');
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });

  it('uses the current time when redeemed_at is unreadable', async () => {
    vi.useFakeTimers({ now: new Date('2026-02-02T00:00:00Z') });
    await settleWelcomeRedemption(accepted, { ...event, redeemed_at: 'nonsense' }, 7);
    vi.useRealTimers();
    expect(vi.mocked(saveRedeemedViewerWelcome).mock.calls[0]![1].redeemedAt).toEqual(new Date('2026-02-02T00:00:00Z'));
  });

  it('cancels a rejected redemption and reverts its price increment', async () => {
    await settleWelcomeRedemption(rejected, event, 7);
    expect(saveRedeemedViewerWelcome).not.toHaveBeenCalled();
    expect(updateRedemptionStatus).toHaveBeenCalledWith('900', 'welcome', 'r1', 'CANCELED', 'token');
    expect(revertRedemptionPricing).toHaveBeenCalledWith(7, 'welcome', Date.parse(event.redeemed_at));
  });

  it('still resolves when the price revert fails', async () => {
    vi.mocked(revertRedemptionPricing).mockRejectedValue(new Error('db'));
    await expect(settleWelcomeRedemption(rejected, event, 7)).resolves.toBeUndefined();
  });

  it.each([TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError])(
    'gives up on a refund Twitch refuses for good (%o)', async (Refusal) => {
      vi.mocked(updateRedemptionStatus).mockRejectedValue(new (Refusal as new (m: string) => Error)('no'));
      await expect(settleWelcomeRedemption(rejected, event, 7)).resolves.toBeUndefined();
      expect(revertRedemptionPricing).not.toHaveBeenCalled();
    },
  );

  it('throws on a 401, which reconnecting the account fixes', async () => {
    const AuthError = TwitchRewardAuthError as new (m: string) => Error;
    vi.mocked(updateRedemptionStatus).mockRejectedValue(new AuthError('401'));
    await expect(settleWelcomeRedemption(rejected, event, 7)).rejects.toThrow('401');
  });

  it('throws on a transient refund failure, so the redemption is retried', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValue(new Error('503'));
    await expect(settleWelcomeRedemption(rejected, event, 7)).rejects.toThrow('503');
  });

  it('throws when there is no usable broadcaster token', async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    await expect(settleWelcomeRedemption(rejected, event, 7)).rejects.toThrow('No usable broadcaster token');
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });
});
