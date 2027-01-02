import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockLog } = vi.hoisted(() => ({ mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));
vi.mock('../shared/config', () => ({ GLOBAL_COOLDOWN_MS: 3_000 }));
vi.mock('../twitch/twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../db', () => ({ getStreamerByTwitchUserId: vi.fn(), getClipConfigForStreamer: vi.fn() }));
vi.mock('../discord/discordApi', () => ({ sendDiscordChannelMessage: vi.fn() }));
// Keep the real error classes (the handler classifies failures with instanceof) and stub the Helix calls.
vi.mock('../twitch/twitchClips', async () => ({
  ...(await vi.importActual<typeof import('../twitch/twitchClips')>('../twitch/twitchClips')),
  createClip: vi.fn(),
  waitForClip: vi.fn(),
}));

import { executeClipForTwitch, type ClipRequest } from './clipHandler';
import {
  registerClipRuntime, CLIP_NOT_READABLE_REPLY, CLIP_RATE_LIMITED_REPLY, CLIP_CREATE_FAILED_REPLY,
} from './clipRun';
import { getValidToken } from '../twitch/twitchUserTokens';
import { getStreamerByTwitchUserId, getClipConfigForStreamer } from '../db';
import { sendDiscordChannelMessage } from '../discord/discordApi';
import {
  createClip, waitForClip, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';

const mockRuntime = { send: vi.fn(), getLoginUserIds: () => new Map<string, string>() };
const STREAMER = { id: 7, twitch_user_id: 'bc1' } as any;
const URL = 'https://clips.twitch.tv/AbC';
const CHANNEL_MS = 30_000;
const VIEWER_MS = 120_000;
const NO_BADGES = { isBroadcaster: false, isMod: false, isVip: false, isSubscriber: false };
const DEFAULT_CONFIG = { guild_id: 'g1', enabled: true, min_role: 'everyone', discord_channel_id: null } as const;

// Advanced per test (further than any in-test jump) so a cooldown left over from a previous test has expired.
let mockNow = Date.UTC(2026, 11, 7, 7, 0, 0);

/**
 * Builds a `!clip` request, defaulting to viewer `v1` in channel `chan`.
 * @param overrides Fields to replace on the default request.
 * @returns The request.
 */
function req(overrides: Partial<ClipRequest> & { viewer?: string } = {}): ClipRequest {
  const { viewer = 'v1', ...rest } = overrides;
  return {
    channel: 'chan', rawMessage: '!clip', broadcasterId: 'bc1', streamerId: 7,
    caller: { id: viewer, name: `Name_${viewer}` }, roles: NO_BADGES, ...rest,
  };
}

beforeEach(() => {
  mockNow += 2 * VIEWER_MS + CHANNEL_MS;
  vi.useFakeTimers();
  vi.setSystemTime(mockNow);
  vi.clearAllMocks();
  mockRuntime.send.mockResolvedValue(undefined);
  registerClipRuntime(mockRuntime);
  vi.mocked(getStreamerByTwitchUserId).mockResolvedValue(STREAMER);
  vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG });
  vi.mocked(sendDiscordChannelMessage).mockResolvedValue(true);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(createClip).mockResolvedValue('clip1');
  vi.mocked(waitForClip).mockResolvedValue(URL);
});

afterEach(() => vi.useRealTimers());

describe('executeClipForTwitch — success', () => {
  it('creates a clip with the streamer token and replies with the link, naming the viewer', async () => {
    await executeClipForTwitch(req());
    expect(getStreamerByTwitchUserId).toHaveBeenCalledWith('bc1');
    expect(createClip).toHaveBeenCalledWith('bc1', 'user-token');
    expect(waitForClip).toHaveBeenCalledWith('clip1', 'user-token');
    expect(mockRuntime.send).toHaveBeenCalledExactlyOnceWith('chan', `@Name_v1 clip created: ${URL}`);
  });

  it('uses a precomputed command instead of re-parsing the message', async () => {
    await executeClipForTwitch(req({ rawMessage: 'no command here', command: '!clip' }));
    expect(mockRuntime.send).toHaveBeenCalledTimes(1);
  });
});

