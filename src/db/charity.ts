// A guild's Tiltify campaign and the donations received for it (`charity_campaign`,
// `charity_donation`). Amounts are decimal strings throughout: never summed or converted here, since
// the total shown is always Tiltify's own.
import type mysql from 'mysql2/promise';
import { getPool, withTransaction, withTransactionOrNotFound } from './pool';
import { fromBit, isMysqlDuplicateEntryError } from './utils';

/** Which of Tiltify's two campaign resources an id belongs to. */
export type TiltifyKind = 'campaign' | 'team_campaign';

/** A campaign as Tiltify describes it. */
export interface CharityCampaignDetails {
  tiltifyId: string;
  kind: TiltifyKind;
  name: string;
  url: string | null;
  currency: string;
  /** The target, or null when the campaign has none. */
  goalAmount: string | null;
  amountRaised: string;
}

/** One completed donation as Tiltify reports it. */
export interface CharityDonationDetails {
  tiltifyDonationId: string;
  amount: string;
  currency: string;
  donorName: string | null;
  donorComment: string | null;
  completedAtMs: number;
}

/** A guild's stored campaign. */
export interface CharityCampaign extends CharityCampaignDetails {
  id: number;
  guildId: string;
  enabled: boolean;
  /** When the campaign was switched on; donations completed earlier are history. Null until then. */
  baselineAtMs: number | null;
  /** Start time of the last poll that read every page; null until one has. */
  polledThroughMs: number | null;
}

/** Identifies the campaign a poll read, so its result can't be written onto a different one. */
export type CharityPollTarget = Pick<CharityCampaign, 'id' | 'kind' | 'tiltifyId'>;

/** Everything one successful poll learnt. */
export interface CharityPollResult {
  campaign: CharityCampaignDetails;
  donations: readonly CharityDonationDetails[];
  /** When the poll started. */
  polledThroughMs: number;
}

const CAMPAIGN_COLUMNS = `id, guild_id, tiltify_campaign_id, tiltify_kind, name, url, currency, goal_amount, amount_raised,
  enabled, baseline_at_ms, polled_through_ms`;

/**
 * Maps a raw `charity_campaign` row.
 * @param r - Row selected with {@link CAMPAIGN_COLUMNS}.
 * @returns The mapped campaign.
 */
function mapCampaign(r: mysql.RowDataPacket): CharityCampaign {
  return {
    id: r.id,
    guildId: String(r.guild_id),
    tiltifyId: r.tiltify_campaign_id,
    kind: r.tiltify_kind,
    name: r.name,
    url: r.url ?? null,
    currency: r.currency,
    goalAmount: r.goal_amount ?? null,
    amountRaised: r.amount_raised,
    enabled: fromBit(r.enabled),
    // Epoch milliseconds are far below Number.MAX_SAFE_INTEGER, so these BIGINTs are safe to parse.
    baselineAtMs: r.baseline_at_ms === null ? null : Number(r.baseline_at_ms),
    polledThroughMs: r.polled_through_ms === null ? null : Number(r.polled_through_ms),
  };
}

/**
 * Fetches a guild's campaign.
 * @param guildId - Discord snowflake of the guild.
 * @returns The campaign, or null when the guild has none.
 */
export async function getCharityCampaignForGuild(guildId: string): Promise<CharityCampaign | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${CAMPAIGN_COLUMNS} FROM charity_campaign WHERE guild_id = ?`,
    [guildId],
  );
  return rows[0] ? mapCampaign(rows[0]) : null;
}

/**
 * Fetches every switched-on campaign, for the donation poll.
 * @returns The enabled campaigns.
 */
export async function listEnabledCharityCampaigns(): Promise<CharityCampaign[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ${CAMPAIGN_COLUMNS} FROM charity_campaign WHERE enabled = 1`,
  );
  return rows.map(mapCampaign);
}

/**
 * Points a guild at a Tiltify campaign. The same campaign only has its details refreshed. A
 * different one keeps the guild's settings but starts switched off, with the old campaign's
 * donations deleted. A guild's first campaign also starts switched off.
 * @param guildId - Discord snowflake of the guild.
 * @param campaign - The campaign as Tiltify describes it.
 */
