import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { AccessLevel } from './users';
import { fromBit } from './utils';
import { findNewestKeyWith, insertApiKey, lockKeyOwner, replaceKeySecret } from './apiKeys';
import { STREAMDECK_PERMISSIONS } from '../shared/apiPermissions';

/** Per-guild approval state for a Streamdeck API key. */
export interface StreamdeckKeyGuildStatusRow {
  discord_id: string;
  guild_id: string;
  status: 'pending' | 'approved' | 'revoked' | 'denied';
  requested_at: Date;
  approved_at: Date | null;
  approved_by: string | null;
  user_name: string | null;
  approver_name: string | null;
}

// A "Stream Deck key" is an `api_key` row holding the Stream Deck permissions, and its server
// approval is the owner's `api_guild_approval` row.

/** The permission that picks out a user's Stream Deck key among their keys. */
const STREAMDECK_KEY_MARKER = 'sfx.play';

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
 * Returns true if the Discord user already has a Streamdeck API key, regardless of its
 * per-guild approval state.
 *
 * @param discordId User's Discord snowflake.
 * @returns True if the user has an unrevoked Streamdeck key.
 */
export async function hasApiKey(discordId: string): Promise<boolean> {
  return (await findNewestKeyWith(getPool(), discordId, STREAMDECK_KEY_MARKER)) !== null;
}

/**
 * Creates a user's guild-approval row, or updates it on a repeat request. A `denied` row keeps every
 * column, and `last_revoked_at` is never touched.
 * @param executor Pool, or a transaction's connection.
 * @param discordId Requesting user's Discord snowflake.
 * @param guildId Guild being requested.
 * @param status The status a request from this user starts with.
 * @returns Resolves once the upsert completes.
 */
async function upsertGuildRequest(
  executor: mysql.Pool | mysql.PoolConnection, discordId: string, guildId: string, status: 'pending' | 'approved',
): Promise<void> {
  const now = new Date();
  const approved = status === 'approved';
  await executor.execute(
    `INSERT INTO api_guild_approval
       (discord_id, guild_id, status, requested_at, approved_at, approved_by)
     VALUES (?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       status       = IF(api_guild_approval.status = 'denied', api_guild_approval.status,       new_row.status),
       requested_at = IF(api_guild_approval.status = 'denied', api_guild_approval.requested_at, new_row.requested_at),
       approved_at  = IF(api_guild_approval.status = 'denied', api_guild_approval.approved_at,  new_row.approved_at),
       approved_by  = IF(api_guild_approval.status = 'denied', api_guild_approval.approved_by,  new_row.approved_by)`,
    [discordId, guildId, status, now, approved ? now : null, approved ? discordId : null],
  );
}

/**
 * Creates a brand-new Streamdeck API key for a user who doesn't have one yet,
 * together with their first guild's approval-status row. Refuses a user who already has
 * one — use {@link requestGuildAccessForExistingKey} to extend an existing key to another guild.
 *
 * @param discordId Requesting user's Discord snowflake.
 * @param accessLevel The user's effective access level in `guildId`, used to decide auto-approval.
 * @param guildId The first guild this key will act on.
 * @returns The plaintext key (only ever returned here — only the hash is stored), its
 *   {@link keyVersionFromHash} marker, and its status.
 */
export async function createApiKeyAndRequestGuildAccess(
  discordId: string,
  accessLevel: number,
  guildId: string,
): Promise<{ plain: string; version: string; status: 'pending' | 'approved' }> {
  const status = initialStatus(accessLevel);

  // Key and guild request commit together — a partial failure would strand a key
  // with no guild-status row, and the plaintext (only ever returned here) would be
  // unrecoverable. The owner lock stops two requests each creating a key.
  const { secret, hash } = await withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    if (await findNewestKeyWith(conn, discordId, STREAMDECK_KEY_MARKER)) {
      throw new Error('Cannot create a Streamdeck API key: the user already has one');
    }
    const created = await insertApiKey(conn, { discordId, name: 'Stream Deck', origin: 'manual', permissions: STREAMDECK_PERMISSIONS });
    await upsertGuildRequest(conn, discordId, guildId, status);
    return created;
  });

  return { plain: secret, version: keyVersionFromHash(hash), status };
}

