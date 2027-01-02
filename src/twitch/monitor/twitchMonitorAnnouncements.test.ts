import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { deferred } from '../../test-utils/deferredPromise';
import { flushMicrotasks } from '../../test-utils/flushMicrotasks';

// Shared with the discordUtils mock factory below so tests can still drive
// isDiscordNotFoundError's return value directly, even though production code
// now only calls it indirectly (from inside the mocked tryEditDiscordMessage).
const { isDiscordNotFoundErrorMock } = vi.hoisted(() => ({
  isDiscordNotFoundErrorMock: vi.fn().mockReturnValue(false),
}));

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn() }));
vi.mock('../../discord/discordUtils', () => ({
  isDiscordNotFoundError: isDiscordNotFoundErrorMock,
  tryDeleteDiscordMessage: vi.fn().mockResolvedValue(undefined),
  // Minimal re-implementations driven by the same mock Discord client/channel
  // objects the tests already construct, so call-chain assertions (channel.send,
  // channel._message.edit, etc.) keep working unchanged.
  getTextChannel: vi.fn(async (client: any, channelId: string) => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return null;
    return channel;
  }),
  tryEditDiscordMessage: vi.fn(async (client: any, channelId: string, messageId: string, payload: any) => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return false;
    try {
      const message = await channel.messages.fetch(messageId);
      await message.edit(payload);
      return true;
    } catch (err) {
      if (isDiscordNotFoundErrorMock(err)) return false;
      throw err;
    }
  }),
}));
vi.mock('../../db', () => ({
  setStreamerLive: vi.fn().mockResolvedValue(true),
  clearStreamerLive: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./twitchMonitorEmbed', () => ({
  buildEmbed: vi.fn().mockReturnValue({ title: 'embed' }),
  templateVars: vi.fn().mockReturnValue({}),
  // Mentions limited to the template's own (see twitchMonitorEmbed.test.ts); a marker object here
  // so the tests can check every send/edit passes it through.
  renderAnnouncementContent: vi.fn(() => ({ content: 'Live message', allowedMentions: { parse: ['everyone'], roles: [], users: [] } })),
}));
vi.mock('../../shared/textTemplate', () => ({
  fillTemplate: vi.fn().mockReturnValue('Live message'),
}));
vi.mock('./twitchMonitorMultitwitch', () => ({
  updateMultitwitch: vi.fn().mockResolvedValue(undefined),
}));

import { postAnnouncement, editAnnouncement, deleteAnnouncement } from './twitchMonitorAnnouncements';
import { getDiscordClient } from '../../discord/discordClientStore';
import { isDiscordNotFoundError, tryDeleteDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive, clearStreamerLive } from '../../db';
import { updateMultitwitch } from './twitchMonitorMultitwitch';
import { renderAnnouncementContent } from './twitchMonitorEmbed';
import type { DbStreamGroup, DbStreamerFull } from '../../db';
import type { TwitchStream } from '../twitchApi';
import type { LiveState } from './twitchMonitorTypes';
import { retryUndeleted } from './twitchMonitorStaleMessages';
import { refreshAnnouncement } from './twitchMonitorRefresh';

function makeGroup(overrides: Partial<DbStreamGroup> = {}): DbStreamGroup {
  return { id: 1, guild_id: 'guild-1', name: 'G1', discord_channel: 'ch1', live_message: 'Live!', new_game_message: 'New game!', multi_twitch: false, delete_old_posts: false, ...overrides };
}

function makeStreamer(overrides: Partial<DbStreamerFull> = {}): DbStreamerFull {
  return { id: 10, discord_id: 'discord1', twitch_name: 'alice', group: makeGroup(), discord_message_id: null, discord_channel_id: null, live_game: null, ...overrides };
}

function makeStream(overrides: Partial<TwitchStream> = {}): TwitchStream {
  return { user_id: 'u1', user_login: 'alice', game_name: 'Chess', type: 'live', title: 'Playing', thumbnail_url: '', ...overrides };
}

function makeTextChannel(msgOverrides: Record<string, unknown> = {}) {
  const message = { id: 'msg1', channelId: 'ch1', delete: vi.fn().mockResolvedValue(undefined), edit: vi.fn().mockResolvedValue(undefined), ...msgOverrides };
  return {
    isTextBased: () => true,
    send: vi.fn().mockResolvedValue({ id: 'msg1', channelId: 'ch1' }),
    messages: { fetch: vi.fn().mockResolvedValue(message) },
    _message: message,
  };
}

