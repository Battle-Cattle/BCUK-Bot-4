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
  deleteRewardOfflinePauseRow: vi.fn(),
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

const store = vi.hoisted(() => ({ live: undefined as boolean | undefined, userId: undefined as string | undefined, listener: null as null | ((l: string[]) => void) }));
vi.mock('./monitor/streamStatsStore', () => ({
  getStreamStats: vi.fn(() => (store.live === undefined ? undefined : { live: store.live, checkedAt: 'x' })),
  getStreamUserId: vi.fn(() => store.userId),
  onStreamStatsUpdated: vi.fn((l: (logins: string[]) => void) => { store.listener = l; }),
}));

import { getValidToken } from './twitchUserTokens';
import { getCustomRewards, getCustomReward, updateCustomReward, TwitchRewardUnsupportedError, TwitchRewardAuthError } from './twitchRewardsApi';
import {
  processStatsUpdate, startRewardOfflinePause, stopRewardOfflinePause,
} from './rewardOfflinePause';
import { OFFLINE_PAUSE_GRACE_MS, OFFLINE_RESCAN_MS } from './rewardOfflinePauseDecision';

const T0 = 1_000_000;
const MINUTE = 60_000;
const STREAMER = {
  id: 7, twitch_name: 'Streamer', twitch_user_id: 'tw7', eventsub_access_token: 'x', pause_rewards_offline: true, bot_enabled: true,
};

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

