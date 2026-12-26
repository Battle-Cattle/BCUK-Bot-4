import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { logMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => logMock }));
vi.mock('../../shared/statusStore', () => ({ setTwitchChannelLive: vi.fn(), markTwitchChannelsLiveChecked: vi.fn() }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn() }));
vi.mock('../../db', () => ({
  getAllStreamersWithGroups: vi.fn(),
  setStreamerLive: vi.fn().mockResolvedValue(true),
  clearStreamerLive: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../twitchApi', () => ({ getUsers: vi.fn(), getStreams: vi.fn() }));
vi.mock('./twitchMonitorOffline', () => ({
  cancelOfflineTimersForLogin: vi.fn(),
  // Simulates the real module's effect (sets a non-null offlineTimer marker on matching
  // entries) without scheduling a real 5-minute setTimeout that would leak past the test.
  handleStreamOffline: vi.fn(async (liveStates: Map<string, { login: string; offlineTimer: unknown }>, _loginToUserId: unknown, login: string) => {
    for (const state of liveStates.values()) {
      if (state.login === login) state.offlineTimer = {};
    }
  }),
}));
vi.mock('./twitchMonitorStartup', () => ({ performStartupLiveCheck: vi.fn().mockResolvedValue(undefined) }));

import { waitFor } from '../../test-utils/waitFor';
import { setTwitchChannelLive, markTwitchChannelsLiveChecked } from '../../shared/statusStore';
import {
  startTwitchMonitor, stopTwitchMonitor, triggerImmediateLiveCheck, getLiveStates,
  shutdownTwitchMonitor, restartTwitchMonitor, getMultiTwitchDataForChannel, isChannelLive,
  getChannelStreamStart, isChannelInOfflineGrace,
} from './twitchMonitor';
import { getAllStreamersWithGroups, clearStreamerLive } from '../../db';
import { getUsers, getStreams } from '../twitchApi';
import { performStartupLiveCheck } from './twitchMonitorStartup';
import { cancelOfflineTimersForLogin, handleStreamOffline } from './twitchMonitorOffline';
import { getDiscordClient } from '../../discord/discordClientStore';
import * as staleMessages from './twitchMonitorStaleMessages';
import * as twitchMonitorAnnouncements from './twitchMonitorAnnouncements';
import { getHealthSnapshot } from '../../shared/healthStore';
import { getStreamStats, resetStreamStatsForTests, onStreamStatsUpdated } from './streamStatsStore';

function makeTextChannel(msgOverrides: Record<string, unknown> = {}) {
  const message = { id: 'msg1', channelId: '111', delete: vi.fn().mockResolvedValue(undefined), edit: vi.fn().mockResolvedValue(undefined), ...msgOverrides };
  return {
    isTextBased: () => true,
    send: vi.fn().mockResolvedValue({ id: 'msg1', channelId: '111' }),
    messages: { fetch: vi.fn().mockResolvedValue(message) },
    _message: message,
  };
}

function makeDiscordClient(channel: ReturnType<typeof makeTextChannel> = makeTextChannel()) {
  return { channels: { fetch: vi.fn().mockResolvedValue(channel) } };
}

// The store is process-wide, so each test starts from an empty one.
beforeEach(() => resetStreamStatsForTests());

function makeStreamer(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    discord_id: 'd5',
    twitch_name: 'teststreamer',
    discord_message_id: null,
    discord_channel_id: null,
    live_game: null,
    group: {
      id: 1, name: 'Main', discord_channel: '111',
      live_message: 'live', new_game_message: 'game',
      multi_twitch: false, delete_old_posts: false, guild_id: 'guild-1',
    },
    ...overrides,
  };
}

function makeStream(overrides: Record<string, unknown> = {}) {
  return {
    user_id: 'uid-5', user_login: 'teststreamer', game_name: 'Just Chatting',
    title: 'hello', thumbnail_url: 'https://example.com/thumb-{width}x{height}.jpg', type: 'live',
    ...overrides,
  };
}

// Drives stream.online/offline EventSub notifications: triggerImmediateLiveCheck() re-runs
// the same poll-and-decide logic the 60s poller uses for a single streamer, so EventSub
// can short-circuit the poll interval without duplicating any announcement/grace-period code.
describe('triggerImmediateLiveCheck', () => {
  const editAnnouncementSpy = vi.spyOn(twitchMonitorAnnouncements, 'editAnnouncement');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    await startTwitchMonitor();
  });

  afterEach(async () => {
    await stopTwitchMonitor();
  });

  it('no-ops without calling getStreams when the login is not monitored', async () => {
    await triggerImmediateLiveCheck('unknownstreamer');
    expect(getStreams).not.toHaveBeenCalled();
  });

  it('records the stream stats on an immediate check too', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream({ viewer_count: 3 })] as any);

    await triggerImmediateLiveCheck('teststreamer');

    expect(getStreamStats('teststreamer')).toMatchObject({ live: true, viewerCount: 3 });
  });

  it('records the streamer as live on the first immediate check', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);

    await triggerImmediateLiveCheck('teststreamer');

    expect(getStreams).toHaveBeenCalledWith(['uid-5']);
    const states = getLiveStates('guild-1');
    expect(states).toHaveLength(1);
    expect(states[0]!.login).toBe('teststreamer');
    expect(states[0]!.currentGame).toBe('Just Chatting');
  });

  it('is case-insensitive on the login', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);

    await triggerImmediateLiveCheck('TestStreamer');

    expect(getLiveStates('guild-1')).toHaveLength(1);
  });

  it('starts the offline grace period when an already-live streamer is found offline', async () => {
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer'); // first check: goes live

    vi.mocked(getStreams).mockResolvedValueOnce([]); // second check: offline
    await triggerImmediateLiveCheck('teststreamer');

    expect(handleStreamOffline).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'teststreamer');
  });

  it('cancels the offline grace period when the streamer comes back during it', async () => {
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer'); // live

    vi.mocked(getStreams).mockResolvedValueOnce([]);
    await triggerImmediateLiveCheck('teststreamer'); // offline — grace period starts (mocked)

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer'); // back online before grace period ends

    expect(cancelOfflineTimersForLogin).toHaveBeenCalledWith(expect.anything(), 'teststreamer');
  });

  it('edits the announcement with the live_message template on a title-only change', async () => {
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer'); // first check: goes live

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ title: 'New title' })] as any);
    await triggerImmediateLiveCheck('teststreamer'); // second check: title changed, game unchanged

    expect(editAnnouncementSpy).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ title: 'New title' }), 'live_message', expect.any(Function),
    );
    expect(getLiveStates('guild-1')[0]!.title).toBe('New title');
  });

  it('edits the announcement with the new_game_message template on a game change', async () => {
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer'); // first check: goes live

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ game_name: 'Valorant' })] as any);
    await triggerImmediateLiveCheck('teststreamer'); // second check: game changed

    expect(editAnnouncementSpy).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.objectContaining({ game_name: 'Valorant' }), 'new_game_message', expect.any(Function),
    );
  });

  it('logs and resolves without throwing when the Twitch API call fails', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down'));

    await expect(triggerImmediateLiveCheck('teststreamer')).resolves.toBeUndefined();

    expect(getLiveStates('guild-1')).toHaveLength(0);
  });
});

