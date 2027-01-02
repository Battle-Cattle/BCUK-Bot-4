import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('./logger', () => ({ createLogger: () => ({ warn }) }));

const REQUIRED_ENV: Record<string, string> = {
  DISCORD_TOKEN: 'discord-token',
  TWITCH_USERNAME: 'bot-user',
  TWITCH_CLIENT_ID: 'twitch-client-id',
  TWITCH_CLIENT_SECRET: 'twitch-client-secret',
  DB_USER: 'root',
  DB_PASSWORD: 'password',
  DB_NAME: 'testdb',
  SESSION_SECRET: 'a'.repeat(32),
  DISCORD_CLIENT_ID: 'discord-client-id',
  DISCORD_CLIENT_SECRET: 'discord-client-secret',
  DISCORD_CALLBACK_URL: 'http://localhost:3000/auth/discord/callback',
};

const originalEnv = { ...process.env };

/** Replaces process.env with the required baseline plus overrides (omitting keys set to undefined), then imports a fresh copy of config.ts. */
async function loadConfig(overrides: Record<string, string | undefined> = {}) {
  const merged: Record<string, string | undefined> = { ...REQUIRED_ENV, ...overrides };
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) next[key] = value;
  }
  process.env = next;
  vi.resetModules();
  return import('./config.js');
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('config — required env vars', () => {
  it('loads all required values when present', async () => {
    const config = await loadConfig();
    expect(config.DISCORD_TOKEN).toBe('discord-token');
    expect(config.TWITCH_USERNAME).toBe('bot-user');
    expect(config.TWITCH_CLIENT_ID).toBe('twitch-client-id');
    expect(config.TWITCH_CLIENT_SECRET).toBe('twitch-client-secret');
    expect(config.DB_USER).toBe('root');
    expect(config.DB_PASSWORD).toBe('password');
    expect(config.DB_NAME).toBe('testdb');
    expect(config.DISCORD_CLIENT_ID).toBe('discord-client-id');
    expect(config.DISCORD_CLIENT_SECRET).toBe('discord-client-secret');
    expect(config.DISCORD_CALLBACK_URL).toBe('http://localhost:3000/auth/discord/callback');
  });

  it.each([
    'DISCORD_TOKEN',
    'TWITCH_USERNAME',
    'TWITCH_CLIENT_ID',
    'TWITCH_CLIENT_SECRET',
    'DB_USER',
    'DB_PASSWORD',
    'DB_NAME',
    'DISCORD_CLIENT_ID',
    'DISCORD_CLIENT_SECRET',
    'DISCORD_CALLBACK_URL',
  ])('throws when %s is missing', async (missingVar) => {
    await expect(loadConfig({ [missingVar]: undefined })).rejects.toThrow(
      `Missing required environment variable: ${missingVar}`,
    );
  });

  it('throws when a required value is an empty string', async () => {
    await expect(loadConfig({ DB_USER: '' })).rejects.toThrow(
      'Missing required environment variable: DB_USER',
    );
  });
});

describe('config — DB_HOST / DB_PORT', () => {
  it('defaults DB_HOST to localhost when unset', async () => {
    const config = await loadConfig({ DB_HOST: undefined });
    expect(config.DB_HOST).toBe('localhost');
  });

  it('defaults DB_PORT to 3306 when unset', async () => {
    const config = await loadConfig({ DB_PORT: undefined });
    expect(config.DB_PORT).toBe(3306);
  });

  it('parses a valid DB_PORT', async () => {
    const config = await loadConfig({ DB_PORT: '3307' });
    expect(config.DB_PORT).toBe(3307);
  });

  it('throws for a non-numeric DB_PORT', async () => {
    await expect(loadConfig({ DB_PORT: 'not-a-number' })).rejects.toThrow(
      "Invalid DB_PORT: must be a whole number from 1 to 65535, got 'not-a-number'",
    );
  });

  it.each(['3306abc', '3306.5', '0', '65536', '-1'])('throws for an invalid DB_PORT %s instead of truncating it', async (value) => {
    await expect(loadConfig({ DB_PORT: value })).rejects.toThrow('Invalid DB_PORT');
  });

  it('treats a blank DB_PORT as unset', async () => {
    const config = await loadConfig({ DB_PORT: '  ' });
    expect(config.DB_PORT).toBe(3306);
  });
});