beforeEach(async () => {
  vi.clearAllMocks();
  await stopRewardOfflinePause();
  startRewardOfflinePause();
  store.live = undefined;
  store.userId = undefined;
  db.getStreamerById.mockResolvedValue(STREAMER);
  db.deleteRewardOfflinePauseRow.mockResolvedValue(undefined);
  db.getRewardOfflinePauseRow.mockResolvedValue({ optedOut: true, pausedByBot: true });
  vi.mocked(getCustomReward).mockImplementation((async (_u: string, id: string) => reward(id)) as never);
  db.listOfflinePauseStreamers.mockResolvedValue([STREAMER]);
  db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set());
  db.listBotPausedRewardIds.mockResolvedValue([]);
  db.markRewardPausedByBot.mockResolvedValue(undefined);
  db.clearRewardPausedByBot.mockResolvedValue(undefined);
  vi.mocked(getValidToken).mockResolvedValue('tok');
  vi.mocked(getCustomRewards).mockResolvedValue([] as never);
  vi.mocked(updateCustomReward).mockResolvedValue({} as never);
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

  it('writes the ledger row before the Twitch call, and waits for the write to finish', async () => {
    const gate = deferred<unknown>();
    db.markRewardPausedByBot.mockReturnValue(gate.promise);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    const started: Promise<unknown>[] = [];
    try {
      store.live = false;
      await processStatsUpdate(['streamer'], T0);
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS));
      await waitFor(() => expect(db.markRewardPausedByBot).toHaveBeenCalledWith(7, 'a'));
      await new Promise((r) => setTimeout(r, 20));
      expect(updateCustomReward).not.toHaveBeenCalled(); // the row is still being written
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled(started);
    }
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });

  it('drops the ledger row of a pause Twitch refused (a 4xx, 403 or 401) and carries on with the next reward', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b'), reward('c')] as never);
    vi.mocked(updateCustomReward)
      .mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 400'))
      .mockRejectedValueOnce(new TwitchRewardUnsupportedError('403'))
      .mockResolvedValueOnce({} as never);
    await offlineForGrace();
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'b');
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalledWith(7, 'c');
    expect(updateCustomReward).toHaveBeenCalledTimes(3);
  });

  it('keeps the ledger row of a pause whose outcome is unknown (network error, 5xx), so a later unpause still finds it', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(updateCustomReward)
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 503'));
    await offlineForGrace();
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
  });

  it('stops after an auth failure, drops that row, and tries the whole pass again on the next poll', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new TwitchRewardAuthError('401'));
    await offlineForGrace();
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(getCustomRewards).toHaveBeenCalledTimes(2);
  });

  it('does nothing for a login that is not in the list (switch off, nothing paused)', async () => {
    db.listOfflinePauseStreamers.mockResolvedValue([]);
    await offlineForGrace();
    expect(getCustomRewards).not.toHaveBeenCalled();
    expect(getValidToken).not.toHaveBeenCalled();
  });

  it('never pauses for a streamer who has the switch off, or whose Twitch bot is disabled', async () => {
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, pause_rewards_offline: false }]);
    await offlineForGrace();
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, bot_enabled: false }]);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(getCustomRewards).not.toHaveBeenCalled();
  });

  it('does not pause without a usable token, and retries on the next poll', async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);
    await offlineForGrace();
    expect(getCustomRewards).not.toHaveBeenCalled();
    vi.mocked(getValidToken).mockResolvedValue('tok');
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(getCustomRewards).toHaveBeenCalledTimes(1);
  });

  it('abandons a pass whose stream went live while it was reading the rewards (state unknown after a restart)', async () => {
    const gate = deferred<unknown[]>();
    vi.mocked(getCustomRewards).mockReturnValue(gate.promise as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const pausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
    await waitFor(() => expect(getCustomRewards).toHaveBeenCalled());
    store.live = true;
    const unpausing = processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 1);
    gate.resolve([reward('a')]);
    await Promise.all([pausing, unpausing]);
    expect(updateCustomReward).not.toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });

  it('abandons a pass whose stream went live while it was reading the rewards, after a normal live stretch', async () => {
    const gate = deferred<unknown[]>();
    store.live = true;
    await processStatsUpdate(['streamer'], T0); // live: state becomes "unpaused"
    vi.mocked(getCustomRewards).mockReturnValue(gate.promise as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0 + MINUTE);
    const pausing = processStatsUpdate(['streamer'], T0 + MINUTE + OFFLINE_PAUSE_GRACE_MS);
    await waitFor(() => expect(getCustomRewards).toHaveBeenCalled());
    store.live = true;
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    const unpausing = processStatsUpdate(['streamer'], T0 + MINUTE + OFFLINE_PAUSE_GRACE_MS + 1);
    gate.resolve([reward('a')]);
    await Promise.all([pausing, unpausing]);
    expect(updateCustomReward).not.toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('runs the passes of one streamer in order: an unpause waits for the pause pass before it', async () => {
    const gate = deferred<unknown[]>();
    vi.mocked(getCustomRewards).mockReturnValue(gate.promise as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const events: string[] = [];
    vi.mocked(updateCustomReward).mockImplementation((async (_u: string, id: string, _t: string, input: { is_paused?: boolean }) => {
      events.push(`${input.is_paused ? 'pause' : 'unpause'}-${id}`);
      return {};
    }) as never);
    const started: Promise<unknown>[] = [];
    try {
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS));
      await waitFor(() => expect(getCustomRewards).toHaveBeenCalled());
      store.live = true;
      db.listBotPausedRewardIds.mockResolvedValue(['a']);
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 1));
      await new Promise((r) => setTimeout(r, 30));
      expect(events).toEqual([]); // neither pass has touched Twitch while the first still reads
    } finally {
      gate.resolve([reward('a')]);
      await Promise.allSettled(started);
    }
    expect(events).toEqual(['unpause-a']); // the pause pass saw the stream live and wrote nothing
  });

  it('unpauses the ledger when a stream that was offline across a restart goes live', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = false;
    await processStatsUpdate(['streamer'], T0); // state unknown after the restart: only the grace timer starts
    expect(updateCustomReward).not.toHaveBeenCalled();
    store.live = true;
    await processStatsUpdate(['streamer'], T0 + MINUTE);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
  });

  it('unpauses what a pass paused before it threw, when the stream goes live', async () => {
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    db.markRewardPausedByBot.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
    store.live = false;
    await processStatsUpdate(['streamer'], T0 + MINUTE);
    await processStatsUpdate(['streamer'], T0 + MINUTE + OFFLINE_PAUSE_GRACE_MS);
    expect(updateCustomReward).toHaveBeenCalledTimes(1); // 'a' was paused, then the ledger write for 'b' failed
    store.live = true;
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    await processStatsUpdate(['streamer'], T0 + MINUTE + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(updateCustomReward).toHaveBeenLastCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('logs a repeating failure at most once every ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      vi.mocked(getCustomRewards).mockRejectedValue(new Error('[TwitchAPI] getCustomRewards failed: 401'));
      await offlineForGrace();
      expect(testLog.error).toHaveBeenCalledTimes(1);
      vi.setSystemTime(T0 + MINUTE);
      await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
      expect(testLog.error).toHaveBeenCalledTimes(1);
      vi.setSystemTime(T0 + 11 * MINUTE);
      await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 11 * MINUTE);
      expect(testLog.error).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('processStatsUpdate: unpausing', () => {
  it('warns about a reward it will retry at most once every ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(T0);
      db.listBotPausedRewardIds.mockResolvedValue(['a']);
      vi.mocked(updateCustomReward).mockRejectedValue(new Error('[TwitchAPI] updateCustomReward failed: 500'));
      store.live = true;
      await processStatsUpdate(['streamer'], T0);
      vi.setSystemTime(T0 + MINUTE);
      await processStatsUpdate(['streamer'], T0 + MINUTE);
      expect(testLog.warn).toHaveBeenCalledTimes(1);
      vi.setSystemTime(T0 + 11 * MINUTE);
      await processStatsUpdate(['streamer'], T0 + 11 * MINUTE);
      expect(testLog.warn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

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
    vi.mocked(getCustomReward).mockResolvedValue(null); // the 403 was for a reward this app can't manage
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(db.deleteRewardOfflinePauseRow).toHaveBeenCalledWith(7, 'gone');
    expect(db.deleteRewardOfflinePauseRow).toHaveBeenCalledWith(7, 'foreign');
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalledWith(7, 'flaky');
    // Not settled, so the next live update tries the flaky one again.
    db.listBotPausedRewardIds.mockResolvedValue(['flaky']);
    await processStatsUpdate(['streamer'], T0 + MINUTE);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'flaky');
  });

  it('stops at an invalid token instead of failing once per reward, and keeps every row', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b', 'c']);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new TwitchRewardAuthError('401'));
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
  });

  it('keeps the ledger when there is no usable token, and retries on the next update', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    vi.mocked(getValidToken).mockResolvedValueOnce(null);
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
    expect(testLog.error).toHaveBeenCalledTimes(1);
    await processStatsUpdate(['streamer'], T0 + MINUTE);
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
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, pause_rewards_offline: false }]);
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(updateCustomReward).toHaveBeenLastCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('still unpauses a streamer whose Twitch bot has been disabled since their rewards were paused', async () => {
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, bot_enabled: false }]);
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });

  it('survives a database failure inside a pass', async () => {
    db.listBotPausedRewardIds.mockRejectedValue(new Error('db down'));
    store.live = true;
    await expect(processStatsUpdate(['streamer'], T0)).resolves.toBeUndefined();
  });
});