function makeDiscordClient(channel: ReturnType<typeof makeTextChannel> | null = null) {
  return {
    channels: { fetch: vi.fn().mockResolvedValue(channel ?? makeTextChannel()) },
  };
}

function makeLiveState(overrides: Partial<LiveState> = {}): LiveState {
  return {
    streamerId: 10, groupId: 1, group: makeGroup(), login: 'alice',
    messageId: 'msg1', channelId: 'ch1', currentGame: 'Chess', title: 'Playing',
    currentStream: makeStream(), offlineTimer: null, ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── postAnnouncement ─────────────────────────────────────────────────────────

describe('postAnnouncement', () => {
  it('sets state with null message fields when no discord client', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    const liveStates = new Map<string, LiveState>();
    await postAnnouncement(liveStates, makeStreamer(), makeStream());
    expect(liveStates.get('10')?.messageId).toBeNull();
    expect(liveStates.get('10')?.channelId).toBeNull();
  });

  it('does not call setStreamerLive when no discord client', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    await postAnnouncement(new Map(), makeStreamer(), makeStream());
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  it('sends message and sets live state when client and channel are available', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const liveStates = new Map<string, LiveState>();
    await postAnnouncement(liveStates, makeStreamer(), makeStream());
    // Sent with only the template's own mentions allowed (#1010).
    expect(channel.send).toHaveBeenCalledWith({ content: 'Live message', allowedMentions: { parse: ['everyone'], roles: [], users: [] }, embeds: [{ title: 'embed' }] });
    expect(renderAnnouncementContent).toHaveBeenCalledWith('Live!', {});
    expect(liveStates.get('10')?.messageId).toBe('msg1');
    expect(setStreamerLive).toHaveBeenCalledWith(10, 'msg1', 'ch1', 'Chess');
  });

  it('calls updateMultitwitch after posting', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    await postAnnouncement(new Map(), makeStreamer(), makeStream());
    expect(updateMultitwitch).toHaveBeenCalledWith(1, expect.any(Map));
  });

  it('logs error and does not set state when channel is not text-based', async () => {
    const nonText = { isTextBased: () => false };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(nonText) } } as any);
    const liveStates = new Map<string, LiveState>();
    await postAnnouncement(liveStates, makeStreamer(), makeStream());
    expect(liveStates.size).toBe(0);
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  it('logs error and does not throw when channel fetch fails', async () => {
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockRejectedValue(new Error('network')) } } as any);
    await expect(postAnnouncement(new Map(), makeStreamer(), makeStream())).resolves.not.toThrow();
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  // A withLoginLock timeout doesn't cancel postAnnouncement — it may still be running (and could
  // still send/mutate) after a newer same-login operation has taken over. isCurrent must be
  // re-checked after each await so a superseded call stops instead of racing the newer one
  // (CodeRabbit review finding on PR #533).
  it('skips liveStates/DB updates and deletes the sent message once superseded partway through', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    let current = true;
    // Simulate a newer operation taking over while this send is in flight.
    channel.send.mockImplementation(async () => { current = false; return { id: 'msg1', channelId: 'ch1' }; });
    const liveStates = new Map<string, LiveState>();

    await postAnnouncement(liveStates, makeStreamer(), makeStream(), () => current);

    expect(channel.send).toHaveBeenCalled(); // already in flight before staleness could be observed
    expect(liveStates.size).toBe(0);
    expect(setStreamerLive).not.toHaveBeenCalled();
    expect(updateMultitwitch).not.toHaveBeenCalled();
    // The unrecorded message is deleted so it can't sit alongside the newer operation's post.
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
  });

  it('logs and still resolves when deleting a superseded announcement fails', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    let current = true;
    channel.send.mockImplementation(async () => { current = false; return { id: 'msg9', channelId: 'ch1' }; });
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('discord down'));

    await expect(postAnnouncement(new Map(), makeStreamer(), makeStream(), () => current)).resolves.toBeUndefined();

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg9');
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  // CodeRabbit review finding on PR #533: setStreamerLive's own DB write has no ordering
  // guarantee against another in-flight write for the same streamer, so a slow, stale write could
  // otherwise complete *after* a faster, newer write and silently overwrite it. Writes are now
  // serialized per streamer ID, so the older call's write is guaranteed to fully complete (for
  // better or worse) before the newer call's write can even start — the newer write always lands
  // last, regardless of how long the older one takes to settle.
  it('does not let a slow write for one call clobber a faster write from a later call for the same streamer', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const streamer = makeStreamer(); // same streamer (id: 10) for both calls
    const liveStates = new Map<string, LiveState>();

    const staleWrite = deferred();
    vi.mocked(setStreamerLive).mockReturnValueOnce(staleWrite.promise.then(() => true));

    const stalePromise = postAnnouncement(liveStates, streamer, makeStream({ game_name: 'Stale Game' }));
    await flushMicrotasks(); // let the first call reach and start its (deferred) DB write

    const freshPromise = postAnnouncement(liveStates, streamer, makeStream({ game_name: 'Fresh Game' }));
    await flushMicrotasks(); // the second call's write must be queued behind the first, not racing it
    expect(setStreamerLive).toHaveBeenCalledTimes(1); // only the stale write has been issued so far

    staleWrite.resolve();
    await Promise.all([stalePromise, freshPromise]);

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
    expect(setStreamerLive).toHaveBeenNthCalledWith(1, 10, 'msg1', 'ch1', 'Stale Game');
    expect(setStreamerLive).toHaveBeenNthCalledWith(2, 10, 'msg1', 'ch1', 'Fresh Game'); // the newer write lands last
  });

  // CodeRabbit review finding on PR #533: setStreamerLive ran inside the per-streamer persist
  // queue with no timeout, so a stalled DB call could wedge that streamer's queue forever —
  // exactly the class of bug this PR otherwise guards against for Twitch/Discord calls.
  it('times out a hung setStreamerLive write and still releases the queue for a later write to the same streamer', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const streamer = makeStreamer(); // same streamer (id: 10) for both calls
    vi.mocked(setStreamerLive).mockImplementationOnce(() => new Promise(() => {})); // hangs

    const hungPromise = postAnnouncement(new Map(), streamer, makeStream());
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    // postAnnouncement's own try/catch swallows and logs the timeout — it must still resolve
    // rather than hang forever waiting on the DB write.
    await expect(hungPromise).resolves.toBeUndefined();

    vi.mocked(setStreamerLive).mockResolvedValue(true);
    await expect(postAnnouncement(new Map(), streamer, makeStream())).resolves.toBeUndefined();
    expect(setStreamerLive).toHaveBeenCalledTimes(2); // the later write wasn't queued behind the hung one forever
  });
});

