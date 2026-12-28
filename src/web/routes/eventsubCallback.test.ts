import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

/** Mocks the shared logger so route handlers don't write real log output during tests. */
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getStreamerById: vi.fn(),
  saveStreamerToken: vi.fn(),
  initEventConfig: vi.fn(),
  initAlertConfigs: vi.fn(),
  deleteRewardOfflinePauseRows: vi.fn(),
  adoptViewerWelcomeAccount: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../../twitch/twitchUserTokens', () => ({
  exchangeCode: vi.fn(),
  getUserFromToken: vi.fn(),
  withTokenLock: vi.fn((_id: number, change: (recorded: boolean) => Promise<unknown>) => change(true)),
}));

const REDIRECT_URI = 'https://example.com/auth/twitch/eventsub/callback';
// A getter keeps the redirect URI adjustable per test (e.g. unset to cover the misconfiguration path).
const mockConfig = vi.hoisted(() => ({ redirectUri: undefined as string | undefined }));
vi.mock('../../shared/config', () => ({
  get TWITCH_EVENTSUB_REDIRECT_URI() { return mockConfig.redirectUri; },
}));

vi.mock('../../twitch/eventsub/twitchEventSub', () => ({
  reloadEventSubSubscriptions: vi.fn(),
}));

vi.mock('../../twitch/eventsub/twitchEventSubCreate', () => ({
  clearAuthFailedSubs: vi.fn(),
}));

import express from 'express';
vi.mock('../../twitch/welcome/welcomeReward', () => ({ resyncWelcomeReward: vi.fn(async () => {}) }));
vi.mock('../../twitch/rewardOfflinePauseRelease', () => ({
  withRewardsReleased: vi.fn((_ids: number[], change: (recorded: boolean) => Promise<unknown>) => change(true)),
}));

