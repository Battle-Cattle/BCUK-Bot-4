import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { fromBit } from './utils';
import { EVENTSUB_TOKEN_SECRET, EVENTSUB_TOKEN_SECRET_PREVIOUS } from '../shared/config';
import { encryptToken, decryptToken } from '../shared/crypto';

export interface EventSubConfig {
  follow_enabled: boolean;
  follow_message: string;
  sub_enabled: boolean;
  sub_message: string;
  resub_message: string;
  giftsub_message: string;
  raid_enabled: boolean;
  raid_message: string;
  raid_shoutout_enabled: boolean;
}

export interface DbStreamerEventSub {
  id: number;
  discord_id: string;
  twitch_name: string | null;
  twitch_user_id: string | null;
  eventsub_access_token: string | null;
  eventsub_refresh_token: string | null;
  eventsub_token_expiry: string | null;
  /** Scopes Twitch granted on the stored token, or null when not known yet (never read null as "none"). */
  eventsub_token_scopes: string[] | null;
  config: EventSubConfig | null;
}

/**
 * Maps a raw `streamer_event_config` row to an {@link EventSubConfig}.
 * @param r - Row selected from `streamer_event_config`.
 * @returns The mapped event config.
 */
function mapConfig(r: mysql.RowDataPacket): EventSubConfig {
  return {
    follow_enabled: fromBit(r.follow_enabled),
    follow_message: r.follow_message,
    sub_enabled: fromBit(r.sub_enabled),
    sub_message: r.sub_message,
    resub_message: r.resub_message,
    giftsub_message: r.giftsub_message,
    raid_enabled: fromBit(r.raid_enabled),
    raid_message: r.raid_message,
    raid_shoutout_enabled: fromBit(r.raid_shoutout_enabled),
  };
}

/**
 * Decrypts a stored token value, treating a missing secret or a decryption failure (corrupted
 * data or wrong key) as an absent token rather than throwing.
 * @param value Encrypted token value, or null.
 * @returns The decrypted token, or null if `value` is null, the secret is unset, or decryption fails.
 */
function maybeDecrypt(value: string | null): string | null {
  if (!value) return null;
  if (!EVENTSUB_TOKEN_SECRET) return null; // secret absent — treat stored value as unusable
  try {
    return decryptToken(value, EVENTSUB_TOKEN_SECRET, EVENTSUB_TOKEN_SECRET_PREVIOUS);
  } catch {
    return null; // corrupted or wrong key — treat as missing
  }
}

/**
 * Maps a joined streamer/user/event-config row to a {@link DbStreamerEventSub}, decrypting tokens.
 * @param r - Joined row of `streamer`, `user` and `streamer_event_config` columns.
 * @returns The mapped streamer, with its OAuth tokens decrypted.
 */
function mapStreamerEventSub(r: mysql.RowDataPacket): DbStreamerEventSub {
  return {
    id: r.id,
    discord_id: String(r.discord_id),
    twitch_name: r.twitch_name ?? null,
    twitch_user_id: r.twitch_user_id ?? null,
    eventsub_access_token: maybeDecrypt(r.eventsub_access_token ?? null),
    eventsub_refresh_token: maybeDecrypt(r.eventsub_refresh_token ?? null),
    eventsub_token_expiry: r.eventsub_token_expiry != null ? String(r.eventsub_token_expiry) : null,
    eventsub_token_scopes: r.eventsub_token_scopes != null ? parseStoredScopes(String(r.eventsub_token_scopes)) : null,
    config: r.follow_enabled != null ? mapConfig(r) : null,
  };
}

const EVENT_SUB_SELECT = `
  s.id, s.discord_id, u.twitch_name,
  s.twitch_user_id,
  s.eventsub_access_token, s.eventsub_refresh_token, s.eventsub_token_expiry, s.eventsub_token_scopes,
  c.follow_enabled, c.follow_message,
  c.sub_enabled, c.sub_message, c.resub_message, c.giftsub_message,
  c.raid_enabled, c.raid_message, c.raid_shoutout_enabled`;

/**
 * Return all Twitch-bot-enabled streamers with their EventSub OAuth tokens and event config.
 * @returns Every Twitch-bot-enabled streamer with tokens and event config.
 */
