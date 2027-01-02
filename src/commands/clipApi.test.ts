import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockLog } = vi.hoisted(() => ({ mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));
vi.mock('../shared/config', () => ({ GLOBAL_COOLDOWN_MS: 3_000 }));
vi.mock('../twitch/twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../db', () => ({ getStreamerByTwitchUserId: vi.fn(), getClipConfigForStreamer: vi.fn(), isKeyApprovedForGuild: vi.fn() }));
vi.mock('../discord/discordApi', () => ({ sendDiscordChannelMessage: vi.fn() }));
vi.mock('../twitch/twitchApi', () => ({ getStreams: vi.fn() }));
// Keep the real error classes (the handler classifies failures with instanceof) and stub the Helix calls.
vi.mock('../twitch/twitchClips', async () => ({
  ...(await vi.importActual<typeof import('../twitch/twitchClips')>('../twitch/twitchClips')),
  createClip: vi.fn(),
  waitForClip: vi.fn(),
}));

import { executeClipForApi } from './clipApi';
import { executeClipForTwitch, type ClipRequest } from './clipHandler';
import {
  registerClipRuntime, CLIP_NOT_READABLE_REPLY, CLIP_RATE_LIMITED_REPLY, CLIP_CREATE_FAILED_REPLY,
} from './clipRun';
import { getValidToken } from '../twitch/twitchUserTokens';
import { getStreamerByTwitchUserId, getClipConfigForStreamer, isKeyApprovedForGuild } from '../db';
import { sendDiscordChannelMessage } from '../discord/discordApi';
import { getStreams } from '../twitch/twitchApi';
import {
  createClip, waitForClip, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';

const loginUserIds = new Map<string, string>();
const mockRuntime = { send: vi.fn(), getLoginUserIds: () => loginUserIds };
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
  loginUserIds.clear();
  registerClipRuntime(mockRuntime);
  vi.mocked(isKeyApprovedForGuild).mockResolvedValue(true);
  vi.mocked(getStreamerByTwitchUserId).mockResolvedValue(STREAMER);
  vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG });
  vi.mocked(sendDiscordChannelMessage).mockResolvedValue(true);
  vi.mocked(getValidToken).mockResolvedValue('user-token');
  vi.mocked(createClip).mockResolvedValue('clip1');
  vi.mocked(waitForClip).mockResolvedValue(URL);
  vi.mocked(getStreams).mockResolvedValue([{ user_login: 'chan', user_name: 'Chan' } as any]);
});

afterEach(() => vi.useRealTimers());

