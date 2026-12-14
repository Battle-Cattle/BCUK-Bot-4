import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { fromBit } from './utils';

// ─── Types ───────────────────────────────────────────────────────────────────

/** Chat roles `!clip` can be limited to, lowest first. The broadcaster is always allowed. */
export const CLIP_ROLES = ['everyone', 'subscriber', 'moderator'] as const;

/** One of {@link CLIP_ROLES}. */
export type ClipRole = (typeof CLIP_ROLES)[number];

/** A guild's settings for the Twitch `!clip` command. */
export interface DbClipConfig {
  /** When false, `!clip` does nothing in the guild's channels. */
  enabled: boolean;
  /** Lowest chat role allowed to use `!clip`. */
  min_role: ClipRole;
  /** Discord text channel each created clip is posted to, or null to post nothing. BIGINT, so a string. */
  discord_channel_id: string | null;
}

/** What a guild with no `guild_clip_config` row gets: the behaviour before the setting existed. */
export const DEFAULT_CLIP_CONFIG: Readonly<DbClipConfig> = {
  enabled: true,
  min_role: 'everyone',
  discord_channel_id: null,
};

/** A streamer's guild and that guild's clip settings. */
export interface StreamerClipConfig extends DbClipConfig {
  /** Discord snowflake of the guild the streamer belongs to. */
  guild_id: string;
}

// ─── Row mapper ───────────────────────────────────────────────────────────────

/**
 * Maps a (possibly LEFT-JOINed, so possibly all-NULL) `guild_clip_config` row to a {@link DbClipConfig}.
 * @param row - Raw row from mysql2; the config columns are NULL when the guild has no row.
 * @returns The stored settings, or {@link DEFAULT_CLIP_CONFIG} when the columns are NULL.
 */
function mapClipConfig(row: mysql.RowDataPacket): DbClipConfig {
  if (row.enabled === null || row.enabled === undefined) return { ...DEFAULT_CLIP_CONFIG };
  return {
    enabled: fromBit(row.enabled),
    min_role: CLIP_ROLES.includes(row.min_role) ? row.min_role : DEFAULT_CLIP_CONFIG.min_role,
    discord_channel_id: row.discord_channel_id === null ? null : String(row.discord_channel_id),
  };
}

// ─── Queries ─────────────────────────────────────────────────────────────────

/**
 * Reads the clip settings that apply to a streamer's channel: their guild's row, or the defaults
 * when the guild has none. A streamer belongs to exactly one guild (streamer → stream_group → guild).
 * @param streamerId - `streamer.id` of the channel's streamer.
 * @returns The streamer's guild and its settings, or null when no streamer has that ID.
 */
export async function getClipConfigForStreamer(streamerId: number): Promise<StreamerClipConfig | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT g.guild_id, c.enabled, c.min_role, c.discord_channel_id
     FROM streamer s
     JOIN stream_group g ON g.id = s.group_id
     LEFT JOIN guild_clip_config c ON c.guild_id = g.guild_id
     WHERE s.id = ?`,
    [streamerId],
  );
  const row = rows[0];
  return row ? { guild_id: String(row.guild_id), ...mapClipConfig(row) } : null;
}

/**
 * Reads a guild's clip settings for the Streams page.
 * @param guildId - Discord snowflake of the guild.
 * @returns The guild's settings, or {@link DEFAULT_CLIP_CONFIG} when it has no row.
 */
export async function getClipConfigForGuild(guildId: string): Promise<DbClipConfig> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT enabled, min_role, discord_channel_id FROM guild_clip_config WHERE guild_id = ?',
    [guildId],
  );
  const row = rows[0];
  return row ? mapClipConfig(row) : { ...DEFAULT_CLIP_CONFIG };
}

/**
 * Saves a guild's clip settings, creating its row on first save.
 * @param guildId - Discord snowflake of the guild.
 * @param config - The settings to store; a null channel stops Discord posts.
 */
export async function upsertClipConfig(guildId: string, config: DbClipConfig): Promise<void> {
  await getPool().execute(
    `INSERT INTO guild_clip_config (guild_id, enabled, min_role, discord_channel_id)
     VALUES (?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE enabled = new_row.enabled, min_role = new_row.min_role,
       discord_channel_id = new_row.discord_channel_id`,
    [guildId, config.enabled ? 1 : 0, config.min_role, config.discord_channel_id],
  );
}
