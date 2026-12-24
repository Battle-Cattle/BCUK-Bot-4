import { describe, it, expect, vi, beforeEach } from 'vitest';

const { log } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../shared/logger', () => ({ createLogger: () => log }));
vi.mock('../shared/config', () => ({
  TWITCH_CLIENT_ID: 'test-client-id',
  TWITCH_CLIENT_SECRET: 'test-client-secret',
}));
vi.mock('../db', () => ({
  saveStreamerToken: vi.fn(),
  clearStreamerTokenIfRefreshToken: vi.fn(),
  getStreamerById: vi.fn(),
}));
vi.mock('./twitchApi', () => ({
  twitchFetch: vi.fn(),
  authHeaders: vi.fn((token: string) => ({ Authorization: `Bearer ${token}` })),
}));

import { twitchFetch } from './twitchApi';
import { saveStreamerToken, clearStreamerTokenIfRefreshToken as clearStreamerToken, getStreamerById } from '../db';
import {
  TwitchAuthError,
  getValidToken,
  exchangeCode,
  refreshUserToken,
  getUserFromToken,
  withTokenLock,
} from './twitchUserTokens';
import type { DbStreamerEventSub } from '../db';

function mockFetch(status: number, body: unknown, textBody?: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(textBody ?? JSON.stringify(body)),
  } as unknown as Response;
}

function makeStreamer(overrides: Partial<DbStreamerEventSub> = {}): DbStreamerEventSub {
  return {
    id: 1,
    discord_id: '100000000000000001',
    twitch_name: 'teststreamer',
    twitch_user_id: 'u123',
    eventsub_access_token: 'valid-access-token',
    eventsub_refresh_token: 'valid-refresh-token',
    eventsub_token_expiry: String(Date.now() + 60 * 60 * 1000), // 1 hour from now
    eventsub_token_scopes: null,
    config: null,
    ...overrides,
  };
}

// ─── TwitchAuthError ──────────────────────────────────────────────────────────

describe('TwitchAuthError', () => {
  it('is an instance of Error', () => {
    const err = new TwitchAuthError('bad creds');
    expect(err).toBeInstanceOf(Error);
  });

  it('has name "TwitchAuthError"', () => {
    expect(new TwitchAuthError('x').name).toBe('TwitchAuthError');
  });

  it('preserves the message', () => {
    expect(new TwitchAuthError('bad creds').message).toBe('bad creds');
  });
});

// ─── getValidToken ────────────────────────────────────────────────────────────