describe('config — parsePositiveIntEnv-backed values', () => {
  it('uses the default SFX_MAX_FILE_MB (10) when unset', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: undefined });
    expect(config.SFX_MAX_FILE_MB).toBe(10);
  });

  it('parses a valid positive integer for SFX_MAX_FILE_MB', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: '25' });
    expect(config.SFX_MAX_FILE_MB).toBe(25);
  });

  it('falls back to the default for a malformed value like "1024MB"', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: '1024MB' });
    expect(config.SFX_MAX_FILE_MB).toBe(10);
  });

  it('falls back to the default for a non-integer like "1.5"', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: '1.5' });
    expect(config.SFX_MAX_FILE_MB).toBe(10);
  });

  it('falls back to the default for zero', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: '0' });
    expect(config.SFX_MAX_FILE_MB).toBe(10);
  });

  it('falls back to the default for a negative value', async () => {
    const config = await loadConfig({ SFX_MAX_FILE_MB: '-5' });
    expect(config.SFX_MAX_FILE_MB).toBe(10);
  });

  it('defaults OVERLAY_MAX_FILE_MB to 500 when unset', async () => {
    const config = await loadConfig({ OVERLAY_MAX_FILE_MB: undefined });
    expect(config.OVERLAY_MAX_FILE_MB).toBe(500);
  });

  /** Total caps above any per-file limit, so only the ceiling can warn. */
  const ROOMY_CAPS = { OVERLAY_MAX_TOTAL_MB_PER_STREAMER: '9000', OVERLAY_LIBRARY_MAX_TOTAL_MB: '9000' };

  it('keeps an OVERLAY_MAX_FILE_MB at or under the 4095 MB ceiling as set, without a warning', async () => {
    warn.mockClear();
    const config = await loadConfig({ OVERLAY_MAX_FILE_MB: '4095', ...ROOMY_CAPS });
    expect(config.OVERLAY_MAX_FILE_MB).toBe(4095);
    expect(warn).not.toHaveBeenCalled();
  });

  it('clamps an OVERLAY_MAX_FILE_MB over the ceiling to 4095 and warns once, naming the value', async () => {
    warn.mockClear();
    const config = await loadConfig({ OVERLAY_MAX_FILE_MB: '4096', ...ROOMY_CAPS });
    expect(config.OVERLAY_MAX_FILE_MB).toBe(4095);
    expect(config.OVERLAY_MAX_FILE_MB_CEILING).toBe(4095);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('OVERLAY_MAX_FILE_MB=4096'));
  });

  it('keeps the largest allowed upload inside the INT UNSIGNED size column', async () => {
    const config = await loadConfig();
    expect(config.OVERLAY_MAX_FILE_MB_CEILING * 1024 * 1024).toBeLessThanOrEqual(4294967295);
    expect((config.OVERLAY_MAX_FILE_MB_CEILING + 1) * 1024 * 1024).toBeGreaterThan(4294967295);
  });

  it('defaults the overlay storage caps to 1024 MB per streamer and 10240 MB for the library when unset', async () => {
    const config = await loadConfig({ OVERLAY_MAX_TOTAL_MB_PER_STREAMER: undefined, OVERLAY_LIBRARY_MAX_TOTAL_MB: undefined });
    expect(config.OVERLAY_MAX_TOTAL_MB_PER_STREAMER).toBe(1024);
    expect(config.OVERLAY_LIBRARY_MAX_TOTAL_MB).toBe(10240);
  });

  it('warns for each total cap that a per-file limit is above', async () => {
    warn.mockClear();
    await loadConfig({ OVERLAY_MAX_FILE_MB: '500', OVERLAY_MAX_TOTAL_MB_PER_STREAMER: '400', OVERLAY_LIBRARY_MAX_TOTAL_MB: '300' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/OVERLAY_MAX_TOTAL_MB_PER_STREAMER=400: .* can't be stored for a streamer$/));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/OVERLAY_LIBRARY_MAX_TOTAL_MB=300: .* can't be published to the shared library$/));
  });

  it('does not warn when the per-file limit equals a total cap', async () => {
    warn.mockClear();
    await loadConfig({ OVERLAY_MAX_FILE_MB: '500', OVERLAY_MAX_TOTAL_MB_PER_STREAMER: '500', OVERLAY_LIBRARY_MAX_TOTAL_MB: '500' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads the overlay storage caps from their own environment variables', async () => {
    const config = await loadConfig({ OVERLAY_MAX_TOTAL_MB_PER_STREAMER: '2048', OVERLAY_LIBRARY_MAX_TOTAL_MB: '4096' });
    expect(config.OVERLAY_MAX_TOTAL_MB_PER_STREAMER).toBe(2048);
    expect(config.OVERLAY_LIBRARY_MAX_TOTAL_MB).toBe(4096);
  });

  it('falls back to the default overlay storage caps for values that aren\'t positive integers', async () => {
    const config = await loadConfig({ OVERLAY_MAX_TOTAL_MB_PER_STREAMER: '0', OVERLAY_LIBRARY_MAX_TOTAL_MB: '10GB' });
    expect(config.OVERLAY_MAX_TOTAL_MB_PER_STREAMER).toBe(1024);
    expect(config.OVERLAY_LIBRARY_MAX_TOTAL_MB).toBe(10240);
  });

  it('defaults COMPANION_MAX_SSE_PER_TOKEN to 3 when unset', async () => {
    const config = await loadConfig({ COMPANION_MAX_SSE_PER_TOKEN: undefined });
    expect(config.COMPANION_MAX_SSE_PER_TOKEN).toBe(3);
  });

  it('defaults COMPANION_MAX_SSE_PER_USER to 10 when unset', async () => {
    const config = await loadConfig({ COMPANION_MAX_SSE_PER_USER: undefined });
    expect(config.COMPANION_MAX_SSE_PER_USER).toBe(10);
  });

  it('defaults OVERLAY_MAX_SSE_PER_CHANNEL to 10 when unset', async () => {
    const config = await loadConfig({ OVERLAY_MAX_SSE_PER_CHANNEL: undefined });
    expect(config.OVERLAY_MAX_SSE_PER_CHANNEL).toBe(10);
  });

  it('defaults CHANNEL_POINTS_MAX_SSE_PER_STREAMER to 5 when unset', async () => {
    const config = await loadConfig({ CHANNEL_POINTS_MAX_SSE_PER_STREAMER: undefined });
    expect(config.CHANNEL_POINTS_MAX_SSE_PER_STREAMER).toBe(5);
  });

  it('defaults ALERT_MAX_IMAGE_MB to 10 when unset', async () => {
    const config = await loadConfig({ ALERT_MAX_IMAGE_MB: undefined });
    expect(config.ALERT_MAX_IMAGE_MB).toBe(10);
  });

  it('defaults ALERT_MAX_SOUND_MB to 5 when unset', async () => {
    const config = await loadConfig({ ALERT_MAX_SOUND_MB: undefined });
    expect(config.ALERT_MAX_SOUND_MB).toBe(5);
  });

  it('defaults ALERT_MAX_SSE_PER_CHANNEL to 10 when unset', async () => {
    const config = await loadConfig({ ALERT_MAX_SSE_PER_CHANNEL: undefined });
    expect(config.ALERT_MAX_SSE_PER_CHANNEL).toBe(10);
  });

  it('defaults SSE_MAX_TOTAL_CONNECTIONS to 500 when unset', async () => {
    const config = await loadConfig({ SSE_MAX_TOTAL_CONNECTIONS: undefined });
    expect(config.SSE_MAX_TOTAL_CONNECTIONS).toBe(500);
  });

  it('defaults DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER to 5 when unset', async () => {
    const config = await loadConfig({ DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER: undefined });
    expect(config.DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER).toBe(5);
  });

  it('defaults DASHBOARD_STATUS_MAX_SSE_PER_GUILD to 10 when unset', async () => {
    const config = await loadConfig({ DASHBOARD_STATUS_MAX_SSE_PER_GUILD: undefined });
    expect(config.DASHBOARD_STATUS_MAX_SSE_PER_GUILD).toBe(10);
  });

  it('defaults DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER to 5 when unset, and reads an override', async () => {
    expect((await loadConfig({ DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER: undefined })).DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER).toBe(5);
    expect((await loadConfig({ DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER: '2' })).DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER).toBe(2);
  });
});

