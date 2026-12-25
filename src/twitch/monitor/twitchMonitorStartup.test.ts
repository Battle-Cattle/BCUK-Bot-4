import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

// Shared with the discordUtils mock factory below so tests can still drive
// isDiscordNotFoundError's return value directly, even though production code
// now only calls it indirectly (from inside the mocked tryEditDiscordMessage).
const { isDiscordNotFoundErrorMock } = vi.hoisted(() => ({
  isDiscordNotFoundErrorMock: vi.fn().mockReturnValue(false),
}));

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../shared/statusStore', () => ({ setTwitchChannelLive: vi.fn() }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn() }));
vi.mock('../../discord/discordUtils', () => ({
  isDiscordNotFoundError: isDiscordNotFoundErrorMock,
  tryDeleteDiscordMessage: vi.fn().mockResolvedValue(undefined),
  // Minimal re-implementations driven by the same mock Discord client/channel
  // objects the tests already construct, so call-chain assertions keep working.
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
vi.mock('../twitchApi', () => ({
  getStreams: vi.fn().mockResolvedValue([]),
}));
vi.mock('./twitchMonitorEmbed', () => ({
  buildEmbed: vi.fn().mockReturnValue({}),
  templateVars: vi.fn().mockReturnValue({}),
  // Mentions limited to the template's own (see twitchMonitorEmbed.test.ts); a marker object here
  // so the tests can check every send/edit passes it through.
  renderAnnouncementContent: vi.fn(() => ({ content: 'message', allowedMentions: { parse: ['everyone'], roles: [], users: [] } })),
}));
vi.mock('../../shared/textTemplate', () => ({
  fillTemplate: vi.fn().mockReturnValue('message'),
}));
vi.mock('./twitchMonitorMultitwitch', () => ({
  updateMultitwitch: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./twitchMonitorAnnouncements', () => ({
  postAnnouncement: vi.fn().mockResolvedValue(undefined),
}));

import { setTwitchChannelLive } from '../../shared/statusStore';
import {
  tryEditStartupMessage,
  handleLiveStreamerOnStartup,
  handleOfflineStreamerOnStartup,
  performStartupLiveCheck,
  forgetWatched,
} from './twitchMonitorStartup';
import { getDiscordClient } from '../../discord/discordClientStore';
import { isDiscordNotFoundError, tryDeleteDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive, clearStreamerLive } from '../../db';
import { getStreams } from '../twitchApi';
import { updateMultitwitch } from './twitchMonitorMultitwitch';
import { postAnnouncement } from './twitchMonitorAnnouncements';
import { withLoginLock } from './twitchMonitorLoginLock';
import { nextSnapshot, applyAnswers } from './twitchMonitorSnapshots';
import { retryUndeleted, rememberUndeleted, claimMessage, takeOwedDelete } from './twitchMonitorStaleMessages';
import type { DbStreamGroup, DbStreamerFull } from '../../db';
import type { TwitchStream } from '../twitchApi';
import type { LiveState } from './twitchMonitorTypes';

function makeGroup(overrides: Partial<DbStreamGroup> = {}): DbStreamGroup {
  return { id: 1, guild_id: 'guild-1', name: 'G1', discord_channel: 'ch1', live_message: 'Live!', new_game_message: 'New!', multi_twitch: false, delete_old_posts: false, ...overrides };
}

function makeStreamer(overrides: Partial<DbStreamerFull> = {}): DbStreamerFull {
  return { id: 10, discord_id: 'discord1', twitch_name: 'alice', group: makeGroup(), discord_message_id: null, discord_channel_id: null, live_game: null, ...overrides };
}

function makeStream(overrides: Partial<TwitchStream> = {}): TwitchStream {
  return { user_id: 'u1', user_login: 'alice', game_name: 'Chess', type: 'live', title: 'Playing', thumbnail_url: '', ...overrides };
}

function makeChannel(msgOverrides: Partial<{ edit: ReturnType<typeof vi.fn> }> = {}) {
  const message = { edit: vi.fn().mockResolvedValue(undefined), ...msgOverrides };
  return {
    isTextBased: () => true,
    messages: { fetch: vi.fn().mockResolvedValue(message) },
    _message: message,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
});

// ─── tryEditStartupMessage ────────────────────────────────────────────────────

describe('tryEditStartupMessage', () => {
  it('returns false when no discord client', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    const result = await tryEditStartupMessage(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream());
    expect(result).toBe(false);
  });

  it('returns false when streamer has no stored discord_message_id', async () => {
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    const result = await tryEditStartupMessage(new Map(), makeStreamer({ discord_message_id: null, discord_channel_id: null }), makeStream());
    expect(result).toBe(false);
  });

  it('returns false when channel is not text-based', async () => {
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue({ isTextBased: () => false }) } } as any);
    const result = await tryEditStartupMessage(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream());
    expect(result).toBe(false);
  });

  it('edits the message, updates liveStates, calls setStreamerLive, and returns true', async () => {
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const liveStates = new Map<string, LiveState>();
    const streamer = makeStreamer({ id: 10, discord_message_id: 'msg1', discord_channel_id: 'ch1' });
    const result = await tryEditStartupMessage(liveStates, streamer, makeStream());
    expect(result).toBe(true);
    // Edited with only the template's own mentions allowed (#1010).
    expect(channel._message.edit).toHaveBeenCalledWith({ content: 'message', allowedMentions: { parse: ['everyone'], roles: [], users: [] }, embeds: [{}] });
    expect(liveStates.has('10')).toBe(true);
    expect(setStreamerLive).toHaveBeenCalledWith(10, 'msg1', 'ch1', 'Chess');
  });

  it('returns false when message fetch throws DiscordNotFoundError', async () => {
    const channel = { isTextBased: () => true, messages: { fetch: vi.fn().mockRejectedValue(new Error('Unknown')) } };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(true);
    const result = await tryEditStartupMessage(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream());
    expect(result).toBe(false);
  });

  it('rethrows non-DiscordNotFoundError', async () => {
    const channel = { isTextBased: () => true, messages: { fetch: vi.fn().mockRejectedValue(new Error('network')) } };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
    await expect(tryEditStartupMessage(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream())).rejects.toThrow('network');
  });

  it('returns false without editing when superseded while resolving the channel', async () => {
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const liveStates = new Map<string, LiveState>();
    const result = await tryEditStartupMessage(liveStates, makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream(), () => false);
    expect(result).toBe(false);
    expect(channel._message.edit).not.toHaveBeenCalled();
    expect(liveStates.size).toBe(0);
  });

  it('records no state when superseded while the edit was in flight', async () => {
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const liveStates = new Map<string, LiveState>();
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const result = await tryEditStartupMessage(liveStates, makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream(), isCurrent);
    expect(result).toBe(false);
    expect(channel._message.edit).toHaveBeenCalled();
    expect(liveStates.size).toBe(0);
    expect(setStreamerLive).not.toHaveBeenCalled();
  });
});