describe('a failed write of a published announcement (#1659)', () => {
  /**
   * Posts an announcement whose database write fails.
   * @returns The live states and the state holding the unsaved post.
   */
  async function postUnsaved() {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('DB down'));
    const liveStates = new Map<string, LiveState>();
    await postAnnouncement(liveStates, makeStreamer(), makeStream());
    const state = liveStates.get('10');
    if (!state) throw new Error('postAnnouncement stored no live state');
    return { liveStates, state };
  }
  const current = () => true;

  it('is written again by a later poll, once', async () => {
    const { liveStates, state } = await postUnsaved();

    await refreshAnnouncement(liveStates, state, makeStream(), current);
    expect(setStreamerLive).toHaveBeenLastCalledWith(10, 'msg1', 'ch1', 'Chess');
    await refreshAnnouncement(liveStates, state, makeStream(), current);

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
  });

  it('is tried again when the retry fails too', async () => {
    const { liveStates, state } = await postUnsaved();
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('still down'));

    await refreshAnnouncement(liveStates, state, makeStream(), current);
    await refreshAnnouncement(liveStates, state, makeStream(), current);

    expect(setStreamerLive).toHaveBeenCalledTimes(3);
    expect(state.unsaved).toBe(false);
  });

  it.each([
    ['an edit', false, 'msg1'],
    ['a delete-and-repost', true, 'msg2'],
  ])('is written again after %s for a game change failed to save', async (_case, deleteOld, messageId) => {
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('DB down'));
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: deleteOld }) });
    const liveStates = new Map([['10', state]]);
    const stream = makeStream({ game_name: 'Art' });

    await refreshAnnouncement(liveStates, state, stream, current);
    await refreshAnnouncement(liveStates, state, stream, current);

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
    expect(setStreamerLive).toHaveBeenLastCalledWith(10, messageId, 'ch1', 'Art');
    expect(state.unsaved).toBe(false);
    // The second refresh only writes: nothing is published again.
    expect(channel.send).toHaveBeenCalledTimes(deleteOld ? 1 : 0);
    expect(channel._message.edit).toHaveBeenCalledTimes(deleteOld ? 0 : 1);
  });

  it('takes an unsaved repost down when the retry finds the streamer removed', async () => {
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('DB down')).mockResolvedValueOnce(false);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    const liveStates = new Map([['10', state]]);
    const stream = makeStream({ game_name: 'Art' });

    await refreshAnnouncement(liveStates, state, stream, current);
    await refreshAnnouncement(liveStates, state, stream, current);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg2');
    expect(liveStates.size).toBe(0);
  });

  it('takes a never-saved post down when an edit of it finds the streamer removed', async () => {
    const { liveStates, state } = await postUnsaved();
    vi.mocked(setStreamerLive).mockResolvedValueOnce(false);

    await refreshAnnouncement(liveStates, state, makeStream({ game_name: 'Art' }), current);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(liveStates.size).toBe(0);
  });

  it('leaves a saved post up when a later edit fails to save and the streamer is then removed', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    const liveStates = new Map<string, LiveState>();
    await postAnnouncement(liveStates, makeStreamer(), makeStream());
    const state = liveStates.get('10');
    if (!state) throw new Error('postAnnouncement stored no live state');
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('DB down')).mockResolvedValueOnce(false);
    const stream = makeStream({ game_name: 'Art' });

    await refreshAnnouncement(liveStates, state, stream, current);
    await refreshAnnouncement(liveStates, state, stream, current);

    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
  });

  it('leaves a post up when its write succeeded after timing out and the streamer is then removed', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    const write = deferred();
    vi.mocked(setStreamerLive).mockReturnValueOnce(write.promise.then(() => true)).mockResolvedValueOnce(false);
    const liveStates = new Map<string, LiveState>();
    const posting = postAnnouncement(liveStates, makeStreamer(), makeStream());
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await posting;
    write.resolve();
    await flushMicrotasks();
    const state = liveStates.get('10');
    if (!state) throw new Error('postAnnouncement stored no live state');

    await refreshAnnouncement(liveStates, state, makeStream(), current);

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['a retry', 'Chess'],
    ['an edit', 'Art'],
  ])('leaves a post up when a timed-out write succeeds while %s is finding the streamer removed', async (_case, game) => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    const first = deferred();
    const second = deferred();
    vi.mocked(setStreamerLive)
      .mockReturnValueOnce(first.promise.then(() => true))
      .mockReturnValueOnce(second.promise.then(() => false));
    const liveStates = new Map<string, LiveState>();
    const posting = postAnnouncement(liveStates, makeStreamer(), makeStream());
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await posting;
    const state = liveStates.get('10');
    if (!state) throw new Error('postAnnouncement stored no live state');

    const later = refreshAnnouncement(liveStates, state, makeStream({ game_name: game }), current);
    await flushMicrotasks();
    first.resolve();
    await flushMicrotasks();
    second.resolve();
    await later;

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
  });

  it('leaves an edited post up when the retry finds the streamer removed', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    vi.mocked(setStreamerLive).mockRejectedValueOnce(new Error('DB down')).mockResolvedValueOnce(false);
    const state = makeLiveState();
    const liveStates = new Map([['10', state]]);
    const stream = makeStream({ game_name: 'Art' });

    await refreshAnnouncement(liveStates, state, stream, current);
    await refreshAnnouncement(liveStates, state, stream, current);

    expect(setStreamerLive).toHaveBeenCalledTimes(2);
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    expect(liveStates.size).toBe(1);
  });

  it('takes the post down when the retry finds the streamer removed', async () => {
    const { liveStates, state } = await postUnsaved();
    vi.mocked(setStreamerLive).mockResolvedValueOnce(false);

    await refreshAnnouncement(liveStates, state, makeStream(), current);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(liveStates.size).toBe(0);
  });
});