describe('getValidToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStreamerById).mockReset();
    vi.mocked(saveStreamerToken).mockReset();
  });

  it('returns null when eventsub_access_token is null', async () => {
    const streamer = makeStreamer({ eventsub_access_token: null });
    expect(await getValidToken(streamer)).toBeNull();
  });

  it('returns the existing token when it is not near expiry', async () => {
    const streamer = makeStreamer();
    const token = await getValidToken(streamer);
    expect(token).toBe('valid-access-token');
    expect(twitchFetch).not.toHaveBeenCalled();
  });

  it('returns the existing token when expiry is null (no expiry set)', async () => {
    const streamer = makeStreamer({ eventsub_token_expiry: null });
    const token = await getValidToken(streamer);
    expect(token).toBe('valid-access-token');
  });

  it('refreshes the token when it is within the 5-minute buffer', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 2 * 60 * 1000), // 2 min — inside buffer
    });
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 }),
    );
    const token = await getValidToken(streamer);
    expect(token).toBe('new-token');
    expect(saveStreamerToken).toHaveBeenCalledWith(1, { twitchUserId: 'u123', accessToken: 'new-token', refreshToken: 'new-refresh', expiryMs: expect.any(Number), scopes: undefined });
  });

  it('saves the scopes the refresh response lists', async () => {
    const streamer = makeStreamer({ eventsub_token_expiry: String(Date.now() + 2 * 60 * 1000) });
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'n', refresh_token: 'r', expires_in: 3600, scope: ['clips:edit', 'channel:read:subscriptions'] }),
    );
    await getValidToken(streamer);
    expect(saveStreamerToken).toHaveBeenCalledWith(1, expect.objectContaining({ scopes: ['clips:edit', 'channel:read:subscriptions'] }));
  });

  it.each([['a string', 'clips:edit'], ['null', null]])('still saves the token, and leaves the stored scopes alone, when the refresh response lists scope as %s', async (_name, scope) => {
    const streamer = makeStreamer({ eventsub_token_expiry: String(Date.now() + 2 * 60 * 1000) });
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'n', refresh_token: 'r', expires_in: 3600, scope }),
    );
    await expect(getValidToken(streamer)).resolves.toBe('n');
    expect(saveStreamerToken).toHaveBeenCalledWith(1, expect.objectContaining({ accessToken: 'n', scopes: undefined }));
  });

  it('returns null and clears the token (conditioned on the failed refresh token) when refresh fails with TwitchAuthError', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 1 * 60 * 1000),
    });
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(401, {}));
    vi.mocked(clearStreamerToken).mockResolvedValue(true);
    const token = await getValidToken(streamer);
    expect(token).toBeNull();
    expect(clearStreamerToken).toHaveBeenCalledWith(1, 'valid-refresh-token');
    expect(log.error).toHaveBeenCalled();
  });

  it('refreshes once when two callers overlap, and the second uses the saved token', async () => {
    const expiring = String(Date.now() + 60 * 1000);
    const snapshot = makeStreamer({ eventsub_token_expiry: expiring });
    let stored = snapshot;
    vi.mocked(getStreamerById).mockImplementation(async () => stored);
    vi.mocked(saveStreamerToken).mockImplementation(async (_id, t) => {
      stored = makeStreamer({ eventsub_access_token: t.accessToken, eventsub_refresh_token: t.refreshToken, eventsub_token_expiry: String(t.expiryMs) });
      return true;
    });
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 }),
    );
    const results = await Promise.all([getValidToken(snapshot), getValidToken(snapshot)]);
    expect(results).toEqual(['new-token', 'new-token']);
    expect(twitchFetch).toHaveBeenCalledTimes(1);
    expect(clearStreamerToken).not.toHaveBeenCalled();
  });

  it('does not report a clear when the refresh is rejected but a newer refresh token is stored', async () => {
    const snapshot = makeStreamer({ eventsub_token_expiry: String(Date.now() + 60 * 1000) });
    vi.mocked(getStreamerById).mockResolvedValue(snapshot);
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(400, {}));
    vi.mocked(clearStreamerToken).mockResolvedValue(false); // the conditional clear matched nothing: a newer token is stored
    expect(await getValidToken(snapshot)).toBeNull();
    expect(clearStreamerToken).toHaveBeenCalledWith(1, 'valid-refresh-token');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('newer token is stored'), expect.anything());
  });

  it('falls back to the caller snapshot when the row cannot be re-read', async () => {
    const snapshot = makeStreamer({ eventsub_token_expiry: String(Date.now() + 60 * 1000) });
    vi.mocked(getStreamerById).mockResolvedValue(null);
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 }),
    );
    expect(await getValidToken(snapshot)).toBe('new-token');
  });

  it('returns null without refreshing, and does not reject, when the re-read fails', async () => {
    const snapshot = makeStreamer({ eventsub_token_expiry: String(Date.now() + 60 * 1000) });
    vi.mocked(getStreamerById).mockRejectedValue(new Error('db down'));
    await expect(getValidToken(snapshot)).resolves.toBeNull();
    expect(twitchFetch).not.toHaveBeenCalled();
    expect(saveStreamerToken).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });

  it('returns null without refreshing when the re-read row now holds a different Twitch account', async () => {
    const snapshot = makeStreamer({ eventsub_token_expiry: String(Date.now() + 60 * 1000) });
    vi.mocked(getStreamerById).mockResolvedValue(makeStreamer({ twitch_user_id: 'other-account', eventsub_access_token: 'their-token' }));
    await expect(getValidToken(snapshot)).resolves.toBeNull();
    expect(twitchFetch).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('account changed'));
  });

  it('returns null without refreshing when the re-read row has no access token', async () => {
    const snapshot = makeStreamer({ eventsub_token_expiry: String(Date.now() + 60 * 1000) });
    vi.mocked(getStreamerById).mockResolvedValue(makeStreamer({ eventsub_access_token: null }));
    expect(await getValidToken(snapshot)).toBeNull();
    expect(twitchFetch).not.toHaveBeenCalled();
  });

  it('returns null (no clearStreamerToken) on transient refresh error', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 1 * 60 * 1000),
    });
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(503, {}));
    const token = await getValidToken(streamer);
    expect(token).toBeNull();
    expect(clearStreamerToken).not.toHaveBeenCalled();
  });

  it('saves a null expiry when Twitch returns no expires_in, and logs an unnamed streamer as unknown', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 2 * 60 * 1000),
      twitch_name: null,
    });
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { access_token: 'new-token', refresh_token: 'new-refresh' }),
    );
    await expect(getValidToken(streamer)).resolves.toBe('new-token');
    expect(saveStreamerToken).toHaveBeenCalledWith(1, { twitchUserId: 'u123', accessToken: 'new-token', refreshToken: 'new-refresh', expiryMs: null, scopes: undefined });
    expect(log.info).toHaveBeenCalledWith('Token refreshed for unknown');
  });

  it('returns null when token needs refresh but no refresh_token is stored', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 1 * 60 * 1000),
      eventsub_refresh_token: null,
    });
    const token = await getValidToken(streamer);
    expect(token).toBeNull();
    expect(twitchFetch).not.toHaveBeenCalled();
  });

  it('returns null and never calls twitchFetch/saveStreamerToken when twitch_user_id is unexpectedly null', async () => {
    const streamer = makeStreamer({
      eventsub_token_expiry: String(Date.now() + 1 * 60 * 1000),
      twitch_user_id: null,
    });
    const token = await getValidToken(streamer);
    expect(token).toBeNull();
    expect(twitchFetch).not.toHaveBeenCalled();
    expect(saveStreamerToken).not.toHaveBeenCalled();
  });
});

