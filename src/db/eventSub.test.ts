import { describe, it, expect, vi, beforeEach } from 'vitest';

// An indexed `mock.calls[0]!` read below follows a call the same test has just made.
vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));
// Use a mutable variable so individual tests can temporarily clear the secret.
let mockSecret: string | undefined = 'a'.repeat(64);
vi.mock('../shared/config', () => ({
  get EVENTSUB_TOKEN_SECRET() { return mockSecret; },
  EVENTSUB_TOKEN_SECRET_PREVIOUS: 'b'.repeat(64),
}));
vi.mock('../shared/crypto', () => ({
  encryptToken: vi.fn((value: string) => `enc:${value}`),
  decryptToken: vi.fn((value: string) => value.replace('enc:', '')),
}));

import { getPool } from './pool';
import { encryptToken, decryptToken } from '../shared/crypto';
import {
  getAllEventSubStreamers,
  listOfflinePauseStreamers,
  getEventSubConnectionStatusForGuild,
  getStreamerByDiscordId,
  getStreamerById,
  getStreamerByTwitchUserId,
  saveStreamerToken,
  saveStreamerScopesIfUnknown,
  getStreamersWithUnknownScopes,
  formatStoredScopes,
  clearStreamerToken,
  clearStreamerTokenIfRefreshToken,
  initEventConfig,
  saveEventConfig,
  listGuildStreamerIds,
} from './eventSub';
import { makeMockPool } from '../test-utils/mockMysqlPool';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows. */
function makePool(rows: unknown[] = []) {
  return makeMockPool({ rows });
}

/** Builds a fake `streamer` table row with EventSub config columns defaulted to null (disabled), pass `overrides` to customize. */
function makeRow(overrides: object = {}): Record<string, unknown> {
  return {
    id: 1,
    discord_id: '100',
    twitch_name: 'alice',
    twitch_user_id: 'uid1',
    eventsub_access_token: null,
    eventsub_refresh_token: null,
    eventsub_token_expiry: null,
    eventsub_token_scopes: null,
    follow_enabled: null,  // null → config is null
    follow_message: null,
    sub_enabled: null,
    sub_message: null,
    resub_message: null,
    giftsub_message: null,
    raid_enabled: null,
    raid_message: null,
    raid_shoutout_enabled: null,
    ...overrides,
  };
}