describe('postAnnouncement for a streamer removed while it was posting', () => {
  it('deletes the post and drops the live state', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    vi.mocked(setStreamerLive).mockResolvedValueOnce(false);
    const liveStates = new Map<string, LiveState>();

    await postAnnouncement(liveStates, makeStreamer(), makeStream());

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(liveStates.size).toBe(0);
  });

  it('keeps the delete to be retried when the client went away while sending', async () => {
    const client = makeDiscordClient(makeTextChannel()) as any;
    vi.mocked(getDiscordClient).mockReturnValue(client);
    vi.mocked(setStreamerLive).mockImplementationOnce(async () => {
      vi.mocked(getDiscordClient).mockReturnValue(null);
      return false;
    });

    await postAnnouncement(new Map(), makeStreamer(), makeStream());
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    vi.mocked(getDiscordClient).mockReturnValue(client);
    await retryUndeleted(new Map());

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
  });

  it('keeps a failed delete of that post to be retried', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(makeTextChannel()) as any);
    vi.mocked(setStreamerLive).mockResolvedValueOnce(false);
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('down'));

    await postAnnouncement(new Map(), makeStreamer(), makeStream());
    await retryUndeleted(new Map());

    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(2);
  });
});

// ─── editAnnouncement ─────────────────────────────────────────────────────────