// ─── handleLiveStreamerOnStartup ──────────────────────────────────────────────

describe('handleLiveStreamerOnStartup', () => {
  it('sets live state without Discord call when no client and streamer has stored message', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    const liveStates = new Map<string, LiveState>();
    const streamer = makeStreamer({ id: 10, discord_message_id: 'msg1', discord_channel_id: 'ch1' });
    await handleLiveStreamerOnStartup(liveStates, streamer, makeStream(), new Set());
    expect(liveStates.has('10')).toBe(true);
    expect(postAnnouncement).not.toHaveBeenCalled();
  });

  it('calls postAnnouncement when streamer has no stored message', async () => {
    await handleLiveStreamerOnStartup(new Map(), makeStreamer({ discord_message_id: null }), makeStream(), new Set());
    expect(postAnnouncement).toHaveBeenCalled();
  });

  it('adds groupId to groupsWithChanges when edit succeeds', async () => {
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const groupsWithChanges = new Set<number>();
    await handleLiveStreamerOnStartup(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1', group: makeGroup({ id: 99 }) }), makeStream(), groupsWithChanges);
    expect(groupsWithChanges.has(99)).toBe(true);
  });

  it('skips postAnnouncement when tryEditStartupMessage throws', async () => {
    const channel = { isTextBased: () => true, messages: { fetch: vi.fn().mockRejectedValue(new Error('network')) } };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
    await handleLiveStreamerOnStartup(new Map(), makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream(), new Set());
    expect(postAnnouncement).not.toHaveBeenCalled();
  });

  it('still tracks the stored message as live when tryEditStartupMessage throws, so later polls edit it instead of reposting', async () => {
    const channel = { isTextBased: () => true, messages: { fetch: vi.fn().mockRejectedValue(new Error('network')) } };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
    const liveStates = new Map<string, LiveState>();
    await handleLiveStreamerOnStartup(liveStates, makeStreamer({ id: 42, discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream(), new Set());
    expect(liveStates.get('42')).toEqual(expect.objectContaining({ messageId: 'msg1', channelId: 'ch1' }));
  });

  it('does not track the stored message when the edit throws after this run was superseded', async () => {
    const channel = { isTextBased: () => true, messages: { fetch: vi.fn().mockRejectedValue(new Error('network')) } };
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(isDiscordNotFoundError).mockReturnValue(false);
    const liveStates = new Map<string, LiveState>();
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await handleLiveStreamerOnStartup(liveStates, makeStreamer({ id: 42, discord_message_id: 'msg1', discord_channel_id: 'ch1' }), makeStream(), new Set(), isCurrent);
    expect(liveStates.has('42')).toBe(false);
  });

  it('passes isCurrent through to postAnnouncement', async () => {
    const isCurrent = () => true;
    await handleLiveStreamerOnStartup(new Map(), makeStreamer({ discord_message_id: null }), makeStream(), new Set(), isCurrent);
    expect(postAnnouncement).toHaveBeenCalledWith(expect.any(Map), expect.anything(), expect.anything(), isCurrent);
  });
});

// ─── handleOfflineStreamerOnStartup ───────────────────────────────────────────

describe('handleOfflineStreamerOnStartup', () => {
  it('calls clearStreamerLive and adds group to groupsWithChanges', async () => {
    const groupsWithChanges = new Set<number>();
    await handleOfflineStreamerOnStartup(makeStreamer({ id: 10, discord_message_id: null, discord_channel_id: null, group: makeGroup({ id: 5 }) }), groupsWithChanges);
    expect(clearStreamerLive).toHaveBeenCalledWith(10, null);
    expect(groupsWithChanges.has(5)).toBe(true);
  });

  it('calls tryDeleteDiscordMessage when stored message exists', async () => {
    await handleOfflineStreamerOnStartup(makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), new Set());
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
  });

  it('skips clearStreamerLive when tryDeleteDiscordMessage throws', async () => {
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('delete failed'));
    await handleOfflineStreamerOnStartup(makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), new Set());
    expect(clearStreamerLive).not.toHaveBeenCalled();
  });

  it('skips clearStreamerLive when superseded while deleting the message', async () => {
    const groupsWithChanges = new Set<number>();
    await handleOfflineStreamerOnStartup(makeStreamer({ discord_message_id: 'msg1', discord_channel_id: 'ch1' }), groupsWithChanges, () => false);
    expect(tryDeleteDiscordMessage).toHaveBeenCalled();
    expect(clearStreamerLive).not.toHaveBeenCalled();
    expect(groupsWithChanges.size).toBe(0);
  });
});

