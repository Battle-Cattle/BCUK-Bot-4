import mysql from 'mysql2/promise';
import { getPool, runInTransaction } from './pool';
import { retryOnLockTimeout, withShortLockTimeout } from './shortLockTimeout';
import { markRedemptionEffect } from './redemptionLedger';
import { fromBit, buildInClausePlaceholders } from './utils';

/** A reward's dynamic-pricing configuration and current demand state. */
export interface RewardPricingRow {
  id: number;
  streamer_id: number;
  twitch_reward_id: string;
  enabled: boolean;
  base_cost: number;
  cooldown_seconds: number;
  max_multiplier: number;
  curve: number;
  /** Rounds the computed price to the nearest multiple of this many points (e.g. 5 or 10). 0 disables rounding. */
  round_to_nearest: number;
  demand: number;
  /** Epoch ms as a string — BIGINT column; never coerce with Number() at this layer. */
  demand_updated_at: string;
  last_pushed_cost: number | null;
  /**
   * Twitch's own id of the last redemption whose increment was applied to `demand` — the
   * idempotency guard `syncRewardPrice` checks before applying another increment, so a retried
   * redemption (see `handleRedemption`'s dedup pending/handled lifecycle) can't double-apply.
   * Unaffected by decay-only ticks. NULL until this reward's first redemption-driven sync.
   */
  last_redemption_id: string | null;
  /** True once Twitch has returned 403 for this reward — it was created outside this app and can never be managed by it. */
  twitch_unsupported: boolean;
}

/** Config fields a streamer can edit for one reward via the admin UI. */
export interface RewardPricingInput {
  enabled: boolean;
  base_cost: number;
  cooldown_seconds: number;
  max_multiplier: number;
  curve: number;
  /** Rounds the computed price to the nearest multiple of this many points (e.g. 5 or 10). 0 disables rounding. */
  round_to_nearest: number;
}

/** Per-streamer settings shared by every one of their rewards' demand calculations. */
export interface StreamerPricingSettings {
  /** Fixed duration (seconds) of inactivity for demand to halve — the same for every reward, regardless of its own cooldown. */
  half_life_seconds: number;
  /** Redemptions at a reward's own cooldown frequency reach 100% demand after this many half-lives. */
  time_to_max_multiplier: number;
}

const DEFAULT_STREAMER_PRICING_SETTINGS: StreamerPricingSettings = {
  half_life_seconds: 1800, // 30 minutes
  time_to_max_multiplier: 2,
};

/** Fallback cooldown (seconds) used for a reward's pricing math when it has no Twitch-enforced cooldown. */
export const DEFAULT_PRICING_COOLDOWN_SECONDS = 60;

/**
 * Maps a raw `reward_pricing` row into a {@link RewardPricingRow}, coercing numeric/bit columns.
 * @param r - Row selected from `reward_pricing`.
 * @returns The mapped pricing row.
 */
function mapRow(r: mysql.RowDataPacket): RewardPricingRow {
  // max_multiplier, curve and demand are small DECIMAL columns, which mysql2 returns as strings;
  // last_pushed_cost is an INT. None is a BIGINT, so Number() can't lose precision here.
  return {
    id: r.id,
    streamer_id: r.streamer_id,
    twitch_reward_id: r.twitch_reward_id,
    enabled: fromBit(r.enabled),
    base_cost: r.base_cost,
    cooldown_seconds: r.cooldown_seconds,
    max_multiplier: Number(r.max_multiplier),
    curve: Number(r.curve),
    round_to_nearest: r.round_to_nearest,
    demand: Number(r.demand),
    demand_updated_at: String(r.demand_updated_at),
    last_pushed_cost: r.last_pushed_cost == null ? null : Number(r.last_pushed_cost),
    last_redemption_id: r.last_redemption_id ?? null,
    twitch_unsupported: fromBit(r.twitch_unsupported),
  };
}

/**
 * Maps a raw `reward_pricing_settings` row into {@link StreamerPricingSettings}.
 * @param row - Row selected from `reward_pricing_settings`.
 * @returns The streamer's pricing settings.
 */
function mapSettingsRow(row: mysql.RowDataPacket): StreamerPricingSettings {
  // half_life_seconds is an INT and time_to_max_multiplier a DECIMAL(6,3) (a string from mysql2):
  // neither is a BIGINT, so Number() can't lose precision here.
  return {
    half_life_seconds: Number(row.half_life_seconds),
    time_to_max_multiplier: Number(row.time_to_max_multiplier),
  };
}