describe('config — GLOBAL_COOLDOWN_MS', () => {
  it('defaults to 3000 when unset', async () => {
    const config = await loadConfig({ GLOBAL_COOLDOWN_MS: undefined });
    expect(config.GLOBAL_COOLDOWN_MS).toBe(3000);
  });

  it('parses a valid value', async () => {
    const config = await loadConfig({ GLOBAL_COOLDOWN_MS: '5000' });
    expect(config.GLOBAL_COOLDOWN_MS).toBe(5000);
  });

  it('throws for a non-numeric value', async () => {
    await expect(loadConfig({ GLOBAL_COOLDOWN_MS: 'soon' })).rejects.toThrow(
      `Invalid GLOBAL_COOLDOWN_MS: must be a whole number from 0 to ${Number.MAX_SAFE_INTEGER}, got 'soon'`,
    );
  });

  it('accepts 0 (no cooldown)', async () => {
    const config = await loadConfig({ GLOBAL_COOLDOWN_MS: '0' });
    expect(config.GLOBAL_COOLDOWN_MS).toBe(0);
  });

  it.each(['-500', '3000ms', '1.5'])('throws for an invalid value %s', async (value) => {
    await expect(loadConfig({ GLOBAL_COOLDOWN_MS: value })).rejects.toThrow('Invalid GLOBAL_COOLDOWN_MS');
  });
});