// ─── performStartupLiveCheck ──────────────────────────────────────────────────

describe('performStartupLiveCheck', () => {
  it('returns immediately when no user IDs', async () => {
    await performStartupLiveCheck(new Map(), new Map(), []);
    expect(getStreams).not.toHaveBeenCalled();
  });

  it('returns and logs when getStreams throws', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down'));
    await expect(performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [])).resolves.not.toThrow();
    expect(setStreamerLive).not.toHaveBeenCalled();
  });

  it('handles a live streamer — calls postAnnouncement when no existing message', async () => {
    const stream = makeStream({ user_id: 'u1', type: 'live' });
    vi.mocked(getStreams).mockResolvedValue([stream]);
    const streamer = makeStreamer({ twitch_name: 'alice', discord_message_id: null });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    expect(postAnnouncement).toHaveBeenCalled();
  });

  it('handles an offline streamer with stored message — calls clearStreamerLive', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    const streamer = makeStreamer({ twitch_name: 'alice', discord_message_id: 'msg1', discord_channel_id: 'ch1' });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    expect(clearStreamerLive).toHaveBeenCalledWith(10, 'msg1');
  });

  it('sets the live flag for a live streamer straight away, and clears it for an offline one with no message (#1013)', async () => {
    vi.mocked(getStreams).mockResolvedValue([makeStream({ user_id: 'u1', type: 'live' })]);
    const live = makeStreamer({ twitch_name: 'Alice', discord_message_id: null });
    const offline = makeStreamer({ id: 11, twitch_name: 'bob', discord_message_id: null });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1'], ['bob', 'u2']]), [live, offline]);
    expect(setTwitchChannelLive).toHaveBeenCalledWith('alice', true);
    expect(setTwitchChannelLive).toHaveBeenCalledWith('bob', false);
  });

  it('clears the live flag for a stream that ended during a restart (stored message, now offline)', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    const streamer = makeStreamer({ twitch_name: 'alice', discord_message_id: 'msg1', discord_channel_id: 'ch1' });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    expect(setTwitchChannelLive).toHaveBeenCalledWith('alice', false);
  });

  it('skips streamers with no matching loginToUserId entry', async () => {
    vi.mocked(getStreams).mockResolvedValue([]);
    const streamer = makeStreamer({ twitch_name: 'unknown', discord_message_id: 'msg1' });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    expect(clearStreamerLive).not.toHaveBeenCalled();
  });

  it('calls updateMultitwitch for each group with changes', async () => {
    const stream = makeStream({ user_id: 'u1', type: 'live' });
    vi.mocked(getStreams).mockResolvedValue([stream]);
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const streamer = makeStreamer({ twitch_name: 'alice', discord_message_id: 'msg1', discord_channel_id: 'ch1', group: makeGroup({ id: 7 }) });
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    expect(updateMultitwitch).toHaveBeenCalledWith(7, expect.any(Map));
  });

  it('reconciles streamers concurrently, isolating one failure from the other', async () => {
    const streamA = makeStream({ user_id: 'u1', user_login: 'alice', type: 'live' });
    const streamB = makeStream({ user_id: 'u2', user_login: 'bob', type: 'live' });
    vi.mocked(getStreams).mockResolvedValue([streamA, streamB]);
    const streamerA = makeStreamer({ id: 10, twitch_name: 'alice', discord_message_id: null });
    const streamerB = makeStreamer({ id: 11, twitch_name: 'bob', discord_message_id: null });

    let rejectFirst!: (err: Error) => void;
    const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    let secondStarted = false;

    vi.mocked(postAnnouncement).mockImplementation(async (_liveStates: any, streamer: any) => {
      if (streamer.twitch_name === 'alice') {
        await firstGate;
      } else {
        secondStarted = true;
      }
    });

    const check = performStartupLiveCheck(new Map(), new Map([['alice', 'u1'], ['bob', 'u2']]), [streamerA, streamerB]);
    // Flush microtasks until the second streamer starts (or give up after a bounded number of
    // ticks) — proves it isn't waiting on the first streamer to settle.
    for (let i = 0; i < 20 && !secondStarted; i++) {
      await Promise.resolve();
    }
    expect(secondStarted).toBe(true);

    rejectFirst(new Error('announce failed'));
    await expect(check).resolves.not.toThrow();
  });

  it('runs each streamer\'s startup handling inside its login lock, so an immediate check queued meanwhile waits for it', async () => {
    const stream = makeStream({ user_id: 'u1', user_login: 'alice', type: 'live' });
    vi.mocked(getStreams).mockResolvedValue([stream]);
    const streamer = makeStreamer({ twitch_name: 'Alice', discord_message_id: null });
    const events: string[] = [];
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
    vi.mocked(postAnnouncement).mockImplementation(async () => {
      events.push('startup:start');
      await postGate;
      events.push('startup:end');
    });

    const check = performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [streamer]);
    for (let i = 0; i < 20 && !events.includes('startup:start'); i++) await Promise.resolve();
    expect(events).toEqual(['startup:start']);

    // Stands in for triggerImmediateLiveCheck (EventSub stream.online) arriving mid-startup.
    const immediate = withLoginLock('alice', async () => { events.push('immediate'); });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(events).toEqual(['startup:start']);

    releasePost();
    await Promise.all([check, immediate]);
    expect(events).toEqual(['startup:start', 'startup:end', 'immediate']);
  });

  it('refreshes MultiTwitch for each changed group concurrently, isolating one failure from the other', async () => {
    const streamA = makeStream({ user_id: 'u1', user_login: 'alice', type: 'live' });
    const streamB = makeStream({ user_id: 'u2', user_login: 'bob', type: 'live' });
    vi.mocked(getStreams).mockResolvedValue([streamA, streamB]);
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    const streamerA = makeStreamer({ id: 10, twitch_name: 'alice', discord_message_id: 'msg1', discord_channel_id: 'ch1', group: makeGroup({ id: 7 }) });
    const streamerB = makeStreamer({ id: 11, twitch_name: 'bob', discord_message_id: 'msg2', discord_channel_id: 'ch1', group: makeGroup({ id: 8 }) });

    let rejectFirst!: (err: Error) => void;
    const firstGate = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    let secondStarted = false;

    vi.mocked(updateMultitwitch).mockImplementation(async (groupId: number) => {
      if (groupId === 7) {
        await firstGate;
      } else {
        secondStarted = true;
      }
    });

    const check = performStartupLiveCheck(new Map(), new Map([['alice', 'u1'], ['bob', 'u2']]), [streamerA, streamerB]);
    for (let i = 0; i < 20 && !secondStarted; i++) {
      await Promise.resolve();
    }
    expect(secondStarted).toBe(true);

    rejectFirst(new Error('multitwitch failed'));
    await expect(check).resolves.not.toThrow();
  });
});

