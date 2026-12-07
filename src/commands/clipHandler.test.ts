import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockLog } = vi.hoisted(() => ({ mockLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));
vi.mock('../shared/config', () => ({ GLOBAL_COOLDOWN_MS: 3_000 }));
vi.mock('../twitch/twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../db', () => ({ getStreamerByTwitchUserId: vi.fn() }));
// Keep the real error classes (the handler classifies failures with instanceof) and stub the Helix calls.
vi.mock('../twitch/twitchClips', async () => ({
  ...(await vi.importActual<typeof import('../twitch/twitchClips')>('../twitch/twitchClips')),
  createClip: vi.fn(),
  waitForClip: vi.fn(),
}));

import { executeClipForTwitch, registerClipRuntime, type ClipRequest } from './clipHandler';
import { getValidToken } from '../twitch/twitchUserTokens';
import { getStreamerByTwitchUserId } from '../db';
import {
  createClip, waitForClip, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from '../twitch/twitchClips';
import { hasClipScopeMissing, clearClipScopeMissing, markClipScopeMissing } from '../twitch/clipScopeFlag';

const mockRuntime = { send: vi.fn() };
const STREAMER = { id: 7, twitch_user_id: 'bc1' } as any;
const URL = 'https://clips.twitch.tv/AbC';
const CHANNEL_MS = 30_000;
const VIEWER_MS = 120_000;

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
    caller: { id: viewer, name: `Name_${viewer}` }, ...rest,
  };
}

beforeEach(() => {
  mockNow += 2 * VIEWER_MS + CHANNEL_MS;
  vi.useFakeTimers();
  vi.setSystemTime(mockNow);
  vi.clearAllMocks();
  clearClipScopeMissing(7);
  clearClipScopeMissing(9);
  mockRuntime.send.mockResolvedValue(undefined);
  registerClipRuntime(mockRuntime);
  vi.mocked(getStreamerByTwitchUserId).mockResolvedValue(STREAMER);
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

  it('clears the missing-scope flag once a clip is created', async () => {
    markClipScopeMissing(7);
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
  });
});

describe('executeClipForTwitch — failures stay silent in chat', () => {
  it.each([
    ['channel offline', () => vi.mocked(createClip).mockRejectedValue(new ClipOfflineError()), 'info'],
    ['missing scope', () => vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(401)), 'warn'],
    ['rate limit', () => vi.mocked(createClip).mockRejectedValue(new ClipRateLimitError('createClip')), 'warn'],
    ['clip never appears', () => vi.mocked(waitForClip).mockResolvedValue(null), 'warn'],
    ['no streamer token', () => vi.mocked(getValidToken).mockResolvedValue(null), 'warn'],
    ['unknown streamer', () => vi.mocked(getStreamerByTwitchUserId).mockResolvedValue(null), 'warn'],
    ['create call fails', () => vi.mocked(createClip).mockRejectedValue(new Error('boom')), 'error'],
    ['poll fails', () => vi.mocked(waitForClip).mockRejectedValue(new Error('boom')), 'error'],
  ] as const)('%s: sends nothing to chat and logs at %s', async (_name, arrange, level) => {
    arrange();
    await executeClipForTwitch(req());
    expect(mockRuntime.send).not.toHaveBeenCalled();
    expect(mockLog[level]).toHaveBeenCalledTimes(1);
  });

  it('flags the streamer for a Twitch reconnect when the token is refused with a 401', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(401));
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(true);
  });

  it('ignores a 401 when the streamer reconnects while the request is in flight', async () => {
    vi.mocked(createClip).mockImplementationOnce(async () => {
      clearClipScopeMissing(7); // the OAuth callback saves a replacement token mid-request
      throw new ClipMissingScopeError(401);
    });
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
  });

  it('ignores a 401 when the reconnect lands between the token lookup and the clip call', async () => {
    vi.mocked(getValidToken).mockImplementationOnce(async () => {
      clearClipScopeMissing(7); // the old token is already read; the replacement is saved right after
      return 'old-token';
    });
    vi.mocked(createClip).mockRejectedValueOnce(new ClipMissingScopeError(401));
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
  });

  it('ignores a 401 for the token owner when the reconnect lands during the token lookup and dispatch passed another id', async () => {
    vi.mocked(getValidToken).mockImplementationOnce(async () => {
      clearClipScopeMissing(7); // owner 7 reconnects while its token is being read
      return 'old-token';
    });
    vi.mocked(createClip).mockRejectedValueOnce(new ClipMissingScopeError(401));
    await executeClipForTwitch(req({ streamerId: 9 }));
    expect(hasClipScopeMissing(7)).toBe(false);
  });

  it('ignores a 401 when the reconnect lands during the streamer lookup, which already read the old token', async () => {
    vi.mocked(getStreamerByTwitchUserId).mockImplementationOnce(async () => {
      clearClipScopeMissing(7); // the reconnect saves a new token just after this row was read
      return STREAMER;
    });
    vi.mocked(createClip).mockRejectedValueOnce(new ClipMissingScopeError(401));
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
  });

  it('does not flag the streamer on a 403, which reconnecting would not fix', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipMissingScopeError(403));
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
  });

  it('does not flag the streamer for other failures', async () => {
    vi.mocked(createClip).mockRejectedValue(new ClipOfflineError());
    await executeClipForTwitch(req());
    expect(hasClipScopeMissing(7)).toBe(false);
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
    expect(mockRuntime.send).toHaveBeenCalledTimes(1);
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

  it('flags and clears the scope status of the token owner, not of the streamer id dispatch passed in', async () => {
    vi.mocked(createClip).mockRejectedValueOnce(new ClipMissingScopeError(401));
    await executeClipForTwitch(req({ streamerId: 9 }));
    expect(hasClipScopeMissing(7)).toBe(true);
    expect(hasClipScopeMissing(9)).toBe(false);

    mockNow += 2 * VIEWER_MS + CHANNEL_MS;
    vi.setSystemTime(mockNow);
    await executeClipForTwitch(req({ streamerId: 9 }));
    expect(hasClipScopeMissing(7)).toBe(false);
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