describe('config — WEB_HOST', () => {
  it('defaults to loopback when unset', async () => {
    const config = await loadConfig({ WEB_HOST: undefined });
    expect(config.WEB_HOST).toBe('127.0.0.1');
  });

  it('defaults to loopback when blank', async () => {
    const config = await loadConfig({ WEB_HOST: '   ' });
    expect(config.WEB_HOST).toBe('127.0.0.1');
  });

  it('uses the configured interface, trimmed', async () => {
    const config = await loadConfig({ WEB_HOST: ' 10.0.0.5 ' });
    expect(config.WEB_HOST).toBe('10.0.0.5');
  });
});

describe('config — WEB_PORT', () => {
  it('defaults to 3000 when unset', async () => {
    const config = await loadConfig({ WEB_PORT: undefined });
    expect(config.WEB_PORT).toBe(3000);
  });

  it('parses a valid value', async () => {
    const config = await loadConfig({ WEB_PORT: '8080' });
    expect(config.WEB_PORT).toBe(8080);
  });

  it('throws for a non-numeric value', async () => {
    await expect(loadConfig({ WEB_PORT: 'nope' })).rejects.toThrow(
      "Invalid WEB_PORT: must be a whole number from 1 to 65535, got 'nope'",
    );
  });

  it.each(['8080x', '0', '70000'])('throws for an invalid value %s', async (value) => {
    await expect(loadConfig({ WEB_PORT: value })).rejects.toThrow('Invalid WEB_PORT');
  });
});

describe('config — SESSION_SECRET', () => {
  it('throws when left as the placeholder value', async () => {
    await expect(loadConfig({ SESSION_SECRET: '__REQUIRED_GENERATE_LONG_RANDOM_SECRET__' })).rejects.toThrow(
      'SESSION_SECRET has not been set',
    );
  });

  it('throws when shorter than 32 characters', async () => {
    await expect(loadConfig({ SESSION_SECRET: 'short-secret' })).rejects.toThrow(
      'SESSION_SECRET must be at least 32 characters long',
    );
  });

  it('accepts a secret exactly 32 characters long', async () => {
    const config = await loadConfig({ SESSION_SECRET: 'b'.repeat(32) });
    expect(config.SESSION_SECRET).toBe('b'.repeat(32));
  });
});