describe('performStartupLiveCheck answer ordering', () => {
  it('drops a read that asked before the startup read and answers after it', async () => {
    const older = nextSnapshot();
    vi.mocked(getStreams).mockResolvedValue([]);
    const userIds = new Map([['ordered', 'u1']]);

    await performStartupLiveCheck(new Map(), userIds, []);

    expect(applyAnswers(userIds, new Map(), older).size).toBe(0);
  });
});

describe('a stored announcement whose delete fails at startup', () => {
  it('is retried on a later poll, after the stream has gone live again', async () => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('no permission'));
    const streamer = makeStreamer({ discord_message_id: 'stale1', discord_channel_id: 'ch1' });
    await handleOfflineStreamerOnStartup(streamer, new Set());

    await retryUndeleted(new Map([['10', { messageId: 'new1' } as LiveState]]));

    // Once at startup and once on the retry; earlier tests' failed deletes may be retried alongside.
    expect(vi.mocked(tryDeleteDiscordMessage).mock.calls.filter(([, id]) => id === 'stale1')).toEqual([['ch1', 'stale1'], ['ch1', 'stale1']]);
  });
});

// A post that outlasts a restart's teardown wait records its message after startup loaded the streamer records.
describe('performStartupLiveCheck with an announcement recorded after the records were loaded', () => {
  it.each([
    ['nothing stored', null],
    ['an older message stored', 'old1'],
  ])('edits the recorded message rather than posting or restoring another (%s)', async (_case, storedId) => {
    vi.clearAllMocks();
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()]);
    const streamer = makeStreamer({ discord_message_id: storedId, discord_channel_id: storedId && 'ch1' });
    const login = streamer.twitch_name!.toLowerCase(); // set by makeStreamer
    const liveStates = new Map<string, LiveState>();
    let finishPost!: () => void;
    const latePost = withLoginLock(login, async () => {
      await new Promise<void>((resolve) => { finishPost = resolve; });
      liveStates.set(String(streamer.id), { messageId: 'late1', channelId: 'ch1' } as LiveState);
    });

    const check = performStartupLiveCheck(liveStates, new Map([[login, makeStream().user_id]]), [streamer]);
    await Promise.resolve();
    finishPost();
    await Promise.all([latePost, check]);

    expect(postAnnouncement).not.toHaveBeenCalled();
    expect(setStreamerLive).toHaveBeenCalledWith(streamer.id, 'late1', 'ch1', expect.anything());
    // The replaced message has no other reference left, so it is queued for deletion.
    await retryUndeleted(liveStates);
    const deleted = vi.mocked(tryDeleteDiscordMessage).mock.calls.filter(([, id]) => id === 'old1');
    expect(deleted).toEqual(storedId ? [['ch1', 'old1']] : []);
  });
});