export async function getAllEventSubStreamers(): Promise<DbStreamerEventSub[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE u.is_twitch_bot_enabled = 1
     ORDER BY u.twitch_name`,
  );
  return rows.map(mapStreamerEventSub);
}

/**
 * Returns whether each Twitch-bot-enabled streamer in a guild has connected Twitch for EventSub,
 * without reading their OAuth tokens. For pages that only show a connected/not-connected badge:
 * unlike {@link getAllEventSubStreamers}, it never decrypts a token, so no plaintext token
 * reaches a view's locals, and it only covers the guild's own streamers.
 *
 * "Connected" means a stored access token, as the disconnect route clears it. A stored token
 * that no longer decrypts still counts, so an Admin can still disconnect it.
 *
 * @param guildId - Discord snowflake of the guild whose stream groups to read.
 * @returns Connected flag keyed by `streamer.id`; streamers without the Twitch bot enabled are absent.
 */
export async function getEventSubConnectionStatusForGuild(guildId: string): Promise<Map<number, boolean>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.id, s.eventsub_access_token IS NOT NULL AS connected
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     JOIN stream_group g ON g.id = s.group_id
     WHERE g.guild_id = ? AND u.is_twitch_bot_enabled = 1`,
    [guildId],
  );
  return new Map(rows.map((r) => [Number(r.id), Number(r.connected) === 1]));
}

/** A streamer the offline reward pause (#1485) has to look at: the switch is on, or the bot has rewards of theirs paused. */
export interface DbOfflinePauseStreamer extends DbStreamerEventSub {
  /** Whether the streamer's master switch for pausing rewards while offline is on. */
  pause_rewards_offline: boolean;
  /** Whether the streamer's Twitch bot is enabled; a disabled one is still listed while rewards of theirs are paused. */
  bot_enabled: boolean;
}

/**
 * Lists the streamers whose rewards the offline pause may need to touch: those with the switch on, and those with a
 * reward the bot still has paused (so switching the pause off, or disabling the Twitch bot, doesn't strand them).
 * Unlike {@link getAllEventSubStreamers} it doesn't drop a streamer whose Twitch bot is disabled.
 * @returns The streamers, with their EventSub tokens, the switch and the bot flag.
 */
export async function listOfflinePauseStreamers(): Promise<DbOfflinePauseStreamer[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}, s.pause_rewards_offline, u.is_twitch_bot_enabled
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE s.pause_rewards_offline = 1
        OR EXISTS (SELECT 1 FROM reward_offline_pause p WHERE p.streamer_id = s.id AND p.paused_by_bot = 1)`,
  );
  return rows.map((r) => ({ ...mapStreamerEventSub(r), pause_rewards_offline: fromBit(r.pause_rewards_offline), bot_enabled: fromBit(r.is_twitch_bot_enabled) }));
}

/**
 * Lists the ids of a guild's streamers that a removal or disconnect would affect, so another guild's can never be named.
 * @param guildId - Guild the caller is acting in.
 * @param target - One streamer, or every streamer of one stream group.
 * @returns The matching `streamer.id`s; empty when the target isn't in the guild.
 */
export async function listGuildStreamerIds(guildId: string, target: { streamerId: number } | { groupId: number }): Promise<number[]> {
  const [column, id] = 'streamerId' in target ? ['s.id', target.streamerId] : ['s.group_id', target.groupId];
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.id FROM streamer s JOIN stream_group g ON g.id = s.group_id WHERE ${column} = ? AND g.guild_id = ?`,
    [id, guildId],
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Look up a streamer by their Discord snowflake ID. Returns null if not found.
 *
 * @param discordId - Discord user snowflake to search for.
 * @returns The streamer, or null when no streamer has that Discord ID.
 */
export async function getStreamerByDiscordId(discordId: string): Promise<DbStreamerEventSub | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE s.discord_id = ?`,
    [discordId],
  );
  return rows[0] ? mapStreamerEventSub(rows[0]) : null;
}

/**
 * Look up a streamer by their DB row ID. Returns null if not found.
 *
 * @param id - Primary key of the `streamer` row.
 * @returns The streamer, or null when no row has that ID.
 */
export async function getStreamerById(id: number): Promise<DbStreamerEventSub | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE s.id = ?`,
    [id],
  );
  return rows[0] ? mapStreamerEventSub(rows[0]) : null;
}