/** Builds a fake `streamer` table row with a fully-populated (enabled) EventSub config, pass `overrides` to customize. */
function makeRowWithConfig(overrides: object = {}): Record<string, unknown> {
  return makeRow({
    follow_enabled: 1,
    follow_message: 'Thanks {display_name}!',
    sub_enabled: 0,
    sub_message: 'Sub msg',
    resub_message: 'Resub msg',
    giftsub_message: 'Gift msg',
    raid_enabled: 1,
    raid_message: 'Raid msg',
    raid_shoutout_enabled: 1,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSecret = 'a'.repeat(64);
  vi.mocked(encryptToken).mockImplementation((v: string) => `enc:${v}`);
  vi.mocked(decryptToken).mockImplementation((v: string) => v.replace('enc:', ''));
});

// ─── getAllEventSubStreamers ───────────────────────────────────────────────────

describe('getEventSubConnectionStatusForGuild', () => {
  it('returns a connected flag per streamer id without selecting or decrypting tokens, scoped to the guild', async () => {
    const pool = makePool([{ id: 42, connected: 1 }, { id: 43, connected: 0 }]);
    vi.mocked(getPool).mockReturnValue(pool as any);

    const result = await getEventSubConnectionStatusForGuild('900000000000000001');

    expect(result).toEqual(new Map([[42, true], [43, false]]));
    const [sql, params] = vi.mocked(pool.execute).mock.calls[0]!;
    expect(sql).toContain('g.guild_id = ?');
    expect(sql).toContain('u.is_twitch_bot_enabled = 1');
    expect(sql).not.toMatch(/eventsub_refresh_token/);
    expect(sql).toMatch(/eventsub_access_token IS NOT NULL AS connected/);
    expect(params).toEqual(['900000000000000001']);
    expect(decryptToken).not.toHaveBeenCalled();
  });
});

describe('listOfflinePauseStreamers', () => {
  it('selects the switch and the bot flag, and maps both to booleans', async () => {
    const pool = makePool([makeRow({ pause_rewards_offline: 1, is_twitch_bot_enabled: 0 })]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const [s] = await listOfflinePauseStreamers();
    expect(s!.pause_rewards_offline).toBe(true);
    expect(s!.bot_enabled).toBe(false);
    const sql = String(pool.execute.mock.calls[0]![0]);
    expect(sql).toContain('s.pause_rewards_offline = 1');
    expect(sql).toContain('paused_by_bot = 1');
  });
});

describe('getAllEventSubStreamers', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getAllEventSubStreamers()).toEqual([]);
  });

  it('maps a row with no config (follow_enabled=null) to config=null', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRow()]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.config).toBeNull();
  });

  it('maps a row with config correctly, including BIT flags', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRowWithConfig()]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.config).not.toBeNull();
    expect(s!.config!.follow_enabled).toBe(true);
    expect(s!.config!.sub_enabled).toBe(false);
    expect(s!.config!.raid_enabled).toBe(true);
    expect(s!.config!.raid_shoutout_enabled).toBe(true);
  });

  it('maps BIT(1) config flags as Buffer correctly', async () => {
    const row = makeRowWithConfig({ follow_enabled: Buffer.from([1]), sub_enabled: Buffer.from([0]), raid_enabled: Buffer.from([0]), raid_shoutout_enabled: Buffer.from([1]) });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.config!.follow_enabled).toBe(true);
    expect(s!.config!.sub_enabled).toBe(false);
    expect(s!.config!.raid_enabled).toBe(false);
    expect(s!.config!.raid_shoutout_enabled).toBe(true);
  });

  it('decrypts access and refresh tokens via maybeDecrypt', async () => {
    const row = makeRow({ eventsub_access_token: 'enc:accessabc', eventsub_refresh_token: 'enc:refreshxyz' });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.eventsub_access_token).toBe('accessabc');
    expect(s!.eventsub_refresh_token).toBe('refreshxyz');
    // Both keys go to decryptToken, so tokens from before a key rotation still decrypt.
    expect(decryptToken).toHaveBeenCalledWith('enc:accessabc', 'a'.repeat(64), 'b'.repeat(64));
  });

  it('returns null tokens when decryptToken throws', async () => {
    vi.mocked(decryptToken).mockImplementation(() => { throw new Error('Bad decrypt'); });
    const row = makeRow({ eventsub_access_token: 'corrupted', eventsub_refresh_token: 'bad' });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.eventsub_access_token).toBeNull();
    expect(s!.eventsub_refresh_token).toBeNull();
  });

  it('coerces discord_id to string', async () => {
    const row = makeRow({ discord_id: 12345n });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.discord_id).toBe('12345');
  });

  it('preserves eventsub_token_expiry as a string (BIGINT — no Number coercion)', async () => {
    const row = makeRow({ eventsub_token_expiry: '9007199254740993' });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.eventsub_token_expiry).toBe('9007199254740993');
  });

  it('maps eventsub_token_expiry=null to null', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRow()]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.eventsub_token_expiry).toBeNull();
  });

  it('returns null for token when EVENTSUB_TOKEN_SECRET is absent but token value is present', async () => {
    mockSecret = undefined;
    const row = makeRow({ eventsub_access_token: 'some-encrypted-token' });
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllEventSubStreamers();
    expect(s!.eventsub_access_token).toBeNull();
  });
});

// ─── getStreamerByDiscordId ───────────────────────────────────────────────────