describe('executeClipForTwitch — failures the viewer cannot see get one reply', () => {
  it.each([
    ['clip never appears', () => vi.mocked(waitForClip).mockResolvedValue(null), CLIP_NOT_READABLE_REPLY, 'warn'],
    ['poll fails', () => vi.mocked(waitForClip).mockRejectedValue(new Error('boom')), CLIP_NOT_READABLE_REPLY, 'error'],
    ['rate limit', () => vi.mocked(createClip).mockRejectedValue(new ClipRateLimitError('createClip')), CLIP_RATE_LIMITED_REPLY, 'warn'],
    ['missing scope', () => vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(401)), CLIP_CREATE_FAILED_REPLY, 'warn'],
    ['create call fails', () => vi.mocked(createClip).mockRejectedValue(new Error('boom')), CLIP_CREATE_FAILED_REPLY, 'error'],
  ] as const)('%s: replies once, naming the viewer, logs at %s and posts nothing to Discord', async (_name, arrange, reply, level) => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, discord_channel_id: '800000000000000001' });
    arrange();
    await executeClipForTwitch(req());
    expect(mockRuntime.send).toHaveBeenCalledExactlyOnceWith('chan', `@Name_v1 ${reply}`);
    expect(mockLog[level]).toHaveBeenCalledTimes(1);
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('gives each kind of failure its own wording', () => {
    expect(new Set([CLIP_NOT_READABLE_REPLY, CLIP_RATE_LIMITED_REPLY, CLIP_CREATE_FAILED_REPLY]).size).toBe(3);
  });

  it('a viewer repeating !clip after a failure gets no second reply and costs Twitch nothing', async () => {
    vi.mocked(waitForClip).mockResolvedValue(null);
    await executeClipForTwitch(req());
    await executeClipForTwitch(req());
    await executeClipForTwitch(req({ viewer: 'v2' })); // the channel cooldown still holds for others too
    expect(mockRuntime.send).toHaveBeenCalledTimes(1);
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('logs a reply that could not be sent, does not throw, and frees the channel for the next clip', async () => {
    vi.mocked(waitForClip).mockResolvedValueOnce(null);
    mockRuntime.send.mockRejectedValueOnce(new Error('chat down'));
    await expect(executeClipForTwitch(req())).resolves.toBeUndefined();
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('could not send the failure reply'), expect.any(Error));
    vi.advanceTimersByTime(CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'v2' }));
    expect(mockRuntime.send).toHaveBeenLastCalledWith('chan', `@Name_v2 clip created: ${URL}`);
  });

  it('ends the run without waiting for a failure reply, and gives up on one that never sends', async () => {
    vi.mocked(waitForClip).mockResolvedValueOnce(null);
    mockRuntime.send.mockReturnValueOnce(new Promise(() => undefined));
    // The run resolves at once, with no timers advanced, though the reply is still pending.
    await expect(executeClipForTwitch(req())).resolves.toBeUndefined();
    expect(mockLog.warn).not.toHaveBeenCalledWith(expect.stringContaining('giving up on it'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('giving up on it'));
    vi.advanceTimersByTime(CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'v2' }));
    expect(mockRuntime.send).toHaveBeenLastCalledWith('chan', `@Name_v2 clip created: ${URL}`);
  });

  it('does not tell the viewer the clip failed when only the success reply could not be sent', async () => {
    mockRuntime.send.mockRejectedValueOnce(new Error('chat down'));
    await executeClipForTwitch(req());
    expect(mockRuntime.send).toHaveBeenCalledTimes(1);
    expect(mockLog.error).toHaveBeenCalledTimes(1);
  });
});

describe('executeClipForTwitch — failures that stay silent in chat', () => {
  it.each([
    ['channel offline', () => vi.mocked(createClip).mockRejectedValue(new ClipOfflineError()), 'info'],
    ['no streamer token', () => vi.mocked(getValidToken).mockResolvedValue(null), 'warn'],
    ['unknown streamer', () => vi.mocked(getStreamerByTwitchUserId).mockResolvedValue(null), 'warn'],
  ] as const)('%s: sends nothing to chat and logs at %s', async (_name, arrange, level) => {
    arrange();
    await executeClipForTwitch(req());
    expect(mockRuntime.send).not.toHaveBeenCalled();
    expect(mockLog[level]).toHaveBeenCalledTimes(1);
  });

  it('says in the log that the streamer needs to reconnect when Twitch answers 401', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(401));
    await executeClipForTwitch(req());
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('needs to reconnect Twitch'));
  });

  it('says in the log that the channel may restrict clipping when Twitch answers 403, which reconnecting would not fix', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(403));
    await executeClipForTwitch(req());
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('may restrict who can clip'));
  });
});