describe('performStartupLiveCheck with a late post in a channel the group has left', () => {
  it.each([
    ['not yet in the loaded record', null],
    ['already in the loaded record', 'left1'],
  ])('posts to the current channel and deletes the late post (%s)', async (_case, storedId) => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()]);
    const streamer = makeStreamer({
      group: makeGroup({ discord_channel: 'newch' }), discord_message_id: storedId, discord_channel_id: storedId && 'oldch',
    });
    const login = streamer.twitch_name!.toLowerCase(); // set by makeStreamer
    const liveStates = new Map([[String(streamer.id), { messageId: 'left1', channelId: 'oldch' } as LiveState]]);

    await performStartupLiveCheck(liveStates, new Map([[login, makeStream().user_id]]), [streamer]);

    expect(vi.mocked(postAnnouncement).mock.calls[0]?.[1]).toMatchObject({ discord_message_id: null });
    expect(setStreamerLive).not.toHaveBeenCalled();
    await retryUndeleted(liveStates);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('oldch', 'left1');
  });
});

describe('performStartupLiveCheck with a stored message in a channel the group has left', () => {
  it.each([
    ['no late post', null],
    ['a late post there as well', 'left2'],
  ])('posts to the current channel and deletes the stored message (%s)', async (_case, lateId) => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()]);
    const streamer = makeStreamer({
      group: makeGroup({ discord_channel: 'newch' }), discord_message_id: 'former1', discord_channel_id: 'oldch',
    });
    const liveStates = new Map<string, LiveState>();
    if (lateId) liveStates.set(String(streamer.id), { messageId: lateId, channelId: 'oldch' } as LiveState);

    await performStartupLiveCheck(liveStates, new Map([['alice', 'u1']]), [streamer]);

    expect(vi.mocked(postAnnouncement).mock.calls[0]?.[1]).toMatchObject({ discord_message_id: null });
    expect(setStreamerLive).not.toHaveBeenCalled();
    await retryUndeleted(liveStates);
    const deleted = vi.mocked(tryDeleteDiscordMessage).mock.calls.map(([, id]) => id);
    expect(deleted).toEqual(expect.arrayContaining(lateId ? ['former1', lateId] : ['former1']));
  });
});

