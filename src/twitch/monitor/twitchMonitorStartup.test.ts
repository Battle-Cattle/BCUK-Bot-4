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
  setStreamerLive: vi.fn().mockResolvedValue(undefined),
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
} from './twitchMonitorStartup';
import { getDiscordClient } from '../../discord/discordClientStore';
import { isDiscordNotFoundError, tryDeleteDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive, clearStreamerLive } from '../../db';
import { getStreams } from '../twitchApi';
import { updateMultitwitch } from './twitchMonitorMultitwitch';
import { postAnnouncement } from './twitchMonitorAnnouncements';
import { withLoginLock } from './twitchMonitorLoginLock';
import { nextSnapshot, applyAnswers } from './twitchMonitorSnapshots';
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

// An immediate check can ask after the startup read did and answer first: the startup answer is then out of date.
describe('performStartupLiveCheck overtaken by a later read', () => {
  beforeEach(() => vi.clearAllMocks());

  /**
   * Runs a startup check whose Helix read is answered only after a later read for `login` has been applied.
   * @param login - Login unique to the test.
   * @param startupAnswer - What the startup read says.
   * @param later - The stream the later read found, or undefined for offline.
   * @param liveStates - Live state already tracked when the startup answer arrives.
   * @returns Resolves once the startup check has finished.
   */
  async function runOvertaken(
    login: string, startupAnswer: TwitchStream[], later: TwitchStream | undefined, liveStates = new Map<string, LiveState>(),
  ): Promise<void> {
    let answer!: (streams: TwitchStream[]) => void;
    vi.mocked(getStreams).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const streamer = makeStreamer({ twitch_name: login, discord_message_id: 'msg1', discord_channel_id: 'ch1' });
    const userIds = new Map([[login, 'u1']]);
    const check = performStartupLiveCheck(liveStates, userIds, [streamer]);
    applyAnswers(userIds, new Map(later ? [['u1', later]] : []), nextSnapshot());
    answer(startupAnswer);
    await check;
  }

  it('leaves the announcement to the later check that is already tracking the stream', async () => {
    await runOvertaken('overtaken-tracked', [], makeStream(), new Map([['10', {} as LiveState]]));

    expect(clearStreamerLive).not.toHaveBeenCalled();
    expect(postAnnouncement).not.toHaveBeenCalled();
    expect(setTwitchChannelLive).toHaveBeenCalledWith('overtaken-tracked', true);
  });

  it('deletes the stored announcement once the later check has posted a new one', async () => {
    await runOvertaken('overtaken-replaced', [makeStream()], makeStream(), new Map([['10', { messageId: 'msg2' } as LiveState]]));

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch1', 'msg1');
    expect(clearStreamerLive).not.toHaveBeenCalled();
  });

  it('cleans up the stored announcement when the later read found the channel offline', async () => {
    await runOvertaken('overtaken-offline', [makeStream()], undefined);

    expect(clearStreamerLive).toHaveBeenCalledWith(10, 'msg1');
    expect(setTwitchChannelLive).toHaveBeenCalledWith('overtaken-offline', false);
  });

  it('announces from the later read when nothing is tracking the stream yet', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null as any);
    const liveStates = new Map<string, LiveState>();
    await runOvertaken('overtaken-untracked', [], makeStream(), liveStates);

    expect(liveStates.has('10')).toBe(true);
    expect(clearStreamerLive).not.toHaveBeenCalled();
  });
});
