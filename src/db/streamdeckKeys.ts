import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { AccessLevel } from './users';
import { fromBit } from './utils';

/**
 * Identifies one grant of an approval row, for forms that act on what they showed: when it was
 * requested, then when access was last revoked. `requested_at` only holds seconds, but a grant can
 * only replace another after a revoke, which stamps `last_revoked_at` to the millisecond.
 *
 * @param table Table name or alias the columns belong to.
 * @returns The SQL expression.
 */
const grantMarkerSql = (table: string): string => `CONCAT(DATE_FORMAT(${table}.requested_at, '%Y-%m-%d %H:%i:%s'), '/',
  COALESCE(DATE_FORMAT(${table}.last_revoked_at, '%Y-%m-%d %H:%i:%s.%f'), ''))`;

/** Per-guild approval state for a user's API keys. */
export interface StreamdeckKeyGuildStatusRow {
  discord_id: string;
  guild_id: string;
  status: 'pending' | 'approved' | 'revoked' | 'denied';
  requested_at: Date;
  approved_at: Date | null;
  approved_by: string | null;
  user_name: string | null;
  approver_name: string | null;
  /** Set by {@link getAllApiKeys}, for the Admin's revoke form. */
  requested_at_marker?: string;
}

// Server approval is per person, in `api_guild_approval`, and covers all of their keys.

/**
 * Maps a raw `api_guild_approval` row (joined with user/approver names)
 * to a {@link StreamdeckKeyGuildStatusRow}.
 * @param r Raw row from an `api_guild_approval` query.
 * @returns The mapped guild-status row.
 */
function mapStatusRow(r: mysql.RowDataPacket): StreamdeckKeyGuildStatusRow {
  return {
    discord_id: String(r.discord_id),
    guild_id: String(r.guild_id),
    status: r.status as StreamdeckKeyGuildStatusRow['status'],
    requested_at: r.requested_at,
    approved_at: r.approved_at ?? null,
    approved_by: r.approved_by ?? null,
    user_name: r.user_name ?? null,
    approver_name: r.approver_name ?? null,
    ...(r.marker ? { requested_at_marker: String(r.marker) } : {}),
  };
}

/**
 * Computes the auto-approval status for a fresh guild-access request.
 * @param accessLevel The requester's access level in the guild.
 * @returns `approved` for Manager or above, otherwise `pending`.
 */
function initialStatus(accessLevel: number): 'pending' | 'approved' {
  return accessLevel >= AccessLevel.MANAGER ? 'approved' : 'pending';
}

/**
 * Asks for the owner's keys to be allowed to act in a server. A first request, or one after a revoke,
 * starts pending, or approved for Manager and above. A pending, approved or denied row keeps every
 * column, and `last_revoked_at` is never touched, so keys made before a revoke stay refused.
 *
 * @param discordId Requesting user's Discord snowflake.
 * @param accessLevel The user's effective access level in `guildId`, used to decide auto-approval.
 * @param guildId The server to request access for.
 * @returns The row's status afterwards.
 */
export async function requestServerAccess(
  discordId: string, accessLevel: number, guildId: string,
): Promise<StreamdeckKeyGuildStatusRow['status']> {
  const status = initialStatus(accessLevel);
  const now = new Date();
  const approved = status === 'approved';
  // MySQL applies these assignments in order, each seeing the ones before it: `status` goes last.
  await getPool().execute(
    `INSERT INTO api_guild_approval
       (discord_id, guild_id, status, requested_at, approved_at, approved_by)
     VALUES (?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       requested_at = IF(api_guild_approval.status = 'revoked', new_row.requested_at, api_guild_approval.requested_at),
       approved_at  = IF(api_guild_approval.status = 'revoked', new_row.approved_at,  api_guild_approval.approved_at),
       approved_by  = IF(api_guild_approval.status = 'revoked', new_row.approved_by,  api_guild_approval.approved_by),
       status       = IF(api_guild_approval.status = 'revoked', new_row.status,       api_guild_approval.status)`,
    [discordId, guildId, status, now, approved ? now : null, approved ? discordId : null],
  );
  const after = await getGuildStatusForKey(discordId, guildId);
  if (!after) throw new Error('API access request was not recorded');
  return after.status;
}

/**
 * SQL predicate (over `api_guild_approval` aliased `s`) requiring the key owner to
 * still have access to the row's guild: a current `guild_member` row, or the global
 * `user.is_owner` flag — the same rule `requireGuildContext` applies to web sessions (an
 * owner sees every guild without a membership row). An approval row alone is not enough:
 * `removeGuildMember` doesn't revoke Streamdeck approvals, so without this a removed member
 * would keep Bearer access to that guild indefinitely.
 */
const KEY_OWNER_HAS_GUILD_ACCESS_SQL = `(
  EXISTS (SELECT 1 FROM guild_member gm WHERE gm.guild_id = s.guild_id AND gm.discord_id = s.discord_id)
  OR EXISTS (SELECT 1 FROM \`user\` u WHERE u.discord_id = s.discord_id AND u.is_owner = 1)
)`;

