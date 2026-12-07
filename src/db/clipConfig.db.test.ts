import { describe, it, expect } from 'vitest';
import { getPool } from './pool';
import { getClipConfigForStreamer, getClipConfigForGuild, upsertClipConfig, DEFAULT_CLIP_CONFIG } from './clipConfig';
import { insertRow } from '../test-utils/realDbRows';

// The `!clip` settings against a real MySQL (npm run test:db): the streamer → group → guild join,
// the LEFT JOIN defaults, the ENUM column and the row-alias upsert, which a mocked pool can't show.

/**
 * Creates a streamer (with its group and guild) and reads its guild's ID back.
 * @returns The streamer's ID and its guild's Discord snowflake as a string.
 */
async function streamerWithGuild(): Promise<{ streamerId: number; guildId: string }> {
  const streamerId = Number((await insertRow('streamer')).id);
  const config = await getClipConfigForStreamer(streamerId);
  if (!config) throw new Error('the streamer row just inserted was not found');
  return { streamerId, guildId: config.guild_id };
}

describe('guild_clip_config (real MySQL)', () => {
  it('gives a streamer whose guild has no row the defaults, and null for an unknown streamer', async () => {
    const { streamerId, guildId } = await streamerWithGuild();
    await expect(getClipConfigForStreamer(streamerId)).resolves.toEqual({ guild_id: guildId, ...DEFAULT_CLIP_CONFIG });
    await expect(getClipConfigForGuild(guildId)).resolves.toEqual(DEFAULT_CLIP_CONFIG);
    await expect(getClipConfigForStreamer(2_000_000_000)).resolves.toBeNull();
  });

  it('stores the settings, updates them in place and returns them for the streamer and the guild', async () => {
    const { streamerId, guildId } = await streamerWithGuild();
    await upsertClipConfig(guildId, { enabled: false, min_role: 'subscriber', discord_channel_id: '800000000000000001' });
    await expect(getClipConfigForGuild(guildId)).resolves.toEqual({
      enabled: false, min_role: 'subscriber', discord_channel_id: '800000000000000001',
    });

    await upsertClipConfig(guildId, { enabled: true, min_role: 'moderator', discord_channel_id: null });
    await expect(getClipConfigForStreamer(streamerId)).resolves.toEqual({
      guild_id: guildId, enabled: true, min_role: 'moderator', discord_channel_id: null,
    });
    const [rows] = await getPool().execute<import('mysql2/promise').RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM guild_clip_config WHERE guild_id = ?', [guildId],
    );
    expect(Number(rows[0]!.n)).toBe(1); // COUNT(*) of one guild's rows: a bounded small number
  });

  it('refuses a role the ENUM does not list', async () => {
    const { guildId } = await streamerWithGuild();
    await expect(
      getPool().execute('INSERT INTO guild_clip_config (guild_id, min_role) VALUES (?, ?)', [guildId, 'vip']),
    ).rejects.toThrow();
  });
});
