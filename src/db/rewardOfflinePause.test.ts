import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  setPauseRewardsOffline, listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
  getOfflinePauseSettings, getRewardOfflinePauseRow, setRewardOfflinePauseOptOut, deleteRewardOfflinePauseRow,
  deleteRewardOfflinePauseRows, } from './rewardOfflinePause';

const execute = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getPool).mockReturnValue({ execute } as never);
});

describe('rewardOfflinePause db', () => {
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

  it('reads the switch, the bot flag and the two reward sets for the page', async () => {
    execute.mockResolvedValueOnce([[{ pause_rewards_offline: 1, is_twitch_bot_enabled: 1 }]]).mockResolvedValueOnce([[
      { twitch_reward_id: 'a', opted_out: 1, paused_by_bot: 0 },
      { twitch_reward_id: 'b', opted_out: 0, paused_by_bot: 1 },
      { twitch_reward_id: 'c', opted_out: 1, paused_by_bot: 1 },
    ]]);
    await expect(getOfflinePauseSettings(5)).resolves.toEqual({
      enabled: true, botEnabled: true, optedOut: new Set(['a', 'c']), botPaused: new Set(['b', 'c']),
    });
  });

  it('reads everything as off and empty for a streamer that has no row', async () => {
    execute.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]);
    await expect(getOfflinePauseSettings(5)).resolves.toEqual({ enabled: false, botEnabled: false, optedOut: new Set(), botPaused: new Set() });
  });

  it('reads one reward\'s flags, or null without a row', async () => {
    execute.mockResolvedValueOnce([[{ opted_out: 1, paused_by_bot: 0 }]]).mockResolvedValueOnce([[]]);
    await expect(getRewardOfflinePauseRow(5, 'rwd')).resolves.toEqual({ optedOut: true, pausedByBot: false });
    await expect(getRewardOfflinePauseRow(5, 'rwd')).resolves.toBeNull();
  });

  it('opts a reward out with a row-alias upsert that keeps the bot-pause mark', async () => {
    execute.mockResolvedValue([{}]);
    await setRewardOfflinePauseOptOut(5, 'rwd', true);
    const [sql, params] = execute.mock.calls[0]!;
    expect(sql).toContain('AS new_row');
    expect(sql).not.toContain('paused_by_bot');
    expect(params).toEqual([5, 'rwd']);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('opts a reward back in, then drops the row only when the bot has not paused it', async () => {
    execute.mockResolvedValue([{}]);
    await setRewardOfflinePauseOptOut(5, 'rwd', false);
    expect(execute.mock.calls[0]![0]).toContain('opted_out = 0');
    expect(execute.mock.calls[1]![0]).toMatch(/DELETE FROM reward_offline_pause .*opted_out = 0 AND paused_by_bot = 0/);
  });

  it('deletes a reward\'s row whatever its flags', async () => {
    execute.mockResolvedValue([{}]);
    await deleteRewardOfflinePauseRow(5, 'rwd');
    expect(execute.mock.calls[0]![0]).toMatch(/^DELETE FROM reward_offline_pause WHERE streamer_id = \? AND twitch_reward_id = \?$/);
    expect(execute.mock.calls[0]![1]).toEqual([5, 'rwd']);
  });

  it('deletes every ledger row of one streamer', async () => {
    execute.mockResolvedValue([{}]);
    await deleteRewardOfflinePauseRows(5);
    expect(execute).toHaveBeenCalledWith('DELETE FROM reward_offline_pause WHERE streamer_id = ?', [5]);
  });
});