describe('listGuildStreamerIds', () => {
  it('lists one streamer, or a group\'s streamers, only within the guild', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ id: 7 }]]).mockResolvedValueOnce([[{ id: '8' }, { id: 9 }]]);
    vi.mocked(getPool).mockReturnValue({ execute } as never);
    await expect(listGuildStreamerIds('g1', { streamerId: 7 })).resolves.toEqual([7]);
    await expect(listGuildStreamerIds('g1', { groupId: 3 })).resolves.toEqual([8, 9]);
    expect(execute.mock.calls[0]).toEqual([expect.stringContaining('WHERE s.id = ? AND g.guild_id = ?'), [7, 'g1']]);
    expect(execute.mock.calls[1]).toEqual([expect.stringContaining('WHERE s.group_id = ? AND g.guild_id = ?'), [3, 'g1']]);
  });
});

describe('getStreamerByDiscordId', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getStreamerByDiscordId('999')).toBeNull();
  });

  it('maps the found row', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRow()]) as any);
    const result = await getStreamerByDiscordId('100');
    expect(result!.discord_id).toBe('100');
  });

  it('queries with the given discordId', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getStreamerByDiscordId('abc');
    expect(pool.execute.mock.calls[0]![1]).toContain('abc');
  });
});

// ─── getStreamerById ──────────────────────────────────────────────────────────

describe('getStreamerById', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getStreamerById(999)).toBeNull();
  });

  it('queries with the given id', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getStreamerById(42);
    expect(pool.execute.mock.calls[0]![1]).toContain(42);
  });

  it('maps and returns the found row', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRow({ id: 7, twitch_name: 'bob' })]) as any);
    const result = await getStreamerById(7);
    expect(result).not.toBeNull();
    expect(result!.id).toBe(7);
    expect(result!.twitch_name).toBe('bob');
  });
});

// ─── getStreamerByTwitchUserId ────────────────────────────────────────────────

describe('getStreamerByTwitchUserId', () => {
  it('returns null when no rows found', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getStreamerByTwitchUserId('nope')).toBeNull();
  });

  it('queries by twitch_user_id with the given id', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getStreamerByTwitchUserId('uid9');
    expect(pool.execute.mock.calls[0]![0]).toContain('s.twitch_user_id = ?');
    expect(pool.execute.mock.calls[0]![1]).toEqual(['uid9']);
  });

  it('maps and returns the found row', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([makeRow({ twitch_user_id: 'uid9', twitch_name: 'bob' })]) as any);
    const result = await getStreamerByTwitchUserId('uid9');
    expect(result!.twitch_user_id).toBe('uid9');
    expect(result!.twitch_name).toBe('bob');
  });
});

// ─── saveStreamerToken ────────────────────────────────────────────────────────

describe('saveStreamerToken', () => {
  it('throws when EVENTSUB_TOKEN_SECRET is not configured', async () => {
    const prev = mockSecret;
    mockSecret = undefined;
    vi.mocked(getPool).mockReturnValue(makePool() as any);
    await expect(saveStreamerToken(1, { twitchUserId: 'uid', accessToken: 'access', refreshToken: 'refresh', expiryMs: null })).rejects.toThrow('EVENTSUB_TOKEN_SECRET');
    mockSecret = prev;
  });

  it('encrypts tokens before saving', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveStreamerToken(1, { twitchUserId: 'uid', accessToken: 'myaccess', refreshToken: 'myrefresh', expiryMs: 1234567890 });
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params).toContain('enc:myaccess');
    expect(params).toContain('enc:myrefresh');
    expect(params).not.toContain('myaccess');
    expect(params).not.toContain('myrefresh');
  });

  it('includes twitchUserId, expiryMs, and streamerId in the query params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveStreamerToken(7, { twitchUserId: 'u123', accessToken: 'a', refreshToken: 'r', expiryMs: 9999 });
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params).toContain('u123');
    expect(params).toContain(9999);
    expect(params).toContain(7);
  });

  it.each([[1, true], [0, false]])('saves a connect only while the channel is still the streamer\'s (%i row)', async (affectedRows, saved) => {
    const pool = makePool();
    pool.execute.mockResolvedValue([{ affectedRows }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(saveStreamerToken(7, { twitchUserId: 'u', accessToken: 'a', refreshToken: 'r', expiryMs: 1 }, 'login')).resolves.toBe(saved);
    expect(pool.execute).toHaveBeenCalledTimes(1);
    // The assertion above guarantees there is a first call.
    const [sql, params] = pool.execute.mock.calls[0]!;
    expect(sql).toContain('LOWER(u.twitch_name) = LOWER(?)');
    expect(params.slice(-2)).toEqual([7, 'login']);
  });

  it('leaves the stored scopes alone when none are given', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveStreamerToken(7, { twitchUserId: 'u', accessToken: 'a', refreshToken: 'r', expiryMs: 1 });
    expect(pool.execute.mock.calls[0]![0]).not.toContain('eventsub_token_scopes');
  });

  it('saves the scopes sorted, de-duplicated and space-separated', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveStreamerToken(7, { twitchUserId: 'u', accessToken: 'a', refreshToken: 'r', expiryMs: 1, scopes: ['b:x', 'a:y', 'b:x'] });
    expect(pool.execute.mock.calls[0]![0]).toContain('eventsub_token_scopes=?');
    expect(pool.execute.mock.calls[0]![1]).toContain('a:y b:x');
  });

  it('overwrites the stored scopes with NULL when scopes is null (a reconnect must not inherit the old token\'s)', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveStreamerToken(7, { twitchUserId: 'u', accessToken: 'a', refreshToken: 'r', expiryMs: 1, scopes: null });
    expect(pool.execute.mock.calls[0]![0]).toContain('eventsub_token_scopes=?');
    expect(pool.execute.mock.calls[0]![1]).toContain(null);
  });
});