describe('processStatsUpdate: retries and rescans', () => {
  it('tries a reward again on the next poll when Twitch failed it without refusing, and keeps its ledger row', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 503')).mockResolvedValue({} as never);
    await offlineForGrace();
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
    expect(updateCustomReward).toHaveBeenCalledTimes(2); // a failed, b paused
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b', { is_paused: true })] as never);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => c[1])).toEqual(['a', 'b', 'a']);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 2 * MINUTE);
    expect(updateCustomReward).toHaveBeenCalledTimes(3); // done now: nothing more until the rescan
  });

  it('does not retry a reward Twitch refused', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('[TwitchAPI] updateCustomReward failed: 400'));
    await offlineForGrace();
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
  });

  it('tries a reward again when Twitch asked for the call to be repeated (408 or 429), not as a refusal', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 429')).mockResolvedValue({} as never);
    await offlineForGrace();
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
  });

  it('goes on unpausing the later rewards when clearing the row of a gone one fails', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['gone', 'next']);
    vi.mocked(updateCustomReward)
      .mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 404'))
      .mockResolvedValue({} as never);
    db.deleteRewardOfflinePauseRow.mockRejectedValueOnce(new Error('db down'));
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'next');
  });

  it('scans the offline stretch again after the rescan interval, to catch a reward enabled or created since', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('late', { is_enabled: false })] as never);
    await offlineForGrace();
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a', { is_paused: true }), reward('late')] as never);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + OFFLINE_RESCAN_MS - 1);
    expect(getCustomRewards).toHaveBeenCalledTimes(1);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + OFFLINE_RESCAN_MS);
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => c[1])).toEqual(['a', 'late']);
  });

  it('does not start a second unpause while one is still running, so a slow one reaches its later rewards', async () => {
    const gate = deferred<unknown>();
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    vi.mocked(updateCustomReward).mockReturnValueOnce(gate.promise as never).mockResolvedValue({} as never);
    store.live = true;
    const started: Promise<unknown>[] = [];
    try {
      started.push(processStatsUpdate(['streamer'], T0));
      await waitFor(() => expect(updateCustomReward).toHaveBeenCalledTimes(1));
      started.push(processStatsUpdate(['streamer'], T0 + MINUTE)); // another live poll while 'a' is out
      started.push(processStatsUpdate(['streamer'], T0 + 2 * MINUTE));
    } finally {
      gate.resolve({});
      await Promise.allSettled(started);
    }
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => c[1])).toEqual(['a', 'b']);
  });

  it('retries the unpause of a streamer whose login no longer gets stats, on every poll', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 500')).mockResolvedValue({} as never);
    store.live = undefined; // the login stopped resolving: no stats
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    await processStatsUpdate(['someone-else'], T0 + MINUTE); // a later poll that doesn't name this login
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
  });

  it('retries the unpause on a poll that wrote no stats at all (no login resolved)', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 500')).mockResolvedValue({} as never);
    store.live = undefined;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    await processStatsUpdate([], T0 + MINUTE); // the monitor's empty tick
    expect(updateCustomReward).toHaveBeenCalledTimes(2);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'a');
  });

  it('notes a live reading even when the streamer lookup fails, so the offline timer restarts', async () => {
    store.live = false;
    await processStatsUpdate(['streamer'], T0); // offline since T0
    store.live = true;
    db.listOfflinePauseStreamers.mockRejectedValueOnce(new Error('db down'));
    await expect(processStatsUpdate(['streamer'], T0 + 4 * MINUTE)).rejects.toThrow('db down');
    store.live = false;
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await processStatsUpdate(['streamer'], T0 + 6 * MINUTE); // 6 minutes after T0, but only 0 after the live reading
    expect(getCustomRewards).not.toHaveBeenCalled();
  });

  it('decides from the reading taken with the update, so a slow lookup cannot start the offline stretch early', async () => {
    store.live = true;
    await processStatsUpdate(['streamer'], T0); // known live
    const gate = deferred<unknown>();
    db.listOfflinePauseStreamers.mockReturnValueOnce(gate.promise as never);
    const slow = processStatsUpdate(['streamer'], T0 + 4 * MINUTE); // a live update stuck on the lookup
    store.live = false; // an offline poll replaces the stats meanwhile
    gate.resolve([STREAMER]);
    await slow;
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await processStatsUpdate(['streamer'], T0 + 6 * MINUTE); // offline since here, not since minute 4
    await processStatsUpdate(['streamer'], T0 + 9 * MINUTE); // only 3 minutes offline
    expect(getCustomRewards).not.toHaveBeenCalled();
  });

  it('does not let an older offline update restart the offline timer after a newer live one', async () => {
    store.live = false;
    const gate = deferred<unknown>();
    db.listOfflinePauseStreamers.mockReturnValueOnce(gate.promise as never);
    const slow = processStatsUpdate(['streamer'], T0); // an offline update stuck on the lookup
    store.live = true;
    await processStatsUpdate(['streamer'], T0 + 4 * MINUTE); // a live update that gets through first
    gate.resolve([STREAMER]);
    await slow;
    store.live = false;
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await processStatsUpdate(['streamer'], T0 + 6 * MINUTE); // offline since here, not since minute 0
    expect(getCustomRewards).not.toHaveBeenCalled();
  });

  it('does not send the pause call of a pass that was superseded while its ledger row was written', async () => {
    const gate = deferred<unknown>();
    db.markRewardPausedByBot.mockReturnValue(gate.promise);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const started: Promise<unknown>[] = [];
    try {
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS));
      await waitFor(() => expect(db.markRewardPausedByBot).toHaveBeenCalled());
      store.live = true;
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 1));
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled(started);
    }
    expect(updateCustomReward).not.toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });
});