/**
 * SQL predicate (over `api_guild_approval` aliased `s` and `api_key` aliased `k`): the key's secret
 * is newer than the server's last revoke of its owner, so a key made before a revoke stays refused
 * there after re-approval until its secret is replaced. Both times are stored in UTC; a tie is refused.
 */
const KEY_NEWER_THAN_REVOKE_SQL = '(s.last_revoked_at IS NULL OR k.secret_created_at > s.last_revoked_at)';

/** Rows of `api_guild_approval` under which one unrevoked key (`k.id = ?`) may act. */
const APPROVED_FOR_KEY_SQL = `FROM api_key k
  JOIN api_guild_approval s ON s.discord_id = k.discord_id
  WHERE k.id = ? AND k.revoked_at IS NULL AND s.status = 'approved'
    AND ${KEY_NEWER_THAN_REVOKE_SQL} AND ${KEY_OWNER_HAS_GUILD_ACCESS_SQL}`;

/**
 * Lists every guild ID a key may act in: its owner is approved there and still has access
 * (see {@link KEY_OWNER_HAS_GUILD_ACCESS_SQL}), and the key's secret is newer than the last revoke
 * there. Used to browse voice channels across all of them without guessing which one is meant.
 *
 * @param keyId Id of the calling key.
 * @returns Discord snowflakes of the guilds (empty when none).
 */
export async function getApprovedGuildIdsForKey(keyId: number): Promise<string[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(`SELECT s.guild_id ${APPROVED_FOR_KEY_SQL}`, [keyId]);
  return rows.map((r) => String(r.guild_id));
}

/**
 * Whether a key may act in one guild, by the rules of {@link getApprovedGuildIdsForKey}. A member
 * removed from the guild loses access there even though their approval row remains.
 *
 * @param keyId Id of the calling key.
 * @param guildId Guild to check approval for.
 * @returns True if the key may act in the guild.
 */
export async function isKeyApprovedForGuild(keyId: number, guildId: string): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(`SELECT 1 ${APPROVED_FOR_KEY_SQL} AND s.guild_id = ?`, [keyId, guildId]);
  return rows.length > 0;
}

/** One server a key's owner has asked to use keys in, as `GET /api/key` reports it. */
export interface ApiKeyServer {
  guildId: string;
  name: string | null;
  status: StreamdeckKeyGuildStatusRow['status'];
  /** True when the key is older than the server's last revoke, so it is refused there until replaced. */
  regenerateRequired: boolean;
}

/**
 * The approval state of a key in every server its owner has a request in and still has access to,
 * using the same rules as {@link isKeyApprovedForGuild}.
 *
 * @param keyId Id of the calling key.
 * @returns One entry per server, ordered by name (empty when none).
 */
export async function getApiKeyServers(keyId: number): Promise<ApiKeyServer[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.guild_id, g.name, s.status, ${KEY_NEWER_THAN_REVOKE_SQL} AS newer
     FROM api_key k
     JOIN api_guild_approval s ON s.discord_id = k.discord_id
     LEFT JOIN guild g ON g.guild_id = s.guild_id
     WHERE k.id = ? AND k.revoked_at IS NULL AND ${KEY_OWNER_HAS_GUILD_ACCESS_SQL}
     ORDER BY g.name, s.guild_id`,
    [keyId],
  );
  return rows.map((r) => ({
    guildId: String(r.guild_id),
    name: r.name ?? null,
    status: r.status as ApiKeyServer['status'],
    regenerateRequired: Number(r.newer) === 0,
  }));
}

/**
 * Gets a Discord user's Streamdeck key request/approval status for one guild.
 *
 * @param discordId Requesting user's Discord snowflake.
 * @param guildId Guild to read the status for.
 * @returns The guild-status row, or null when no request exists for this (user, guild) pair.
 */
export async function getGuildStatusForKey(discordId: string, guildId: string): Promise<StreamdeckKeyGuildStatusRow | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT discord_id, guild_id, status, requested_at, approved_at, approved_by
     FROM api_guild_approval
     WHERE discord_id = ? AND guild_id = ?`,
    [discordId, guildId],
  );
  return rows[0] ? mapStatusRow(rows[0]) : null;
}

/**
 * Approves a pending Streamdeck API key request for one guild.
 *
 * @param discordId Requester's Discord snowflake.
 * @param approvedBy Approver's Discord snowflake.
 * @param guildId Guild the approving admin is acting in; the request must be for this guild.
 * @returns Resolves once the update completes; a no-op if the request isn't pending for `guildId`.
 */
export async function approveApiKey(discordId: string, approvedBy: string, guildId: string): Promise<void> {
  await getPool().execute(
    `UPDATE api_guild_approval
     SET status = 'approved', approved_at = NOW(), approved_by = ?
     WHERE discord_id = ? AND status = 'pending' AND guild_id = ?`,
    [approvedBy, discordId, guildId],
  );
}

/**
 * Denies a pending Streamdeck API key request for one guild, permanently
 * blocking future requests from this user for that guild.
 *
 * @param discordId Requester's Discord snowflake.
 * @param guildId Guild the denying admin is acting in; the request must be for this guild.
 * @returns Resolves once the update completes; a no-op if the request isn't pending for `guildId`.
 */
