// API keys and their permissions (`api_key`, `api_key_permission`): the one store behind the Stream
// Deck and companion routes. Server approval is per person, in `api_guild_approval`.
import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { hashesMatch } from './utils';
import { isApiPermission, type ApiPermission } from '../shared/apiPermissions';
import { generateSecretAndHash } from '../shared/crypto';

/** How many trailing characters of a secret are kept, so its owner can tell their keys apart. */
const KEY_HINT_LENGTH = 4;

/** A key that authenticated: who owns it and what it may do. */
export interface ActiveApiKey {
  id: number;
  discordId: string;
  permissions: ApiPermission[];
}

/**
 * Finds the unrevoked key with this hash. A key only counts while its owner can still use the panel:
 * they belong to at least one guild or are the bot owner. The hash is compared again after the lookup,
 * with a timing-safe comparison. This identifies the caller only: each route checks server approval.
 * @param hash Hex SHA-256 hash of the submitted secret.
 * @returns The key with its permissions, or null when no usable key has this hash.
 */
export async function findActiveKeyByHash(hash: string): Promise<ActiveApiKey | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT k.id, k.discord_id, k.key_hash, p.permission
     FROM api_key k
     LEFT JOIN api_key_permission p ON p.api_key_id = k.id
     WHERE k.key_hash = ? AND k.revoked_at IS NULL
       AND (
         EXISTS (SELECT 1 FROM guild_member gm WHERE gm.discord_id = k.discord_id)
         OR EXISTS (SELECT 1 FROM \`user\` u WHERE u.discord_id = k.discord_id AND u.is_owner = 1)
       )`,
    [hash],
  );
  const row = rows[0];
  if (!row || !hashesMatch(String(row.key_hash), hash)) return null;
  return {
    id: Number(row.id),
    discordId: String(row.discord_id),
    permissions: rows.map((r) => String(r.permission)).filter(isApiPermission),
  };
}

/**
 * What `GET /api/key` says about a key itself.
 * @param keyId Id of the calling key.
 * @param keyHash Hash of the secret the caller authenticated with; replaced since, the key reads as gone.
 * @returns The key's name and its owner's display name, or null when the key is no longer active.
 */
export async function getApiKeyDetails(keyId: number, keyHash: string): Promise<{ name: string; ownerName: string | null } | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT k.name, u.discord_name FROM api_key k
     JOIN \`user\` u ON u.discord_id = k.discord_id
     WHERE k.id = ? AND k.key_hash = ? AND k.revoked_at IS NULL`,
    [keyId, keyHash],
  );
  const row = rows[0];
  return row ? { name: String(row.name), ownerName: row.discord_name ?? null } : null;
}

/**
 * Locks the owner's `user` row until the transaction ends, so two changes to one user's keys can't
 * both pass a check before either writes. Take it before any plain `SELECT` in the transaction, then
 * read normally and write by id. A plain read before the lock fixes an older snapshot, and a locking
 * read of a user with no keys takes a gap lock that deadlocks with another user doing the same.
 * @param conn Connection inside a transaction.
 * @param discordId Discord snowflake of the key owner.
 * @returns Resolves once the lock is held.
 */
export async function lockKeyOwner(conn: mysql.PoolConnection, discordId: string): Promise<void> {
  const [rows] = await conn.execute<mysql.RowDataPacket[]>(
    'SELECT discord_id FROM `user` WHERE discord_id = ? FOR UPDATE',
    [discordId],
  );
  if (rows.length === 0) throw new Error('Cannot change API keys: no such user');
}

/** What a new key is created with. */
export interface NewApiKey {
  discordId: string;
  name: string;
  origin: 'manual' | 'app_login';
  permissions: readonly ApiPermission[];
}

/**
 * Creates a key and its permissions. Only the secret's hash and last few characters are stored.
 * @param conn Connection inside a transaction, so the key never exists without its permissions.
 * @param key The owner, name, origin and permissions of the new key.
 * @returns The plaintext secret (only ever returned here) and its hash.
 */
export async function insertApiKey(conn: mysql.PoolConnection, key: NewApiKey): Promise<{ secret: string; hash: string }> {
  const { secret, hash } = generateSecretAndHash();
  const [result] = await conn.execute<mysql.ResultSetHeader>(
    `INSERT INTO api_key (discord_id, name, key_hash, key_hint, origin, created_at, secret_created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, NOW(), UTC_TIMESTAMP(3), NOW())`,
    [key.discordId, key.name, hash, secret.slice(-KEY_HINT_LENGTH), key.origin],
  );
  for (const permission of key.permissions) {
    await conn.execute(
      'INSERT INTO api_key_permission (api_key_id, permission) VALUES (?, ?)',
      [result.insertId, permission],
    );
  }
  return { secret, hash };
}

/**
 * Finds the user's newest unrevoked key holding a permission. Until a user can manage several keys
 * (#1594), this is "their Stream Deck key" or "their companion key".
 * @param executor Pool, or a transaction's connection.
 * @param discordId Discord snowflake of the key owner.
 * @param permission The permission the key must hold.
 * @returns The key's id and stored hash, or null when they have none.
 */
export async function findNewestKeyWith(
  executor: mysql.Pool | mysql.PoolConnection, discordId: string, permission: ApiPermission,
): Promise<{ id: number; keyHash: string } | null> {
  const [rows] = await executor.execute<mysql.RowDataPacket[]>(
    `SELECT k.id, k.key_hash FROM api_key k
     JOIN api_key_permission p ON p.api_key_id = k.id AND p.permission = ?
     WHERE k.discord_id = ? AND k.revoked_at IS NULL
     ORDER BY k.id DESC LIMIT 1`,
    [permission, discordId],
  );
  const row = rows[0];
  return row ? { id: Number(row.id), keyHash: String(row.key_hash) } : null;
}

/**
 * Gives a key a new secret, keeping its name and permissions. The old secret stops working at once.
 * @param keyId Id of an unrevoked key.
 * @returns The new plaintext secret and its hash.
 */
export async function replaceKeySecret(keyId: number): Promise<{ secret: string; hash: string }> {
  const { secret, hash } = generateSecretAndHash();
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE api_key SET key_hash = ?, key_hint = ?, secret_created_at = UTC_TIMESTAMP(3), last_used_at = NOW()
     WHERE id = ? AND revoked_at IS NULL`,
    [hash, secret.slice(-KEY_HINT_LENGTH), keyId],
  );
  if (result.affectedRows === 0) throw new Error('Cannot replace the secret: the key no longer exists or is revoked');
  return { secret, hash };
}

/**
 * Revokes every unrevoked key of a user that holds a permission.
 * @param conn Connection inside a transaction that holds {@link lockKeyOwner}.
 * @param discordId Discord snowflake of the key owner.
 * @param permission The permission that selects the keys.
 * @returns Resolves once the update completes.
 */
export async function revokeKeysWith(conn: mysql.PoolConnection, discordId: string, permission: ApiPermission): Promise<void> {
  // A plain read, then an update by primary key: see lockKeyOwner on why this takes no gap lock.
  const [rows] = await conn.execute<mysql.RowDataPacket[]>(
    `SELECT k.id FROM api_key k
     JOIN api_key_permission p ON p.api_key_id = k.id AND p.permission = ?
     WHERE k.discord_id = ? AND k.revoked_at IS NULL`,
    [permission, discordId],
  );
  for (const row of rows) {
    await conn.execute('UPDATE api_key SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL', [row.id]);
  }
}
