import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { deferred } from '../../test-utils/deferredPromise';
import { flushMicrotasks } from '../../test-utils/flushMicrotasks';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn(() => ({})) }));
vi.mock('../../discord/discordUtils', () => ({ tryDeleteDiscordMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../db', () => ({ setStreamerLive: vi.fn() }));

import { storeNewPost, storeEditedPost, saveAnnouncement } from './twitchMonitorPersist';
import { setStreamerLive } from '../../db';
import { tryDeleteDiscordMessage } from '../../discord/discordUtils';
import type { LiveState } from './twitchMonitorTypes';

/**
 * A live state naming a post in channel `ch1`.
 * @param overrides - Fields to replace.
 * @returns The state.
 */
function makeState(overrides: Partial<LiveState> = {}): LiveState {
  return {
    streamerId: 10, groupId: 1, login: 'alice', messageId: 'msg1', channelId: 'ch1', currentGame: 'Chess', title: 'Playing',
    group: { id: 1, guild_id: 'guild-1', name: 'G1', discord_channel: 'ch1', live_message: '', new_game_message: '', multi_twitch: false, delete_old_posts: false },
    currentStream: { user_id: 'u1', user_login: 'alice', game_name: 'Chess', type: 'live', title: 'Playing', thumbnail_url: '' },
    offlineTimer: null, ...overrides,
  };
}
const current = () => true;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.mocked(setStreamerLive).mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('writes for one streamer', () => {
  // A slow, stale write must not complete after a newer one and overwrite it (PR #533).
  it('run one at a time, so the newest lands last', async () => {
    const stale = deferred();
    vi.mocked(setStreamerLive).mockReturnValueOnce(stale.promise.then(() => true));
    const state = makeState();

    const first = storeEditedPost(new Map(), state, 'Stale Game', current);
    await flushMicrotasks();
    const second = storeEditedPost(new Map(), state, 'Fresh Game', current);
    await flushMicrotasks();
    expect(setStreamerLive).toHaveBeenCalledTimes(1);

    stale.resolve();
    await Promise.all([first, second]);

    expect(setStreamerLive).toHaveBeenNthCalledWith(2, 10, 'msg1', 'ch1', 'Fresh Game');
  });

  // A stalled DB call must not wedge the streamer's queue for good (PR #533).
  it('give up on a hung write, mark the state unsaved and let the next one run', async () => {
    vi.mocked(setStreamerLive).mockImplementationOnce(() => new Promise(() => {}));
    const state = makeState();

    const hung = expect(storeNewPost(new Map(), state, current)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await hung;
    expect(state.unsaved).toBe(true);

    await saveAnnouncement(new Map(), state, current);
    expect(state.unsaved).toBe(false);
  });
});

describe('a write for a message the state has since left', () => {
  /**
   * Starts a write for `msg1`, then moves the state on to `msg2`, which no row has held.
   * @returns The state, the call that lets the write succeed and the pending store.
   */
  function startThenReplace() {
    const write = deferred();
    vi.mocked(setStreamerLive).mockReturnValueOnce(write.promise.then(() => true));
    const state = makeState();
    const store = storeEditedPost(new Map(), state, 'Chess', current);
    Object.assign(state, { messageId: 'msg2', unstored: true, unsaved: false });
    return { state, finish: write.resolve, store };
  }

  it('does not mark the replacement as stored', async () => {
    const { state, finish, store } = startThenReplace();
    await flushMicrotasks();

    finish();
    await store;

    expect(state.unstored).toBe(true);
  });

  it('marks the replacement unsaved when it lands after timing out, as it may have overwritten it', async () => {
    const { state, finish, store } = startThenReplace();
    const failed = expect(store).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await failed;
    state.unsaved = false; // the replacement's own write has since succeeded

    finish();
    await flushMicrotasks();

    expect(state.unsaved).toBe(true);
    expect(state.unstored).toBe(true);
  });
});

describe('a write that finds the streamer row gone', () => {
  beforeEach(() => {
    vi.mocked(setStreamerLive).mockResolvedValue(false);
  });

  it.each([
    ['an edit', (states: Map<string, LiveState>, state: LiveState) => storeEditedPost(states, state, 'Art', current)],
    ['a retry', (states: Map<string, LiveState>, state: LiveState) => saveAnnouncement(states, state, current)],
  ])('leaves a post the row held up after %s', async (_case, store) => {
    const state = makeState({ unsaved: true });
    const states = new Map([['10', state]]);

    await store(states, state);

    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    expect(states.size).toBe(1);
  });

  it.each([
    ['a new post', storeNewPost],
    ['a retry', saveAnnouncement],
  ])('takes down a post the row never held after %s', async (_case, store) => {
    const state = makeState({ unsaved: true, unstored: true });
    const states = new Map([['10', state]]);

    await store(states, state, current);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(states.size).toBe(0);
  });
});
