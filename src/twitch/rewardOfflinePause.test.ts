import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../test-utils/loggerMock';
import { deferred } from '../test-utils/deferredPromise';

vi.mock('../shared/logger', () => ({ createLogger: mockLogger }));

const db = vi.hoisted(() => ({
  getAllEventSubStreamers: vi.fn(),
  listPauseRewardsOfflineStreamerIds: vi.fn(),
  listOfflinePauseOptedOutRewardIds: vi.fn(),
  listBotPausedRewardIds: vi.fn(),
  markRewardPausedByBot: vi.fn(),
  clearRewardPausedByBot: vi.fn(),
}));
vi.mock('../db', () => db);

vi.mock('./twitchUserTokens', () => ({ getValidToken: vi.fn() }));

vi.mock('./twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return { getCustomRewards: vi.fn(), updateCustomReward: vi.fn(), TwitchRewardUnsupportedError, TwitchRewardAuthError };
});

const store = vi.hoisted(() => ({ live: undefined as boolean | undefined, listener: null as null | ((l: string[]) => void) }));
vi.mock('./monitor/streamStatsStore', () => ({
  getStreamStats: vi.fn(() => (store.live === undefined ? undefined : { live: store.live, checkedAt: 'x' })),
  onStreamStatsUpdated: vi.fn((l: (logins: string[]) => void) => { store.listener = l; }),
}));

import { getValidToken } from './twitchUserTokens';
import { getCustomRewards, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from './twitchRewardsApi';
import {
  decidePauseAction, processStatsUpdate, startRewardOfflinePause, stopRewardOfflinePause, OFFLINE_PAUSE_GRACE_MS,
} from './rewardOfflinePause';

const T0 = 1_000_000;
const STREAMER = { id: 7, twitch_name: 'Streamer', twitch_user_id: 'tw7', eventsub_access_token: 'x' };

/**
 * Builds a Helix reward for the tests.
 * @param id - Reward UUID.
 * @param over - Fields to override.
 * @returns A reward that is enabled and not paused.
 */
function reward(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, is_enabled: true, is_paused: false, ...over };
}

/**
 * Runs the offline stretch: the first offline update, then one a grace period later.
 * @returns Resolves once the second update's passes have settled.
 */
async function offlineForGrace(): Promise<void> {
  store.live = false;
  await processStatsUpdate(['streamer'], T0);
  await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
}

beforeEach(() => {
  vi.clearAllMocks();
  stopRewardOfflinePause();
  startRewardOfflinePause();
  store.live = undefined;
  db.getAllEventSubStreamers.mockResolvedValue([STREAMER]);
  db.listPauseRewardsOfflineStreamerIds.mockResolvedValue(new Set([7]));
  db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set());
  db.listBotPausedRewardIds.mockResolvedValue([]);
  db.markRewardPausedByBot.mockResolvedValue(undefined);
  db.clearRewardPausedByBot.mockResolvedValue(undefined);
  vi.mocked(getValidToken).mockResolvedValue('tok');
  vi.mocked(getCustomRewards).mockResolvedValue([] as never);
  vi.mocked(updateCustomReward).mockResolvedValue({} as never);
});

describe('decidePauseAction', () => {
  const fresh = () => ({ offlineSince: null as number | null, paused: null as boolean | null, generation: 0 });

  it('waits out the grace period, then pauses once', () => {
    const s = { ...fresh(), paused: false };
    expect(decidePauseAction(s, false, true, T0)).toBe('none');
    expect(s.offlineSince).toBe(T0);
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS - 1)).toBe('none');
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS)).toBe('pause');
    s.paused = true;
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS * 2)).toBe('none');
  });

  it('unpauses when live, and forgets the offline start', () => {
    const s = { offlineSince: T0, paused: true as boolean | null, generation: 0 };
    expect(decidePauseAction(s, true, true, T0 + 1)).toBe('unpause');
    expect(s.offlineSince).toBeNull();
    s.paused = false;
    expect(decidePauseAction(s, true, true, T0 + 2)).toBe('none');
  });

  it('unpauses on the first update after a restart (state unknown), live or switched off', () => {
    expect(decidePauseAction(fresh(), true, true, T0)).toBe('unpause');
    expect(decidePauseAction(fresh(), false, false, T0)).toBe('unpause');
  });

  it('restarts the grace period after a restart while offline instead of pausing at once', () => {
    expect(decidePauseAction(fresh(), false, true, T0)).toBe('none');
  });

  it('unpauses what it paused when the switch is turned off', () => {
    expect(decidePauseAction({ offlineSince: T0, paused: true, generation: 0 }, false, false, T0 + 1)).toBe('unpause');
  });

  it('never pauses a stream that is live or a streamer who switched it off', () => {
    expect(decidePauseAction({ offlineSince: T0, paused: false, generation: 0 }, false, false, T0 + OFFLINE_PAUSE_GRACE_MS)).toBe('none');
  });
});