// The poll and immediate checks ask Helix outside the login lock, so their answers can arrive out of order.
describe('out-of-order Helix answers', () => {
  type Streams = Awaited<ReturnType<typeof getStreams>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    await startTwitchMonitor();
  });

  afterEach(async () => {
    await stopTwitchMonitor();
    vi.useRealTimers();
  });

  /**
   * Holds back the next Helix answer.
   * @returns A function that gives that answer.
   */
  function holdNextAnswer(): (streams: Streams) => void {
    let answer!: (streams: Streams) => void;
    vi.mocked(getStreams).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    return (streams) => answer(streams);
  }

  it('drops an immediate check answer older than a tick that found the channel offline (#1612)', async () => {
    const answerImmediate = holdNextAnswer();
    const immediate = triggerImmediateLiveCheck('teststreamer');
    vi.mocked(getStreams).mockResolvedValueOnce([]);
    await vi.advanceTimersByTimeAsync(60_000);

    answerImmediate([makeStream()] as any);
    await immediate;

    expect(getLiveStates('guild-1')).toHaveLength(0);
    expect(getStreamStats('teststreamer')).toMatchObject({ live: false });
    expect(setTwitchChannelLive).not.toHaveBeenCalledWith('teststreamer', true);
  });

  it('does not let a dropped answer supersede an announcement still sending after the lock timed out', async () => {
    const channel = makeTextChannel();
    let finishSend!: (msg: unknown) => void;
    channel.send.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const answerOlder = holdNextAnswer();
    const older = triggerImmediateLiveCheck('teststreamer');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    const newer = triggerImmediateLiveCheck('teststreamer');
    await vi.advanceTimersByTimeAsync(20_000); // LOGIN_LOCK_TIMEOUT_MS
    await newer;

    answerOlder([makeStream()] as any);
    await older;
    finishSend({ id: 'msg1', channelId: '111' });
    await vi.advanceTimersByTimeAsync(0);

    expect(getLiveStates('guild-1')[0]!.messageId).toBe('msg1');
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('holds an immediate check back until a restart has finished its startup live-check', async () => {
    let finishStartup!: () => void;
    vi.mocked(performStartupLiveCheck).mockImplementationOnce(() => new Promise<void>((resolve) => { finishStartup = resolve; }));
    const restart = restartTwitchMonitor();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(getStreams).mockResolvedValue([]);

    const immediate = triggerImmediateLiveCheck('teststreamer');
    await vi.advanceTimersByTimeAsync(0);
    expect(getStreams).not.toHaveBeenCalled();

    finishStartup();
    await Promise.all([restart, immediate]);
    expect(getStreams).toHaveBeenCalledTimes(1);
  });

  it('drops the answer of a check that asked before a restart', async () => {
    const answer = holdNextAnswer();
    const immediate = triggerImmediateLiveCheck('teststreamer');
    await vi.advanceTimersByTimeAsync(0);
    await restartTwitchMonitor();

    answer([makeStream()] as any);
    await immediate;

    expect(getLiveStates('guild-1')).toHaveLength(0);
  });

  it('lets an immediate check finish posting before a restart reloads the stored announcements', async () => {
    const channel = makeTextChannel();
    let finishSend!: (msg: unknown) => void;
    channel.send.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);
    const immediate = triggerImmediateLiveCheck('teststreamer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(getAllStreamersWithGroups).mockClear();

    const restart = restartTwitchMonitor();
    await vi.advanceTimersByTimeAsync(0);
    expect(getAllStreamersWithGroups).not.toHaveBeenCalled();
    // A check arriving during the teardown applies nothing: the startup live-check covers it.
    await triggerImmediateLiveCheck('teststreamer');

    finishSend({ id: 'msg1', channelId: '111' });
    await Promise.all([immediate, restart]);
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for a stalled post, so a restart is not held up', async () => {
    const channel = makeTextChannel();
    channel.send.mockImplementationOnce(() => new Promise(() => {}));
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);
    // Two rows would take two lock turns; a second check queued behind the first stands in for that.
    const first = triggerImmediateLiveCheck('teststreamer');
    const second = triggerImmediateLiveCheck('teststreamer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(getAllStreamersWithGroups).mockClear();

    const restart = restartTwitchMonitor();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([first, second, restart]);
  });

  it('drops a tick answer older than an applied immediate check, but still tells the listeners (#1635)', async () => {
    const updates: string[][] = [];
    onStreamStatsUpdated((logins) => updates.push(logins));
    const answerTick = holdNextAnswer();
    await vi.advanceTimersByTimeAsync(60_000);
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');
    updates.length = 0;

    answerTick([]);
    await vi.advanceTimersByTimeAsync(0);

    expect(handleStreamOffline).not.toHaveBeenCalled();
    expect(getLiveStates('guild-1')).toHaveLength(1);
    expect(getStreamStats('teststreamer')).toMatchObject({ live: true });
    expect(updates).toEqual([['teststreamer']]);
  });
});

