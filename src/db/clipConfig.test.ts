import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  getClipConfigForStreamer,
  getClipConfigForGuild,
  upsertClipConfig,
  DEFAULT_CLIP_CONFIG,
} from './clipConfig';
import { makeMockPool, type MockPool } from '../test-utils/mockMysqlPool';

let pool: MockPool;

beforeEach(() => {
  vi.clearAllMocks();
  pool = makeMockPool();
  vi.mocked(getPool).mockReturnValue(pool as never);
});

describe('DEFAULT_CLIP_CONFIG', () => {
  it('keeps !clip as it was before the setting existed: enabled, open to everyone, no Discord post', () => {
    expect(DEFAULT_CLIP_CONFIG).toEqual({ enabled: true, min_role: 'everyone', discord_channel_id: null });
  });
});

describe('getClipConfigForStreamer', () => {
  it('returns null when no streamer has that ID', async () => {
    pool.execute.mockResolvedValueOnce([[], []]);
    await expect(getClipConfigForStreamer(9)).resolves.toBeNull();
    expect(pool.execute.mock.calls[0]![1]).toEqual([9]);
  });

  it('resolves the guild through the streamer\'s group and LEFT JOINs the config', async () => {
    pool.execute.mockResolvedValueOnce([[{ guild_id: 1, enabled: null, min_role: null, discord_channel_id: null }], []]);
    await getClipConfigForStreamer(3);
    const sql = pool.execute.mock.calls[0]![0] as string;
    expect(sql).toContain('JOIN stream_group g ON g.id = s.group_id');
    expect(sql).toContain('LEFT JOIN guild_clip_config c ON c.guild_id = g.guild_id');
  });

  it('gives the defaults, with the guild ID as a string, when the guild has no row', async () => {
    pool.execute.mockResolvedValueOnce([[{ guild_id: '123456789012345678', enabled: null, min_role: null, discord_channel_id: null }], []]);
    await expect(getClipConfigForStreamer(3)).resolves.toEqual({ guild_id: '123456789012345678', ...DEFAULT_CLIP_CONFIG });
  });

  it('maps a stored row, keeping the channel snowflake a string', async () => {
    pool.execute.mockResolvedValueOnce([
      [{ guild_id: '1', enabled: 0, min_role: 'moderator', discord_channel_id: '987654321098765432' }],
      [],
    ]);
    await expect(getClipConfigForStreamer(3)).resolves.toEqual({
      guild_id: '1', enabled: false, min_role: 'moderator', discord_channel_id: '987654321098765432',
    });
  });

  it('falls back to everyone for a role value the code does not know', async () => {
    pool.execute.mockResolvedValueOnce([[{ guild_id: '1', enabled: 1, min_role: 'vip', discord_channel_id: null }], []]);
    const config = await getClipConfigForStreamer(3);
    expect(config?.min_role).toBe('everyone');
    expect(config?.enabled).toBe(true);
  });
});

describe('getClipConfigForGuild', () => {
  it('gives the defaults when the guild has no row', async () => {
    pool.execute.mockResolvedValueOnce([[], []]);
    await expect(getClipConfigForGuild('1')).resolves.toEqual(DEFAULT_CLIP_CONFIG);
    expect(pool.execute.mock.calls[0]![1]).toEqual(['1']);
  });

  it('maps the stored row', async () => {
    pool.execute.mockResolvedValueOnce([[{ enabled: 1, min_role: 'subscriber', discord_channel_id: '42' }], []]);
    await expect(getClipConfigForGuild('1')).resolves.toEqual({ enabled: true, min_role: 'subscriber', discord_channel_id: '42' });
  });

  it('returns a copy, so a caller changing it cannot change the defaults', async () => {
    pool.execute.mockResolvedValueOnce([[], []]);
    const config = await getClipConfigForGuild('1');
    config.enabled = false;
    expect(DEFAULT_CLIP_CONFIG.enabled).toBe(true);
  });
});

describe('upsertClipConfig', () => {
  it('upserts with the row-alias form, writing the flag as 0/1 and a null channel as NULL', async () => {
    await upsertClipConfig('77', { enabled: false, min_role: 'subscriber', discord_channel_id: null });
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('AS new_row');
    expect(sql).not.toContain('VALUES(');
    expect(params).toEqual(['77', 0, 'subscriber', null]);
  });

  it('passes the channel snowflake through as a string', async () => {
    await upsertClipConfig('77', { enabled: true, min_role: 'everyone', discord_channel_id: '555' });
    expect(pool.execute.mock.calls[0]![1]).toEqual(['77', 1, 'everyone', '555']);
  });
});