describe('executeClipForApi', () => {
  const OWNER = { id: 7, twitch_name: 'Chan', twitch_user_id: 'bc1' };
  const ANNOUNCEMENT = 'Chan has requested a clip';
  const DISCORD = '800000000000000001';
  const KEY = 5;

  /** Lets the background wait for the clip finish. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({ ...DEFAULT_CONFIG, discord_channel_id: DISCORD });
  });

  it('announces, creates the clip, then posts the link to chat and Discord', async () => {
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    await settle();
    expect(getStreams).toHaveBeenCalledWith(['bc1']);
    expect(createClip).toHaveBeenCalledWith('bc1', 'user-token');
    expect(mockRuntime.send.mock.calls).toEqual([['chan', ANNOUNCEMENT], ['chan', `@Chan clip created: ${URL}`]]);
    expect(sendDiscordChannelMessage).toHaveBeenCalledExactlyOnceWith('g1', DISCORD, `New clip of chan, requested by Chan: ${URL}`);
  });

  it('answers once Twitch accepts the clip, without waiting for it to be readable or for the announcement', async () => {
    mockRuntime.send.mockReturnValueOnce(new Promise(() => {}));
    let finish!: (url: string) => void;
    vi.mocked(waitForClip).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    // Still running, so neither the app nor chat can start another, though the cooldowns have passed.
    vi.setSystemTime(mockNow + VIEWER_MS + 1);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('busy');
    await executeClipForTwitch(req());
    expect(createClip).toHaveBeenCalledTimes(1);
    finish(URL);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
  });

  it('works with !clip switched off and the role limited for the guild', async () => {
    vi.mocked(getClipConfigForStreamer).mockResolvedValue({
      guild_id: 'g1', enabled: false, min_role: 'moderator', discord_channel_id: DISCORD,
    });
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    await settle();
    expect(sendDiscordChannelMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the lookup says offline', () => vi.mocked(getStreams).mockResolvedValue([])],
    ['Create Clip says offline', () => {
      vi.mocked(getStreams).mockRejectedValue(new Error('boom'));
      vi.mocked(createClip).mockRejectedValue(new ClipOfflineError());
    }],
  ])('posts nothing anywhere when %s', async (_name, arrange) => {
    arrange();
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('offline');
    await settle();
    expect(mockRuntime.send).not.toHaveBeenCalled();
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('refuses, saying nothing, when the connected account is another channel', async () => {
    vi.mocked(getStreams).mockResolvedValue([{ user_login: 'oldchan', user_name: 'OldChan' } as any]);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('not_authorised');
    expect(createClip).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('clips without posting to Discord when the key is not approved for the streamer\'s server', async () => {
    vi.mocked(isKeyApprovedForGuild).mockResolvedValue(false);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    await settle();
    expect(isKeyApprovedForGuild).toHaveBeenCalledWith(KEY, 'g1');
    expect(mockRuntime.send).toHaveBeenLastCalledWith('chan', `@Chan clip created: ${URL}`);
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('clips without posting to Discord when the approval cannot be checked', async () => {
    vi.mocked(isKeyApprovedForGuild).mockRejectedValue(new Error('db'));
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    await settle();
    expect(mockRuntime.send).toHaveBeenLastCalledWith('chan', `@Chan clip created: ${URL}`);
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it('refuses a changed login the bot knows is another account, even without a live answer', async () => {
    loginUserIds.set('chan', 'someone-else');
    vi.mocked(getStreams).mockRejectedValue(new Error('boom'));
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('not_authorised');
    expect(createClip).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('goes ahead without a live answer when the bot knows the login as the connected account', async () => {
    loginUserIds.set('chan', 'bc1');
    vi.mocked(getStreams).mockRejectedValue(new Error('boom'));
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
  });

  it('goes on without a live answer, announcing once Twitch accepts the clip', async () => {
    vi.mocked(getStreams).mockReturnValue(new Promise(() => {}));
    const result = executeClipForApi(OWNER, KEY);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toBe('ok');
    expect(mockRuntime.send.mock.calls[0]).toEqual(['chan', ANNOUNCEMENT]);
  });

  it.each([
    ['rate_limited', new ClipRateLimitError('createClip'), CLIP_RATE_LIMITED_REPLY],
    ['not_authorised', new ClipMissingScopeError(401), CLIP_CREATE_FAILED_REPLY],
    ['failed', new Error('boom'), CLIP_CREATE_FAILED_REPLY],
  ] as const)('returns %s and sends the !clip reply', async (result, err, reply) => {
    vi.mocked(createClip).mockRejectedValue(err);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe(result);
    expect(mockRuntime.send.mock.calls).toEqual([['chan', ANNOUNCEMENT], ['chan', `@Chan ${reply}`]]);
  });

  it('sends the !clip reply when the clip never becomes readable', async () => {
    vi.mocked(waitForClip).mockResolvedValue(null);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
    await settle();
    expect(mockRuntime.send).toHaveBeenLastCalledWith('chan', `@Chan ${CLIP_NOT_READABLE_REPLY}`);
    expect(sendDiscordChannelMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no usable token', () => vi.mocked(getValidToken).mockResolvedValue(null), 'not_authorised', OWNER],
    ['the Twitch user ID is unknown', () => {}, 'not_authorised', { ...OWNER, twitch_user_id: null }],
    ['the channel name is invalid', () => {}, 'failed', { ...OWNER, twitch_name: 'not a channel' }],
    ['the settings cannot be read', () => vi.mocked(getClipConfigForStreamer).mockRejectedValue(new Error('db')), 'failed', OWNER],
  ] as const)('says nothing in chat when %s', async (_name, arrange, result, owner) => {
    arrange();
    await expect(executeClipForApi(owner, KEY)).resolves.toBe(result);
    expect(createClip).not.toHaveBeenCalled();
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('is stopped by the channel cooldown a chat !clip claimed', async () => {
    await executeClipForTwitch(req({ viewer: 'a' }));
    mockRuntime.send.mockClear();
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('busy');
    expect(mockRuntime.send).not.toHaveBeenCalled();
  });

  it('shares the owner\'s viewer cooldown with chat', async () => {
    await executeClipForTwitch(req({ viewer: 'bc1' }));
    vi.setSystemTime(mockNow + CHANNEL_MS + 1);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('busy');
    vi.setSystemTime(mockNow + VIEWER_MS + 1);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
  });

  it('claims the cooldown chat sees', async () => {
    await executeClipForApi(OWNER, KEY);
    await settle();
    await executeClipForTwitch(req({ viewer: 'a' }));
    expect(createClip).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the stream is offline', () => vi.mocked(getStreams).mockResolvedValueOnce([]), 'offline'],
    ['there is no usable token', () => vi.mocked(getValidToken).mockResolvedValueOnce(null), 'not_authorised'],
    ['the token lookup fails', () => vi.mocked(getValidToken).mockRejectedValueOnce(new Error('refresh')), 'failed'],
    ['the settings cannot be read', () => vi.mocked(getClipConfigForStreamer).mockRejectedValueOnce(new Error('db')), 'failed'],
    ['Create Clip fails', () => vi.mocked(createClip).mockRejectedValueOnce(new Error('boom')), 'failed'],
  ] as const)('releases the channel when %s', async (_name, arrange, result) => {
    arrange();
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe(result);
    vi.setSystemTime(mockNow + VIEWER_MS + 1);
    await expect(executeClipForApi(OWNER, KEY)).resolves.toBe('ok');
  });
});
