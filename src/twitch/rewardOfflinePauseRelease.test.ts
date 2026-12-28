import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { deferred } from '../test-utils/deferredPromise';
import { waitFor } from '../test-utils/waitFor';

const testLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => testLog }));

const db = vi.hoisted(() => ({
  listOfflinePauseStreamers: vi.fn(),
  listOfflinePauseOptedOutRewardIds: vi.fn(),
  listBotPausedRewardIds: vi.fn(),
  markRewardPausedByBot: vi.fn(),
  clearRewardPausedByBot: vi.fn(),
  getStreamerById: vi.fn(),
  deleteRewardOfflinePauseRow: vi.fn(),
  getViewerWelcomeSettings: vi.fn(),
  markWelcomeRewardShown: vi.fn(),
  markWelcomeRewardHidden: vi.fn(),
  markWelcomeRewardLive: vi.fn(),
  listLiveWelcomeRewards: vi.fn(),
}));
vi.mock('../db', () => db);

vi.mock('./twitchUserTokens', () => ({ getValidToken: vi.fn(async () => 'tok') }));

vi.mock('./twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return { getCustomRewards: vi.fn(), getCustomReward: vi.fn(), updateCustomReward: vi.fn(), TwitchRewardUnsupportedError, TwitchRewardAuthError };
});

const store = vi.hoisted(() => ({ live: false }));
vi.mock('./monitor/streamStatsStore', () => ({
  getStreamStats: vi.fn(() => ({ live: store.live, checkedAt: 'x' })),
  getStreamUserId: vi.fn(),
  onStreamStatsUpdated: vi.fn(),
}));

import { getCustomRewards, getCustomReward, updateCustomReward } from './twitchRewardsApi';
import { processStatsUpdate, startRewardOfflinePause, stopRewardOfflinePause } from './rewardOfflinePause';
import { withRewardsReleased } from './rewardOfflinePauseRelease';
import { runWelcomeExclusive } from './welcome/welcomeRewardGuard';
import { OFFLINE_PAUSE_GRACE_MS } from './rewardOfflinePauseDecision';

const T0 = 1_000_000;
const STREAMER = { id: 7, twitch_name: 'Streamer', twitch_user_id: 'tw7', pause_rewards_offline: true, bot_enabled: true };
const reward = { id: 'a', is_enabled: true, is_paused: false };

beforeEach(async () => {
  vi.clearAllMocks();
  await stopRewardOfflinePause();
  startRewardOfflinePause();
  store.live = false;
  db.listOfflinePauseStreamers.mockResolvedValue([STREAMER]);
  db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set());
  db.listBotPausedRewardIds.mockResolvedValue(['a']);
  db.markRewardPausedByBot.mockResolvedValue(undefined);
  db.clearRewardPausedByBot.mockResolvedValue(undefined);
  db.getStreamerById.mockResolvedValue(STREAMER);
  db.markWelcomeRewardShown.mockResolvedValue(true);
  db.markWelcomeRewardHidden.mockResolvedValue(undefined);
  db.markWelcomeRewardLive.mockResolvedValue(undefined);
  db.listLiveWelcomeRewards.mockResolvedValue([]);
  vi.mocked(getCustomRewards).mockResolvedValue([reward] as never);
  vi.mocked(getCustomReward).mockResolvedValue(reward as never);
  vi.mocked(updateCustomReward).mockResolvedValue({} as never);
});

afterEach(() => { vi.useRealTimers(); });