describe('formatStoredScopes', () => {
  it('sorts, de-duplicates and drops empty entries', () => {
    expect(formatStoredScopes(['z', '', 'a', 'z'])).toBe('a z');
    expect(formatStoredScopes([])).toBe('');
  });
});

describe('clearStreamerTokenIfRefreshToken', () => {
  it('clears the token with one UPDATE tied to the stored refresh-token ciphertext', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ eventsub_refresh_token: 'enc:rt' }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(clearStreamerTokenIfRefreshToken(4, 'rt')).resolves.toBe(true);
    const [sql, params] = execute.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('eventsub_refresh_token=?');
    expect(params).toEqual([4, 'enc:rt']);
  });

  it('clears nothing when the stored refresh token is no longer the failed one', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ eventsub_refresh_token: 'enc:newer' }], []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(clearStreamerTokenIfRefreshToken(4, 'rt')).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('clears nothing when the token is already gone or the row is missing', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ eventsub_refresh_token: null }], []])
      .mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(clearStreamerTokenIfRefreshToken(4, 'rt')).resolves.toBe(false);
    await expect(clearStreamerTokenIfRefreshToken(4, 'rt')).resolves.toBe(false);
  });

  it('returns false when the token was replaced between the read and the write', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ eventsub_refresh_token: 'enc:rt' }], []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(clearStreamerTokenIfRefreshToken(4, 'rt')).resolves.toBe(false);
  });
});

describe('saveStreamerScopesIfUnknown', () => {
  it('only writes while the scopes are NULL and the stored token is the validated one, and reports whether it did', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ eventsub_access_token: 'enc:tok' }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(saveStreamerScopesIfUnknown(4, 'tok', ['b', 'a'])).resolves.toBe(true);
    const [sql, params] = execute.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('eventsub_token_scopes IS NULL');
    expect(sql).toContain('eventsub_access_token=?');
    expect(params).toEqual(['a b', 4, 'enc:tok']);
  });

  it('writes nothing when the stored token is no longer the one that was validated', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ eventsub_access_token: 'enc:newer' }], []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(saveStreamerScopesIfUnknown(4, 'tok', ['a'])).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when the streamer has no stored token', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ eventsub_access_token: null }], []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(saveStreamerScopesIfUnknown(4, 'tok', ['a'])).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when the streamer row is gone', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(saveStreamerScopesIfUnknown(4, 'tok', ['a'])).resolves.toBe(false);
  });

  it('returns false when the scopes became known between the read and the write', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ eventsub_access_token: 'enc:tok' }], []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    vi.mocked(getPool).mockReturnValue({ execute } as any);
    await expect(saveStreamerScopesIfUnknown(4, 'tok', ['a'])).resolves.toBe(false);
  });
});

