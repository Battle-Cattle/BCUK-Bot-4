// What a user does to their own API keys from the web panel. Every function is scoped by the owner's
// Discord ID, so another user's key id reads as not found.
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { generateApiKeySecret, insertApiKey, KEY_HINT_LENGTH, lockKeyOwner } from './apiKeys';
import { EXPIRES_AT, IS_EXPIRED } from './apiKeyExpiry';
import { COMPANION_PERMISSION, isApiPermission, type ApiPermission } from '../shared/apiPermissions';

/** No active key of this user has the id. */
export class ApiKeyNotFoundError extends Error {}

/** The form was drawn for keys that have changed since, such as a resubmitted form. */
export class StaleKeyFormError extends Error {}

/** One of a user's active keys, as the panel lists it. */
export interface ManagedApiKey {
  id: number;
  name: string;
  /** Last characters of the secret; null for a key copied from the old tables. */
  hint: string | null;
  origin: 'manual' | 'app_login';
  permissions: ApiPermission[];
  inactivityDays: number;
  createdAt: Date;
  /** Last request with the key, or when its secret was made or it was turned back on. */
  lastUsedAt: Date;
  expiresAt: Date;
  /** True once unused for longer than its limit: refused until turned back on. */
  expired: boolean;
  /** True from 14 days before expiry. */
  expiresSoon: boolean;
  /** Marker for the current secret, for the regenerate form (see {@link keyVersionFromHash}). */
  version: string;
  /** True when the key is older than the server's last revoke, so it is refused there until replaced. */
  regenerateRequired: boolean;
}

/** A user's active keys, plus what the create form carries. */
export interface ManagedApiKeys {
  keys: ManagedApiKey[];
  /** Highest key id the user still has a row for (0 for none): a create made for another value is stale. */
  createMarker: number;
}

/** The settings of a key its owner chooses. */
export interface ApiKeySettings {
  name: string;
  permissions: readonly ApiPermission[];
  inactivityDays: number;
}

/** A secret just made, shown once. */
export interface NewKeySecret {
  id: number;
  secret: string;
  version: string;
}

/**
 * An opaque marker for one particular key secret, derived from its stored hash and hashed again with
 * a fixed prefix, so the stored hash never reaches a page.
 * @param keyHash Hex SHA-256 hash of the key, as stored in `api_key.key_hash`.
 * @returns A 32-character hex marker.
 */
export function keyVersionFromHash(keyHash: string): string {
  return createHash('sha256').update(`api-key-version:${keyHash}`).digest('hex').slice(0, 32);
}

/**
 * Maps the rows of one key (one per permission) to what the panel lists.
 * @param rows Rows of one key, at least one.
 * @returns The key.
 */
function mapManagedKey(rows: mysql.RowDataPacket[]): ManagedApiKey {
  // Only called with a non-empty group.
  const row = rows[0]!;
  return {
    id: Number(row.id),
    name: String(row.name),
    hint: row.key_hint ?? null,
    origin: row.origin as ManagedApiKey['origin'],
    permissions: rows.map((r) => String(r.permission)).filter(isApiPermission),
    inactivityDays: Number(row.inactivity_days),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    expired: Number(row.expired) === 1,
    expiresSoon: Number(row.expires_soon) === 1,
    version: keyVersionFromHash(String(row.key_hash)),
    regenerateRequired: Number(row.blocked ?? 0) === 1,
  };
}

/**
 * Lists a user's active keys, newest first.
 * @param discordId Discord snowflake of the key owner.
 * @param guildId Server that `regenerateRequired` is judged for.
 * @returns The keys and the marker for the create form.
 */