// ─── exchangeCode ─────────────────────────────────────────────────────────────

describe('exchangeCode', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns tokens on a 200 response', async () => {
    const body = { access_token: 'at', refresh_token: 'rt', expires_in: 3600 };
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(200, body));
    const tokens = await exchangeCode('code123', 'https://example.com/callback');
    expect(tokens).toEqual(body);
  });

  it('throws TwitchAuthError on a 400 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(400, {}));
    await expect(exchangeCode('bad-code', 'https://example.com/callback')).rejects.toThrow(TwitchAuthError);
  });

  it('throws a generic Error on a 500 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(500, {}));
    const err = await exchangeCode('code123', 'https://example.com/callback').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TwitchAuthError);
  });
});

// ─── refreshUserToken ─────────────────────────────────────────────────────────

describe('refreshUserToken', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns tokens on a 200 response', async () => {
    const body = { access_token: 'at2', refresh_token: 'rt2', expires_in: 7200 };
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(200, body));
    const tokens = await refreshUserToken('rt');
    expect(tokens).toEqual(body);
  });

  it('throws TwitchAuthError on a 400 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(400, {}));
    await expect(refreshUserToken('expired-rt')).rejects.toThrow(TwitchAuthError);
  });

  it('throws TwitchAuthError on a 401 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(401, {}));
    await expect(refreshUserToken('revoked-rt')).rejects.toThrow(TwitchAuthError);
  });

  it('throws a generic Error on a 500 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(500, {}));
    const err = await refreshUserToken('rt').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TwitchAuthError);
  });
});

// ─── getUserFromToken ─────────────────────────────────────────────────────────

describe('getUserFromToken', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns id and login on a 200 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { user_id: 'u999', login: 'mystreamer' }),
    );
    const result = await getUserFromToken('tok');
    expect(result).toEqual({ id: 'u999', login: 'mystreamer', scopes: null });
  });

  it('returns the granted scopes when the response lists them', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(
      mockFetch(200, { user_id: 'u999', login: 'mystreamer', scopes: ['clips:edit', 'channel:read:subscriptions'] }),
    );
    expect(await getUserFromToken('tok')).toEqual({ id: 'u999', login: 'mystreamer', scopes: ['clips:edit', 'channel:read:subscriptions'] });
  });

  it('returns null for a 401 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(401, {}));
    expect(await getUserFromToken('invalid-tok')).toBeNull();
  });

  it('returns null for a 400 response', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(400, {}));
    expect(await getUserFromToken('malformed')).toBeNull();
  });

  it('throws a generic Error on other non-ok responses', async () => {
    vi.mocked(twitchFetch).mockResolvedValue(mockFetch(503, {}));
    await expect(getUserFromToken('tok')).rejects.toThrow('getUserFromToken failed: 503');
  });
});

describe('withTokenLock', () => {
  it('runs changes to one streamer\'s token one after another', async () => {
    const order: string[] = [];
    let release = (): void => {};
    const first = withTokenLock(901, () => new Promise<void>((resolve) => { release = () => { order.push('first'); resolve(); }; }));
    const second = withTokenLock(901, async () => { order.push('second'); });
    await Promise.resolve();
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first', 'second']);
  });
});