describe('executeClipForTwitch — cooldowns', () => {
  it('counts a failed attempt against the channel cooldown', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipOfflineError());
    await executeClipForTwitch(req({ viewer: 'a' }));
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('counts a failed attempt against the viewer cooldown', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipOfflineError());
    await executeClipForTwitch(req());
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(1);
    vi.setSystemTime(mockNow + VIEWER_MS + 1);
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(2);
  });

  it('lets another viewer clip once the channel cooldown ends', async () => {
    await executeClipForTwitch(req({ viewer: 'a' }));
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(mockRuntime.send).toHaveBeenCalledTimes(2);
  });

  it('does not charge a viewer the 2 minutes when the channel cooldown stopped them', async () => {
    await executeClipForTwitch(req({ viewer: 'a' }));
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(1);
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(2);
  });

  it('does not use up the channel cooldown when the viewer cooldown stopped the request', async () => {
    await executeClipForTwitch(req({ viewer: 'a' }));
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'a' }));
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(2);
  });

  it('keeps cooldowns separate per channel', async () => {
    await executeClipForTwitch(req({ channel: 'one', viewer: 'a' }));
    await executeClipForTwitch(req({ channel: 'two', viewer: 'b', broadcasterId: 'bc2', streamerId: 8 }));
    expect(createClip).toHaveBeenCalledTimes(2);
  });
});