describe('processStatsUpdate: pausing', () => {
  it('pauses the enabled, unpaused, non-opted-out rewards once the stream has been offline for the grace period', async () => {
    db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set(['opted']));
    vi.mocked(getCustomRewards).mockResolvedValue([
      reward('a'), reward('disabled', { is_enabled: false }), reward('paused', { is_paused: true }), reward('opted'), reward('b'),
    ] as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).not.toHaveBeenCalled();
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
    expect(getCustomRewards).toHaveBeenCalledWith('tw7', 'tok', { onlyManageable: true });
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => [c[1], c[3]])).toEqual([['a', { is_paused: true }], ['b', { is_paused: true }]]);
  });

  it('writes the ledger row before the Twitch call', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace();
    const markOrder = db.markRewardPausedByBot.mock.invocationCallOrder[0]!;
    expect(markOrder).toBeLessThan(vi.mocked(updateCustomReward).mock.invocationCallOrder[0]!);
    expect(db.markRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
  });

  it('drops the ledger row of a pause that failed and carries on with the next reward', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('boom'));
    await offlineForGrace();
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalledWith(7, 'b');
  });

  it('stops after an auth failure and tries the whole pass again on the next poll', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new TwitchRewardAuthError('401'));
    await offlineForGrace();
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(getCustomRewards).toHaveBeenCalledTimes(2);
  });

  it('pauses only once while the stream stays offline', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace();
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(getCustomRewards).toHaveBeenCalledTimes(1);
  });

  it('looks the streamers up once after a restart when no one has the switch on, then not again', async () => {
    db.listPauseRewardsOfflineStreamerIds.mockResolvedValue(new Set());
    await offlineForGrace();
    expect(db.getAllEventSubStreamers).toHaveBeenCalledTimes(1);
    expect(getCustomRewards).not.toHaveBeenCalled();
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(db.getAllEventSubStreamers).toHaveBeenCalledTimes(1);
  });

  it('does not look the streamers up again for a monitored login that is not a streamer', async () => {
    db.listPauseRewardsOfflineStreamerIds.mockResolvedValue(new Set());
    store.live = false;
    await processStatsUpdate(['someone'], T0);
    await processStatsUpdate(['someone'], T0 + 60_000);
    expect(db.getAllEventSubStreamers).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a streamer who has the switch off, and for a login that is not a streamer', async () => {
    db.listPauseRewardsOfflineStreamerIds.mockResolvedValue(new Set([99]));
    await offlineForGrace();
    await processStatsUpdate(['nobody'], T0 + OFFLINE_PAUSE_GRACE_MS);
    expect(getCustomRewards).not.toHaveBeenCalled();
  });

  it('does not pause without a usable token, and retries on the next poll', async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    await offlineForGrace();
    expect(getCustomRewards).not.toHaveBeenCalled();
    vi.mocked(getValidToken).mockResolvedValue('tok');
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(getCustomRewards).toHaveBeenCalledTimes(1);
  });

  it('abandons a pass whose stream went live while it was reading the rewards', async () => {
    const gate = deferred<unknown[]>();
    vi.mocked(getCustomRewards).mockReturnValue(gate.promise as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const pausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
    await vi.waitFor(() => expect(getCustomRewards).toHaveBeenCalled());
    store.live = true;
    const unpausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 1);
    gate.resolve([reward('a')]);
    await Promise.all([pausing, unpausing]);
    expect(updateCustomReward).not.toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });
});

describe('processStatsUpdate: unpausing', () => {
  it('unpauses what the bot paused when the stream goes live, and clears the ledger', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => [c[1], c[3]])).toEqual([['a', { is_paused: false }], ['b', { is_paused: false }]]);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'b');
  });

  it('does not call Twitch when nothing is in the ledger (a restart while live)', async () => {
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(getValidToken).not.toHaveBeenCalled();
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('drops the row of a reward that is gone (404) or not manageable (403), and keeps one that failed transiently', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['gone', 'foreign', 'flaky']);
    vi.mocked(updateCustomReward)
      .mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 404'))
      .mockRejectedValueOnce(new TwitchRewardUnsupportedError('403'))
      .mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 500'));
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'gone');
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'foreign');
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalledWith(7, 'flaky');
    // Not settled, so the next live update tries the flaky one again.
    db.listBotPausedRewardIds.mockResolvedValue(['flaky']);
    await processStatsUpdate(['streamer'], T0 + 60_000);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'flaky');
  });

  it('keeps the ledger when there is no usable token, and retries on the next update', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    vi.mocked(getValidToken).mockResolvedValueOnce(null);
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
    await processStatsUpdate(['streamer'], T0 + 60_000);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
  });

  it('treats a login that is no longer monitored (no stats) as live and unpauses it', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = undefined;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('unpauses when the streamer turns the switch off while the rewards are paused', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace();
    db.listPauseRewardsOfflineStreamerIds.mockResolvedValue(new Set());
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 60_000);
    expect(updateCustomReward).toHaveBeenLastCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('survives a database failure inside a pass', async () => {
    db.listBotPausedRewardIds.mockRejectedValue(new Error('db down'));
    store.live = true;
    await expect(processStatsUpdate(['streamer'], T0)).resolves.toBeUndefined();
  });
});

describe('start and stop', () => {
  it('reacts to stats updates through the listener once started, and ignores them once stopped', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = true;
    store.listener?.(['streamer']);
    await vi.waitFor(() => expect(updateCustomReward).toHaveBeenCalledTimes(1));
    stopRewardOfflinePause();
    await processStatsUpdate(['streamer'], T0 + 1);
    expect(db.listPauseRewardsOfflineStreamerIds).toHaveBeenCalledTimes(1);
  });

  it('logs rather than throws when an update fails', async () => {
    db.listPauseRewardsOfflineStreamerIds.mockRejectedValue(new Error('db down'));
    store.listener?.(['streamer']);
    await vi.waitFor(() => expect(db.listPauseRewardsOfflineStreamerIds).toHaveBeenCalled());
  });
});
