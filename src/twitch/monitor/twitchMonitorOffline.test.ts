import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { logMock } = vi.hoisted(() => ({
  logMock: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => logMock }));
vi.mock('../twitchApi', () => ({ getStreams: vi.fn() }));
vi.mock('./twitchMonitorPersist', () => ({ saveAnnouncement: vi.fn() }));
vi.mock('./twitchMonitorAnnouncements', () => ({
  deleteAnnouncement: vi.fn(), editAnnouncement: vi.fn(), postAnnouncement: vi.fn(),
}));
vi.mock('../../shared/statusStore', () => ({ setTwitchChannelLive: vi.fn() }));

import { cancelOfflineTimersForLogin, runOfflineCheck, handleStreamOffline } from './twitchMonitorOffline';
import { nextSnapshot, applyAnswers } from './twitchMonitorSnapshots';
import { withLoginLock } from './twitchMonitorLoginLock';
import { getStreams } from '../twitchApi';
import { deleteAnnouncement, editAnnouncement, postAnnouncement } from './twitchMonitorAnnouncements';
import { setTwitchChannelLive } from '../../shared/statusStore';
import type { LiveState } from './twitchMonitorTypes';

function makeState(overrides: Partial<LiveState> = {}): LiveState {
  return {
    streamerId: 1,
    login: 'alice',
    groupId: 10,
    currentGame: 'Minecraft',
    title: 'Playing',
    currentStream: {} as any,
    messageId: 'msg1',
    channelId: 'chan1',
    offlineTimer: null,
    group: { id: 10, guild_id: 'guild-1', name: 'G', discord_channel: 'c', live_message: 'l', new_game_message: 'g', multi_twitch: true, delete_old_posts: false },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── cancelOfflineTimersForLogin ─────────────────────────────────────────────

describe('cancelOfflineTimersForLogin', () => {
  it('clears the offlineTimer for matching login and sets it to null', () => {
    const timer = setTimeout(() => {}, 99999);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const state = makeState({ login: 'alice', offlineTimer: timer });
    const map = new Map([['k1', state]]);

    cancelOfflineTimersForLogin(map, 'alice');

    expect(clearSpy).toHaveBeenCalledWith(timer);
    expect(state.offlineTimer).toBeNull();
    clearTimeout(timer);
  });

  it('does not clear timers for a different login', () => {
    const timer = setTimeout(() => {}, 99999);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const state = makeState({ login: 'bob', offlineTimer: timer });
    const map = new Map([['k1', state]]);

    cancelOfflineTimersForLogin(map, 'alice');

    expect(clearSpy).not.toHaveBeenCalled();
    expect(state.offlineTimer).not.toBeNull();
    clearTimeout(timer);
  });

  it('does nothing when the map is empty', () => {
    expect(() => cancelOfflineTimersForLogin(new Map(), 'alice')).not.toThrow();
  });

  it('skips states where offlineTimer is already null', () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const state = makeState({ login: 'alice', offlineTimer: null });
    const map = new Map([['k1', state]]);

    cancelOfflineTimersForLogin(map, 'alice');

    expect(clearSpy).not.toHaveBeenCalled();
  });

  it('cancels timers across multiple states for the same login', () => {
    const t1 = setTimeout(() => {}, 99999);
    const t2 = setTimeout(() => {}, 99999);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const s1 = makeState({ login: 'alice', offlineTimer: t1 });
    const s2 = makeState({ login: 'alice', offlineTimer: t2 });
    const map = new Map([['k1', s1], ['k2', s2]]);

    cancelOfflineTimersForLogin(map, 'alice');

    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(s1.offlineTimer).toBeNull();
    expect(s2.offlineTimer).toBeNull();
    clearTimeout(t1);
    clearTimeout(t2);
  });
});

// ─── runOfflineCheck ──────────────────────────────────────────────────────────

describe('runOfflineCheck', () => {
  it('returns early and does nothing when state is not in liveStates', async () => {
    const map = new Map<string, LiveState>();
    await runOfflineCheck(map, new Map(), 'missing', 'alice');
    expect(getStreams).not.toHaveBeenCalled();
  });

  it('returns early when userId is not found in loginToUserId', async () => {
    const state = makeState();
    const map = new Map([['k1', state]]);
    await runOfflineCheck(map, new Map(), 'k1', 'alice');
    expect(getStreams).not.toHaveBeenCalled();
    expect(state.offlineTimer).toBeNull();
  });

  it('deletes the announcement and sets channel offline when stream is no longer live', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    const state = makeState();
    const liveStates = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await runOfflineCheck(liveStates, loginToUserId, 'k1', 'alice');

    expect(getStreams).toHaveBeenCalledWith(['uid123']);
    expect(setTwitchChannelLive).toHaveBeenCalledWith('alice', false);
    expect(deleteAnnouncement).toHaveBeenCalledWith(liveStates, 'k1', expect.any(Function));
    expect(state.offlineTimer).toBeNull();
  });

  it('does not delete announcement when stream is still live', async () => {
    vi.mocked(getStreams).mockResolvedValue([{ user_id: 'uid123', type: 'live' } as any]);
    const state = makeState();
    const liveStates = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await runOfflineCheck(liveStates, loginToUserId, 'k1', 'alice');

    expect(deleteAnnouncement).not.toHaveBeenCalled();
    expect(setTwitchChannelLive).toHaveBeenCalledWith('alice', true);
    expect(state.offlineTimer).toBeNull();
  });

  it('nulls offlineTimer in the finally block even when an error is thrown', async () => {
    vi.mocked(getStreams).mockRejectedValue(new Error('API error'));
    const state = makeState();
    const liveStates = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await expect(runOfflineCheck(liveStates, loginToUserId, 'k1', 'alice')).rejects.toThrow('API error');
    expect(state.offlineTimer).toBeNull();
  });

  it('keeps a stream marked offline when the check fails, until it is seen live again', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getStreams).mockRejectedValue(new Error('API error'));
      const state = makeState();
      const liveStates = new Map([['k1', state]]);
      handleStreamOffline(liveStates, new Map([['alice', 'uid123']]), 'alice');
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(state).toMatchObject({ offlineTimer: null, offline: true });
      // Either way of seeing it live clears the mark: the poll's cancel, or the grace-period check itself.
      cancelOfflineTimersForLogin(liveStates, 'alice');
      expect(state.offline).toBe(false);
      state.offline = true;
      vi.mocked(getStreams).mockResolvedValue([{ user_id: 'uid123', type: 'live' } as any]);
      const sibling = makeState({ groupId: 11, offline: true });
      liveStates.set('k2', sibling);
      const successor = { user_id: 'uid123', type: 'live', started_at: '2026-01-01T12:00:00Z' } as any;
      vi.mocked(getStreams).mockResolvedValue([successor]);
      await runOfflineCheck(liveStates, new Map([['alice', 'uid123']]), 'k1', 'alice');
      // Every group's state is cleared and takes the stream now running, not the one that ended.
      for (const each of [state, sibling]) expect(each).toMatchObject({ offline: false, currentStream: successor });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays marked offline when removing the announcement fails', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    vi.mocked(deleteAnnouncement).mockRejectedValueOnce(new Error('db down'));
    const state = makeState({ offline: true });
    const liveStates = new Map([['k1', state]]);

    await expect(runOfflineCheck(liveStates, new Map([['alice', 'uid123']]), 'k1', 'alice')).rejects.toThrow('db down');
    expect(state.offline).toBe(true);
  });

  it('treats a non-live stream type as offline', async () => {
    vi.mocked(getStreams).mockResolvedValue([{ user_id: 'uid123', type: 'vodcast' } as any]);
    const state = makeState();
    const liveStates = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await runOfflineCheck(liveStates, loginToUserId, 'k1', 'alice');

    expect(deleteAnnouncement).toHaveBeenCalled();
  });

  // Regression test: the finally block must only clear the offlineTimer this specific check
  // owns, not one a newer same-login operation has since scheduled on the same LiveState object
  // (e.g. a fresh handleStreamOffline() call after a flap back offline) while this check's own
  // Helix call was in flight.
  it('does not clear a newer offlineTimer scheduled on the same state while the check was in flight', async () => {
    let resolveGetStreams!: (streams: Awaited<ReturnType<typeof getStreams>>) => void;
    vi.mocked(getStreams).mockImplementation(
      () => new Promise((resolve) => { resolveGetStreams = resolve; }),
    );
    const ownedTimer = setTimeout(() => {}, 99999);
    const state = makeState({ offlineTimer: ownedTimer });
    const liveStates = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    const checkPromise = runOfflineCheck(liveStates, loginToUserId, 'k1', 'alice');
    await Promise.resolve();
    await Promise.resolve();

    // A newer offline-grace-period timer gets scheduled on the same state object before the
    // in-flight check resolves — it must survive the earlier check's cleanup.
    const newerTimer = setTimeout(() => {}, 99999);
    state.offlineTimer = newerTimer;

    resolveGetStreams([]);
    await checkPromise;

    expect(state.offlineTimer).toBe(newerTimer);
    clearTimeout(ownedTimer);
    clearTimeout(newerTimer);
  });

  // #1637: the check reads Helix before it queues for the login lock, so a read slower than the lock's timeout can't
  // free the queue for an older poll answer and then be thrown away.
  describe('a read slower than the login lock timeout', () => {
    /**
     * The live stream of the user ID these tests use.
     * @returns A minimal live Helix stream.
     */
    const makeStream = () => ({ user_id: 'uid123', type: 'live' }) as Awaited<ReturnType<typeof getStreams>>[number];
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    /**
     * Starts a grace check whose Helix read stays open until the returned `answer` is called.
     * @param login Login unique to the test, so no lock or answer state leaks between tests.
     * @returns The state being checked, the map holding it, the pending check, and its resolver.
     */
    function startSlowCheck(login: string) {
      let answer!: (streams: Awaited<ReturnType<typeof getStreams>>) => void;
      vi.mocked(getStreams).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const state = makeState({ login, offline: true, offlineTimer: setTimeout(() => {}, 99999) });
      const liveStates = new Map([['k1', state]]);
      const loginToUserId = new Map([[login, 'uid123']]);
      const check = runOfflineCheck(liveStates, loginToUserId, 'k1', login);
      return { state, liveStates, loginToUserId, check, answer: (streams: Awaited<ReturnType<typeof getStreams>>) => answer(streams) };
    }

    it('still ends the stream when an older poll answer was applied while it was reading', async () => {
      const login = 'slowoldpoll';
      const older = nextSnapshot();
      const { state, liveStates, check, answer } = startSlowCheck(login);
      await vi.advanceTimersByTimeAsync(30_000);

      // The older poll answer arrives first, and cancels the grace period as a live poll does.
      applyAnswers(new Map([[login, 'uid123']]), new Map([['uid123', makeStream()]]), older);
      await withLoginLock(login, async () => cancelOfflineTimersForLogin(liveStates, login));

      answer([]);
      await check;

      expect(state.offlineTimer).toBeNull();
      expect(setTwitchChannelLive).toHaveBeenCalledWith(login, false);
      expect(deleteAnnouncement).toHaveBeenCalledWith(liveStates, 'k1', expect.any(Function));
    });

    it('keeps the stream live when a later read answered live first', async () => {
      const login = 'slowlaterlive';
      const { check, answer } = startSlowCheck(login);
      applyAnswers(new Map([[login, 'uid123']]), new Map([['uid123', makeStream()]]), nextSnapshot());

      answer([]);
      await check;

      expect(deleteAnnouncement).not.toHaveBeenCalled();
      // The later read's own dispatch marks it live.
      expect(setTwitchChannelLive).not.toHaveBeenCalled();
    });

    it('still finishes the cleanup when a later read answered offline first', async () => {
      const login = 'slowlateroffline';
      const { state, check, answer } = startSlowCheck(login);
      applyAnswers(new Map([[login, 'uid123']]), new Map(), nextSnapshot());

      answer([]);
      await check;

      expect(deleteAnnouncement).toHaveBeenCalledTimes(1);
      expect(state.offlineTimer).toBeNull();
    });

    it('leaves the cleanup to a newer grace period started while it was reading', async () => {
      const login = 'slownewgrace';
      const { state, check, answer } = startSlowCheck(login);
      const newer = setTimeout(() => {}, 99999);
      state.offlineTimer = newer;

      answer([]);
      await check;

      expect(deleteAnnouncement).not.toHaveBeenCalled();
      expect(state.offlineTimer).toBe(newer);
    });

    it('edits the posted announcement when the live answer shows a new game', async () => {
      const { state, liveStates, check, answer } = startSlowCheck('slownewgame');
      state.messageId = 'msg1';

      answer([{ ...makeStream(), game_name: 'Chess' }]);
      await check;

      expect(editAnnouncement).toHaveBeenCalledWith(
        liveStates, state, expect.objectContaining({ game_name: 'Chess' }), 'new_game_message', expect.any(Function),
      );
    });

    it('stops updating further rows once superseded', async () => {
      const { state, liveStates, check, answer } = startSlowCheck('slowsuperseded');
      const sibling = makeState({ login: state.login, offline: true });
      liveStates.set('k2', sibling);
      state.messageId = 'm1';
      sibling.messageId = 'm2';
      vi.mocked(editAnnouncement).mockImplementationOnce(async () => {
        // A newer operation takes over the login while this edit is with Discord.
        await vi.advanceTimersByTimeAsync(20_000);
        await withLoginLock(state.login, async () => {});
      });

      answer([{ ...makeStream(), game_name: 'Other' }]);
      await check.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);

      expect(editAnnouncement).toHaveBeenCalledTimes(1);
    });

    it('gives up a post still sending once a teardown has cleared the login map', async () => {
      const { state, loginToUserId, check, answer } = startSlowCheck('slowtorndown');
      state.messageId = null;
      let current!: () => boolean;
      vi.mocked(postAnnouncement).mockImplementationOnce(async (_states, _row, _stream, isCurrent) => {
        current = isCurrent!;
        expect(current()).toBe(true);
        loginToUserId.clear();
      });

      answer([makeStream()]);
      await check;

      expect(current()).toBe(false);
    });

    it('posts the announcement for a live entry that has none', async () => {
      const { state, liveStates, check, answer } = startSlowCheck('slownomessage');
      state.messageId = null;

      answer([makeStream()]);
      await check;

      expect(postAnnouncement).toHaveBeenCalledWith(
        liveStates, { id: state.streamerId, group: state.group }, expect.objectContaining({ user_id: 'uid123' }), expect.any(Function),
      );
    });

    it('does nothing when the login is remapped while it waits for the lock', async () => {
      const login = 'slowlockremap';
      let release!: () => void;
      const held = withLoginLock(login, () => new Promise<void>((resolve) => { release = resolve; }));
      vi.mocked(getStreams).mockResolvedValue([]);
      const loginToUserId = new Map([[login, 'uid123']]);
      const check = runOfflineCheck(new Map([['k1', makeState({ login })]]), loginToUserId, 'k1', login);
      await vi.advanceTimersByTimeAsync(0);
      loginToUserId.set(login, 'uid999');

      release();
      await Promise.all([held, check]);

      expect(deleteAnnouncement).not.toHaveBeenCalled();
      expect(setTwitchChannelLive).not.toHaveBeenCalled();
    });

    it('drops the answer when the login was remapped while it was reading', async () => {
      let answer!: (streams: Awaited<ReturnType<typeof getStreams>>) => void;
      vi.mocked(getStreams).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      const login = 'slowremapped';
      const loginToUserId = new Map([[login, 'uid123']]);
      const check = runOfflineCheck(new Map([['k1', makeState({ login })]]), loginToUserId, 'k1', login);
      loginToUserId.set(login, 'uid999');

      answer([]);
      await check;

      expect(deleteAnnouncement).not.toHaveBeenCalled();
      expect(setTwitchChannelLive).not.toHaveBeenCalled();
    });
  });
});