describe('overlapping starts, restarts and stops (#1652)', () => {
  /** Releases the startup live-checks being held open, in the order they began. */
  let finish: (() => void)[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    finish = [];
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getStreams).mockResolvedValue([]);
    vi.mocked(getDiscordClient).mockReturnValue(null);
  });

  afterEach(async () => {
    await stopTwitchMonitor();
    vi.mocked(performStartupLiveCheck).mockReset().mockResolvedValue(undefined);
    vi.useRealTimers();
  });

  /** Holds every startup live-check open until the test releases it. */
  function holdStartupChecks(): void {
    vi.mocked(performStartupLiveCheck).mockImplementation(() => new Promise<void>((resolve) => { finish.push(resolve); }));
  }

  it.each([
    ['another start', () => startTwitchMonitor()],
    ['a restart', () => restartTwitchMonitor()],
  ])('runs %s after the boot start, leaving one poll timer and none once stopped', async (_case, again) => {
    holdStartupChecks();
    const boot = startTwitchMonitor();
    await vi.advanceTimersByTimeAsync(0);
    const second = again();
    await vi.advanceTimersByTimeAsync(0);
    expect(finish).toHaveLength(1); // the second waits for the boot start

    finish[0]!();
    await vi.advanceTimersByTimeAsync(0);
    finish[1]!();
    await Promise.all([boot, second]);

    expect(vi.getTimerCount()).toBe(1);
    await stopTwitchMonitor();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up a start and a queued restart that a stop overtook', async () => {
    holdStartupChecks();
    const boot = startTwitchMonitor();
    await vi.advanceTimersByTimeAsync(0);
    const restart = restartTwitchMonitor();

    await stopTwitchMonitor();
    finish[0]!();
    await Promise.all([boot, restart]);

    expect(finish).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the streamer list', () => vi.mocked(getAllStreamersWithGroups)],
    ['the user lookup', () => vi.mocked(getUsers)],
  ])('loads nothing further when stopped while reading %s', async (_case, read) => {
    let answer!: (rows: never[]) => void;
    read().mockImplementationOnce((() => new Promise((resolve) => { answer = resolve; })) as never);
    const boot = startTwitchMonitor();
    await vi.advanceTimersByTimeAsync(0);

    await stopTwitchMonitor();
    answer([]);
    await boot;

    expect(performStartupLiveCheck).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still restarts when the boot start failed', async () => {
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('Helix down'));
    const boot = startTwitchMonitor();
    const restart = restartTwitchMonitor();

    await expect(boot).rejects.toThrow('Helix down');
    await restart;

    expect(vi.getTimerCount()).toBe(1);
  });
});

