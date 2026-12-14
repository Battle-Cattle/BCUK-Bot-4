import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../shared/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('../db', () => ({ getStreamersWithUnknownScopes: vi.fn(), saveStreamerScopesIfUnknown: vi.fn() }));
vi.mock('./twitchUserTokens', () => ({ getUserFromToken: vi.fn() }));

import { getStreamersWithUnknownScopes, saveStreamerScopesIfUnknown } from '../db';
import type { DbStreamerEventSub } from '../db';
import { getUserFromToken } from './twitchUserTokens';
import { ensureStreamerScopes, backfillStreamerScopes, missingScopeLabels } from './twitchScopeBackfill';
import { REQUIRED_BROADCASTER_SCOPES } from './twitchScopes';

let nextId = 100;
/** Builds a streamer with a stored token whose scopes are unknown; each call gets a fresh id so the module's per-streamer state never leaks between tests. */
function streamer(overrides: Partial<DbStreamerEventSub> = {}): DbStreamerEventSub {
  return {
    id: nextId++,
    discord_id: '1',
    twitch_name: 'streamer',
    twitch_user_id: 'u1',
    eventsub_access_token: 'access',
    eventsub_refresh_token: 'refresh',
    eventsub_token_expiry: String(Date.now() + 3_600_000),
    eventsub_token_scopes: null,
    config: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(saveStreamerScopesIfUnknown).mockResolvedValue(true);
  vi.mocked(getUserFromToken).mockResolvedValue({ id: 'u1', login: 'streamer', scopes: ['clips:edit'] });
});

describe('ensureStreamerScopes', () => {
  it('returns already-known scopes without asking Twitch', async () => {
    await expect(ensureStreamerScopes(streamer({ eventsub_token_scopes: ['a'] }))).resolves.toEqual(['a']);
    expect(getUserFromToken).not.toHaveBeenCalled();
  });

  it('does nothing for a streamer with no stored token', async () => {
    await expect(ensureStreamerScopes(streamer({ eventsub_access_token: null }))).resolves.toBeNull();
    expect(getUserFromToken).not.toHaveBeenCalled();
  });

  it('validates the stored token and saves the scopes Twitch reports', async () => {
    const s = streamer();
    await expect(ensureStreamerScopes(s)).resolves.toEqual(['clips:edit']);
    expect(getUserFromToken).toHaveBeenCalledWith('access');
    expect(saveStreamerScopesIfUnknown).toHaveBeenCalledWith(s.id, 'access', ['clips:edit']);
  });

  it('reports unknown scopes when the save is rejected because the token was replaced meanwhile', async () => {
    vi.mocked(saveStreamerScopesIfUnknown).mockResolvedValue(false);
    await expect(ensureStreamerScopes(streamer())).resolves.toBeNull();
  });

  it('leaves a token Twitch rejects alone: nothing saved, no error', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue(null);
    await expect(ensureStreamerScopes(streamer())).resolves.toBeNull();
    expect(saveStreamerScopesIfUnknown).not.toHaveBeenCalled();
  });

  it('saves nothing when Twitch lists no scopes', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue({ id: 'u1', login: 'streamer', scopes: null });
    await expect(ensureStreamerScopes(streamer())).resolves.toBeNull();
    expect(saveStreamerScopesIfUnknown).not.toHaveBeenCalled();
  });

  it('swallows a Twitch error and returns null', async () => {
    vi.mocked(getUserFromToken).mockRejectedValue(new Error('503'));
    await expect(ensureStreamerScopes(streamer())).resolves.toBeNull();
  });

  it('never refreshes: an expired or nearly expired token is skipped without calling Twitch', async () => {
    for (const expiry of [Date.now() - 1000, Date.now() + 60_000]) {
      await expect(ensureStreamerScopes(streamer({ eventsub_token_expiry: String(expiry) }))).resolves.toBeNull();
    }
    expect(getUserFromToken).not.toHaveBeenCalled();
  });

  it('does not open the retry window for a token it skipped as expired, so a later check still asks Twitch', async () => {
    const id = nextId++;
    await ensureStreamerScopes(streamer({ id, eventsub_token_expiry: String(Date.now() - 1000) }));
    await expect(ensureStreamerScopes(streamer({ id }))).resolves.toEqual(['clips:edit']);
    expect(getUserFromToken).toHaveBeenCalledTimes(1);
  });

  it('validates a token with no recorded expiry', async () => {
    await expect(ensureStreamerScopes(streamer({ eventsub_token_expiry: null }))).resolves.toEqual(['clips:edit']);
  });

  it('shares one request between concurrent calls for a streamer', async () => {
    const s = streamer();
    const [a, b] = await Promise.all([ensureStreamerScopes(s), ensureStreamerScopes(s)]);
    expect(a).toEqual(b);
    expect(getUserFromToken).toHaveBeenCalledTimes(1);
  });

  it('does not ask again for a streamer it could not check within the retry window', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue(null);
    const s = streamer();
    await ensureStreamerScopes(s);
    await ensureStreamerScopes(s);
    expect(getUserFromToken).toHaveBeenCalledTimes(1);
  });

  it('asks again once the retry window has passed', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getUserFromToken).mockResolvedValue(null);
      const s = streamer({ eventsub_token_expiry: null });
      await ensureStreamerScopes(s);
      vi.advanceTimersByTime(11 * 60 * 1000);
      await ensureStreamerScopes(s);
      expect(getUserFromToken).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('backfillStreamerScopes', () => {
  it('validates each streamer with unknown scopes, continuing past one that fails', async () => {
    vi.mocked(getStreamersWithUnknownScopes).mockResolvedValue([streamer(), streamer(), streamer()]);
    vi.mocked(getUserFromToken)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ id: 'u1', login: 'streamer', scopes: ['clips:edit'] });
    await backfillStreamerScopes();
    expect(getUserFromToken).toHaveBeenCalledTimes(3);
    expect(saveStreamerScopesIfUnknown).toHaveBeenCalledTimes(2);
  });

  it('rejects when the streamer list cannot be read, for the caller to log', async () => {
    vi.mocked(getStreamersWithUnknownScopes).mockRejectedValue(new Error('db down'));
    await expect(backfillStreamerScopes()).rejects.toThrow('db down');
  });
});