/**
 * Look up a streamer by their Twitch numeric user ID (as stored when they connected Twitch).
 * Returns null if not found.
 *
 * @param twitchUserId - Twitch user ID to search for.
 * @returns The streamer, or null when no streamer has that Twitch user ID.
 */
export async function getStreamerByTwitchUserId(twitchUserId: string): Promise<DbStreamerEventSub | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE s.twitch_user_id = ?`,
    [twitchUserId],
  );
  return rows[0] ? mapStreamerEventSub(rows[0]) : null;
}

/** The OAuth token fields {@link saveStreamerToken} persists. */
export interface StreamerTokenInput {
  /** Twitch user ID the tokens belong to. */
  twitchUserId: string;
  /** OAuth access token (encrypted before storage). */
  accessToken: string;
  /** OAuth refresh token (encrypted before storage). */
  refreshToken: string;
  /** Token expiry as Unix epoch milliseconds, or null if unknown. */
  expiryMs: number | null;
  /** Scopes Twitch granted on this token. `undefined` leaves the stored scopes as they are (a refresh whose response lists none); null or a list replaces them (null: not known). */
  scopes?: readonly string[] | null;
}

/**
 * Turns a granted-scope list into the sorted, de-duplicated, space-separated form stored in `eventsub_token_scopes`.
 * @param scopes - Scopes Twitch granted.
 * @returns The stored text; an empty string for an empty list.
 */
export function formatStoredScopes(scopes: readonly string[]): string {
  return [...new Set(scopes.filter((s) => s !== ''))].sort().join(' ');
}

/**
 * Reads the stored `eventsub_token_scopes` text back into a list.
 * @param stored - Text from the `eventsub_token_scopes` column.
 * @returns The scopes it lists; an empty list for an empty string.
 */
function parseStoredScopes(stored: string): string[] {
  return stored.split(' ').filter((s) => s !== '');
}

/**
 * Encrypt and persist a streamer's EventSub OAuth tokens. Throws if
 * `EVENTSUB_TOKEN_SECRET` is not configured, to prevent storing plaintext credentials.
 *
 * @param streamerId - DB row ID of the streamer to update.
 * @param token - The tokens and the scopes Twitch granted on them; see {@link StreamerTokenInput}.
 * @param channelLogin - When connecting, the login of the account that authorised. The token is then saved only
 *   while that is still the streamer's channel, checked in the UPDATE itself so a rename can't slip in.
 * @returns False when nothing was saved because the channel changed (or there is no such streamer).
 */
export async function saveStreamerToken(streamerId: number, token: StreamerTokenInput, channelLogin?: string): Promise<boolean> {
  if (!EVENTSUB_TOKEN_SECRET) throw new Error('EVENTSUB_TOKEN_SECRET is not configured — refusing to persist plaintext OAuth tokens');
  const storedAccess = encryptToken(token.accessToken, EVENTSUB_TOKEN_SECRET);
  const storedRefresh = encryptToken(token.refreshToken, EVENTSUB_TOKEN_SECRET);
  const sets = ['twitch_user_id=?', 'eventsub_access_token=?', 'eventsub_refresh_token=?', 'eventsub_token_expiry=?'];
  const params: (string | number | null)[] = [token.twitchUserId, storedAccess, storedRefresh, token.expiryMs];
  if (token.scopes !== undefined) {
    sets.push('eventsub_token_scopes=?');
    params.push(token.scopes === null ? null : formatStoredScopes(token.scopes));
  }
  const ofChannel = channelLogin === undefined
    ? ''
    : ' AND EXISTS (SELECT 1 FROM `user` u WHERE u.discord_id = streamer.discord_id AND LOWER(u.twitch_name) = LOWER(?))';
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE streamer SET ${sets.join(', ')} WHERE id=?${ofChannel}`,
    [...params, streamerId, ...(channelLogin === undefined ? [] : [channelLogin])],
  );
  return channelLogin === undefined || result.affectedRows > 0;
}