export async function denyApiKey(discordId: string, guildId: string): Promise<void> {
  await getPool().execute(
    `UPDATE api_guild_approval SET status = 'denied' WHERE discord_id = ? AND status = 'pending' AND guild_id = ?`,
    [discordId, guildId],
  );
}

// Only approved access can be taken away: a request never granted has no keys to block. A repeat revoke
// matches nothing, so `last_revoked_at` keeps the time access was first taken away.
const REVOKE_SQL = `UPDATE api_guild_approval SET status = 'revoked', last_revoked_at = UTC_TIMESTAMP(3)
  WHERE discord_id = ? AND guild_id = ? AND status = 'approved'`;

/**
 * Revokes a Discord user's Streamdeck access for one guild. Used for
 * self-service revokes (admins go through {@link revokeApiKeyAsAdmin}) — revoking always affects only the
 * named guild, leaving the same key's approval state in every other guild
 * untouched. A `denied` row is left as-is: denial is meant to permanently
 * block re-requesting, and revoking it would let a denied user recreate
 * access simply by calling this instead of getting approved again.
 *
 * @param discordId User's Discord snowflake.
 * @param guildId Guild to revoke access for.
 * @returns Resolves once the update completes.
 */
export async function revokeApiKey(discordId: string, guildId: string): Promise<void> {
  await getPool().execute(REVOKE_SQL, [discordId, guildId]);
}

/** The grant an Admin's revoke form was drawn for has since been replaced. */
export class GrantChangedError extends Error {}

/**
 * {@link revokeApiKey} on an Admin's authority, which is checked in the same transaction as the
 * write. The locking reads see the latest committed rows and hold them until the commit, so a
 * demotion can't land between the check and the revoke. Only the grant the Admin saw is revoked:
 * a repeated or stale form can't cancel a later request.
 *
 * @param actorDiscordId Discord snowflake of the person revoking.
 * @param discordId Key owner's Discord snowflake.
 * @param guildId Guild to revoke access for.
 * @param grantMarker The `requested_at_marker` of the row the Admin saw.
 * @returns False, with nothing written, when the actor is neither an Admin of the guild nor a bot owner.
 * @throws {GrantChangedError} when the grant has been replaced since, or the row is not approved.
 */
export async function revokeApiKeyAsAdmin(
  actorDiscordId: string, discordId: string, guildId: string, grantMarker: string,
): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [users] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT is_owner FROM `user` WHERE discord_id = ? FOR SHARE',
      [actorDiscordId],
    );
    const [members] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT access_level FROM guild_member WHERE guild_id = ? AND discord_id = ? FOR SHARE',
      [guildId, actorDiscordId],
    );
    const actor = users[0];
    if (!actor) return false;
    if (!fromBit(actor.is_owner) && Number(members[0]?.access_level ?? AccessLevel.USER) < AccessLevel.ADMIN) return false;
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      `SELECT status, ${grantMarkerSql('api_guild_approval')} AS marker FROM api_guild_approval
       WHERE discord_id = ? AND guild_id = ? FOR UPDATE`,
      [discordId, guildId],
    );
    const row = rows[0];
    // The same request, already revoked: the form was sent twice, and there is nothing left to do.
    if (row?.status === 'revoked' && String(row.marker).split('/')[0] === grantMarker.split('/')[0]) return true;
    if (row?.status !== 'approved' || row.marker !== grantMarker) {
      throw new GrantChangedError('API access has changed since the page was loaded');
    }
    await conn.execute(REVOKE_SQL, [discordId, guildId]);
    return true;
  });
}

/**
 * Lists pending Streamdeck API key requests for one guild.
 *
 * @param guildId Guild to list pending requests for.
 * @returns Pending guild-status rows for `guildId`, including requester names, oldest first.
 */
export async function getPendingRequests(guildId: string): Promise<StreamdeckKeyGuildStatusRow[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.discord_id, s.guild_id, s.status, s.requested_at, s.approved_at, s.approved_by,
            u.discord_name AS user_name, NULL AS approver_name
     FROM api_guild_approval s
     LEFT JOIN \`user\` u ON u.discord_id = s.discord_id
     WHERE s.status = 'pending' AND s.guild_id = ?
     ORDER BY s.requested_at ASC`,
    [guildId],
  );
  return rows.map(mapStatusRow);
}

/**
 * Lists all Streamdeck API key guild-statuses for one guild.
 *
 * @param guildId Guild to list statuses for.
 * @returns Guild-status rows for `guildId`, including requester/approver names, ordered by status then request time.
 */
export async function getAllApiKeys(guildId: string): Promise<StreamdeckKeyGuildStatusRow[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT s.discord_id, s.guild_id, s.status, s.requested_at, s.approved_at, s.approved_by,
            u.discord_name AS user_name, a.discord_name AS approver_name,
            ${grantMarkerSql('s')} AS marker
     FROM api_guild_approval s
     LEFT JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN \`user\` a ON a.discord_id = s.approved_by
     WHERE s.guild_id = ?
     ORDER BY s.status ASC, s.requested_at ASC`,
    [guildId],
  );
  return rows.map(mapStatusRow);
}
