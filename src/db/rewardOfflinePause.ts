// Pausing a streamer's channel point rewards while their stream is offline (#1485): the per-streamer
// master switch (`streamer.pause_rewards_offline`, off by default) and the `reward_offline_pause`
// ledger of what the bot paused, written before the Twitch call so a restart can unpause it again.
import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { fromBit } from './utils';

/**
 * Lists the streamers that have the offline reward pause turned on.
 * @returns Their `streamer.id`s.
 */
export async function listPauseRewardsOfflineStreamerIds(): Promise<Set<number>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT id FROM streamer WHERE pause_rewards_offline = 1');
  return new Set(rows.map((r) => Number(r.id)));
}

/**
 * Whether one streamer has the offline reward pause turned on.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns True when it is on; false when it is off or the streamer doesn't exist.
 */
export async function isPauseRewardsOfflineEnabled(streamerId: number): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT pause_rewards_offline FROM streamer WHERE id = ?', [streamerId]);
  return rows.length > 0 && fromBit(rows[0]?.pause_rewards_offline);
}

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