/**
 * Saves a streamer's token scopes only while they are still unknown and the stored token is the one
 * that was validated, so a late validation can't overwrite the scopes a newer connect or refresh just
 * saved, apply one token's scopes to its replacement, or write onto a disconnected row. The write is
 * tied to the stored ciphertext in the UPDATE itself: every token save re-encrypts with a fresh IV.
 * @param streamerId - DB row ID of the streamer.
 * @param validatedToken - Plaintext access token Twitch was asked about.
 * @param scopes - Scopes Twitch reported for that token.
 * @returns True if the scopes were saved; false if they were already known, the token was replaced or the token is gone.
 */
export async function saveStreamerScopesIfUnknown(
  streamerId: number,
  validatedToken: string,
  scopes: readonly string[],
): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT eventsub_access_token FROM streamer WHERE id = ?',
    [streamerId],
  );
  const stored: string | null = rows[0]?.eventsub_access_token ?? null;
  if (!stored || maybeDecrypt(stored) !== validatedToken) return false;
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE streamer SET eventsub_token_scopes=?
     WHERE id=? AND eventsub_access_token=? AND eventsub_token_scopes IS NULL`,
    [formatStoredScopes(scopes), streamerId, stored],
  );
  return result.affectedRows > 0;
}

/**
 * Return the streamers that hold a stored token whose scopes are not known yet, for the boot backfill.
 * @returns Streamers with a token and `eventsub_token_scopes` NULL, with their event config.
 */
export async function getStreamersWithUnknownScopes(): Promise<DbStreamerEventSub[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${EVENT_SUB_SELECT}
     FROM streamer s
     JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN streamer_event_config c ON c.streamer_id = s.id
     WHERE s.eventsub_access_token IS NOT NULL AND s.eventsub_token_scopes IS NULL`,
  );
  return rows.map(mapStreamerEventSub);
}

/**
 * Null out all OAuth token fields for a streamer (used on logout, token revocation, or an
 * admin-forced disconnect).
 *
 * @param streamerId - DB row ID of the streamer whose tokens should be cleared.
 * @param guildId - Optional guild to scope the update to, joining through the streamer's
 *   `stream_group` the same way {@link removeStreamer} in `streamMonitor.ts` scopes deletes.
 *   A no-op if the streamer's group doesn't belong to `guildId`, preventing one guild's
 *   admin from clearing another guild's streamer token. Pass this whenever `streamerId`
 *   comes from a cross-guild-untrusted caller (e.g. an admin HTTP route). Omit it for
 *   internal/system callers that already own the record by construction (a user clearing
 *   their own token via their session, or Twitch-initiated revocation/refresh-failure
 *   handling keyed off a broadcaster ID we resolved ourselves) — for those the update
 *   remains unscoped, matching the pre-existing behavior.
 * @returns True if a row was actually updated; false if `guildId` was given and the
 *   streamer's group didn't belong to it (or `streamerId` doesn't exist).
 */
export async function clearStreamerToken(streamerId: number, guildId?: string): Promise<boolean> {
  if (guildId !== undefined) {
    const [result] = await getPool().execute<mysql.ResultSetHeader>(
      `UPDATE streamer s
       JOIN stream_group g ON s.group_id = g.id
       SET s.twitch_user_id=NULL, s.eventsub_access_token=NULL, s.eventsub_refresh_token=NULL, s.eventsub_token_expiry=NULL, s.eventsub_token_scopes=NULL
       WHERE s.id = ? AND g.guild_id = ?`,
      [streamerId, guildId],
    );
    return result.affectedRows > 0;
  }
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE streamer
     SET twitch_user_id=NULL, eventsub_access_token=NULL, eventsub_refresh_token=NULL, eventsub_token_expiry=NULL, eventsub_token_scopes=NULL
     WHERE id=?`,
    [streamerId],
  );
  return result.affectedRows > 0;
}

/**
 * Clears a streamer's token fields only while the stored refresh token is still `failedRefreshToken`,
 * so a refresh Twitch rejected can't wipe credentials a reconnect or another refresh saved meanwhile.
 * The write is tied to the stored ciphertext in the UPDATE itself, making check and clear one atomic
 * statement: every token save re-encrypts with a fresh IV, so a newer save never matches.
 * @param streamerId - DB row ID of the streamer.
 * @param failedRefreshToken - Plaintext refresh token Twitch rejected.
 * @returns True if the token was cleared; false if it was already gone or has been replaced.
 */
export async function clearStreamerTokenIfRefreshToken(streamerId: number, failedRefreshToken: string): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT eventsub_refresh_token FROM streamer WHERE id = ?',
    [streamerId],
  );
  const stored: string | null = rows[0]?.eventsub_refresh_token ?? null;
  if (!stored || maybeDecrypt(stored) !== failedRefreshToken) return false;
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE streamer
     SET twitch_user_id=NULL, eventsub_access_token=NULL, eventsub_refresh_token=NULL, eventsub_token_expiry=NULL, eventsub_token_scopes=NULL
     WHERE id=? AND eventsub_refresh_token=?`,
    [streamerId, stored],
  );
  return result.affectedRows > 0;
}