describe('a post whose embed a group refresh moved ahead', () => {
  it('is edited back even when the stream matches what was last published, then left alone', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const stream = makeStream();
    const state = makeLiveState({ currentGame: stream.game_name, title: stream.title, embedAhead: true });

    await refreshAnnouncement(new Map(), state, stream, () => true);
    expect(channel._message.edit).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toHaveBeenCalled();
    // The embed alone, so a game-change announcement's text is not replaced by the live message.
    expect(channel._message.edit.mock.calls[0]![0]).not.toHaveProperty('content'); // the line above checks the one call
    expect(state.embedAhead).toBe(false);

    await refreshAnnouncement(new Map(), state, stream, () => true);
    expect(channel._message.edit).toHaveBeenCalledTimes(1);
  });
});

describe('a post taken over at startup without being rewritten (#1653)', () => {
  it.each([
    ['text and embed', {}],
    ['text and embed even when a group refresh moved the embed ahead', { embedAhead: true }],
  ])('is rewritten by a later check of the unchanged stream, %s', async (_case, extra) => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const stream = makeStream();
    const state = makeLiveState({ currentGame: stream.game_name, title: stream.title, textStale: true, ...extra });

    await refreshAnnouncement(new Map(), state, stream, () => true);
    expect(channel._message.edit).toHaveBeenCalledWith(expect.objectContaining({ content: 'Live message' }));
    expect(state.textStale).toBe(false);

    await refreshAnnouncement(new Map(), state, stream, () => true);
    expect(channel._message.edit).toHaveBeenCalledTimes(1);
  });
});

describe('editAnnouncement reposting', () => {
  it('records the new game before a slow delete of the old message, so a later check does not repost again', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const gate = deferred();
    vi.mocked(tryDeleteDiscordMessage).mockReturnValueOnce(gate.promise);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }), currentGame: 'Old game' });
    let current = true;

    const slow = editAnnouncement(new Map(), state, makeStream(), 'new_game_message', () => current);
    await flushMicrotasks();
    expect(state.currentGame).toBe(makeStream().game_name);
    current = false; // the lock times out and a newer check takes over
    state.currentGame = 'Newer game';
    gate.resolve();
    await slow;

    expect(state.currentGame).toBe('Newer game');
  });

  it('deletes a repost made for a streamer removed while it was sending', async () => {
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(setStreamerLive).mockResolvedValueOnce(false);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    const liveStates = new Map([[String(state.streamerId), state]]);

    await editAnnouncement(liveStates, state, makeStream(), 'new_game_message');

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg2');
    expect(liveStates.size).toBe(0);
  });
});