describe('processStatsUpdate: live readings and new stretches', () => {
  it('stops a pause that is under way when a live reading arrives, even if the streamer lookup then fails', async () => {
    const gate = deferred<unknown>();
    db.markRewardPausedByBot.mockReturnValue(gate.promise);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    store.live = false;
    await processStatsUpdate(['streamer'], T0);
    const started: Promise<unknown>[] = [];
    try {
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS));
      await waitFor(() => expect(db.markRewardPausedByBot).toHaveBeenCalled());
      store.live = true;
      db.listOfflinePauseStreamers.mockRejectedValueOnce(new Error('db down'));
      started.push(processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + 1));
    } finally {
      gate.resolve(undefined);
      await Promise.allSettled(started);
    }
    expect(updateCustomReward).not.toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: true });
  });

  it('leaves an unpause that is running alone when another live reading arrives and the lookup fails', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    const gate = deferred<unknown>();
    vi.mocked(updateCustomReward).mockReturnValueOnce(gate.promise as never).mockResolvedValue({} as never);
    store.live = true;
    const started: Promise<unknown>[] = [];
    try {
      started.push(processStatsUpdate(['streamer'], T0));
      await waitFor(() => expect(updateCustomReward).toHaveBeenCalledTimes(1));
      db.listOfflinePauseStreamers.mockRejectedValueOnce(new Error('db down'));
      started.push(processStatsUpdate(['streamer'], T0 + MINUTE));
    } finally {
      gate.resolve({});
      await Promise.allSettled(started);
    }
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => c[1])).toEqual(['a', 'b']);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'b');
  });

  it('applies the grace period to a new offline stretch even when the last unpause only partly worked', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace(); // paused, scanned at T0 + grace
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 500')).mockResolvedValue({} as never);
    store.live = true;
    const liveAt = T0 + OFFLINE_PAUSE_GRACE_MS + OFFLINE_RESCAN_MS;
    await processStatsUpdate(['streamer'], liveAt); // 'a' fails: not settled, `paused` stays true
    vi.mocked(getCustomRewards).mockClear();
    store.live = false;
    await processStatsUpdate(['streamer'], liveAt + MINUTE); // a new stretch starts; the old scan is long past
    expect(getCustomRewards).not.toHaveBeenCalled();
    await processStatsUpdate(['streamer'], liveAt + MINUTE + OFFLINE_PAUSE_GRACE_MS);
    expect(getCustomRewards).toHaveBeenCalled();
  });

  it('rechecks after the grace period of the next stretch when an unpause changed only some rewards shortly after a scan', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace(); // paused, scanned at T0 + grace
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    vi.mocked(updateCustomReward).mockRejectedValueOnce(new Error('[TwitchAPI] updateCustomReward failed: 500')).mockResolvedValue({} as never);
    store.live = true;
    const liveAt = T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE;
    await processStatsUpdate(['streamer'], liveAt); // fails part way, a minute after the scan
    vi.mocked(getCustomRewards).mockClear();
    store.live = false;
    await processStatsUpdate(['streamer'], liveAt + MINUTE); // a new stretch starts
    await processStatsUpdate(['streamer'], liveAt + MINUTE + OFFLINE_PAUSE_GRACE_MS); // grace over; the old scan is under the rescan interval
    expect(getCustomRewards).toHaveBeenCalled();
  });
});