describe('config — PUBLIC_URL', () => {
  it('derives the origin from DISCORD_CALLBACK_URL, dropping path/query', async () => {
    const config = await loadConfig({
      DISCORD_CALLBACK_URL: 'https://example.com:8443/auth/discord/callback?foo=bar',
    });
    expect(config.PUBLIC_URL).toBe('https://example.com:8443');
  });
});

describe('config — Twitch EventSub / encryption settings', () => {
  it('defaults TWITCH_EVENTSUB_REDIRECT_URI to an empty string when unset', async () => {
    const config = await loadConfig({ TWITCH_EVENTSUB_REDIRECT_URI: undefined });
    expect(config.TWITCH_EVENTSUB_REDIRECT_URI).toBe('');
  });

  it('passes through TWITCH_EVENTSUB_REDIRECT_URI when set', async () => {
    const config = await loadConfig({ TWITCH_EVENTSUB_REDIRECT_URI: 'https://example.com/callback' });
    expect(config.TWITCH_EVENTSUB_REDIRECT_URI).toBe('https://example.com/callback');
  });

  it('defaults TWITCH_BOT_OAUTH_REDIRECT_URI to an empty string when unset', async () => {
    const config = await loadConfig({ TWITCH_BOT_OAUTH_REDIRECT_URI: undefined });
    expect(config.TWITCH_BOT_OAUTH_REDIRECT_URI).toBe('');
  });

  it('passes through TWITCH_BOT_OAUTH_REDIRECT_URI when set', async () => {
    const config = await loadConfig({ TWITCH_BOT_OAUTH_REDIRECT_URI: 'https://example.com/auth/twitch/bot/callback' });
    expect(config.TWITCH_BOT_OAUTH_REDIRECT_URI).toBe('https://example.com/auth/twitch/bot/callback');
  });

  it('defaults EVENTSUB_TOKEN_SECRET to an empty string when unset', async () => {
    const config = await loadConfig({ EVENTSUB_TOKEN_SECRET: undefined });
    expect(config.EVENTSUB_TOKEN_SECRET).toBe('');
  });

  it('passes through EVENTSUB_TOKEN_SECRET when set', async () => {
    const config = await loadConfig({ EVENTSUB_TOKEN_SECRET: 'f'.repeat(64) });
    expect(config.EVENTSUB_TOKEN_SECRET).toBe('f'.repeat(64));
  });

  it('throws at startup when EVENTSUB_TOKEN_SECRET is the wrong length', async () => {
    await expect(loadConfig({ EVENTSUB_TOKEN_SECRET: 'f'.repeat(63) })).rejects.toThrow(
      'EVENTSUB_TOKEN_SECRET must be exactly 64 hex characters (32 bytes)',
    );
  });

  it('throws at startup when EVENTSUB_TOKEN_SECRET contains non-hex characters', async () => {
    await expect(loadConfig({ EVENTSUB_TOKEN_SECRET: 'z'.repeat(64) })).rejects.toThrow(
      'EVENTSUB_TOKEN_SECRET must be exactly 64 hex characters (32 bytes)',
    );
  });

  it('defaults EVENTSUB_TOKEN_SECRET_PREVIOUS to an empty string when unset', async () => {
    const config = await loadConfig({ EVENTSUB_TOKEN_SECRET_PREVIOUS: undefined });
    expect(config.EVENTSUB_TOKEN_SECRET_PREVIOUS).toBe('');
  });

  it('passes through EVENTSUB_TOKEN_SECRET_PREVIOUS alongside the active key', async () => {
    const config = await loadConfig({ EVENTSUB_TOKEN_SECRET: 'f'.repeat(64), EVENTSUB_TOKEN_SECRET_PREVIOUS: 'e'.repeat(64) });
    expect(config.EVENTSUB_TOKEN_SECRET_PREVIOUS).toBe('e'.repeat(64));
  });

  it('throws at startup when EVENTSUB_TOKEN_SECRET_PREVIOUS is malformed', async () => {
    await expect(
      loadConfig({ EVENTSUB_TOKEN_SECRET: 'f'.repeat(64), EVENTSUB_TOKEN_SECRET_PREVIOUS: 'e'.repeat(63) }),
    ).rejects.toThrow('EVENTSUB_TOKEN_SECRET_PREVIOUS must be exactly 64 hex characters (32 bytes)');
  });

  it('throws at startup when EVENTSUB_TOKEN_SECRET_PREVIOUS is set without an active key', async () => {
    await expect(
      loadConfig({ EVENTSUB_TOKEN_SECRET: undefined, EVENTSUB_TOKEN_SECRET_PREVIOUS: 'e'.repeat(64) }),
    ).rejects.toThrow('EVENTSUB_TOKEN_SECRET_PREVIOUS is set but EVENTSUB_TOKEN_SECRET is not');
  });
});