describe('missingScopeLabels', () => {
  it('returns nothing without a stored token', async () => {
    await expect(missingScopeLabels(streamer({ eventsub_access_token: null }))).resolves.toEqual([]);
  });

  it('returns nothing when the scopes are unknown and Twitch gives none, so an unvalidated token never prompts', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue(null);
    await expect(missingScopeLabels(streamer())).resolves.toEqual([]);
  });

  it('returns nothing when every required scope is granted', async () => {
    await expect(missingScopeLabels(streamer({ eventsub_token_scopes: [...REQUIRED_BROADCASTER_SCOPES] }))).resolves.toEqual([]);
  });

  it('labels the missing scope from stored scopes without asking Twitch', async () => {
    const scopes = REQUIRED_BROADCASTER_SCOPES.filter((s) => s !== 'clips:edit');
    await expect(missingScopeLabels(streamer({ eventsub_token_scopes: scopes }))).resolves.toEqual(['the !clip command']);
    expect(getUserFromToken).not.toHaveBeenCalled();
  });

  it('checks Twitch lazily for unknown scopes and labels what is missing', async () => {
    vi.mocked(getUserFromToken).mockResolvedValue({ id: 'u1', login: 'streamer', scopes: ['channel:read:subscriptions'] });
    const labels = await missingScopeLabels(streamer());
    expect(labels).toContain('the !clip command');
    expect(labels).not.toContain('subscription alerts');
  });

  describe('when Twitch is slow', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('gives up after the page timeout and renders without a prompt, leaving the save to land later', async () => {
      vi.mocked(getUserFromToken).mockReturnValue(new Promise(() => { /* never settles */ }));
      const pending = missingScopeLabels(streamer());
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toEqual([]);
    });
  });
});