// A login can map to multiple monitored streamer rows (the same Twitch name posted
// to several Discord groups) — a failure for one must not skip the others.
describe('triggerImmediateLiveCheck with multiple streamer rows for one login', () => {
  const postAnnouncementSpy = vi.spyOn(twitchMonitorAnnouncements, 'postAnnouncement');

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer({ id: 5, group: { id: 1, name: 'GroupA', discord_channel: '111', live_message: 'live', new_game_message: 'game', multi_twitch: false, delete_old_posts: false, guild_id: 'guild-1' } }),
      makeStreamer({ id: 6, group: { id: 2, name: 'GroupB', discord_channel: '222', live_message: 'live', new_game_message: 'game', multi_twitch: false, delete_old_posts: false, guild_id: 'guild-1' } }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    await startTwitchMonitor();
  });

  afterEach(async () => {
    await stopTwitchMonitor();
  });

  it('still processes the second streamer row after the first one fails', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);
    postAnnouncementSpy.mockRejectedValueOnce(new Error('discord down'));

    await triggerImmediateLiveCheck('teststreamer');

    expect(postAnnouncementSpy).toHaveBeenCalledTimes(2);
    const states = getLiveStates('guild-1');
    expect(states.map((s) => s.streamerId)).toContain(6);
  });
});