const REWARD_PRICING_SELECT = `
  id, streamer_id, twitch_reward_id, enabled, base_cost, cooldown_seconds,
  max_multiplier, curve, round_to_nearest, demand, demand_updated_at, last_pushed_cost,
  last_redemption_id, twitch_unsupported`;

/**
 * Look up a single reward's pricing config/demand row, or null if not configured.
 *
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 * @returns The pricing row, or null when the reward has none.
 */
export async function getPricingForReward(streamerId: number, twitchRewardId: string): Promise<RewardPricingRow | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${REWARD_PRICING_SELECT} FROM reward_pricing WHERE streamer_id = ? AND twitch_reward_id = ?`,
    [streamerId, twitchRewardId],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * Look up a single reward's pricing config by its primary key, scoped to the owning
 * streamer, or null if not found.
 *
 * @param id - Primary key of the `reward_pricing` row.
 * @param streamerId - DB row ID of the owning streamer.
 * @returns The pricing row, or null when it doesn't exist or belongs to another streamer.
 */
export async function getPricingConfigById(id: number, streamerId: number): Promise<RewardPricingRow | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${REWARD_PRICING_SELECT} FROM reward_pricing WHERE id = ? AND streamer_id = ?`,
    [id, streamerId],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}

/**
 * List every reward pricing row (configured or not yet enabled) belonging to a streamer.
 *
 * @param streamerId - DB row ID of the streamer.
 * @returns The streamer's pricing rows (empty when none).
 */
export async function getPricingConfigsForStreamer(streamerId: number): Promise<RewardPricingRow[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${REWARD_PRICING_SELECT} FROM reward_pricing WHERE streamer_id = ? ORDER BY id`,
    [streamerId],
  );
  return rows.map(mapRow);
}

/**
 * List every reward pricing row across all streamers where dynamic pricing is enabled.
 * Used by the periodic decay scheduler to find rows that need a decay tick.
 * @returns Every pricing row with dynamic pricing enabled.
 */
export async function getAllEnabledPricingRows(): Promise<RewardPricingRow[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${REWARD_PRICING_SELECT} FROM reward_pricing WHERE enabled = 1 ORDER BY streamer_id`,
  );
  return rows.map(mapRow);
}

/** An edit of a stored config: a null field keeps the stored value. */
export interface RewardPricingEdit {
  enabled: boolean;
  base_cost: number | null;
  cooldown_seconds: number | null;
  max_multiplier: number | null;
  curve: number | null;
  round_to_nearest: number;
}

/**
 * Runs one write on a connection with a short lock wait, so a row another transaction holds fails it in seconds.
 * The server rolls the statement back before it replies, so it can't land later.
 * @param sql - The statement.
 * @param params - Its bound values.
 * @returns The statement's result header.
 */
async function writeFailingFast(sql: string, params: (number | string | null)[]): Promise<mysql.ResultSetHeader> {
  const [result] = await withShortLockTimeout((conn) => conn.execute<mysql.ResultSetHeader>(sql, params));
  return result;
}

/**
 * The config columns of a save, in the order both save statements bind them.
 * @param input - The fields being saved.
 * @returns The bound values.
 */
function configValues(input: RewardPricingEdit): (number | null)[] {
  return [input.enabled ? 1 : 0, input.base_cost, input.cooldown_seconds, input.max_multiplier, input.curve, input.round_to_nearest];
}

/**
 * Updates the config a pricing form was opened on, and only that one: the row id is never reused, so a form from before
 * Disable Pricing can't change (or recreate) a config set up since. Demand, demand_updated_at and last_pushed_cost are
 * left alone, so editing config never resets in-flight demand state. Clears `twitch_unsupported`, since an explicit
 * save is the streamer opting back in.
 *
 * @param id - Primary key of the row the form showed.
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 * @param input - The config fields to save; a null one keeps the stored value.
 * @returns False when that row is gone or was replaced, so nothing was saved.
 */