import supertest from 'supertest';
import router, { isExpectedTwitchAccount, validateOAuthCallback } from './eventsubCallback';
import { getStreamerById, saveStreamerToken, initEventConfig, initAlertConfigs, deleteRewardOfflinePauseRows, adoptViewerWelcomeAccount } from '../../db';
import { resyncWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { withRewardsReleased } from '../../twitch/rewardOfflinePauseRelease';
import { exchangeCode, getUserFromToken } from '../../twitch/twitchUserTokens';
import { reloadEventSubSubscriptions } from '../../twitch/eventsub/twitchEventSub';
import { clearAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { AccessLevel } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser, type SessionUserFixture } from '../../test-utils/fixtures';

type SessionUser = SessionUserFixture;

const MOCK_STREAMER = {
  id: 1,
  discord_id: '100000000000000001',
  twitch_name: 'teststreamer',
  twitch_user_id: 'twitch123',
};

const SESSION_USER: SessionUser = makeSessionUser({ discordId: MOCK_STREAMER.discord_id, accessLevel: AccessLevel.MOD });

/** Builds a supertest-ready app: the EventSub-callback router with a valid OAuth-state session for `MOCK_STREAMER`, customizable via `sessionOverrides`. */
function buildApp(sessionOverrides: Record<string, any> = {}) {
  return buildTestApp({
    router,
    session: {
      eventsubOAuthState: { value: 'valid-state-abc', expiresAt: Date.now() + 60_000 },
      eventsubStreamerId: MOCK_STREAMER.id,
      user: SESSION_USER,
      ...sessionOverrides,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.redirectUri = REDIRECT_URI;
  vi.mocked(getStreamerById).mockResolvedValue(MOCK_STREAMER as any);
  vi.mocked(deleteRewardOfflinePauseRows).mockResolvedValue(undefined);
  vi.mocked(exchangeCode).mockResolvedValue({
    access_token: 'access',
    refresh_token: 'refresh',
    expires_in: 3600,
  } as any);
  vi.mocked(getUserFromToken).mockResolvedValue({ login: 'teststreamer', id: 'twitch123' } as any);
  vi.mocked(saveStreamerToken).mockResolvedValue(true);
  vi.mocked(initEventConfig).mockResolvedValue(undefined);
  vi.mocked(initAlertConfigs).mockResolvedValue(undefined);
});

describe('GET /twitch/eventsub/callback — state validation', () => {
  it('rejects with state_mismatch when state param does not match session', async () => {
    const res = await supertest(buildApp())
      .get('/twitch/eventsub/callback?code=abc&state=wrong-state');
    expect(res.headers.location).toContain('error=eventsub_oauth_state_mismatch');
  });

  it('rejects with state_mismatch when session has no state', async () => {
    const res = await supertest(buildApp({ eventsubOAuthState: undefined }))
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toContain('error=eventsub_oauth_state_mismatch');
  });

  it('redirects with denied error when OAuth returns error param and clears session state', async () => {
    let capturedSession: any;
    const app = express();
    app.use((req: any, _res: any, next: any) => {
      req.session = {
        eventsubOAuthState: { value: 'valid-state-abc', expiresAt: Date.now() + 60_000 },
        eventsubStreamerId: MOCK_STREAMER.id,
        user: SESSION_USER,
      };
      capturedSession = req.session;
      next();
    });
    app.use(router);
    const res = await supertest(app).get('/twitch/eventsub/callback?error=access_denied');
    expect(res.headers.location).toContain('error=eventsub_oauth_denied');
    expect(capturedSession.eventsubOAuthState).toBeUndefined();
    expect(capturedSession.eventsubStreamerId).toBeUndefined();
  });

  it('rejects with state_mismatch when OAuth state has expired', async () => {
    const res = await supertest(buildApp({ eventsubOAuthState: { value: 'valid-state-abc', expiresAt: Date.now() - 1 } }))
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toContain('error=eventsub_oauth_state_mismatch');
  });

  it('redirects with config_failed and never exchanges the code when the redirect URI is not configured', async () => {
    mockConfig.redirectUri = undefined;
    const res = await supertest(buildApp())
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toBe('/user/settings?error=eventsub_config_failed');
    expect(exchangeCode).not.toHaveBeenCalled();
  });
});

describe('GET /twitch/eventsub/callback — user binding', () => {
  it('rejects when authenticated user does not own the streamer record', async () => {
    const differentUser: SessionUser = { ...SESSION_USER, discordId: '999999999999999999' };
    const res = await supertest(buildApp({ user: differentUser }))
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toContain('error=eventsub_oauth_state_mismatch');
    expect(vi.mocked(saveStreamerToken)).not.toHaveBeenCalled();
    expect(vi.mocked(exchangeCode)).not.toHaveBeenCalled();
    expect(vi.mocked(getUserFromToken)).not.toHaveBeenCalled();
  });

  it('succeeds when authenticated user owns the streamer record', async () => {
    const res = await supertest(buildApp())
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toContain('success=twitch_connected');
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalled();
    expect(vi.mocked(initEventConfig)).toHaveBeenCalledWith(MOCK_STREAMER.id);
    expect(vi.mocked(initAlertConfigs)).toHaveBeenCalledWith(MOCK_STREAMER.id);
  });

  it('succeeds when there is no authenticated user in session (unauthenticated callback)', async () => {
    const res = await supertest(buildApp({ user: undefined }))
      .get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toContain('success=twitch_connected');
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalled();
  });
});

describe('GET /twitch/eventsub/callback — connecting a different Twitch account', () => {
  it('unpauses the old account first, saves, then drops its offline pause rows', async () => {
    vi.mocked(getStreamerById).mockResolvedValue({ ...MOCK_STREAMER, twitch_user_id: 'old-account' } as any);
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?success=twitch_connected');
    expect(withRewardsReleased).toHaveBeenCalledWith([MOCK_STREAMER.id], expect.any(Function));
    // Both ran exactly once, so each order list has its first entry.
    expect(saveStreamerToken).toHaveBeenCalledOnce();
    expect(deleteRewardOfflinePauseRows).toHaveBeenCalledOnce();
    expect(vi.mocked(saveStreamerToken).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(deleteRewardOfflinePauseRows).mock.invocationCallOrder[0]!);
  });

  it('keeps the old rows when the rewards left paused could not be logged', async () => {
    vi.mocked(getStreamerById).mockResolvedValue({ ...MOCK_STREAMER, twitch_user_id: 'old-account' } as any);
    vi.mocked(withRewardsReleased).mockImplementationOnce((_ids, change) => change(false));
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(saveStreamerToken).toHaveBeenCalled();
    expect(deleteRewardOfflinePauseRows).not.toHaveBeenCalled();
  });

  it('hands the new account to the viewer welcomes once it is saved', async () => {
    vi.mocked(adoptViewerWelcomeAccount).mockResolvedValueOnce(true);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(adoptViewerWelcomeAccount).toHaveBeenCalledWith(MOCK_STREAMER.id, 'twitch123');
    // Both ran, so each order list has its first entry.
    expect(vi.mocked(saveStreamerToken).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(adoptViewerWelcomeAccount).mock.invocationCallOrder[0]!);
  });

  it('brings the welcome reward in line once the account has taken the welcomes over', async () => {
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(resyncWelcomeReward)).toHaveBeenCalledExactlyOnceWith(MOCK_STREAMER.id);
    expect(vi.mocked(adoptViewerWelcomeAccount).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(resyncWelcomeReward).mock.invocationCallOrder[0]!);
  });

  it('releases the rewards of an account another callback connected after this one began', async () => {
    vi.mocked(getStreamerById).mockResolvedValueOnce({ ...MOCK_STREAMER, twitch_user_id: null } as any)
      .mockResolvedValue({ ...MOCK_STREAMER, twitch_user_id: 'other-account' } as any);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(withRewardsReleased)).toHaveBeenCalledOnce();
  });

  it('still sets up EventSub when retiring the welcomes fails', async () => {
    vi.mocked(adoptViewerWelcomeAccount).mockRejectedValueOnce(new Error('db down'));
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(initEventConfig).toHaveBeenCalledOnce();
    expect(initAlertConfigs).toHaveBeenCalledOnce();
    expect(res.headers.location).toBe('/user/settings?error=eventsub_config_failed');
  });

  it('deletes no welcomes when the new token cannot be saved', async () => {
    vi.mocked(saveStreamerToken).mockRejectedValueOnce(new Error('db down'));
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(adoptViewerWelcomeAccount).not.toHaveBeenCalled();
  });

  it('still connects when dropping the old rows fails', async () => {
    vi.mocked(getStreamerById).mockResolvedValue({ ...MOCK_STREAMER, twitch_user_id: 'old-account' } as any);
    vi.mocked(deleteRewardOfflinePauseRows).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?success=twitch_connected');
  });

  it('keeps the rows when the same account reconnects', async () => {
    vi.mocked(getStreamerById).mockResolvedValue({ ...MOCK_STREAMER, twitch_user_id: 'twitch123' } as any);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(withRewardsReleased).not.toHaveBeenCalled();
    expect(deleteRewardOfflinePauseRows).not.toHaveBeenCalled();
  });
});

describe('GET /twitch/eventsub/callback — the channel changing while connecting', () => {
  it.each([
    ['the same account', 'twitch123'],
    ['a different account', 'twitch-old'],
  ])('saves and retires nothing for %s once the streamer has another channel', async (_label, storedId) => {
    vi.mocked(getStreamerById)
      .mockResolvedValueOnce({ ...MOCK_STREAMER, twitch_user_id: storedId } as any)
      .mockResolvedValue({ ...MOCK_STREAMER, twitch_name: 'renamed' } as any);

    const res = await supertest(buildApp()).get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');

    expect(res.headers.location).toBe('/user/settings?error=eventsub_wrong_account');
    expect(saveStreamerToken).not.toHaveBeenCalled();
    expect(deleteRewardOfflinePauseRows).not.toHaveBeenCalled();
    expect(adoptViewerWelcomeAccount).not.toHaveBeenCalled();
    expect(reloadEventSubSubscriptions).not.toHaveBeenCalled();
  });
});

describe('GET /twitch/eventsub/callback — a rename at the moment of saving', () => {
  it('reports the wrong account when the save matches no channel', async () => {
    vi.mocked(saveStreamerToken).mockResolvedValue(false);
    const res = await supertest(buildApp()).get('/twitch/eventsub/callback?code=abc&state=valid-state-abc');
    expect(res.headers.location).toBe('/user/settings?error=eventsub_wrong_account');
    expect(saveStreamerToken).toHaveBeenCalledWith(1, expect.anything(), 'teststreamer');
    expect(reloadEventSubSubscriptions).not.toHaveBeenCalled();
  });
});

describe('isExpectedTwitchAccount', () => {
  it('matches case-insensitively', () => {
    expect(isExpectedTwitchAccount('StreamerA', 'streamera')).toBe(true);
  });

  it('rejects a different login', () => {
    expect(isExpectedTwitchAccount('streamera', 'someoneelse')).toBe(false);
  });

  it('rejects when the streamer has no Twitch name', () => {
    expect(isExpectedTwitchAccount(null, 'streamera')).toBe(false);
    expect(isExpectedTwitchAccount('', 'streamera')).toBe(false);
  });
});

describe('validateOAuthCallback', () => {
  const stored = { value: 'valid-state-abc', expiresAt: Date.now() + 60_000 };
  const valid = { code: 'abc', state: 'valid-state-abc' };

  it('returns the code, streamer id and redirect URI when every check passes', () => {
    expect(validateOAuthCallback(valid, stored, 1)).toEqual({ ok: true, code: 'abc', streamerId: 1, redirectUri: REDIRECT_URI });
  });

  it('returns eventsub_oauth_denied when Twitch reports an error, even with otherwise valid values', () => {
    expect(validateOAuthCallback({ ...valid, error: 'access_denied' }, stored, 1))
      .toEqual({ ok: false, errorCode: 'eventsub_oauth_denied' });
  });

  it.each([
    ['code', { state: 'valid-state-abc' }, stored, 1],
    ['state', { code: 'abc' }, stored, 1],
    ['stored OAuth state', valid, undefined, 1],
    ['streamer id', valid, stored, undefined],
  ] as const)('returns eventsub_oauth_state_mismatch when the %s is missing', (_label, query, storedOAuth, streamerId) => {
    expect(validateOAuthCallback(query, storedOAuth, streamerId))
      .toEqual({ ok: false, errorCode: 'eventsub_oauth_state_mismatch' });
  });

  it('returns eventsub_oauth_state_mismatch when the state does not match', () => {
    expect(validateOAuthCallback({ ...valid, state: 'wrong-state' }, stored, 1))
      .toEqual({ ok: false, errorCode: 'eventsub_oauth_state_mismatch' });
  });

  it('returns eventsub_oauth_state_mismatch when the stored state has expired', () => {
    expect(validateOAuthCallback(valid, { ...stored, expiresAt: Date.now() - 1 }, 1))
      .toEqual({ ok: false, errorCode: 'eventsub_oauth_state_mismatch' });
  });

  it('returns eventsub_config_failed when TWITCH_EVENTSUB_REDIRECT_URI is not configured', () => {
    mockConfig.redirectUri = undefined;
    expect(validateOAuthCallback(valid, stored, 1)).toEqual({ ok: false, errorCode: 'eventsub_config_failed' });
  });
});

const CALLBACK_URL = '/twitch/eventsub/callback?code=abc&state=valid-state-abc';

describe('GET /twitch/eventsub/callback — Twitch account verification', () => {
  it('rejects a token for a different Twitch account than the streamer record, without saving it', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue({ login: 'someoneelse', id: 'twitch999' } as any);
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?error=eventsub_wrong_account&expected=teststreamer');
    expect(vi.mocked(saveStreamerToken)).not.toHaveBeenCalled();
    expect(vi.mocked(reloadEventSubSubscriptions)).not.toHaveBeenCalled();
  });

  it('accepts a differently-cased login and clears auth failures under the lowercased login', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue({ login: 'TestStreamer', id: 'twitch123' } as any);
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?success=twitch_connected');
    expect(vi.mocked(clearAuthFailedSubs)).toHaveBeenCalledWith('teststreamer');
  });

  it('redirects with eventsub_token_invalid when the token does not resolve to a user', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue(null as any);
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?error=eventsub_token_invalid');
    expect(vi.mocked(saveStreamerToken)).not.toHaveBeenCalled();
  });
});