describe('performStartupLiveCheck with a late post in a former channel and a stored one in the current channel', () => {
  it('keeps and edits the stored message', async () => {
    vi.clearAllMocks();
    const channel = makeChannel();
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any);
    vi.mocked(getStreams).mockResolvedValue([makeStream()]);
    const streamer = makeStreamer({ discord_message_id: 'kept1', discord_channel_id: 'ch1' });
    const liveStates = new Map([[String(streamer.id), { messageId: 'left3', channelId: 'oldch' } as LiveState]]);

    await performStartupLiveCheck(liveStates, new Map([['alice', 'u1']]), [streamer]);

    expect(setStreamerLive).toHaveBeenCalledWith(streamer.id, 'kept1', 'ch1', 'Chess');
    expect(postAnnouncement).not.toHaveBeenCalled();
    await retryUndeleted(liveStates);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('oldch', 'left3');
  });
});

describe('startup losing its lock while adopting a queued message', () => {
  it('puts the delete back on the retry list', async () => {
    vi.clearAllMocks();
    let current = true;
    const fetch = vi.fn(async () => {
      current = false; // the lock times out while the channel is being resolved
      return makeChannel();
    });
    vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch } } as any);
    rememberUndeleted('ch1', 'queued1');
    const streamer = makeStreamer({ discord_message_id: 'queued1', discord_channel_id: 'ch1' });

    await handleLiveStreamerOnStartup(new Map(), streamer, makeStream(), new Set(), () => current);
    await retryUndeleted(new Map());

    expect(postAnnouncement).not.toHaveBeenCalled();
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'queued1');
  });
});