export async function updatePricingConfigById(
  id: number,
  streamerId: number,
  twitchRewardId: string,
  input: RewardPricingEdit,
): Promise<boolean> {
  // mysql2 connects with FOUND_ROWS, so affectedRows counts matched rows: saving identical values still counts.
  const result = await writeFailingFast(
    `UPDATE reward_pricing
     SET enabled = ?, base_cost = COALESCE(?, base_cost), cooldown_seconds = COALESCE(?, cooldown_seconds),
       max_multiplier = COALESCE(?, max_multiplier), curve = COALESCE(?, curve), round_to_nearest = ?, twitch_unsupported = 0
     WHERE id = ? AND streamer_id = ? AND twitch_reward_id = ?`,
    [...configValues(input), id, streamerId, twitchRewardId],
  );
  return result.affectedRows > 0;
}

/**
 * Sets up a reward's first pricing config, starting at demand=0 with demand_updated_at=now.
 *
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 * @param input - The config fields to save.
 * @returns False when the reward already has a config, which is left as it is.
 */
export async function insertPricingConfig(streamerId: number, twitchRewardId: string, input: RewardPricingInput): Promise<boolean> {
  try {
    await writeFailingFast(
      `INSERT INTO reward_pricing
         (streamer_id, twitch_reward_id, enabled, base_cost, cooldown_seconds, max_multiplier, curve, round_to_nearest, demand_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [streamerId, twitchRewardId, ...configValues(input), Date.now()],
    );
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'ER_DUP_ENTRY') return false;
    throw err;
  }
}

/**
 * Marks a reward as permanently unsupported by Twitch (403 on cost update — created outside
 * this app) and disables it, so the decay scheduler and redemption hook stop retrying.
 *
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 */
export async function markPricingUnsupported(streamerId: number, twitchRewardId: string): Promise<void> {
  await writeFailingFast(
    `UPDATE reward_pricing SET enabled = 0, twitch_unsupported = 1 WHERE streamer_id = ? AND twitch_reward_id = ?`,
    [streamerId, twitchRewardId],
  );
}

/** Fields persisted by {@link recordPricingUpdate}, bundled to keep its parameter count down. */
export interface PricingUpdateFields {
  /** The newly computed demand value. */
  demand: number;
  /** Epoch ms this demand value was computed as of. */
  demandUpdatedAtMs: number;
  /** The cost last pushed to Twitch, or null if none has been pushed yet. */
  lastPushedCost: number | null;
  /**
   * The redemption id to record as `last_redemption_id`: the new redemption's id on a
   * redemption-driven sync, or the row's existing (unchanged) value on a decay-only tick — see
   * `syncRewardPrice`, which is the only caller and decides which to pass.
   */
  lastRedemptionId: string | null;
  /**
   * When this sync applied a redemption's increment, that redemption's id: the reward update and
   * the redemption's `pricing_applied` ledger flag are then written in one transaction, so a retry
   * of the redemption can never find its pricing applied but unrecorded (and apply it twice).
   * Omitted/null on a decay-only tick.
   */
  pricingAppliedRedemptionId?: string | null;
  /**
   * Run the write again if it gives up on a lock wait. For a refund's price revert, which nothing replays; a decay
   * tick is redone by the next one, so it fails fast rather than hold up the sweep.
   */
  retryOnLockWait?: boolean;
}

/**
 * Persist a recalculated demand value (and, if it changed, the last cost pushed to Twitch).
 * Shared by the redemption hook and the periodic decay scheduler — the only writer of
 * demand state, keeping it separate from config edits (see updatePricingConfigById). When
 * `fields.pricingAppliedRedemptionId` is set, also marks that redemption's pricing as applied in
 * the `redemption_handled` ledger, in the same transaction.
 *
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 * @param fields - The demand/cost/redemption-id fields to persist; see {@link PricingUpdateFields}.
 */
export async function recordPricingUpdate(
  streamerId: number,
  twitchRewardId: string,
  fields: PricingUpdateFields,
): Promise<void> {
  const sql = `UPDATE reward_pricing
     SET demand = ?, demand_updated_at = ?, last_pushed_cost = ?, last_redemption_id = ?
     WHERE streamer_id = ? AND twitch_reward_id = ?`;
  const params = [fields.demand, fields.demandUpdatedAtMs, fields.lastPushedCost, fields.lastRedemptionId, streamerId, twitchRewardId];
  const redemptionId = fields.pricingAppliedRedemptionId;
  if (!redemptionId) {
    const write = () => writeFailingFast(sql, params);
    await (fields.retryOnLockWait ? retryOnLockTimeout(write) : write());
    return;
  }
  await withShortLockTimeout((conn) => runInTransaction(conn, async () => {
    await conn.execute(sql, params);
    await markRedemptionEffect(redemptionId, streamerId, 'pricing_applied', conn);
  }));
}

/**
 * Delete a reward's pricing config, scoped to the owning streamer.
 *
 * @param id - Primary key of the `reward_pricing` row.
 * @param streamerId - DB row ID of the owning streamer.
 */
export async function deletePricingConfig(id: number, streamerId: number): Promise<void> {
  // Retried: after a reward is deleted on Twitch, nothing else would remove its row.
  await retryOnLockTimeout(() => writeFailingFast(
    `DELETE FROM reward_pricing WHERE id = ? AND streamer_id = ?`,
    [id, streamerId],
  ));
}

/**
 * Updates an existing pricing config's `cooldown_seconds` to mirror the reward's current
 * effective Twitch cooldown (its `global_cooldown_seconds` when enabled, otherwise the
 * fallback default) — keeps the two in sync when the reward is edited after pricing was
 * first configured. No-ops (0 rows affected) if no pricing config exists for this reward.
 *
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch reward UUID.
 * @param cooldownSeconds - The reward's current effective cooldown, in seconds.
 */
export async function updatePricingCooldownForReward(streamerId: number, twitchRewardId: string, cooldownSeconds: number): Promise<void> {
  await writeFailingFast(
    `UPDATE reward_pricing SET cooldown_seconds = ? WHERE streamer_id = ? AND twitch_reward_id = ?`,
    [cooldownSeconds, streamerId, twitchRewardId],
  );
}

/**
 * Read a streamer's dynamic-pricing settings (decay half-life and time-to-max-demand
 * multiplier). Falls back to hardcoded defaults (without throwing) if the streamer has no
 * settings row yet, e.g. before they've ever saved this form.
 *
 * @param streamerId - DB row ID of the streamer.
 * @returns The streamer's settings, or a copy of `DEFAULT_STREAMER_PRICING_SETTINGS` when they have no row.
 */
export async function getPricingSettingsForStreamer(streamerId: number): Promise<StreamerPricingSettings> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT half_life_seconds, time_to_max_multiplier FROM reward_pricing_settings WHERE streamer_id = ?`,
    [streamerId],
  );
  const row = rows[0];
  return row ? mapSettingsRow(row) : { ...DEFAULT_STREAMER_PRICING_SETTINGS };
}

/**
 * Batched form of {@link getPricingSettingsForStreamer}: reads pricing settings for every
 * streamer in `streamerIds` in a single query, instead of one query per streamer. Used by
 * the decay-tick scheduler, which otherwise fetches one row per distinct streamer on every
 * 30s tick. Streamers with no settings row are omitted from the result (not defaulted) — the
 * default is per-streamer, so callers should fall back to `DEFAULT_STREAMER_PRICING_SETTINGS`
 * (or {@link getPricingSettingsForStreamer}'s own default) themselves for a missing entry.
 *
 * @param streamerIds - DB row IDs of the streamers to fetch settings for.
 * @returns Map of streamer id to their settings; empty if `streamerIds` is empty or none have settings.
 */
export async function getPricingSettingsForStreamers(streamerIds: number[]): Promise<Map<number, StreamerPricingSettings>> {
  if (streamerIds.length === 0) return new Map();
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT streamer_id, half_life_seconds, time_to_max_multiplier FROM reward_pricing_settings
     WHERE streamer_id IN (${buildInClausePlaceholders(streamerIds.length)})`,
    streamerIds,
  );
  return new Map(rows.map((row) => [
    row.streamer_id as number,
    mapSettingsRow(row),
  ]));
}

/**
 * Upsert a streamer's dynamic-pricing settings (decay half-life and time-to-max-demand multiplier).
 *
 * @param streamerId - DB row ID of the streamer.
 * @param settings - The new half-life/time-to-max settings.
 */
export async function savePricingSettingsForStreamer(streamerId: number, settings: StreamerPricingSettings): Promise<void> {
  await getPool().execute(
    `INSERT INTO reward_pricing_settings (streamer_id, half_life_seconds, time_to_max_multiplier)
     VALUES (?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       half_life_seconds=new_row.half_life_seconds, time_to_max_multiplier=new_row.time_to_max_multiplier`,
    [streamerId, settings.half_life_seconds, settings.time_to_max_multiplier],
  );
}