/**
 * Extracts the 9 event-config column values (everything but `streamer_id`) from a config, in SQL parameter order, coercing booleans to 0/1 for BIT(1) columns.
 * @param config - The streamer's event config.
 * @returns The 9 column values in SQL parameter order.
 */
function eventConfigParams(config: EventSubConfig): Array<string | number> {
  return [
    config.follow_enabled ? 1 : 0, config.follow_message,
    config.sub_enabled ? 1 : 0, config.sub_message, config.resub_message, config.giftsub_message,
    config.raid_enabled ? 1 : 0, config.raid_message, config.raid_shoutout_enabled ? 1 : 0,
  ];
}

/**
 * All chat-message flags disabled, with placeholder message templates that are never used while
 * disabled. Used both to seed a new streamer's config row and as a fallback when dispatching an
 * EventSub notification for a streamer who has no `streamer_event_config` row at all (e.g. an
 * alert-only streamer who has never completed the chat-message OAuth setup) — see
 * `dispatchNotification` in `twitchEventSubSubscriptions.ts`.
 */
export const DEFAULT_EVENT_CONFIG: EventSubConfig = {
  follow_enabled: false,
  follow_message: 'Thanks {display_name} for the follow!',
  sub_enabled: false,
  sub_message: 'Thanks {display_name} for subscribing! ({tier_name})',
  resub_message: 'Thanks {display_name} for {months} months! ({tier_name})',
  giftsub_message: '{gifter_display} gifted {count} sub(s) to the community!',
  raid_enabled: false,
  raid_message: 'Welcome raiders from {from_display}! Thank you for the {viewers} person raid!',
  raid_shoutout_enabled: false,
};

/**
 * Insert a default event config row for a streamer if one does not already exist.
 * Uses INSERT IGNORE so it is safe to call multiple times without overwriting existing config.
 *
 * @param streamerId - DB row ID of the streamer to initialise config for.
 */
export async function initEventConfig(streamerId: number): Promise<void> {
  await getPool().execute(
    `INSERT IGNORE INTO streamer_event_config
       (streamer_id, follow_enabled, follow_message,
        sub_enabled, sub_message, resub_message, giftsub_message,
        raid_enabled, raid_message, raid_shoutout_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [streamerId, ...eventConfigParams(DEFAULT_EVENT_CONFIG)],
  );
}

/**
 * Upsert the event config for a streamer. Inserts a new row or updates all fields
 * if a row for this streamer already exists.
 *
 * @param streamerId - DB row ID of the streamer.
 * @param config - Full event config to persist; boolean flags are stored as BIT(1).
 */
export async function saveEventConfig(streamerId: number, config: EventSubConfig): Promise<void> {
  await getPool().execute(
    `INSERT INTO streamer_event_config
       (streamer_id, follow_enabled, follow_message,
        sub_enabled, sub_message, resub_message, giftsub_message,
        raid_enabled, raid_message, raid_shoutout_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       follow_enabled=new_row.follow_enabled, follow_message=new_row.follow_message,
       sub_enabled=new_row.sub_enabled, sub_message=new_row.sub_message,
       resub_message=new_row.resub_message, giftsub_message=new_row.giftsub_message,
       raid_enabled=new_row.raid_enabled, raid_message=new_row.raid_message,
       raid_shoutout_enabled=new_row.raid_shoutout_enabled`,
    [streamerId, ...eventConfigParams(config)],
  );
}