describe('getStreamersWithUnknownScopes', () => {
  it('selects streamers with a token and NULL scopes, mapping the scopes', async () => {
    const pool = makePool([makeRow({ eventsub_access_token: 'enc:t', eventsub_token_scopes: 'a b' }), makeRow({ id: 2 })]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const rows = await getStreamersWithUnknownScopes();
    expect(pool.execute.mock.calls[0]![0]).toContain('eventsub_token_scopes IS NULL');
    expect(rows[0]!.eventsub_token_scopes).toEqual(['a', 'b']);
    expect(rows[1]!.eventsub_token_scopes).toBeNull();
  });
});

// ─── clearStreamerToken ───────────────────────────────────────────────────────

describe('clearStreamerToken', () => {
  it('executes an unscoped UPDATE NULLing token fields when guildId is omitted', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await clearStreamerToken(5);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql.toLowerCase()).toContain('update');
    expect(sql).not.toContain('g.guild_id');
    expect(params).toEqual([5]);
    expect(sql).toContain('eventsub_token_scopes=NULL');
    expect(result).toBe(true);
  });

  it('scopes the update via the joined stream_group when guildId is given, returning true when a row was updated', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await clearStreamerToken(5, 'guild-1');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('g.guild_id = ?');
    expect(sql).toContain('s.eventsub_token_scopes=NULL');
    expect(params).toEqual([5, 'guild-1']);
    expect(result).toBe(true);
  });

  it('returns false without updating when the streamer\'s group belongs to a different guild', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await clearStreamerToken(5, 'other-guild');
    const [, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([5, 'other-guild']);
    expect(result).toBe(false);
  });
});

// ─── initEventConfig ──────────────────────────────────────────────────────────

describe('initEventConfig', () => {
  it('uses INSERT IGNORE in the SQL', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await initEventConfig(3);
    const sql: string = pool.execute.mock.calls[0]![0];
    expect(sql.toUpperCase()).toContain('INSERT IGNORE');
  });

  it('includes the streamerId in the params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await initEventConfig(42);
    expect(pool.execute.mock.calls[0]![1]).toContain(42);
  });

  it('includes raid_shoutout_enabled (defaulting to disabled/0) in the SQL and params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await initEventConfig(3);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('raid_shoutout_enabled');
    expect(params[params.length - 1]).toBe(0);
  });
});

// ─── saveEventConfig ──────────────────────────────────────────────────────────

describe('saveEventConfig', () => {
  const eventConfig: import('./eventSub').EventSubConfig = {
    follow_enabled: true,
    follow_message: 'follow!',
    sub_enabled: false,
    sub_message: 'sub!',
    resub_message: 'resub!',
    giftsub_message: 'gift!',
    raid_enabled: true,
    raid_message: 'raid!',
    raid_shoutout_enabled: true,
  };

  it('uses ON DUPLICATE KEY UPDATE in the SQL', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveEventConfig(1, eventConfig);
    const sql: string = pool.execute.mock.calls[0]![0];
    expect(sql.toUpperCase()).toContain('ON DUPLICATE KEY UPDATE');
  });

  it('converts boolean flags to 1/0 in params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveEventConfig(1, eventConfig);
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    // follow_enabled=true → 1, sub_enabled=false → 0
    expect(params).toContain(1);
    expect(params).toContain(0);
  });

  it('includes all message strings in params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveEventConfig(1, eventConfig);
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params).toContain('follow!');
    expect(params).toContain('sub!');
    expect(params).toContain('resub!');
    expect(params).toContain('gift!');
    expect(params).toContain('raid!');
  });

  it('includes raid_shoutout_enabled in the SQL and params, converted to 1/0', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await saveEventConfig(1, eventConfig);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('raid_shoutout_enabled');

    await saveEventConfig(1, { ...eventConfig, raid_shoutout_enabled: false });
    const paramsOff: unknown[] = pool.execute.mock.calls[1]![1];
    expect(params[params.length - 1]).toBe(1);
    expect(paramsOff[paramsOff.length - 1]).toBe(0);
  });
});
