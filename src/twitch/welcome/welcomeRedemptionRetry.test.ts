import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RedemptionProgress, RedemptionEffect } from '../../db';

// A welcome redemption across attempts: `handleRedemption` and the welcome module run for real against a
// ledger that keeps what earlier attempts recorded (#1590, #1613).

/** The redemption ledger's rows, by redemption id. */
const ledger = new Map<string, RedemptionProgress>();

vi.mock('../../db', async () => ({
  getVideosForReward: vi.fn(), getStreamerById: vi.fn(), recordStreamerEvent: vi.fn(),
  fitStreamerEventText: (await import('../../db/eventLogText.js')).fitStreamerEventText,
  getRedemptionProgress: vi.fn(), markRedemptionEffect: vi.fn(),
  getViewerWelcomeSettings: vi.fn(), saveRedeemedViewerWelcome: vi.fn(),
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../pricing/rewardPricingService', () => ({ applyRedemptionPricing: vi.fn() }));
vi.mock('../eventsub/twitchEventSubRedemptionAcks', () => ({
  prepareRedemptionConfirmation: vi.fn(), pushRedemptionForConfirmation: vi.fn(),
}));
vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../twitchRewardsApi', () => ({
  updateRedemptionStatus: vi.fn(),
  TwitchRedemptionNotFoundError: class extends Error {},
  TwitchRewardUnsupportedError: class extends Error {},
}));

import {
  getVideosForReward, getStreamerById, getRedemptionProgress, markRedemptionEffect, getViewerWelcomeSettings,
  saveRedeemedViewerWelcome, recordStreamerEvent,
} from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { updateRedemptionStatus } from '../twitchRewardsApi';
import { applyRedemptionPricing } from '../pricing/rewardPricingService';
import { handleRedemption } from '../eventsub/twitchEventSubRedemption';
import { seenRedemptionIds, pendingRedemptionIds } from '../eventsub/twitchEventSubRedemptionDedup';

const event = {
  id: 'r1', user_id: '42', user_login: 'viewer', user_name: 'Viewer', broadcaster_user_login: 'streamer',
  broadcaster_user_id: '900', reward: { id: 'welcome', title: 'Set my welcome' }, user_input: 'hello',
  redeemed_at: '2026-01-01T10:00:00Z',
};

/** Handles the redemption once, as a live delivery or a replay would. */
const attempt = () => handleRedemption('streamer', event, {} as never, 7);

/**
 * Sets the streamer's switch and connected account.
 * @param enabled - Whether welcomes are on.
 * @param connectedAccountId - The connected Twitch account.
 */
function settings(enabled: boolean, connectedAccountId = '900'): void {
  vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled, rewardId: 'welcome', connectedAccountId, ownsWelcomes: true, welcomeAccountId: connectedAccountId });
}

/** The statuses sent to Twitch, in order. */
const statuses = () => vi.mocked(updateRedemptionStatus).mock.calls.map((c) => c[3]);

beforeEach(() => {
  vi.resetAllMocks();
  ledger.clear();
  seenRedemptionIds.clear();
  pendingRedemptionIds.clear();
  vi.mocked(getRedemptionProgress).mockImplementation(async (id) => ledger.get(id) ?? null);
  vi.mocked(markRedemptionEffect).mockImplementation(async (id: string, _streamer: number, effect: RedemptionEffect) => {
    const row = ledger.get(id) ?? { dashboardRecorded: false, pricingApplied: false, welcomeVerdict: null, handled: false };
    if (effect === 'dashboard_recorded') row.dashboardRecorded = true;
    else if (effect === 'pricing_applied') row.pricingApplied = true;
    else if (effect === 'handled') row.handled = true;
    else row.welcomeVerdict = effect === 'welcome_accepted' ? 'accepted' : 'refunded';
    ledger.set(id, row);
  });
  vi.mocked(getStreamerById).mockResolvedValue({ twitch_user_id: '900', discord_id: '1' } as never);
  vi.mocked(getValidToken).mockResolvedValue('token');
  vi.mocked(getVideosForReward).mockResolvedValue([]);
  vi.mocked(saveRedeemedViewerWelcome).mockResolvedValue(true);
});

describe('a welcome redemption retried', () => {
  it('stays accepted when the save failed and welcomes were switched off meanwhile', async () => {
    settings(true);
    vi.mocked(saveRedeemedViewerWelcome).mockRejectedValueOnce(new Error('db'));
    await expect(attempt()).rejects.toThrow('db');
    settings(false);
    await attempt();
    expect(saveRedeemedViewerWelcome).toHaveBeenCalledTimes(2);
    expect(statuses()).toEqual(['FULFILLED']);
  });

  it('stays accepted when it failed before pricing', async () => {
    settings(true);
    vi.mocked(recordStreamerEvent).mockRejectedValueOnce(new Error('db'));
    await expect(attempt()).rejects.toThrow('db');
    settings(false);
    await attempt();
    expect(statuses()).toEqual(['FULFILLED']);
    expect(applyRedemptionPricing).toHaveBeenCalledOnce();
  });

  it('stays refunded when welcomes were switched on meanwhile, and is never stored', async () => {
    settings(false);
    vi.mocked(updateRedemptionStatus).mockRejectedValueOnce(new Error('503'));
    await expect(attempt()).rejects.toThrow('503');
    settings(true);
    await attempt();
    expect(statuses()).toEqual(['CANCELED', 'CANCELED']);
    expect(saveRedeemedViewerWelcome).not.toHaveBeenCalled();
  });

  it('stores and sends nothing when the streamer changed account between attempts', async () => {
    settings(true);
    vi.mocked(saveRedeemedViewerWelcome).mockRejectedValueOnce(new Error('db'));
    await expect(attempt()).rejects.toThrow('db');
    settings(false, '901');
    await attempt();
    expect(saveRedeemedViewerWelcome).toHaveBeenCalledOnce();
    expect(statuses()).toEqual([]);
    expect(ledger.get('r1')!.handled).toBe(true);
  });
});