export async function connectCharityCampaign(guildId: string, campaign: CharityCampaignDetails): Promise<void> {
  const details = [campaign.name, campaign.url, campaign.currency, campaign.goalAmount, campaign.amountRaised];
  await withTransaction(async (conn) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT id, tiltify_campaign_id, tiltify_kind FROM charity_campaign WHERE guild_id = ? FOR UPDATE',
      [guildId],
    );
    const existing = rows[0];
    if (!existing) {
      await conn.execute(
        `INSERT INTO charity_campaign (guild_id, tiltify_campaign_id, tiltify_kind, name, url, currency, goal_amount, amount_raised)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [guildId, campaign.tiltifyId, campaign.kind, ...details],
      );
      return;
    }
    await conn.execute(
      'UPDATE charity_campaign SET name = ?, url = ?, currency = ?, goal_amount = ?, amount_raised = ? WHERE id = ?',
      [...details, existing.id],
    );
    if (existing.tiltify_campaign_id === campaign.tiltifyId && existing.tiltify_kind === campaign.kind) return;
    await conn.execute(
      `UPDATE charity_campaign SET tiltify_campaign_id = ?, tiltify_kind = ?, enabled = 0, baseline_at_ms = NULL,
         polled_through_ms = NULL, last_polled_at = NULL, last_poll_error = NULL WHERE id = ?`,
      [campaign.tiltifyId, campaign.kind, existing.id],
    );
    await conn.execute('DELETE FROM charity_donation WHERE campaign_id = ?', [existing.id]);
  });
}

/**
 * Switches a guild's campaign on or off. Only a real off-to-on change moves the baseline, and it
 * marks anything still unannounced as dealt with, so switching on never floods chat with old
 * donations. Saving an already enabled campaign changes nothing.
 * @param guildId - Discord snowflake of the guild.
 * @param enabled - Whether the campaign should run.
 * @param nowMs - The time to record as the baseline.
 */
export async function setCharityCampaignEnabled(guildId: string, enabled: boolean, nowMs: number = Date.now()): Promise<void> {
  if (!enabled) {
    await getPool().execute('UPDATE charity_campaign SET enabled = 0 WHERE guild_id = ?', [guildId]);
    return;
  }
  await withTransaction(async (conn) => {
    const [result] = await conn.execute<mysql.ResultSetHeader>(
      'UPDATE charity_campaign SET enabled = 1, baseline_at_ms = ?, polled_through_ms = NULL WHERE guild_id = ? AND enabled = 0',
      [nowMs, guildId],
    );
    if (result.affectedRows === 0) return;
    await conn.execute(
      `UPDATE charity_donation d JOIN charity_campaign c ON c.id = d.campaign_id
       SET d.announced_at = NOW() WHERE c.guild_id = ? AND d.announced_at IS NULL`,
      [guildId],
    );
  });
}

/**
 * Stores one donation unless the campaign already has it. One completed before the baseline is
 * stored as history, already dealt with, whichever way it arrived.
 * @param conn - The transaction's connection.
 * @param campaignId - DB row ID of the campaign.
 * @param donation - The donation as Tiltify reports it.
 * @param baselineAtMs - The campaign's baseline.
 * @returns True if a row was inserted.
 */
async function insertDonation(
  conn: mysql.PoolConnection,
  campaignId: number,
  donation: CharityDonationDetails,
  baselineAtMs: number,
): Promise<boolean> {
  const history = donation.completedAtMs < baselineAtMs;
  try {
    // A plain INSERT: INSERT IGNORE would also hide truncation and foreign key errors.
    await conn.execute(
      `INSERT INTO charity_donation
         (campaign_id, tiltify_donation_id, amount, currency, donor_name, donor_comment, completed_at_ms, source, announced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${history ? 'NOW()' : 'NULL'})`,
      [
        campaignId, donation.tiltifyDonationId, donation.amount, donation.currency, donation.donorName,
        donation.donorComment, donation.completedAtMs, history ? 'history' : 'poll',
      ],
    );
    return true;
  } catch (err) {
    if (isMysqlDuplicateEntryError(err)) return false;
    throw err;
  }
}

/**
 * Stores a poll's donations, campaign figures and position together, provided the campaign is still
 * the one that was polled and still switched on.
 * @param target - The campaign as it was when the poll started.
 * @param result - What the poll read.
 * @returns How many donations were new, or null when the result no longer applies.
 */
export async function storeCharityPollResult(target: CharityPollTarget, result: CharityPollResult): Promise<number | null> {
  return withTransactionOrNotFound(async (conn, notFound) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      `SELECT baseline_at_ms FROM charity_campaign
       WHERE id = ? AND tiltify_kind = ? AND tiltify_campaign_id = ? AND enabled = 1 AND baseline_at_ms IS NOT NULL FOR UPDATE`,
      [target.id, target.kind, target.tiltifyId],
    );
    if (!rows[0]) return notFound();
    const baselineAtMs = Number(rows[0].baseline_at_ms);
    let inserted = 0;
    for (const donation of result.donations) {
      if (await insertDonation(conn, target.id, donation, baselineAtMs)) inserted += 1;
    }
    const { campaign } = result;
    await conn.execute(
      `UPDATE charity_campaign SET name = ?, url = ?, currency = ?, goal_amount = ?, amount_raised = ?,
         polled_through_ms = ?, last_polled_at = NOW(), last_poll_error = NULL WHERE id = ?`,
      [campaign.name, campaign.url, campaign.currency, campaign.goalAmount, campaign.amountRaised, result.polledThroughMs, target.id],
    );
    return inserted;
  });
}

/**
 * Records why a poll failed, leaving the poll position where it was.
 * @param target - The campaign as it was when the poll started.
 * @param message - The error to show on the settings page.
 */
export async function recordCharityPollError(target: CharityPollTarget, message: string): Promise<void> {
  await getPool().execute(
    'UPDATE charity_campaign SET last_poll_error = ? WHERE id = ? AND tiltify_kind = ? AND tiltify_campaign_id = ?',
    [message.slice(0, 500), target.id, target.kind, target.tiltifyId],
  );
}
