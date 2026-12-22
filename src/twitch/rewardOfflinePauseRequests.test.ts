import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  getRewardOfflinePauseRow: vi.fn(),
  getStreamerById: vi.fn(),
}));
vi.mock('../db', () => db);

vi.mock('./twitchUserTokens', () => ({ getValidToken: vi.fn() }));

vi.mock('./twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return { getCustomRewards: vi.fn(), getCustomReward: vi.fn(), updateCustomReward: vi.fn(), TwitchRewardUnsupportedError, TwitchRewardAuthError };
});

const store = vi.hoisted(() => ({ live: undefined as boolean | undefined }));
vi.mock('./monitor/streamStatsStore', () => ({
  getStreamUserId: vi.fn(),
  getStreamStats: vi.fn(() => (store.live === undefined ? undefined : { live: store.live, checkedAt: 'x' })),
  onStreamStatsUpdated: vi.fn(),
}));

import { getValidToken } from './twitchUserTokens';
import { getCustomRewards, getCustomReward, updateCustomReward } from './twitchRewardsApi';
import { processStatsUpdate, startRewardOfflinePause, stopRewardOfflinePause } from './rewardOfflinePause';
import { requestOfflinePauseCheck, unpauseOptedOutRewardNow, isStreamerReward } from './rewardOfflinePauseRequests';
import { OFFLINE_PAUSE_GRACE_MS } from './rewardOfflinePauseDecision';

const T0 = 1_000_000;
const STREAMER = {
  id: 7, twitch_name: 'Streamer', twitch_user_id: 'tw7', eventsub_access_token: 'x', pause_rewards_offline: true, bot_enabled: true,
};

/**
 * Builds a Helix reward for the tests.
 * @param id - Reward UUID.
 * @returns A reward that is enabled and not paused.
 */
function reward(id: string): Record<string, unknown> {
  return { id, is_enabled: true, is_paused: false };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await stopRewardOfflinePause();
  startRewardOfflinePause();
  store.live = undefined;
  db.listOfflinePauseStreamers.mockResolvedValue([STREAMER]);
  db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set());
  db.listBotPausedRewardIds.mockResolvedValue([]);
  db.markRewardPausedByBot.mockResolvedValue(undefined);
  db.clearRewardPausedByBot.mockResolvedValue(undefined);
  db.getRewardOfflinePauseRow.mockResolvedValue(null);
  db.getStreamerById.mockResolvedValue(STREAMER);
  vi.mocked(getCustomReward).mockImplementation((async (_u: string, id: string) => reward(id)) as never);
  vi.mocked(getValidToken).mockResolvedValue('tok');
  vi.mocked(getCustomRewards).mockResolvedValue([] as never);
  vi.mocked(updateCustomReward).mockResolvedValue({} as never);
});

describe('acting at once on a change from the web panel', () => {
  it('unpauses what the bot paused when the switch is turned off, without waiting for the next poll', async () => {
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, pause_rewards_offline: false }]);
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = false;
    requestOfflinePauseCheck('Streamer');
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false }));
    await waitFor(() => expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a'));
  });

  it('does nothing for a streamer without a Twitch name, or while stopped', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    requestOfflinePauseCheck(null);
    await stopRewardOfflinePause();
    requestOfflinePauseCheck('Streamer');
    unpauseOptedOutRewardNow(7, 'a');
    expect(db.listOfflinePauseStreamers).not.toHaveBeenCalled();
    expect(db.getRewardOfflinePauseRow).not.toHaveBeenCalled();
  });

  it('logs a failed check rather than throwing', async () => {
    db.listOfflinePauseStreamers.mockRejectedValue(new Error('db down'));
    requestOfflinePauseCheck('streamer');
    await waitFor(() => expect(testLog.error).toHaveBeenCalled());
  });

  it('unpauses a reward the streamer opted out when the bot had paused it', async () => {
    db.getRewardOfflinePauseRow.mockResolvedValue({ optedOut: true, pausedByBot: true });
    unpauseOptedOutRewardNow(7, 'a');
    await waitFor(() => expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a'));
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it.each([
    ['the streamer paused it themselves (no ledger row)', null],
    ['the bot did not pause it', { optedOut: true, pausedByBot: false }],
    ['it was opted back in before the unpause ran', { optedOut: false, pausedByBot: true }],
  ])('leaves a reward alone when %s', async (_name, row) => {
    db.getRewardOfflinePauseRow.mockResolvedValue(row);
    unpauseOptedOutRewardNow(7, 'a');
    await waitFor(() => expect(db.getRewardOfflinePauseRow).toHaveBeenCalled());
    await stopRewardOfflinePause(); // waits for the queued pass
    expect(updateCustomReward).not.toHaveBeenCalled();
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
  });

  it('runs after a pause pass that is already pausing the reward, so the reward ends up unpaused', async () => {
    const gate = deferred<unknown>();
    const events: string[] = [];
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    vi.mocked(updateCustomReward).mockImplementation(((_u: string, id: string, _t: string, input: { is_paused: boolean }) => {
      events.push(`${input.is_paused ? 'pause' : 'unpause'}-${id}`);
      return input.is_paused ? gate.promise : Promise.resolve({});
    }) as never);
    db.getRewardOfflinePauseRow.mockResolvedValue({ optedOut: true, pausedByBot: true });
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const pausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
    await waitFor(() => expect(events).toEqual(['pause-a'])); // the pause is on its way to Twitch
    unpauseOptedOutRewardNow(7, 'a');
    await new Promise((resolve) => { setTimeout(resolve, 20); }); // long enough for an unqueued unpause to reach Twitch
    expect(events).toEqual(['pause-a']); // queued behind it, not run beside it
    gate.resolve({});
    await pausing;
    await waitFor(() => expect(events).toEqual(['pause-a', 'unpause-a']));
  });

  it('warns and keeps the ledger row when Twitch fails the unpause, so the next unpause settles it', async () => {
    db.getRewardOfflinePauseRow.mockResolvedValue({ optedOut: true, pausedByBot: true });
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('[TwitchAPI] updateCustomReward failed: 500'));
    unpauseOptedOutRewardNow(7, 'a');
    await waitFor(() => expect(testLog.warn).toHaveBeenCalled());
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
  });

  it('logs rather than throws when the ledger read fails', async () => {
    db.getRewardOfflinePauseRow.mockRejectedValue(new Error('db down'));
    unpauseOptedOutRewardNow(7, 'a');
    await waitFor(() => expect(testLog.error).toHaveBeenCalled());
  });
});

describe('queued unpauses and reward checks', () => {
  it('uses the connection the streamer has when its turn comes, so a removed one is not used', async () => {
    db.getStreamerById.mockResolvedValue(null);
    unpauseOptedOutRewardNow(7, 'a');
    await waitFor(() => expect(db.getStreamerById).toHaveBeenCalledWith(7));
    await stopRewardOfflinePause();
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('says whether Twitch has the reward among those this app manages', async () => {
    await expect(isStreamerReward(STREAMER as never, 'a')).resolves.toBe(true);
    expect(getCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok');
    vi.mocked(getCustomReward).mockResolvedValue(null);
    await expect(isStreamerReward(STREAMER as never, 'b')).resolves.toBe(false);
  });

  it('rejects without a usable Twitch connection', async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    await expect(isStreamerReward(STREAMER as never, 'a')).rejects.toThrow('No usable Twitch connection');
    expect(getCustomReward).not.toHaveBeenCalled();
  });
});