// ─── handleStreamOffline ──────────────────────────────────────────────────────

describe('handleStreamOffline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing when no live-state entries match the login', async () => {
    const map = new Map<string, LiveState>();

    await handleStreamOffline(map, new Map(), 'alice');

    expect(logMock.info).not.toHaveBeenCalled();
  });

  it('starts a grace-period timer for every entry matching the login (case-insensitive)', async () => {
    const s1 = makeState({ login: 'alice', groupId: 10 });
    const s2 = makeState({ login: 'alice', groupId: 20 });
    const other = makeState({ login: 'bob' });
    const map = new Map([['k1', s1], ['k2', s2], ['k3', other]]);

    await handleStreamOffline(map, new Map(), 'Alice');

    expect(s1.offlineTimer).not.toBeNull();
    expect(s2.offlineTimer).not.toBeNull();
    expect(other.offlineTimer).toBeNull();
    expect(logMock.info).toHaveBeenCalledWith('Alice went offline — grace period started');
  });

  it('clears a pre-existing offlineTimer before starting a new one', async () => {
    const oldTimer = setTimeout(() => {}, 99999);
    const state = makeState({ login: 'alice', offlineTimer: oldTimer });
    const map = new Map([['k1', state]]);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    await handleStreamOffline(map, new Map(), 'alice');

    expect(clearSpy).toHaveBeenCalledWith(oldTimer);
    expect(state.offlineTimer).not.toBeNull();
    expect(state.offlineTimer).not.toBe(oldTimer);
  });

  it('confirms the streamer offline and removes the announcement once the grace period elapses', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    const state = makeState({ login: 'alice' });
    const map = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await handleStreamOffline(map, loginToUserId, 'alice');
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(getStreams).toHaveBeenCalledWith(['uid123']);
    expect(deleteAnnouncement).toHaveBeenCalledWith(map, 'k1', expect.any(Function));
    expect(state.offlineTimer).toBeNull();
  });

  it('logs and does not throw when the grace-period check itself fails', async () => {
    vi.mocked(getStreams).mockRejectedValue(new Error('API down'));
    const state = makeState({ login: 'alice' });
    const map = new Map([['k1', state]]);
    const loginToUserId = new Map([['alice', 'uid123']]);

    await handleStreamOffline(map, loginToUserId, 'alice');
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(logMock.error).toHaveBeenCalledWith('Offline-check failed for alice (k1):', expect.any(Error));
    expect(state.offlineTimer).toBeNull();
  });
});