describe('performStartupLiveCheck when the newer check fails', () => {
  it('applies the older answer', async () => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue(null);
    let answerOld!: (streams: TwitchStream[]) => void;
    vi.mocked(getStreams)
      .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
      .mockRejectedValueOnce(new Error('Helix down'));
    // A restart while the boot start is still loading gets its own login map, and leaves the boot run's intact.
    const older = performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [makeStreamer()]);
    await performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [makeStreamer()]);
    answerOld([makeStream()]);
    await older;

    expect(postAnnouncement).toHaveBeenCalledTimes(1);
  });
});

describe('an older startup answer arriving while a newer check has not answered', () => {
  /**
   * Starts a check whose read stays open, then a second one whose read fails.
   * @param newer - Logins and streamer records the second check watches.
   * @returns Resolves once the older check, answered as live, has finished.
   */
  async function answerAfterFailedCheck(newer: { logins: Map<string, string>; streamers: DbStreamerFull[] }) {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue(null);
    let answerOld!: (streams: TwitchStream[]) => void;
    // Reset, not just cleared: a check that watches nothing leaves its queued answer unused.
    vi.mocked(getStreams).mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
      .mockRejectedValueOnce(new Error('Helix down'));

    const older = performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [makeStreamer()]);
    await performStartupLiveCheck(new Map(), newer.logins, newer.streamers);
    answerOld([makeStream()]);
    await older;
  }

  it('posts nothing when the login was removed', async () => {
    await answerAfterFailedCheck({ logins: new Map(), streamers: [] });

    expect(postAnnouncement).not.toHaveBeenCalled();
  });

  it('posts for the row that replaced a removed one, not the removed one', async () => {
    await answerAfterFailedCheck({ logins: new Map([['alice', 'u1']]), streamers: [makeStreamer({ id: 99 })] });

    expect(vi.mocked(postAnnouncement).mock.calls.map(([, streamer]) => streamer.id)).toEqual([99]);
  });

  it('acts on the newer records after a group moved channel', async () => {
    const moved = makeStreamer({ group: makeGroup({ discord_channel: 'newch' }) });

    await answerAfterFailedCheck({ logins: new Map([['alice', 'u1']]), streamers: [moved] });

    expect(vi.mocked(postAnnouncement).mock.calls[0]?.[1]).toMatchObject({ group: { discord_channel: 'newch' } });
  });

  it('posts nothing once a restart has forgotten what was watched', async () => {
    vi.clearAllMocks();
    let answer!: (streams: TwitchStream[]) => void;
    vi.mocked(getStreams).mockReset().mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const check = performStartupLiveCheck(new Map(), new Map([['alice', 'u1']]), [makeStreamer()]);

    forgetWatched(); // the restart then fails before starting its own check
    answer([makeStream()]);
    await check;

    expect(postAnnouncement).not.toHaveBeenCalled();
  });

  it('leaves alone a login a later read has already answered', async () => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue(null);
    let answer!: (streams: TwitchStream[]) => void;
    vi.mocked(getStreams).mockReset().mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const logins = new Map([['alice', 'u1']]);
    const check = performStartupLiveCheck(new Map(), logins, [makeStreamer()]);
    applyAnswers(logins, new Map(), nextSnapshot());
    answer([makeStream()]);
    await check;

    expect(postAnnouncement).not.toHaveBeenCalled();
  });
});