describe('start and stop', () => {
  it('reacts to stats updates through the listener once started, and ignores them once stopped', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = true;
    store.listener?.(['streamer']);
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalledTimes(1));
    await stopRewardOfflinePause();
    await processStatsUpdate(['streamer'], T0 + 1);
    expect(db.listOfflinePauseStreamers).toHaveBeenCalledTimes(1);
  });

  it('logs rather than throws when an update fails', async () => {
    db.listOfflinePauseStreamers.mockRejectedValue(new Error('db down'));
    store.listener?.(['streamer']);
    await waitFor(() => expect(testLog.error).toHaveBeenCalled());
  });

  it('waits for a pass under way before it finishes stopping, through the ledger cleanup', async () => {
    const patch = deferred<unknown>();
    const cleanup = deferred<unknown>();
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    vi.mocked(updateCustomReward).mockReturnValue(patch.promise as never);
    db.clearRewardPausedByBot.mockReturnValue(cleanup.promise);
    store.live = true;
    const update = processStatsUpdate(['streamer'], T0);
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalled());
    let stopped = false;
    const stopping = stopRewardOfflinePause().then(() => { stopped = true; });
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(stopped).toBe(false); // held by the PATCH
      patch.resolve({});
      await waitFor(() => expect(db.clearRewardPausedByBot).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(stopped).toBe(false); // and then by the ledger cleanup
    } finally {
      patch.resolve({});
      cleanup.resolve(undefined);
      await Promise.all([update, stopping]);
    }
    expect(stopped).toBe(true);
  });

  it('stops waiting for a pass that is stuck on Twitch, so shutdown keeps its deadline', async () => {
    vi.useFakeTimers();
    const stuck = deferred<unknown[]>();
    try {
      vi.mocked(getCustomRewards).mockReturnValue(stuck.promise as never);
      store.live = false;
      await processStatsUpdate(['streamer'], T0);
      void processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS);
      await vi.advanceTimersByTimeAsync(10);
      let stopped = false;
      const stopping = stopRewardOfflinePause().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(4000);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1500);
      await stopping;
      expect(stopped).toBe(true);
    } finally {
      vi.useRealTimers();
      stuck.resolve([]);
    }
  });

  it('starts nothing when stopped while the streamer list was still being read', async () => {
    const gate = deferred<unknown[]>();
    db.listOfflinePauseStreamers.mockReturnValue(gate.promise);
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    store.live = true;
    const update = processStatsUpdate(['streamer'], T0);
    await stopRewardOfflinePause();
    gate.resolve([STREAMER]);
    await update;
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('stops an unpause pass between rewards once stopped, keeping the rest of the ledger', async () => {
    const gate = deferred<unknown>();
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b', 'c']);
    vi.mocked(updateCustomReward).mockReturnValue(gate.promise as never);
    store.live = true;
    const update = processStatsUpdate(['streamer'], T0);
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalledTimes(1));
    const stopping = stopRewardOfflinePause();
    gate.resolve({});
    await Promise.all([update, stopping]);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledTimes(1); // only 'a', which was already sent
  });
});