describe('config — SFX/OVERLAY folder defaults', () => {
  it('defaults SFX_FOLDER and OVERLAY_FOLDER when unset', async () => {
    const config = await loadConfig({ SFX_FOLDER: undefined, OVERLAY_FOLDER: undefined });
    expect(config.SFX_FOLDER).toBe('./sfx');
    expect(config.OVERLAY_FOLDER).toBe('./overlay-videos');
  });

  it.each(['', '   '])('uses the defaults for blank upload folder settings (%j), as the systemd installer does', async (blank) => {
    const config = await loadConfig({ SFX_FOLDER: blank, OVERLAY_FOLDER: blank, ALERT_ASSETS_FOLDER: blank });
    expect(config.SFX_FOLDER).toBe('./sfx');
    expect(config.OVERLAY_FOLDER).toBe('./overlay-videos');
    expect(config.ALERT_ASSETS_FOLDER).toBe('./alert-assets');
  });

  it('trims spaces around an upload folder setting', async () => {
    const config = await loadConfig({ OVERLAY_FOLDER: ' /srv/videos ' });
    expect(config.OVERLAY_FOLDER).toBe('/srv/videos');
  });

  it('passes through SFX_FOLDER and OVERLAY_FOLDER when set', async () => {
    const config = await loadConfig({ SFX_FOLDER: '/custom/sfx', OVERLAY_FOLDER: '/custom/overlay' });
    expect(config.SFX_FOLDER).toBe('/custom/sfx');
    expect(config.OVERLAY_FOLDER).toBe('/custom/overlay');
  });

  it('defaults ALERT_ASSETS_FOLDER when unset', async () => {
    const config = await loadConfig({ ALERT_ASSETS_FOLDER: undefined });
    expect(config.ALERT_ASSETS_FOLDER).toBe('./alert-assets');
  });

  it('passes through ALERT_ASSETS_FOLDER when set', async () => {
    const config = await loadConfig({ ALERT_ASSETS_FOLDER: '/custom/alerts' });
    expect(config.ALERT_ASSETS_FOLDER).toBe('/custom/alerts');
  });
});

describe('config — DISCORD_AUTO_PROVISION_GUILD_IDS', () => {
  it('is empty when unset, so no guild is auto-provisioned', async () => {
    const config = await loadConfig({ DISCORD_AUTO_PROVISION_GUILD_IDS: undefined });
    expect(config.DISCORD_AUTO_PROVISION_GUILD_IDS.size).toBe(0);
  });

  it('parses a comma-separated list, trimming spaces and ignoring blank entries', async () => {
    const config = await loadConfig({ DISCORD_AUTO_PROVISION_GUILD_IDS: ' 123456789012345678 ,, 98765432109876543210 ' });
    expect([...config.DISCORD_AUTO_PROVISION_GUILD_IDS]).toEqual(['123456789012345678', '98765432109876543210']);
  });

  it.each(['my-server', '1234', '123456789012345678x'])('throws for an entry that is not a Discord server ID (%s)', async (value) => {
    await expect(loadConfig({ DISCORD_AUTO_PROVISION_GUILD_IDS: `123456789012345678,${value}` })).rejects.toThrow(
      `Invalid DISCORD_AUTO_PROVISION_GUILD_IDS: '${value}' is not a Discord server ID`,
    );
  });
});