describe('replacing a post on a game change (#1655)', () => {
  /**
   * Sets up a delete-and-repost whose new message is `msg2`.
   * @returns The channel and the live state about to be edited.
   */
  function setup() {
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }), currentGame: 'Old game' });
    return { channel, state };
  }

  it('stores the new message before deleting the old one, even when the lock is lost during the delete', async () => {
    const { state } = setup();
    let current = true;
    vi.mocked(tryDeleteDiscordMessage).mockImplementationOnce(async () => {
      expect(setStreamerLive).toHaveBeenCalledWith(10, 'msg2', 'ch1', 'Chess');
      current = false;
    });

    await editAnnouncement(new Map(), state, makeStream(), 'new_game_message', () => current);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(updateMultitwitch).not.toHaveBeenCalled();
  });

  it('retries a failed delete of the old message on a later poll', async () => {
    const { state } = setup();
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('network'));

    await editAnnouncement(new Map(), state, makeStream(), 'new_game_message');
    await retryUndeleted(new Map([['10', state]]));

    expect(vi.mocked(tryDeleteDiscordMessage).mock.calls.filter(([, id]) => id === 'msg1')).toHaveLength(2);
  });

  it('deletes the old message later when Discord drops while the new one is being stored', async () => {
    const { state } = setup();
    const client = vi.mocked(getDiscordClient)();
    vi.mocked(setStreamerLive).mockImplementationOnce(async () => {
      vi.mocked(getDiscordClient).mockReturnValue(null);
      return true;
    });

    await editAnnouncement(new Map(), state, makeStream(), 'new_game_message');
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    vi.mocked(getDiscordClient).mockReturnValue(client);
    await retryUndeleted(new Map([['10', state]]));

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
  });

  it('stores a repost that waited behind an earlier write after the lock was lost', async () => {
    const { state } = setup();
    const gate = deferred<boolean>();
    vi.mocked(setStreamerLive).mockReturnValueOnce(gate.promise);
    const earlier = postAnnouncement(new Map(), makeStreamer(), makeStream());
    await flushMicrotasks();
    let current = true;

    const edit = editAnnouncement(new Map(), state, makeStream(), 'new_game_message', () => current);
    await flushMicrotasks();
    current = false;
    gate.resolve(true);
    await Promise.all([earlier, edit]);

    expect(setStreamerLive).toHaveBeenLastCalledWith(10, 'msg2', 'ch1', 'Chess');
  });

  it('takes the repost down when a write that timed out finds the streamer removed', async () => {
    const { state } = setup();
    const gate = deferred<boolean>();
    vi.mocked(setStreamerLive).mockReturnValueOnce(gate.promise);
    const liveStates = new Map([['10', state]]);

    const edit = editAnnouncement(liveStates, state, makeStream(), 'new_game_message');
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await edit;
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalledWith('ch1', 'msg2');
    gate.resolve(false);
    await flushMicrotasks();

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg2');
    expect(liveStates.size).toBe(0);
  });
});

describe('a repost whose timed-out write then fails (#1655)', () => {
  it('leaves the repost up', async () => {
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const gate = deferred<boolean>();
    vi.mocked(setStreamerLive).mockReturnValueOnce(gate.promise);
    const state = makeLiveState();
    state.group = makeGroup({ delete_old_posts: true });

    const edit = editAnnouncement(new Map(), state, makeStream(), 'new_game_message');
    await vi.advanceTimersByTimeAsync(10_000); // PERSIST_TIMEOUT_MS
    await edit;
    gate.reject(new Error('lock wait timeout'));
    await flushMicrotasks();

    expect(tryDeleteDiscordMessage).not.toHaveBeenCalledWith('ch1', 'msg2');
  });
});

describe('editAnnouncement when publishing fails', () => {
  it.each([
    ['new_game_message', false],
    ['new_game_message', true],
    ['live_message', false],
  ] as const)('keeps the old game and title, so a later poll tries again (%s, delete_old_posts %s)', async (template, deleteOld) => {
    const channel = makeTextChannel();
    channel._message.edit.mockRejectedValueOnce(new Error('down'));
    if (deleteOld) channel.send.mockRejectedValueOnce(new Error('down'));
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: deleteOld }), currentGame: 'Old game', title: 'Old title' });

    await editAnnouncement(new Map(), state, makeStream(), template);
    expect(state).toMatchObject({ currentGame: 'Old game', title: 'Old title' });
    expect(setStreamerLive).not.toHaveBeenCalled();

    await editAnnouncement(new Map(), state, makeStream(), template);
    expect(state).toMatchObject({ currentGame: makeStream().game_name, title: makeStream().title });
    expect(setStreamerLive).toHaveBeenCalledTimes(1);
  });
});