describe('executeClipForTwitch — in-flight guard', () => {
  it('ignores a second request while one is running, without charging it, then recovers', async () => {
    let finish!: (url: string | null) => void;
    vi.mocked(waitForClip).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const first = executeClipForTwitch(req({ viewer: 'a' }));
    await vi.advanceTimersByTimeAsync(CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(1);

    finish(URL);
    await first;
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(createClip).toHaveBeenCalledTimes(2);
  });

  it('clears the guard after a failure so the channel can clip again', async () => {
    vi.mocked(createClip).mockRejectedValueOnce(new Error('boom'));
    await executeClipForTwitch(req({ viewer: 'a' }));
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(mockRuntime.send.mock.calls).toEqual([
      ['chan', `@Name_a ${CLIP_CREATE_FAILED_REPLY}`],
      ['chan', `@Name_b clip created: ${URL}`],
    ]);
  });
});

describe('executeClipForTwitch — no-ops', () => {
  it('ignores other commands', async () => {
    await executeClipForTwitch(req({ rawMessage: '!clips' }));
    await executeClipForTwitch(req({ rawMessage: 'hello' }));
    expect(createClip).not.toHaveBeenCalled();
  });

  it('logs which prerequisite was missing, and stays silent in chat', async () => {
    await executeClipForTwitch(req({ broadcasterId: null }));
    expect(mockLog.warn).toHaveBeenLastCalledWith(expect.stringContaining('unknown broadcaster ID'));
    await executeClipForTwitch(req({ streamerId: null }));
    expect(mockLog.warn).toHaveBeenLastCalledWith(expect.stringContaining('no linked streamer record'));
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('does nothing without a broadcaster id, and does not use a cooldown', async () => {
    await executeClipForTwitch(req({ broadcasterId: null }));
    expect(createClip).not.toHaveBeenCalled();
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('does nothing without a streamer id, and does not use a cooldown', async () => {
    await executeClipForTwitch(req({ streamerId: null }));
    expect(createClip).not.toHaveBeenCalled();
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no runtime is registered', async () => {
    vi.resetModules();
    const fresh = await import('./clipHandler.js');
    const { createClip: freshCreate } = await import('../twitch/twitchClips.js');
    await fresh.executeClipForTwitch(req());
    expect(freshCreate).not.toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenLastCalledWith(expect.stringContaining('no chat runtime registered'));
  });
});

describe('executeClipForTwitch — guild settings', () => {
  it('reads the settings of the channel\'s streamer', async () => {
    await executeClipForTwitch(req());
    expect(getClipConfigForStreamer).toHaveBeenCalledWith(7);
  });

  it('does nothing when the guild has switched !clip off, and uses no cooldown', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, enabled: false });
    await executeClipForTwitch(req());
    expect(createClip).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG });
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the streamer is not found', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(null);
    await executeClipForTwitch(req());
    expect(createClip).not.toHaveBeenCalled();
  });

  it('fails closed, logging the error, when the settings cannot be read', async () => {
    vi.mocked(getClipConfigForStreamer).mockRejectedValue(new Error('db down'));
    await executeClipForTwitch(req());
    expect(createClip).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
    expect(mockLog.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['everyone', 'no badge', { ...NO_BADGES }, true],
    ['subscriber', 'no badge', { ...NO_BADGES }, false],
    ['subscriber', 'a subscriber badge', { ...NO_BADGES, isSubscriber: true }, true],
    ['subscriber', 'a VIP badge only (VIPs rank above subscribers)', { ...NO_BADGES, isVip: true }, true],
    ['subscriber', 'a mod badge', { ...NO_BADGES, isMod: true }, true],
    ['moderator', 'a subscriber badge', { ...NO_BADGES, isSubscriber: true }, false],
    ['moderator', 'a VIP badge only', { ...NO_BADGES, isVip: true }, false],
    ['moderator', 'a mod badge', { ...NO_BADGES, isMod: true }, true],
    ['moderator', 'the broadcaster badge', { ...NO_BADGES, isBroadcaster: true }, true],
  ] as const)('with min role %s, a viewer with %s may clip: %s', async (minRole, _label, roles, allowed) => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, min_role: minRole });
    await executeClipForTwitch(req({ roles }));
    expect(createClip).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('turns a viewer below the minimum role away silently, without using the channel cooldown', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, min_role: 'moderator' });
    await executeClipForTwitch(req({ viewer: 'a' }));
    expect(mockRuntime.send).not.toHaveBeenCalled();
    await executeClipForTwitch(req({ viewer: 'mod', roles: { ...NO_BADGES, isMod: true } }));
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it('keeps a turned-away viewer from reading the settings again within their own cooldown', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, min_role: 'moderator' });
    await executeClipForTwitch(req());
    await executeClipForTwitch(req());
    expect(getClipConfigForStreamer).toHaveBeenCalledTimes(1);
  });

  it('does not read the settings for a request the cooldowns already stop', async () => {
    await executeClipForTwitch(req({ viewer: 'a' }));
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(getClipConfigForStreamer).toHaveBeenCalledTimes(1);
  });

  it('runs only one clip when two requests overlap while the settings are being read', async () => {
    const releases: Array<() => void> = [];
    vi.mocked(getClipConfigForStreamer).mockImplementation(
      () => new Promise((resolve) => { releases.push(() => resolve({ ...DEFAULT_CONFIG })); }),
    );
    const first = executeClipForTwitch(req({ viewer: 'a' }));
    const second = executeClipForTwitch(req({ viewer: 'b' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(2);
    for (const release of releases) release();
    await Promise.all([first, second]);
    expect(createClip).toHaveBeenCalledTimes(1);
  });
});

describe('executeClipForTwitch — Discord post', () => {
  const WITH_CHANNEL = { ...DEFAULT_CONFIG, discord_channel_id: '555' };

  it('posts nothing to Discord when the guild chose no channel', async () => {
    await executeClipForTwitch(req());
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('posts the link, the channel and the requesting viewer to the chosen channel of the guild', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    await executeClipForTwitch(req());
    expect(sendDiscordChannelMessage).toHaveBeenCalledExactlyOnceWith(
      'g1', '555', `New clip of chan, requested by Name\\_v1: ${URL}`,
    );
  });

  it('escapes markdown in the names but not in the link', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    vi.mocked(waitForClip).mockResolvedValue('https://clips.twitch.tv/Some_Slug_X');
    await executeClipForTwitch(req({ caller: { id: 'v1', name: '**bold**' } }));
    expect(sendDiscordChannelMessage).toHaveBeenCalledWith(
      'g1', '555', 'New clip of chan, requested by \\*\\*bold\\*\\*: https://clips.twitch.tv/Some_Slug_X',
    );
  });

  it('posts nothing when no clip was made', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    vi.mocked(createClip).mockRejectedValue(new ClipOfflineError());
    await executeClipForTwitch(req());
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('still replies in chat when the Discord post fails or throws', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    vi.mocked(sendDiscordChannelMessage).mockResolvedValue(false);
    await executeClipForTwitch(req({ viewer: 'a' }));
    vi.setSystemTime(mockNow + VIEWER_MS + 1);
    vi.mocked(sendDiscordChannelMessage).mockRejectedValue(new Error('boom'));
    await executeClipForTwitch(req({ viewer: 'b' }));
    expect(mockRuntime.send).toHaveBeenCalledTimes(2);
    expect(mockLog.error).toHaveBeenCalledWith('Clip Discord post error:', expect.any(Error));
  });

  it('does not wait for a Discord post that never finishes', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    vi.mocked(sendDiscordChannelMessage).mockReturnValue(new Promise(() => undefined));
    await executeClipForTwitch(req());
    expect(mockRuntime.send).toHaveBeenCalledTimes(1);
  });

  it('still posts the clip when the chat reply fails to send', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue(WITH_CHANNEL);
    mockRuntime.send.mockRejectedValue(new Error('chat down'));
    await executeClipForTwitch(req());
    expect(sendDiscordChannelMessage).toHaveBeenCalledTimes(1);
  });
});