export async function listApiKeys(discordId: string, guildId: string): Promise<ManagedApiKeys> {
  // Read first: a key created between the two reads then makes the form stale, not the list.
  const [marker] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT COALESCE(MAX(id), 0) AS marker FROM api_key WHERE discord_id = ?', [discordId],
  );
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT k.id, k.name, k.key_hint, k.key_hash, k.origin, k.inactivity_days, k.created_at, k.last_used_at,
            ${EXPIRES_AT} AS expires_at, (${IS_EXPIRED}) AS expired,
            (${EXPIRES_AT} <= NOW() + INTERVAL 14 DAY) AS expires_soon,
            p.permission, (s.last_revoked_at IS NOT NULL AND k.secret_created_at <= s.last_revoked_at) AS blocked
     FROM api_key k
     LEFT JOIN api_key_permission p ON p.api_key_id = k.id
     LEFT JOIN api_guild_approval s ON s.discord_id = k.discord_id AND s.guild_id = ?
     WHERE k.discord_id = ? AND k.revoked_at IS NULL
     ORDER BY k.id DESC, p.permission`,
    [guildId, discordId],
  );
  const byKey = new Map<number, mysql.RowDataPacket[]>();
  for (const row of rows) {
    const id = Number(row.id);
    byKey.set(id, [...(byKey.get(id) ?? []), row]);
  }
  return { keys: [...byKey.values()].map(mapManagedKey), createMarker: Number(marker[0]?.marker ?? 0) };
}

/**
 * Creates a key from the panel.
 * @param discordId Discord snowflake of the key owner.
 * @param settings Name, permissions and inactivity limit of the new key.
 * @param createMarker {@link ManagedApiKeys.createMarker} of the list the form was drawn with.
 * @returns The new secret.
 * @throws {StaleKeyFormError} when a key has been created since, {@link ApiKeyLimitError} at the limit.
 */
export async function createApiKey(discordId: string, settings: ApiKeySettings, createMarker: number): Promise<NewKeySecret> {
  return withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    const [marker] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT COALESCE(MAX(id), 0) AS marker FROM api_key WHERE discord_id = ?', [discordId],
    );
    if (Number(marker[0]?.marker ?? 0) !== createMarker) throw new StaleKeyFormError('API keys have changed');
    const { id, secret, hash } = await insertApiKey(conn, { discordId, origin: 'manual', ...settings });
    return { id, secret, version: keyVersionFromHash(hash) };
  });
}

/**
 * Changes a key's name, permissions and inactivity limit, keeping its secret. Stored permissions this
 * build doesn't know are left alone.
 * @param discordId Discord snowflake of the key owner.
 * @param keyId Id of the key.
 * @param settings The new name, permissions and inactivity limit.
 * @returns Whether the key's open event streams must be closed: `companion.events` was taken away,
 *   or the limit was shortened, which the streams' next check of the key wouldn't see in time.
 * @throws {ApiKeyNotFoundError} when the user has no such active key, or it has expired: changing
 *   the limit must not be a way to bring one back.
 */
export async function updateApiKey(discordId: string, keyId: number, settings: ApiKeySettings): Promise<{ closeStreams: boolean }> {
  return withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    const [owned] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT inactivity_days FROM api_key WHERE id = ? AND discord_id = ? AND revoked_at IS NULL', [keyId, discordId],
    );
    const before = owned[0];
    if (!before) throw new ApiKeyNotFoundError('No such API key');
    const [result] = await conn.execute<mysql.ResultSetHeader>(
      `UPDATE api_key SET name = ?, inactivity_days = ? WHERE id = ? AND revoked_at IS NULL AND NOT (${IS_EXPIRED})`,
      [settings.name, settings.inactivityDays, keyId],
    );
    // Expired, or revoked since the read above: a revoke takes no lock on the owner.
    if (result.affectedRows === 0) throw new ApiKeyNotFoundError('No such API key');
    const [rows] = await conn.execute<mysql.RowDataPacket[]>('SELECT permission FROM api_key_permission WHERE api_key_id = ?', [keyId]);
    const held = rows.map((r) => String(r.permission)).filter(isApiPermission);
    const removed = held.filter((p) => !settings.permissions.includes(p));
    for (const permission of removed) {
      await conn.execute('DELETE FROM api_key_permission WHERE api_key_id = ? AND permission = ?', [keyId, permission]);
    }
    for (const permission of settings.permissions.filter((p) => !held.includes(p))) {
      await conn.execute('INSERT INTO api_key_permission (api_key_id, permission) VALUES (?, ?)', [keyId, permission]);
    }
    const shortened = settings.inactivityDays < Number(before.inactivity_days);
    return { closeStreams: shortened || removed.includes(COMPANION_PERMISSION) };
  });
}

/**
 * Gives a key a new secret, keeping everything else. The old secret stops working at once.
 * @param discordId Discord snowflake of the key owner.
 * @param keyId Id of the key.
 * @param version {@link ManagedApiKey.version} of the secret the form was drawn for.
 * @returns The new secret.
 * @throws {ApiKeyNotFoundError} when the user has no such active key, {@link StaleKeyFormError} when
 *   its secret has been replaced since.
 */
export async function regenerateApiKey(discordId: string, keyId: number, version: string): Promise<NewKeySecret> {
  return withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT key_hash FROM api_key WHERE id = ? AND discord_id = ? AND revoked_at IS NULL', [keyId, discordId],
    );
    const current = rows[0];
    if (!current) throw new ApiKeyNotFoundError('No such API key');
    if (keyVersionFromHash(String(current.key_hash)) !== version) throw new StaleKeyFormError('The secret has been replaced');
    const { secret, hash } = generateApiKeySecret();
    const [result] = await conn.execute<mysql.ResultSetHeader>(
      `UPDATE api_key SET key_hash = ?, key_hint = ?, secret_created_at = UTC_TIMESTAMP(3), last_used_at = NOW()
       WHERE id = ? AND discord_id = ? AND revoked_at IS NULL`,
      [hash, secret.slice(-KEY_HINT_LENGTH), keyId, discordId],
    );
    // Revoked since the read above: a revoke takes no lock on the owner.
    if (result.affectedRows === 0) throw new ApiKeyNotFoundError('No such API key');
    return { id: keyId, secret, version: keyVersionFromHash(hash) };
  });
}

/**
 * Turns an expired key back on by restarting its inactivity period. It keeps its secret.
 * @param discordId Discord snowflake of the key owner.
 * @param keyId Id of the key.
 * @returns False when the user has no such unrevoked key.
 */
export async function reactivateApiKey(discordId: string, keyId: number): Promise<boolean> {
  // Not limited to expired keys, so a form sent twice succeeds both times.
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    'UPDATE api_key SET last_used_at = NOW() WHERE id = ? AND discord_id = ? AND revoked_at IS NULL',
    [keyId, discordId],
  );
  return result.affectedRows > 0;
}

/**
 * Whether a key still has the secret with this marker, so a just-made secret may be shown again.
 * @param discordId Discord snowflake of the key owner.
 * @param keyId Id of the key.
 * @param version Marker of the secret.
 * @returns False once the key is revoked or its secret replaced.
 */
export async function isApiKeyVersionCurrent(discordId: string, keyId: number, version: string): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT key_hash FROM api_key WHERE id = ? AND discord_id = ? AND revoked_at IS NULL', [keyId, discordId],
  );
  return !!rows[0] && keyVersionFromHash(String(rows[0].key_hash)) === version;
}

/**
 * Revokes one key. Written at once, taking no lock a queued change could hold up.
 * @param discordId Discord snowflake of the key owner.
 * @param keyId Id of the key.
 * @returns False when the user had no such active key.
 */
export async function revokeApiKeyById(discordId: string, keyId: number): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    'UPDATE api_key SET revoked_at = NOW() WHERE id = ? AND discord_id = ? AND revoked_at IS NULL',
    [keyId, discordId],
  );
  return result.affectedRows > 0;
}

/**
 * Revokes every active key of a user.
 * @param discordId Discord snowflake of the key owner.
 * @returns The ids of the revoked keys, whose open event streams must be closed.
 */
export async function revokeAllApiKeys(discordId: string): Promise<number[]> {
  return withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    // A plain read, then updates by primary key: a range update would take gap locks.
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT id FROM api_key WHERE discord_id = ? AND revoked_at IS NULL', [discordId],
    );
    const ids = rows.map((r) => Number(r.id));
    for (const id of ids) {
      await conn.execute('UPDATE api_key SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL', [id]);
    }
    return ids;
  });
}