describe('GET /twitch/eventsub/callback — token handling and errors', () => {
  it('saves the token with an expiry one minute early, then clears auth failures and reloads subscriptions', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const res = await supertest(buildApp()).get(CALLBACK_URL);
      expect(res.headers.location).toBe('/user/settings?success=twitch_connected');
      expect(vi.mocked(exchangeCode)).toHaveBeenCalledWith('abc', REDIRECT_URI);
      expect(vi.mocked(saveStreamerToken)).toHaveBeenCalledWith(MOCK_STREAMER.id, { twitchUserId: 'twitch123', accessToken: 'access', refreshToken: 'refresh', expiryMs: 1_000_000 + 3600 * 1000 - 60_000, scopes: null }, 'teststreamer');
      expect(vi.mocked(clearAuthFailedSubs)).toHaveBeenCalledWith('teststreamer');
      expect(vi.mocked(reloadEventSubSubscriptions)).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('saves a null expiry when Twitch returns no expires_in', async () => {
    vi.mocked(exchangeCode).mockResolvedValue({ access_token: 'access', refresh_token: 'refresh' } as any);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalledWith(MOCK_STREAMER.id, expect.objectContaining({ expiryMs: null }), 'teststreamer');
  });

  it('saves the scopes Twitch reports on validate with the token', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue({ login: 'teststreamer', id: 'twitch123', scopes: ['clips:edit'] } as any);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalledWith(MOCK_STREAMER.id, expect.objectContaining({ scopes: ['clips:edit'] }), 'teststreamer');
  });

  it('falls back to the scopes in the token response when validate lists none', async () => {
    vi.mocked(exchangeCode).mockResolvedValue({ access_token: 'access', refresh_token: 'refresh', scope: ['a:b'] } as any);
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalledWith(MOCK_STREAMER.id, expect.objectContaining({ scopes: ['a:b'] }), 'teststreamer');
  });

  it('saves null scopes when neither response lists any, so a reconnect never inherits the old token\'s', async () => {
    await supertest(buildApp()).get(CALLBACK_URL);
    expect(vi.mocked(saveStreamerToken)).toHaveBeenCalledWith(MOCK_STREAMER.id, expect.objectContaining({ scopes: null }), 'teststreamer');
  });

  it('redirects with invalid_id when the streamer record no longer exists', async () => {
    vi.mocked(getStreamerById).mockResolvedValue(null as any);
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?error=invalid_id');
    expect(vi.mocked(exchangeCode)).not.toHaveBeenCalled();
  });

  it('redirects with eventsub_config_failed when the code exchange throws', async () => {
    vi.mocked(exchangeCode).mockRejectedValue(new Error('twitch down'));
    const res = await supertest(buildApp()).get(CALLBACK_URL);
    expect(res.headers.location).toBe('/user/settings?error=eventsub_config_failed');
    expect(vi.mocked(saveStreamerToken)).not.toHaveBeenCalled();
  });
});