describe('two startup runs claiming the same queued message', () => {
  it('does not let the first put the delete back once the second has taken it over', async () => {
    vi.clearAllMocks();
    rememberUndeleted('ch1', 'shared1');
    // A delete is owed (remembered above, then held by the first claim), so both calls return a function.
    const first = takeOwedDelete('ch1', 'shared1')!;
    void claimMessage('shared1');
    const second = takeOwedDelete('ch1', 'shared1')!;

    // Before the first retry: with no client it returns at once, and the check below would pass whatever was queued.
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    first(false);
    await retryUndeleted(new Map());
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalledWith('ch1', 'shared1');

    second(false);
    await retryUndeleted(new Map());
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'shared1');
  });
});

describe('performStartupLiveCheck overtaken by a newer one', () => {
  it('does nothing when its answer arrives after a newer check has answered', async () => {
    vi.clearAllMocks();
    let answerOld!: (streams: TwitchStream[]) => void;
    vi.mocked(getStreams)
      .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
      .mockResolvedValueOnce([]);
    const streamer = makeStreamer();
    // makeStreamer sets twitch_name.
    const logins = new Map([[streamer.twitch_name!.toLowerCase(), makeStream().user_id]]);

    const older = performStartupLiveCheck(new Map(), logins, [streamer]);
    await performStartupLiveCheck(new Map(), logins, [streamer]);
    vi.mocked(setTwitchChannelLive).mockClear();
    answerOld([makeStream()]);
    await older;

    expect(setTwitchChannelLive).not.toHaveBeenCalled();
    expect(postAnnouncement).not.toHaveBeenCalled();
  });
});

describe('startup adopting a message a delete retry is working on', () => {
  /**
   * Starts a retry whose delete of `stale2` stays open.
   * @returns A function that lets the delete succeed, and the promise of the retry pass.
   */
  async function startSlowDelete() {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    let finish!: () => void;
    vi.mocked(tryDeleteDiscordMessage).mockImplementation((_channel, id) =>
      id === 'stale2' ? new Promise<void>((resolve) => { finish = resolve; }) : Promise.resolve());
    rememberUndeleted('ch1', 'stale2');
    const pass = retryUndeleted(new Map());
    await Promise.resolve();
    return { pass, finish: () => finish() };
  }
  const stored = () => makeStreamer({ discord_message_id: 'stale2', discord_channel_id: 'ch1' });

  it('posts afresh once the message is deleted, rather than tracking it', async () => {
    const { pass, finish } = await startSlowDelete();
    const liveStates = new Map<string, LiveState>();
    const start = handleLiveStreamerOnStartup(liveStates, stored(), makeStream(), new Set());
    vi.mocked(getDiscordClient).mockReturnValue(null);
    finish();
    await Promise.all([pass, start]);

    expect(liveStates.size).toBe(0);
    expect(postAnnouncement).toHaveBeenCalled();
  });

  it('keeps a delete that failed on the retry list when the wait outlived the login lock', async () => {
    vi.clearAllMocks();
    vi.mocked(getDiscordClient).mockReturnValue({} as any);
    let fail!: () => void;
    vi.mocked(tryDeleteDiscordMessage).mockImplementation((_channel, id) =>
      id === 'stale3' ? new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('down')); }) : Promise.resolve());
    rememberUndeleted('ch1', 'stale3');
    const pass = retryUndeleted(new Map());
    await Promise.resolve();
    const streamer = makeStreamer({ discord_message_id: 'stale3', discord_channel_id: 'ch1' });

    const start = handleLiveStreamerOnStartup(new Map(), streamer, makeStream(), new Set(), () => false);
    fail();
    await Promise.all([pass, start]);
    vi.mocked(tryDeleteDiscordMessage).mockClear().mockResolvedValue(undefined);
    await retryUndeleted(new Map());

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'stale3');
  });

  it('does nothing when the wait outlived the login lock', async () => {
    const { pass, finish } = await startSlowDelete();
    const liveStates = new Map<string, LiveState>();
    const start = handleLiveStreamerOnStartup(liveStates, stored(), makeStream(), new Set(), () => false);
    finish();
    await Promise.all([pass, start]);

    expect(liveStates.size).toBe(0);
    expect(postAnnouncement).not.toHaveBeenCalled();
  });
});