describe('withRewardsReleased', () => {
  it('logs the ids still paused, before the change, when the unpause fails', async () => {
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('Twitch down'));
    const change = vi.fn(async () => {
      expect(testLog.error).toHaveBeenCalledWith(expect.stringContaining('unpause by hand: a'));
      return true;
    });
    await expect(withRewardsReleased([7], change)).resolves.toBe(true);
    expect(change).toHaveBeenCalledOnce();
  });

  it('makes the change when listing the stranded ids stalls', async () => {
    vi.useFakeTimers();
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('Twitch down'));
    db.listBotPausedRewardIds.mockResolvedValueOnce(['a']).mockReturnValue(deferred<string[]>().promise);
    const change = vi.fn(async () => true);
    const released = withRewardsReleased([7], change);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(released).resolves.toBe(true);
    expect(testLog.error).toHaveBeenCalledWith('Could not list the rewards still paused for streamer 7:', expect.any(Error));
  });

  it('still makes the change when the stranded ids cannot be listed', async () => {
    db.listBotPausedRewardIds.mockRejectedValue(new Error('DB down'));
    await expect(withRewardsReleased([7], async (recorded: boolean) => recorded)).resolves.toBe(false);
    expect(testLog.error).toHaveBeenCalledWith('Could not list the rewards still paused for streamer 7:', expect.any(Error));
  });

  it('unpauses what the bot paused before making the change, and returns what the change returned', async () => {
    const change = vi.fn(async () => 'removed');
    await expect(withRewardsReleased([7], change)).resolves.toBe('removed');
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
    expect(change).toHaveBeenCalledOnce();
    // Both were just asserted to have been called, so each order list has a first entry.
    expect(vi.mocked(updateCustomReward).mock.invocationCallOrder[0]!).toBeLessThan(change.mock.invocationCallOrder[0]!);
  });

  it('still makes the change when the unpause fails, and logs it', async () => {
    db.getStreamerById.mockRejectedValue(new Error('db down'));
    const change = vi.fn(async () => true);
    await expect(withRewardsReleased([7], change)).resolves.toBe(true);
    expect(testLog.warn).toHaveBeenCalledWith('Could not unpause the rewards of streamer 7 before the change:', expect.any(Error));
  });

  it('logs rewards Twitch would not unpause, and makes the change', async () => {
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('[TwitchAPI] updateCustomReward failed: 500'));
    const change = vi.fn(async () => true);
    await withRewardsReleased([7], change);
    expect(change).toHaveBeenCalled();
    expect(testLog.error).toHaveBeenCalledWith(expect.stringContaining('to unpause by hand: a'));
  });

  it('logs the id of a record it drops because Twitch says the reward is gone', async () => {
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('[TwitchAPI] updateCustomReward failed: 404'));
    await withRewardsReleased([7], async () => true);
    expect(testLog.error).toHaveBeenCalledWith(expect.stringContaining('Dropping the record of reward a for streamer 7'));
    expect(db.deleteRewardOfflinePauseRow).toHaveBeenCalledWith(7, 'a');
  });

  it('gives up waiting on a stuck Twitch call, and sends nothing more once it returns', async () => {
    vi.useFakeTimers();
    const stuck = deferred<unknown>();
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    vi.mocked(updateCustomReward).mockReturnValueOnce(stuck.promise as never).mockResolvedValue({} as never);
    const change = vi.fn(async () => true);
    const released = withRewardsReleased([7], change);
    await vi.advanceTimersByTimeAsync(8000);
    await released;
    expect(change).toHaveBeenCalled();
    stuck.resolve({});
    await vi.advanceTimersByTimeAsync(10);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
  });

  it('sends no more unpauses while the stranded ids are being listed', async () => {
    vi.useFakeTimers();
    const stuck = deferred<unknown>();
    db.listBotPausedRewardIds.mockResolvedValueOnce(['a', 'b']).mockReturnValue(deferred<string[]>().promise);
    vi.mocked(updateCustomReward).mockReturnValueOnce(stuck.promise as never).mockResolvedValue({} as never);
    const released = withRewardsReleased([7], async () => true);
    await vi.advanceTimersByTimeAsync(8000);
    // The stuck request returns while the listing is still waiting.
    stuck.resolve({});
    await vi.advanceTimersByTimeAsync(10);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    await released;
  });

  it('stops a pause pass under way and starts none while the change is made', async () => {
    const list = deferred<unknown[]>();
    vi.mocked(getCustomRewards).mockReturnValueOnce(list.promise as never);
    db.listBotPausedRewardIds.mockResolvedValue([]);
    await processStatsUpdate(['streamer'], T0);
    const pausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
    await waitFor(() => expect(getCustomRewards).toHaveBeenCalled());
    const change = deferred<boolean>();
    const released = withRewardsReleased([7], () => change.promise);
    list.resolve([reward]);
    await pausing;
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(updateCustomReward).not.toHaveBeenCalled();
    change.resolve(true);
    await released;
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 120_000);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });
});

describe('withRewardsReleased: the welcome reward', () => {
  beforeEach(() => {
    db.getViewerWelcomeSettings.mockResolvedValue({ enabled: true, rewardId: 'welcome', ownsWelcomes: true, welcomeAccountId: 'tw7' });
  });

  it('disables it while the old token still works, before the change', async () => {
    const change = vi.fn(async () => {
      expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'welcome', 'tok', { is_enabled: false });
      return true;
    });
    await withRewardsReleased([7], change);
    expect(change).toHaveBeenCalledOnce();
  });

  it('logs the rewards that may still be live before the change can erase them', async () => {
    db.listLiveWelcomeRewards.mockResolvedValue([{ accountId: 'tw7', rewardId: 'welcome' }]);
    const change = vi.fn(async () => {
      expect(testLog.error).toHaveBeenCalledWith('Welcome reward welcome of streamer 7 may still be redeemable on Twitch account tw7');
      return true;
    });
    await withRewardsReleased([7], change);
    expect(change).toHaveBeenCalledOnce();
  });

  it('still makes the change when those can\'t be listed', async () => {
    db.listLiveWelcomeRewards.mockRejectedValue(new Error('db down'));
    const change = vi.fn(async () => true);
    await withRewardsReleased([7], change);
    expect(change).toHaveBeenCalledOnce();
  });

  it.each([
    ['refused', () => Promise.resolve(false)],
    ['failed', () => Promise.reject(new Error('db down'))],
  ])('shows the reward again after a change that was %s', async (_case, change) => {
    await withRewardsReleased([7], change).catch(() => {});
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'welcome', 'tok', {
      is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false,
    }));
  });

  it('does not keep the change waiting on the repair afterwards', async () => {
    const enabling = deferred<Record<string, never>>();
    vi.mocked(updateCustomReward).mockImplementation(((_b: string, _r: string, _t: string, changes: { is_enabled?: boolean }) =>
      (changes.is_enabled ? enabling.promise : Promise.resolve({}))) as never);
    try {
      await expect(withRewardsReleased([7], async () => 'done')).resolves.toBe('done');
    } finally {
      // Or the repair holds the streamer's queue into the next test.
      enabling.resolve({});
      await runWelcomeExclusive(7, async () => {});
    }
  });

  it('still makes the change when disabling it stalls', async () => {
    vi.useFakeTimers();
    db.listBotPausedRewardIds.mockResolvedValue([]);
    vi.mocked(updateCustomReward).mockReturnValue(deferred<never>().promise);
    const change = vi.fn(async () => true);
    const released = withRewardsReleased([7], change);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(released).resolves.toBe(true);
    expect(change).toHaveBeenCalledOnce();
  });
});