// Drives the 60s poll interval set up by startTwitchMonitor: pollStreams() dispatches
// the full streamer list to dispatchStreamerPolls() on each tick, separately from the
// single-streamer triggerImmediateLiveCheck() path exercised above.
describe('60s poll interval', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    await startTwitchMonitor();
  });

  afterEach(async () => {
    await stopTwitchMonitor();
    vi.useRealTimers();
  });

  it('polls every streamer on each tick and records newly-live streamers', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(getStreams).toHaveBeenCalledWith(['uid-5']);
    const states = getLiveStates('guild-1');
    expect(states).toHaveLength(1);
    expect(states[0]!.login).toBe('teststreamer');
  });

  it('records the live-check time for every resolved login after a successful poll, whether the stream is live or not', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream()] as any);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(markTwitchChannelsLiveChecked).toHaveBeenCalledTimes(1);
    expect([...vi.mocked(markTwitchChannelsLiveChecked).mock.calls[0]![0]]).toEqual(['teststreamer']);

    vi.mocked(getStreams).mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(markTwitchChannelsLiveChecked).toHaveBeenCalledTimes(2);
  });

  it('records the stream stats of every resolved login after a successful poll: live with its details, then offline', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream({ viewer_count: 12, started_at: '2026-11-26T09:00:00Z' })] as any);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStreamStats('teststreamer')).toMatchObject({
      live: true, title: 'hello', category: 'Just Chatting', viewerCount: 12, startedAt: '2026-11-26T09:00:00Z',
    });

    vi.mocked(getStreams).mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getStreamStats('teststreamer')).toEqual({ live: false, checkedAt: expect.any(String) });
  });

  it('leaves the stream stats, and their check time, alone when the poll fails', async () => {
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ viewer_count: 5 })] as any);
    await vi.advanceTimersByTimeAsync(60_000);
    const before = getStreamStats('teststreamer');

    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(getStreamStats('teststreamer')).toEqual(before);
  });

  it('does not record a live-check time when the poll fails, so a stalled monitor leaves it behind', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down'));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(markTwitchChannelsLiveChecked).not.toHaveBeenCalled();
  });

  it('logs and recovers when getStreams rejects during a poll tick', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('boom'));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(logMock.error).toHaveBeenCalledWith('Poll error:', expect.any(Error));
    expect(getLiveStates('guild-1')).toHaveLength(0);

    // A subsequent tick still works — pollRunning was reset in the `finally` block.
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getLiveStates('guild-1')).toHaveLength(1);
  });
});

describe('60s poll interval with no resolved user IDs', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Streamers are configured, but none of their logins resolved to a Twitch user ID
    // (e.g. every configured twitch_name is currently invalid, or getUsers failed to
    // resolve any of them) — loginToUserId ends up empty even though streamersData isn't.
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    await startTwitchMonitor();
  });

  afterEach(async () => {
    await stopTwitchMonitor();
    vi.useRealTimers();
  });

  it('records a failed poll instead of silently no-oping', async () => {
    await vi.advanceTimersByTimeAsync(60_000);

    expect(getStreams).not.toHaveBeenCalled();
    expect(markTwitchChannelsLiveChecked).not.toHaveBeenCalled();
    const snapshot = getHealthSnapshot();
    expect(snapshot.monitor.lastPollOk).toBe(false);
    expect(snapshot.monitor.lastError).toBe('No Twitch user IDs resolved for any configured streamer.');
  });

  it('still ticks the stats listeners, with no logins, so retries that run on every poll are not stranded', async () => {
    const listener = vi.fn();
    onStreamStatsUpdated(listener);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(listener).toHaveBeenCalledWith([]);
  });
});

describe('startTwitchMonitor with no configured streamers', () => {
  afterEach(async () => {
    await stopTwitchMonitor();
  });

  it('logs a warning and does not fetch users when there are no streamers in the DB', async () => {
    vi.clearAllMocks();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([]);
    vi.mocked(getUsers).mockResolvedValue([]);

    await startTwitchMonitor();

    expect(logMock.warn).toHaveBeenCalledWith('No streamers configured in DB — nothing to monitor');
    expect(getUsers).toHaveBeenCalledWith([]);
  });

  it.each([
    ['no streamer is configured', []],
    ['no configured login resolves', [makeStreamer()]],
  ])('still retries owed announcement deletes on each poll when %s', async (_case, streamers) => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue(streamers as any);
    vi.mocked(getUsers).mockResolvedValue([]);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    const retry = vi.spyOn(staleMessages, 'retryWithNothingWatched');

    await startTwitchMonitor();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(retry).toHaveBeenCalledWith(expect.anything(), 0);
    retry.mockRestore();
    vi.useRealTimers();
  });
});

