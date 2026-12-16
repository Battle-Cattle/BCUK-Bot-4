import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  listPauseRewardsOfflineStreamerIds, isPauseRewardsOfflineEnabled, setPauseRewardsOffline,
  listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
} from './rewardOfflinePause';

const execute = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPool).mockReturnValue({ execute } as never);
});

describe('rewardOfflinePause db', () => {
  it('lists the streamers with the pause on as numbers', async () => {
    execute.mockResolvedValueOnce([[{ id: 1 }, { id: '7' }]]);
    await expect(listPauseRewardsOfflineStreamerIds()).resolves.toEqual(new Set([1, 7]));
    expect(execute.mock.calls[0]![0]).toContain('pause_rewards_offline = 1');
  });

  it('reads one streamer\'s switch, and treats a missing streamer as off', async () => {
    execute.mockResolvedValueOnce([[{ pause_rewards_offline: 1 }]]).mockResolvedValueOnce([[{ pause_rewards_offline: 0 }]]).mockResolvedValueOnce([[]]);
    await expect(isPauseRewardsOfflineEnabled(5)).resolves.toBe(true);
    await expect(isPauseRewardsOfflineEnabled(5)).resolves.toBe(false);
    await expect(isPauseRewardsOfflineEnabled(5)).resolves.toBe(false);
  });

  it('sets the switch to 1 or 0 for the streamer', async () => {
    execute.mockResolvedValue([{}]);
    await setPauseRewardsOffline(5, true);
    await setPauseRewardsOffline(5, false);
    expect(execute.mock.calls[0]![1]).toEqual([1, 5]);
    expect(execute.mock.calls[1]![1]).toEqual([0, 5]);
  });

  it('lists the opted-out and the bot-paused rewards of a streamer', async () => {
    execute.mockResolvedValueOnce([[{ twitch_reward_id: 'a' }]]).mockResolvedValueOnce([[{ twitch_reward_id: 'b' }, { twitch_reward_id: 'c' }]]);
    await expect(listOfflinePauseOptedOutRewardIds(5)).resolves.toEqual(new Set(['a']));
    await expect(listBotPausedRewardIds(5)).resolves.toEqual(['b', 'c']);
    expect(execute.mock.calls[0]![0]).toContain('opted_out = 1');
    expect(execute.mock.calls[1]![0]).toContain('paused_by_bot = 1');
  });

  it('marks a reward paused with a row-alias upsert that keeps the opt-out flag', async () => {
    execute.mockResolvedValue([{}]);
    await markRewardPausedByBot(5, 'rwd');
    const [sql, params] = execute.mock.calls[0]!;
    expect(sql).toContain('AS new_row');
    expect(sql).not.toContain('opted_out');
    expect(params).toEqual([5, 'rwd']);
  });

  it('clears the mark, then drops the row only when it is neither paused nor opted out', async () => {
    execute.mockResolvedValue([{}]);
    await clearRewardPausedByBot(5, 'rwd');
    expect(execute.mock.calls[0]![0]).toContain('paused_by_bot = 0');
    expect(execute.mock.calls[1]![0]).toMatch(/DELETE FROM reward_offline_pause .*opted_out = 0 AND paused_by_bot = 0/);
  });
});
