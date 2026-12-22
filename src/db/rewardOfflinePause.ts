// Pausing a streamer's channel point rewards while their stream is offline (#1485): the per-streamer
// master switch (`streamer.pause_rewards_offline`, off by default) and the `reward_offline_pause`
// ledger of what the bot paused, written before the Twitch call so a restart can unpause it again.
import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { fromBit } from './utils';

/**
 * Turns the offline reward pause on or off for a streamer.
 * @param streamerId - The streamer's `streamer.id`.
 * @param enabled - Whether rewards should be paused while the stream is offline.
 */
export async function setPauseRewardsOffline(streamerId: number, enabled: boolean): Promise<void> {
  await getPool().execute('UPDATE streamer SET pause_rewards_offline = ? WHERE id = ?', [enabled ? 1 : 0, streamerId]);
}

/**
 * Lists the rewards the streamer excluded from being paused.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Twitch reward UUIDs that are opted out.
 */
export async function listOfflinePauseOptedOutRewardIds(streamerId: number): Promise<Set<string>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT twitch_reward_id FROM reward_offline_pause WHERE streamer_id = ? AND opted_out = 1', [streamerId],
  );
  return new Set(rows.map((r) => r.twitch_reward_id as string));
}

/**
 * Lists the rewards the bot currently has paused for a streamer.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Twitch reward UUIDs with `paused_by_bot` set.
 */
export async function listBotPausedRewardIds(streamerId: number): Promise<string[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT twitch_reward_id FROM reward_offline_pause WHERE streamer_id = ? AND paused_by_bot = 1', [streamerId],
  );
  return rows.map((r) => r.twitch_reward_id as string);
}

/**
 * Records that the bot is pausing a reward. Called before the Twitch call, so a crash in between leaves
 * a row the next unpause pass still finds. Keeps an existing opt-out flag.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 */
export async function markRewardPausedByBot(streamerId: number, twitchRewardId: string): Promise<void> {
  await getPool().execute(
    `INSERT INTO reward_offline_pause (streamer_id, twitch_reward_id, paused_by_bot, paused_at)
     VALUES (?, ?, 1, CURRENT_TIMESTAMP) AS new_row
     ON DUPLICATE KEY UPDATE paused_by_bot = 1, paused_at = new_row.paused_at`,
    [streamerId, twitchRewardId],
  );
}

/**
 * Clears the bot's pause mark for a reward (it was unpaused, or the pause never reached Twitch). Keeps the
 * row when the reward is opted out, and deletes it otherwise.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 */
export async function clearRewardPausedByBot(streamerId: number, twitchRewardId: string): Promise<void> {
  await getPool().execute(
    'UPDATE reward_offline_pause SET paused_by_bot = 0, paused_at = NULL WHERE streamer_id = ? AND twitch_reward_id = ?',
    [streamerId, twitchRewardId],
  );
  await getPool().execute(
    'DELETE FROM reward_offline_pause WHERE streamer_id = ? AND twitch_reward_id = ? AND opted_out = 0 AND paused_by_bot = 0',
    [streamerId, twitchRewardId],
  );
}

/** What the Channel Points page shows about the offline pause for one streamer. */
export interface OfflinePauseSettings {
  /** Whether the streamer's master switch is on. */
  enabled: boolean;
  /** Whether the streamer's Twitch bot is enabled (the pause does nothing while it is off). */
  botEnabled: boolean;
  /** Twitch reward UUIDs the streamer excluded from being paused. */
  optedOut: Set<string>;
  /** Twitch reward UUIDs the bot has paused now. */
  botPaused: Set<string>;
}

/**
 * Reads the offline pause settings and ledger state the Channel Points page shows.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns The switch, the bot flag and the two reward sets (all off and empty for an unknown streamer).
 */
export async function getOfflinePauseSettings(streamerId: number): Promise<OfflinePauseSettings> {
  const [settingRows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.pause_rewards_offline, u.is_twitch_bot_enabled
     FROM streamer s JOIN \`user\` u ON u.discord_id = s.discord_id WHERE s.id = ? LIMIT 1`,
    [streamerId],
  );
  const [ledgerRows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT twitch_reward_id, opted_out, paused_by_bot FROM reward_offline_pause WHERE streamer_id = ?', [streamerId],
  );
  const setting = settingRows[0];
  return {
    enabled: setting ? fromBit(setting.pause_rewards_offline) : false,
    botEnabled: setting ? fromBit(setting.is_twitch_bot_enabled) : false,
    optedOut: new Set(ledgerRows.filter((r) => fromBit(r.opted_out)).map((r) => r.twitch_reward_id as string)),
    botPaused: new Set(ledgerRows.filter((r) => fromBit(r.paused_by_bot)).map((r) => r.twitch_reward_id as string)),
  };
}

/**
 * Reads one reward's ledger row.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 * @returns The two flags, or null when the reward has no row.
 */
export async function getRewardOfflinePauseRow(streamerId: number, twitchRewardId: string): Promise<{ optedOut: boolean; pausedByBot: boolean } | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT opted_out, paused_by_bot FROM reward_offline_pause WHERE streamer_id = ? AND twitch_reward_id = ? LIMIT 1',
    [streamerId, twitchRewardId],
  );
  const row = rows[0];
  return row ? { optedOut: fromBit(row.opted_out), pausedByBot: fromBit(row.paused_by_bot) } : null;
}

/**
 * Opts a reward out of (or back into) being paused while the stream is offline. Keeps `paused_by_bot`, so a reward the
 * bot has paused stays in the ledger until it is unpaused. Opting back in drops the row once nothing else needs it.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 * @param optedOut - True to exclude the reward from the pause.
 */
export async function setRewardOfflinePauseOptOut(streamerId: number, twitchRewardId: string, optedOut: boolean): Promise<void> {
  if (optedOut) {
    await getPool().execute(
      `INSERT INTO reward_offline_pause (streamer_id, twitch_reward_id, opted_out) VALUES (?, ?, 1) AS new_row
       ON DUPLICATE KEY UPDATE opted_out = new_row.opted_out`,
      [streamerId, twitchRewardId],
    );
    return;
  }
  await getPool().execute(
    'UPDATE reward_offline_pause SET opted_out = 0 WHERE streamer_id = ? AND twitch_reward_id = ?', [streamerId, twitchRewardId],
  );
  await getPool().execute(
    'DELETE FROM reward_offline_pause WHERE streamer_id = ? AND twitch_reward_id = ? AND opted_out = 0 AND paused_by_bot = 0',
    [streamerId, twitchRewardId],
  );
}

/**
 * Deletes a reward's ledger row, for a reward that was deleted from Twitch.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchRewardId - Twitch reward UUID.
 */
export async function deleteRewardOfflinePauseRow(streamerId: number, twitchRewardId: string): Promise<void> {
  await getPool().execute('DELETE FROM reward_offline_pause WHERE streamer_id = ? AND twitch_reward_id = ?', [streamerId, twitchRewardId]);
}

/**
 * Deletes every ledger row of a streamer, for one now connected to a different Twitch account: the old account's rewards
 * mean nothing to the new one.
 * @param streamerId - The streamer's `streamer.id`.
 */
export async function deleteRewardOfflinePauseRows(streamerId: number): Promise<void> {
  await getPool().execute('DELETE FROM reward_offline_pause WHERE streamer_id = ?', [streamerId]);
}