describe('editAnnouncement', () => {
  it('returns early when no discord client', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    const state = makeLiveState();
    await editAnnouncement(new Map(), state, makeStream(), 'live_message');
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  it('returns early when state has no messageId', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient() as any);
    const state = makeLiveState({ messageId: null });
    await editAnnouncement(new Map(), state, makeStream(), 'live_message');
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  it('edits the existing message when delete_old_posts is false', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: false }) });
    await editAnnouncement(new Map(), state, makeStream(), 'live_message');
    expect(channel._message.edit).toHaveBeenCalledWith({ content: 'Live message', allowedMentions: { parse: ['everyone'], roles: [], users: [] }, embeds: [{ title: 'embed' }] });
    expect(channel.send).not.toHaveBeenCalled();
    expect(setStreamerLive).toHaveBeenCalled();
  });

  it('deletes old message via tryDeleteDiscordMessage and sends new one when delete_old_posts is true and game changed', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    await editAnnouncement(new Map(), state, makeStream(), 'new_game_message');
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(channel.send).toHaveBeenCalledWith({ content: 'Live message', allowedMentions: { parse: ['everyone'], roles: [], users: [] }, embeds: [{ title: 'embed' }] });
    expect(setStreamerLive).toHaveBeenCalled();
  });

  it('treats old-message delete failure as best-effort and still commits the new message on a game change', async () => {
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('network'));
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    await expect(editAnnouncement(new Map(), state, makeStream(), 'new_game_message')).resolves.not.toThrow();
    expect(state.messageId).toBe('msg2');
    expect(setStreamerLive).toHaveBeenCalled();
  });

  it('edits the existing message in place for a title-only change even when delete_old_posts is true', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    await editAnnouncement(new Map(), state, makeStream(), 'live_message');
    expect(channel._message.edit).toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    expect(setStreamerLive).toHaveBeenCalled();
  });

  it('updates state currentGame and title from stream', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    const state = makeLiveState();
    const newStream = makeStream({ game_name: 'Minecraft', title: 'New Title' });
    await editAnnouncement(new Map(), state, newStream, 'new_game_message');
    expect(state.currentGame).toBe('Minecraft');
    expect(state.title).toBe('New Title');
  });

  it('posts a fresh message when the existing message is gone and delete_old_posts is false', async () => {
    const notFoundErr = new Error('Unknown Message');
    const channel = makeTextChannel();
    channel.send.mockResolvedValue({ id: 'msg2', channelId: 'ch1' });
    channel.messages.fetch.mockRejectedValue(notFoundErr);
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(true);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: false }) });
    await editAnnouncement(new Map(), state, makeStream(), 'live_message');
    expect(channel.send).toHaveBeenCalled();
    expect(state.messageId).toBe('msg2');
    expect(setStreamerLive).toHaveBeenCalled();
  });

  it('rethrows non-NotFound fetch errors when delete_old_posts is false', async () => {
    const channel = makeTextChannel();
    channel.messages.fetch.mockRejectedValue(new Error('network'));
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: false }) });
    await expect(editAnnouncement(new Map(), state, makeStream(), 'live_message')).resolves.not.toThrow();
    // Error is caught by outer try/catch and logged; state is not updated.
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  // Mirrors the postAnnouncement isCurrent fencing tests above (CodeRabbit review finding on PR
  // #533) — a withLoginLock timeout doesn't cancel editAnnouncement, so isCurrent must be
  // re-checked after each await so a superseded call stops instead of racing a newer operation.
  it('edits the message but skips DB/multitwitch updates once superseded partway through', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    let current = true;
    channel._message.edit.mockImplementation(async () => { current = false; });
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: false }) });

    await editAnnouncement(new Map(), state, makeStream(), 'live_message', () => current);

    expect(channel._message.edit).toHaveBeenCalled();
    expect(setStreamerLive).not.toHaveBeenCalled();
    expect(updateMultitwitch).not.toHaveBeenCalled();
  });

  it('deletes the unrecorded repost, and keeps the old message, once superseded partway through', async () => {
    const channel = makeTextChannel();
    vi.mocked(getDiscordClient).mockReturnValue(makeDiscordClient(channel) as any);
    let current = true;
    channel.send.mockImplementation(async () => { current = false; return { id: 'msg2', channelId: 'ch1' }; });
    const state = makeLiveState({ group: makeGroup({ delete_old_posts: true }) });
    const originalMessageId = state.messageId;

    await editAnnouncement(new Map(), state, makeStream(), 'new_game_message', () => current);

    expect(channel.send).toHaveBeenCalled();
    expect(state.messageId).toBe(originalMessageId); // repost()'s own state mutation was skipped
    // The old message is kept; only the unrecorded repost is deleted again.
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalledWith('ch1', 'msg1');
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg2');
    expect(setStreamerLive).not.toHaveBeenCalled();
  });
});