describe('offline pause: the streamer\'s own pauses, lost unpauses and changed accounts', () => {
  it('records and sends nothing for a reward the streamer paused after the list was read', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    vi.mocked(getCustomReward).mockResolvedValue(reward('a', { is_paused: true }) as never);
    await offlineForGrace();
    expect(db.markRewardPausedByBot).not.toHaveBeenCalled();
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('keeps the row, and stops, on a 403 because channel points are unavailable', async () => {
    db.listBotPausedRewardIds.mockResolvedValue(['a', 'b']);
    vi.mocked(updateCustomReward).mockRejectedValue(new TwitchRewardUnsupportedError('403'));
    vi.mocked(getCustomReward).mockRejectedValue(new TwitchRewardUnsupportedError('403'));
    store.live = true;
    await processStatsUpdate(['streamer'], T0);
    expect(updateCustomReward).toHaveBeenCalledTimes(1);
    expect(db.deleteRewardOfflinePauseRow).not.toHaveBeenCalled();
    expect(db.clearRewardPausedByBot).not.toHaveBeenCalled();
  });

  it('unpauses an opted-out reward the bot still has paused, and leaves one it did not pause', async () => {
    db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set(['owed', 'own']));
    db.listBotPausedRewardIds.mockResolvedValue(['owed']);
    vi.mocked(getCustomRewards).mockResolvedValue([reward('owed', { is_paused: true }), reward('own', { is_paused: true })] as never);
    await offlineForGrace();
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => [c[1], c[3]])).toEqual([['owed', { is_paused: false }]]);
    expect(db.clearRewardPausedByBot).toHaveBeenCalledWith(7, 'owed');
  });

  it('drops the opt-out row of a reward deleted on Twitch, but drops nothing when the list is empty', async () => {
    db.listOfflinePauseOptedOutRewardIds.mockResolvedValue(new Set(['gone']));
    await offlineForGrace();
    expect(db.deleteRewardOfflinePauseRow).not.toHaveBeenCalled();
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a', { is_paused: true })] as never);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + OFFLINE_RESCAN_MS);
    expect(db.deleteRewardOfflinePauseRow).toHaveBeenCalledWith(7, 'gone');
  });

  it('pauses nothing when the login now resolves to another account than the stored token', async () => {
    store.userId = 'someone-else';
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a')] as never);
    await offlineForGrace();
    expect(getCustomRewards).not.toHaveBeenCalled();
    expect(testLog.warn).toHaveBeenCalledWith(expect.stringContaining('different one'));
  });

  it('unpauses a streamer whose Twitch name was cleared, by their id', async () => {
    db.listOfflinePauseStreamers.mockResolvedValue([{ ...STREAMER, twitch_name: null, bot_enabled: false }]);
    db.listBotPausedRewardIds.mockResolvedValue(['a']);
    await processStatsUpdate([], T0);
    expect(updateCustomReward).toHaveBeenCalledWith('tw7', 'a', 'tok', { is_paused: false });
  });
});

describe('offline pause: the read before pausing', () => {
  it('carries on after a failed read and tries that reward again on the next poll', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(getCustomReward).mockRejectedValueOnce(new Error('fetch failed'));
    await offlineForGrace();
    expect(vi.mocked(updateCustomReward).mock.calls.map((c) => c[1])).toEqual(['b']);
    await processStatsUpdate(['streamer'], T0 + OFFLINE_PAUSE_GRACE_MS + MINUTE);
    expect(getCustomRewards).toHaveBeenCalledTimes(2);
  });

  it('stops the pass when the read finds the token invalid', async () => {
    vi.mocked(getCustomRewards).mockResolvedValue([reward('a'), reward('b')] as never);
    vi.mocked(getCustomReward).mockRejectedValue(new TwitchRewardAuthError('401'));
    await offlineForGrace();
    expect(getCustomReward).toHaveBeenCalledTimes(1);
    expect(db.markRewardPausedByBot).not.toHaveBeenCalled();
  });
});
