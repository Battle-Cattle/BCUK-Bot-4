import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db', () => ({ getViewerWelcomeSettings: vi.fn(), saveRedeemedViewerWelcome: vi.fn(), getStreamerById: vi.fn(),
  markRedemptionEffect: vi.fn(),
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../twitchRewardsApi', () => ({
  updateRedemptionStatus: vi.fn(),
  TwitchRedemptionNotFoundError: class extends Error {},
  TwitchRewardUnsupportedError: class extends Error {},
  TwitchRewardAuthError: class extends Error {},
}));

import { getViewerWelcomeSettings, saveRedeemedViewerWelcome, getStreamerById, markRedemptionEffect } from '../../db';
import { getValidToken } from '../twitchUserTokens';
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
  broadcaster_user_id: '900',
  reward: { id: 'welcome', title: 'Set my welcome' },
  user_input: ' hello ',
  redeemed_at: '2026-01-01T10:00:00Z',
};
const accepted = { ok: true, message: 'hello' } as const;
const rejected = { ok: false, problem: 'link' } as const;

/**
 * The streamer's settings: welcomes on for the `welcome` reward, connected to the event's channel.
 * @param over - Values to change.
 * @returns The settings.
 */
function settings(over: { enabled?: boolean; rewardId?: string | null; connectedAccountId?: string | null; ownsWelcomes?: boolean } = {}) {
  return { enabled: true, rewardId: 'welcome', connectedAccountId: '900', ownsWelcomes: true, welcomeAccountId: '900', ...over };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings());
  vi.mocked(saveRedeemedViewerWelcome).mockResolvedValue(true);
  vi.mocked(getStreamerById).mockResolvedValue({ twitch_user_id: '900' } as never);
  vi.mocked(getValidToken).mockResolvedValue('token');
});

describe('assessWelcomeRedemption', () => {
  it('accepts the welcome reward with an allowed message, storing the verdict', async () => {
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual(accepted);
    expect(markRedemptionEffect).toHaveBeenCalledWith('r1', 7, 'welcome_accepted');
  });

  it('rejects when the verdict cannot be stored, before anything acts on it', async () => {
    vi.mocked(markRedemptionEffect).mockRejectedValue(new Error('db'));
    await expect(assessWelcomeRedemption(event, 7)).rejects.toThrow('db');
  });

  it('keeps an earlier refund once welcomes are switched on', async () => {
    await expect(assessWelcomeRedemption(event, 7, 'refunded')).resolves.toEqual({ ok: false, problem: 'refunded_earlier' });
    expect(markRedemptionEffect).not.toHaveBeenCalled();
  });

  it.each(['welcome', 'other'])('takes no redemption of the %s reward from a channel since left', async (id) => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings({ connectedAccountId: '901', rewardId: null }));
    await expect(assessWelcomeRedemption({ ...event, reward: { id } }, 7, 'accepted'))
      .resolves.toEqual({ ok: false, problem: 'former_channel' });
    expect(markRedemptionEffect).not.toHaveBeenCalled();
  });

  it('refunds while the connected account has not taken the welcomes over', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings({ ownsWelcomes: false }));
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual({ ok: false, problem: 'disabled' });
  });

  it('assesses as usual while the streamer is disconnected', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings({ connectedAccountId: null }));
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual(accepted);
  });

  it.each([null, settings({ rewardId: 'other' }), settings({ rewardId: null })])(
    'ignores a redemption of any other reward (%o)', async (stored) => {
      vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
      await expect(assessWelcomeRedemption(event, 7)).resolves.toBeNull();
    },
  );

  it('rejects the welcome reward while welcomes are off', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings({ enabled: false }));
    await expect(assessWelcomeRedemption(event, 7)).resolves.toEqual({ ok: false, problem: 'disabled' });
    expect(markRedemptionEffect).toHaveBeenCalledWith('r1', 7, 'welcome_refunded');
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
    }, '900');
    expect(updateRedemptionStatus).toHaveBeenCalledWith('900', 'welcome', 'r1', 'FULFILLED', 'token');
  });

  it('keeps a stored message when fulfilling fails', async () => {
    vi.mocked(updateRedemptionStatus).mockRejectedValue(new Error('down'));
    await expect(settleWelcomeRedemption(accepted, event, 7)).resolves.toBe(true);
  });

  it('neither fulfils nor goes live when the streamer changed account before the save', async () => {
    vi.mocked(saveRedeemedViewerWelcome).mockResolvedValue(false);
    await expect(settleWelcomeRedemption(accepted, event, 7)).resolves.toBe(false);
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });

  it('leaves a redemption from a channel since left in its queue', async () => {
    await expect(settleWelcomeRedemption({ ok: false, problem: 'former_channel' }, event, 7)).resolves.toBe(false);
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
  });

  it('never uses another account\'s token on the redemption\'s channel', async () => {
    vi.mocked(getStreamerById).mockResolvedValue({ twitch_user_id: '901' } as never);
    await expect(settleWelcomeRedemption(rejected, event, 7)).rejects.toThrow('No usable broadcaster token');
    expect(updateRedemptionStatus).not.toHaveBeenCalled();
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

  it('still accepts a redemption an earlier attempt accepted after welcomes are switched off', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(settings({ enabled: false }));
    await expect(assessWelcomeRedemption(event, 7, 'accepted')).resolves.toEqual(accepted);
  });

  it('cancels a rejected redemption', async () => {
    await settleWelcomeRedemption(rejected, event, 7);
    expect(saveRedeemedViewerWelcome).not.toHaveBeenCalled();
    expect(updateRedemptionStatus).toHaveBeenCalledWith('900', 'welcome', 'r1', 'CANCELED', 'token');
  });

  it.each([TwitchRedemptionNotFoundError, TwitchRewardUnsupportedError])(
    'gives up on a refund Twitch refuses for good (%o)', async (Refusal) => {
      vi.mocked(updateRedemptionStatus).mockRejectedValue(new (Refusal as new (m: string) => Error)('no'));
      await expect(settleWelcomeRedemption(rejected, event, 7)).resolves.toBe(false);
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