describe('config — VAPID / Web Push', () => {
  const PUBLIC_KEY = 'B'.repeat(87);
  const PRIVATE_KEY = 'a'.repeat(43);
  const GOOD = { VAPID_PUBLIC_KEY: PUBLIC_KEY, VAPID_PRIVATE_KEY: PRIVATE_KEY, VAPID_SUBJECT: 'mailto:owner@example.com' };

  beforeEach(() => {
    warn.mockClear();
  });

  it('is off without a warning when none of the three settings is set', async () => {
    const config = await loadConfig();
    expect(config.WEB_PUSH_ENABLED).toBe(false);
    expect(config.VAPID_PUBLIC_KEY).toBe('');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['mailto:owner@example.com', 'https://example.com/contact'])('turns on with all three set and subject %s', async (subject) => {
    const config = await loadConfig({ ...GOOD, VAPID_SUBJECT: subject });
    expect(config.WEB_PUSH_ENABLED).toBe(true);
    expect(config.VAPID_PUBLIC_KEY).toBe(PUBLIC_KEY);
    expect(config.VAPID_PRIVATE_KEY).toBe(PRIVATE_KEY);
    expect(config.VAPID_SUBJECT).toBe(subject);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'])('stays off and warns naming %s when only it is missing', async (name) => {
    const config = await loadConfig({ ...GOOD, [name]: undefined });
    expect(config.WEB_PUSH_ENABLED).toBe(false);
    expect(config.VAPID_PRIVATE_KEY).toBe('');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(name);
  });

  it('registers the details with web-push when push is on', async () => {
    const webpush = (await import('web-push')).default;
    const spy = vi.spyOn(webpush, 'setVapidDetails');
    await loadConfig(GOOD);
    expect(spy).toHaveBeenCalledWith(GOOD.VAPID_SUBJECT, PUBLIC_KEY, PRIVATE_KEY);
    spy.mockRestore();
  });

  it('stays off and warns when web-push rejects settings that pass the format checks', async () => {
    vi.doMock('web-push', () => ({ default: { setVapidDetails: () => { throw new Error('Vapid public key is invalid'); } } }));
    try {
      const config = await loadConfig(GOOD);
      expect(config.WEB_PUSH_ENABLED).toBe(false);
      expect(config.VAPID_PUBLIC_KEY).toBe('');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('web-push rejected');
    } finally {
      vi.doUnmock('web-push');
    }
  });

  it('treats blank values as unset', async () => {
    const config = await loadConfig({ ...GOOD, VAPID_SUBJECT: '   ' });
    expect(config.WEB_PUSH_ENABLED).toBe(false);
    expect(warn.mock.calls[0]![0]).toContain('VAPID_SUBJECT');
  });

  it.each([
    ['VAPID_PUBLIC_KEY', 'too-short'],
    ['VAPID_PRIVATE_KEY', 'not+url/safe'.padEnd(43, 'a')],
    ['VAPID_SUBJECT', 'http://example.com'],
    ['VAPID_SUBJECT', 'owner@example.com'],
    ['VAPID_SUBJECT', 'mailto:no-at-sign'],
  ])('stays off and warns without echoing the value when %s is %s', async (name, value) => {
    const config = await loadConfig({ ...GOOD, [name]: value });
    expect(config.WEB_PUSH_ENABLED).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(name);
    expect(warn.mock.calls[0]![0]).not.toContain(value);
  });
});

describe('config — Tiltify', () => {
  it.each([
    ['both credentials', 'id', 'secret', true],
    ['only the id', 'id', undefined, false],
    ['only the secret', undefined, 'secret', false],
    ['neither', undefined, undefined, false],
  ])('with %s, sets TILTIFY_ENABLED', async (_label, id, secret, enabled) => {
    const config = await loadConfig({ TILTIFY_CLIENT_ID: id, TILTIFY_CLIENT_SECRET: secret });
    expect(config.TILTIFY_ENABLED).toBe(enabled);
  });
});