// ─── deleteAnnouncement ───────────────────────────────────────────────────────

describe('deleteAnnouncement', () => {
  it('deletes key from map and returns early when no state', async () => {
    const liveStates = new Map<string, LiveState>();
    await deleteAnnouncement(liveStates, 'missing_key');
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
  });

  it('deletes key from map and returns early when state has no messageId', async () => {
    const liveStates = new Map([['k', makeLiveState({ messageId: null })]]);
    await deleteAnnouncement(liveStates, 'k');
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    expect(liveStates.has('k')).toBe(false);
  });

  it('calls tryDeleteDiscordMessage, clearStreamerLive, and updateMultitwitch', async () => {
    const liveStates = new Map([['k', makeLiveState({ messageId: 'msg1', channelId: 'ch1', streamerId: 10, groupId: 1 })]]);
    await deleteAnnouncement(liveStates, 'k');
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(clearStreamerLive).toHaveBeenCalledWith(10, 'msg1');
    expect(updateMultitwitch).toHaveBeenCalledWith(1, liveStates);
    expect(liveStates.has('k')).toBe(false);
  });

  it('still clears DB and map state when tryDeleteDiscordMessage rejects', async () => {
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('network'));
    const liveStates = new Map([['k', makeLiveState({ messageId: 'msg1', channelId: 'ch1', streamerId: 10, groupId: 1 })]]);
    await expect(deleteAnnouncement(liveStates, 'k')).resolves.not.toThrow();
    expect(clearStreamerLive).toHaveBeenCalledWith(10, 'msg1');
    expect(updateMultitwitch).toHaveBeenCalledWith(1, liveStates);
    expect(liveStates.has('k')).toBe(false);
  });

  // Regression coverage for the isCurrent guard: a caller superseded by a newer same-login
  // operation (e.g. its withLoginLock timed out while this call's own awaits were still in
  // flight) must stop before touching DB/map state a newer operation now owns.
  it('does not clear DB/map state when isCurrent is false after the Discord message delete', async () => {
    const liveStates = new Map([['k', makeLiveState({ messageId: 'msg1', channelId: 'ch1', streamerId: 10, groupId: 1 })]]);
    await deleteAnnouncement(liveStates, 'k', () => false);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(clearStreamerLive).not.toHaveBeenCalled();
    expect(updateMultitwitch).not.toHaveBeenCalled();
    expect(liveStates.has('k')).toBe(true);
  });

  it('does not delete the liveStates entry when isCurrent flips false after clearStreamerLive', async () => {
    let current = true;
    vi.mocked(clearStreamerLive).mockImplementationOnce(async () => {
      current = false;
    });
    const liveStates = new Map([['k', makeLiveState({ messageId: 'msg1', channelId: 'ch1', streamerId: 10, groupId: 1 })]]);
    await deleteAnnouncement(liveStates, 'k', () => current);
    expect(clearStreamerLive).toHaveBeenCalledWith(10, 'msg1');
    expect(updateMultitwitch).not.toHaveBeenCalled();
    expect(liveStates.has('k')).toBe(true);
  });

  it('defaults isCurrent to always-true for callers outside a login lock', async () => {
    const liveStates = new Map([['k', makeLiveState({ messageId: 'msg1', channelId: 'ch1', streamerId: 10, groupId: 1 })]]);
    await deleteAnnouncement(liveStates, 'k');
    expect(liveStates.has('k')).toBe(false);
  });
});