/**
 * Requests (or re-requests) access to another guild for a Discord user who
 * already has a Streamdeck API key. Reuses the existing key — no new
 * plaintext is generated or returned, since only the key's hash is stored.
 * Manager+ access levels are auto-approved; everyone else is queued as
 * pending. Throws if a previous request for this (user, guild) pair was denied.
 *
 * @param discordId Requesting user's Discord snowflake.
 * @param accessLevel The user's effective access level in `guildId`, used to decide auto-approval.
 * @param guildId The guild to request access for.
 * @returns The resulting status for this guild.
 */
export async function requestGuildAccessForExistingKey(
  discordId: string,
  accessLevel: number,
  guildId: string,
): Promise<{ status: 'pending' | 'approved' }> {
  const status = initialStatus(accessLevel);
  await upsertGuildRequest(getPool(), discordId, guildId, status);

  const after = await getGuildStatusForKey(discordId, guildId);
  if (after?.status === 'denied') {
    throw new Error('API key request rejected: previous request was denied');
  }
  return { status };
}

/**
 * Rotates a user's Streamdeck API key secret (e.g. after it's lost), keeping
 * every guild's existing approval state untouched — only the key's identity
 * (hash) changes, so the old key stops working everywhere immediately.
 *
 * @param discordId User's Discord snowflake; must already have a key.
 * @returns The new plaintext key and its {@link keyVersionFromHash} marker.
 */
export async function rotateApiKey(discordId: string): Promise<{ plain: string; version: string }> {
  const key = await findNewestKeyWith(getPool(), discordId, STREAMDECK_KEY_MARKER);
  if (!key) throw new Error('Cannot rotate: no existing Streamdeck API key');
  const { secret, hash } = await replaceKeySecret(key.id);
  return { plain: secret, version: keyVersionFromHash(hash) };
}

/**
 * An opaque marker for one particular key secret, derived from its stored hash. The key page
 * embeds it in its "generate a new key" form, so a resubmitted form (browser refresh, Back then
 * Forward) can tell the key it was rendered for has already been replaced and must not rotate
 * again. Hashed again with a fixed prefix so the stored hash itself never reaches the page.
 * @param keyHash Hex SHA-256 hash of the key, as stored in `api_key.key_hash`.
 * @returns A 32-character hex marker.
 */
export function keyVersionFromHash(keyHash: string): string {
  return createHash('sha256').update(`streamdeck-key-version:${keyHash}`).digest('hex').slice(0, 32);
}

/**
 * The {@link keyVersionFromHash} marker for a user's current key.
 * @param discordId Key owner's Discord snowflake.
 * @returns The marker, or null when the user has no key.
 */
export async function getApiKeyVersion(discordId: string): Promise<string | null> {
  const key = await findNewestKeyWith(getPool(), discordId, STREAMDECK_KEY_MARKER);
  return key ? keyVersionFromHash(key.keyHash) : null;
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

// A repeat revoke matches nothing, so `last_revoked_at` keeps the time access was first taken away.
const REVOKE_SQL = `UPDATE api_guild_approval SET status = 'revoked', last_revoked_at = UTC_TIMESTAMP(3)
  WHERE discord_id = ? AND guild_id = ? AND status IN ('pending','approved')`;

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

/**
 * {@link revokeApiKey} on an Admin's authority, which is checked in the same transaction as the
 * write. The locking reads see the latest committed rows and hold them until the commit, so a
 * demotion can't land between the check and the revoke.
 *
 * @param actorDiscordId Discord snowflake of the person revoking.
 * @param discordId Key owner's Discord snowflake.
 * @param guildId Guild to revoke access for.
 * @returns False, with nothing written, when the actor is neither an Admin of the guild nor a bot owner.
 */
export async function revokeApiKeyAsAdmin(actorDiscordId: string, discordId: string, guildId: string): Promise<boolean> {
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
            u.discord_name AS user_name, a.discord_name AS approver_name
     FROM api_guild_approval s
     LEFT JOIN \`user\` u ON u.discord_id = s.discord_id
     LEFT JOIN \`user\` a ON a.discord_id = s.approved_by
     WHERE s.guild_id = ?
     ORDER BY s.status ASC, s.requested_at ASC`,
    [guildId],
  );
  return rows.map(mapStatusRow);
}