// Exercises shutdownTwitchMonitor, restartTwitchMonitor, getMultiTwitchDataForChannel, and the
// getLiveStates() sort comparator — none of these paths are covered by the EventSub-style
// triggerImmediateLiveCheck tests above, which never restart or tear the monitor down.
describe('shutdown, restart, multitwitch lookup, and live-state ordering', () => {
  function makeGroup(overrides: Record<string, unknown> = {}) {
    return {
      id: 1, name: 'Alpha', discord_channel: '111',
      live_message: 'live', new_game_message: 'game',
      multi_twitch: false, delete_old_posts: false, guild_id: 'guild-1',
      ...overrides,
    };
  }

  let channel: ReturnType<typeof makeTextChannel>;

  beforeEach(async () => {
    vi.clearAllMocks();
    channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
  });

  afterEach(async () => {
    await stopTwitchMonitor();
  });

  it('shuts down cleanly, deleting every live announcement and clearing all state', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer({ id: 5, twitch_name: 'streamera', group: makeGroup({ id: 1, name: 'Alpha' }) }),
      makeStreamer({ id: 6, twitch_name: 'streamerb', group: makeGroup({ id: 2, name: 'Beta' }) }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([
      { login: 'streamera', id: 'uid-5' },
      { login: 'streamerb', id: 'uid-6' },
    ]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-5', user_login: 'streamera' })] as any);
    await triggerImmediateLiveCheck('streamera');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-6', user_login: 'streamerb' })] as any);
    await triggerImmediateLiveCheck('streamerb');
    expect(getLiveStates('guild-1')).toHaveLength(2);

    await shutdownTwitchMonitor();

    expect(clearStreamerLive).toHaveBeenCalledTimes(2);
    expect(getLiveStates('guild-1')).toHaveLength(0);
    expect(logMock.info).toHaveBeenCalledWith('Shutdown complete — all live messages deleted');
  });

  it('logs a warning with the failure count when some announcement deletes fail, but still clears all state', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer({ id: 5, twitch_name: 'streamera', group: makeGroup({ id: 1, name: 'Alpha' }) }),
      makeStreamer({ id: 6, twitch_name: 'streamerb', group: makeGroup({ id: 2, name: 'Beta' }) }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([
      { login: 'streamera', id: 'uid-5' },
      { login: 'streamerb', id: 'uid-6' },
    ]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-5', user_login: 'streamera' })] as any);
    await triggerImmediateLiveCheck('streamera');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-6', user_login: 'streamerb' })] as any);
    await triggerImmediateLiveCheck('streamerb');

    vi.mocked(clearStreamerLive).mockRejectedValueOnce(new Error('db down'));

    await shutdownTwitchMonitor();

    expect(getLiveStates('guild-1')).toHaveLength(0);
    expect(logMock.warn).toHaveBeenCalledWith('Shutdown complete with 1 failed delete(s) — some announcements may remain');
  });

  it('restarts by tearing down and re-running startup without deleting Discord messages', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');
    vi.mocked(channel._message.delete).mockClear();

    await restartTwitchMonitor();

    // So that a check the restart overtook can't act on what was watched before it.
    expect(logMock.info).toHaveBeenCalledWith('Restarting...');
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(2);
    expect(channel._message.delete).not.toHaveBeenCalled();
    // Restart clears in-memory state; the startup live-check (mocked) doesn't repopulate it.
    expect(getLiveStates('guild-1')).toHaveLength(0);
  });

  it('clears the live flag of a login no longer monitored after a restart, and leaves the others to the startup check (#1013)', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(setTwitchChannelLive).mockClear();

    // removedstreamer has been removed from stream monitoring.
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await restartTwitchMonitor();

    expect(setTwitchChannelLive).toHaveBeenCalledWith('removedstreamer', false);
    expect(setTwitchChannelLive).not.toHaveBeenCalledWith('teststreamer', false);
  });

  it('forgets the stream stats of a login no longer monitored after a restart', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(getStreams).mockResolvedValue([]);
    await triggerImmediateLiveCheck('removedstreamer');
    expect(getStreamStats('removedstreamer')).toBeDefined();

    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await restartTwitchMonitor();

    expect(getStreamStats('removedstreamer')).toBeUndefined();
  });

  it('forgets a removed login\'s stream stats even when the restart then fails before getUsers resolves', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'RemovedStreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(getStreams).mockResolvedValue([]);
    await triggerImmediateLiveCheck('removedstreamer');
    expect(getStreamStats('removedstreamer')).toBeDefined();

    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockRejectedValue(new Error('helix down'));
    await expect(restartTwitchMonitor()).rejects.toThrow('helix down');

    expect(getStreamStats('removedstreamer')).toBeUndefined();
  });

  it('does not write a login\'s stream stats back when a restart removed it while its immediate check was in flight', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    let answer!: (streams: unknown[]) => void;
    vi.mocked(getStreams).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as any; }));
    const check = triggerImmediateLiveCheck('removedstreamer');

    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await restartTwitchMonitor();
    answer([]);
    await check;

    expect(getStreamStats('removedstreamer')).toBeUndefined();
  });

  it('still clears a removed login\'s live flag when the restart fails after loading the streamer list', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(setTwitchChannelLive).mockClear();

    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('helix down'));
    await expect(restartTwitchMonitor()).rejects.toThrow('helix down');

    expect(setTwitchChannelLive).toHaveBeenCalledWith('removedstreamer', false);
  });

  it('keeps a removed login pending when the restart fails before the streamer list loads, and clears it on the next start', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(setTwitchChannelLive).mockClear();

    vi.mocked(getAllStreamersWithGroups).mockRejectedValueOnce(new Error('db down'));
    await expect(restartTwitchMonitor()).rejects.toThrow('db down');
    expect(setTwitchChannelLive).not.toHaveBeenCalledWith('removedstreamer', false);

    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await restartTwitchMonitor();
    expect(setTwitchChannelLive).toHaveBeenCalledWith('removedstreamer', false);
  });

  it('keeps a removed login pending when clearing its live flag throws, and clears it on the next start', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer(), makeStreamer({ id: 6, twitch_name: 'removedstreamer' }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }, { login: 'removedstreamer', id: 'uid-6' }]);
    await startTwitchMonitor();
    vi.mocked(setTwitchChannelLive).mockClear();

    // A status-change listener throwing inside setTwitchChannelLive.
    vi.mocked(setTwitchChannelLive).mockImplementationOnce(() => { throw new Error('listener failed'); });
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await expect(restartTwitchMonitor()).rejects.toThrow('listener failed');

    vi.mocked(setTwitchChannelLive).mockClear();
    await restartTwitchMonitor();
    expect(setTwitchChannelLive).toHaveBeenCalledWith('removedstreamer', false);
  });

  it('getMultiTwitchDataForChannel returns null for a login with no live state', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();

    expect(getMultiTwitchDataForChannel('unknownstreamer')).toBeNull();
  });

  it('getMultiTwitchDataForChannel returns null when fewer than two streamers in the group are live', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');

    expect(getMultiTwitchDataForChannel('teststreamer')).toBeNull();
  });

  it('getMultiTwitchDataForChannel returns the multitwitch URL when two+ streamers in a multi-twitch group share a game', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer({ id: 5, twitch_name: 'zeta', group: makeGroup({ id: 9, name: 'Beta', multi_twitch: true }) }),
      makeStreamer({ id: 6, twitch_name: 'alpha', group: makeGroup({ id: 9, name: 'Beta', multi_twitch: true }) }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([
      { login: 'zeta', id: 'uid-5' },
      { login: 'alpha', id: 'uid-6' },
    ]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-5', user_login: 'zeta', game_name: 'Just Chatting' })] as any);
    await triggerImmediateLiveCheck('zeta');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-6', user_login: 'alpha', game_name: 'Just Chatting' })] as any);
    await triggerImmediateLiveCheck('alpha');

    const result = getMultiTwitchDataForChannel('zeta');
    expect(result).not.toBeNull();
    expect(result!.url).toBe('https://www.multitwitch.tv/alpha/zeta');
    expect(result!.participants).toEqual(['alpha', 'zeta']);
  });

  it('isChannelLive returns false for a login with no live state', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();

    expect(isChannelLive('teststreamer')).toBe(false);
  });

  it('isChannelLive returns true once the streamer is tracked as live, case-insensitively', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');

    expect(isChannelLive('TestStreamer')).toBe(true);
  });

  it('getChannelStreamStart returns null offline and the stream start once live', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();
    expect(getChannelStreamStart('teststreamer')).toBeNull();

    vi.mocked(getStreams).mockResolvedValueOnce([{ ...makeStream(), started_at: '2026-10-15T18:00:00Z' }] as any);
    await triggerImmediateLiveCheck('teststreamer');

    expect(getChannelStreamStart('TestStreamer')).toEqual(new Date('2026-10-15T18:00:00Z'));
  });

  it('isChannelInOfflineGrace is true only between a stream ending and the monitor letting it go', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();
    expect(isChannelInOfflineGrace('teststreamer')).toBe(false);
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');
    expect(isChannelInOfflineGrace('teststreamer')).toBe(false);

    vi.mocked(getStreams).mockResolvedValueOnce([]);
    await triggerImmediateLiveCheck('teststreamer');

    expect(isChannelInOfflineGrace('TestStreamer')).toBe(true);
  });

  it('records a successor stream before the Discord work for it, even when that work never finishes', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    vi.mocked(getDiscordClient).mockReturnValue(undefined as any);
    await startTwitchMonitor();
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ started_at: '2026-01-01T10:00:00Z' })] as any);
    await triggerImmediateLiveCheck('teststreamer');
    // A state with no announcement retries the post; a Discord client that never answers holds it there.
    let release!: () => void;
    const held = new Promise<null>((resolve) => { release = () => resolve(null); });
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: () => held, cache: new Map() } } as any);
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ started_at: '2026-01-01T12:00:00Z' })] as any);

    const check = triggerImmediateLiveCheck('teststreamer');

    await waitFor(() => expect(getChannelStreamStart('teststreamer')).toEqual(new Date('2026-01-01T12:00:00Z')));
    // Let go of the login lock the held check still owns.
    release();
    await check;
  });

  it('stays offline after a failed grace-period check, until a poll sees the stream live and clears the mark', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');
    // What the real handler leaves behind when its check throws: the mark, and no timer.
    vi.mocked(handleStreamOffline).mockImplementationOnce((states) => {
      for (const state of states.values()) state.offline = true;
    });
    vi.mocked(getStreams).mockResolvedValueOnce([]);
    await triggerImmediateLiveCheck('teststreamer');
    expect(isChannelInOfflineGrace('teststreamer')).toBe(true);

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream()] as any);
    await triggerImmediateLiveCheck('teststreamer');

    expect(cancelOfflineTimersForLogin).toHaveBeenCalledWith(expect.anything(), 'teststreamer');
  });

  it('getChannelStreamStart returns null when the live stream has no valid start time', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([makeStreamer()] as any);
    vi.mocked(getUsers).mockResolvedValue([{ login: 'teststreamer', id: 'uid-5' }]);
    await startTwitchMonitor();
    vi.mocked(getStreams).mockResolvedValueOnce([{ ...makeStream(), started_at: 'not a date' }] as any);
    await triggerImmediateLiveCheck('teststreamer');

    expect(getChannelStreamStart('teststreamer')).toBeNull();
  });

  it('getLiveStates sorts by group name, then by login within a group', async () => {
    vi.mocked(getAllStreamersWithGroups).mockResolvedValue([
      makeStreamer({ id: 5, twitch_name: 'zeta', group: makeGroup({ id: 9, name: 'Beta' }) }),
      makeStreamer({ id: 6, twitch_name: 'alpha', group: makeGroup({ id: 9, name: 'Beta' }) }),
      makeStreamer({ id: 7, twitch_name: 'yankee', group: makeGroup({ id: 1, name: 'Alpha' }) }),
    ] as any);
    vi.mocked(getUsers).mockResolvedValue([
      { login: 'zeta', id: 'uid-5' },
      { login: 'alpha', id: 'uid-6' },
      { login: 'yankee', id: 'uid-7' },
    ]);
    await startTwitchMonitor();

    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-5', user_login: 'zeta' })] as any);
    await triggerImmediateLiveCheck('zeta');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-6', user_login: 'alpha' })] as any);
    await triggerImmediateLiveCheck('alpha');
    vi.mocked(getStreams).mockResolvedValueOnce([makeStream({ user_id: 'uid-7', user_login: 'yankee' })] as any);
    await triggerImmediateLiveCheck('yankee');

    const states = getLiveStates('guild-1');
    expect(states.map((s) => [s.groupName, s.login])).toEqual([
      ['Alpha', 'yankee'],
      ['Beta', 'alpha'],
      ['Beta', 'zeta'],
    ]);
  });
});
