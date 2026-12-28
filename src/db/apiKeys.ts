// API keys and their permissions (`api_key`, `api_key_permission`): the one store behind the Stream
// Deck and companion routes. Server approval is per person, in `api_guild_approval`.
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { hashesMatch } from './utils';
import { isApiPermission, type ApiPermission } from '../shared/apiPermissions';
import { generateSecretAndHash } from '../shared/crypto';

/** How many unrevoked keys one user can hold. */
export const API_KEY_LIMIT = 25;

/** Starts every new secret, so a leaked one is recognisable. Older secrets don't have it and still work. */
const API_KEY_PREFIX = 'bcuk_';

/** A new key was refused: the owner already holds {@link API_KEY_LIMIT} unrevoked keys. */
export class ApiKeyLimitError extends Error {}

/** How many trailing characters of a secret are kept, so its owner can tell their keys apart. */
export const KEY_HINT_LENGTH = 4;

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

/**
 * Generates a key secret and the hash of it that is stored.
 * @returns The plaintext secret, prefixed, and the hex SHA-256 of the whole string.
 */
export function generateApiKeySecret(): { secret: string; hash: string } {
  const secret = `${API_KEY_PREFIX}${generateSecretAndHash().secret}`;
  return { secret, hash: createHash('sha256').update(secret).digest('hex') };
}

/**
 * How many unrevoked keys a user holds, out of {@link API_KEY_LIMIT}.
 * @param discordId Discord snowflake of the key owner.
 * @returns The count.
 */
export async function countActiveApiKeys(discordId: string): Promise<number> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT COUNT(*) AS n FROM api_key WHERE discord_id = ? AND revoked_at IS NULL', [discordId],
  );
  // COUNT of one user's keys: far within Number's safe range.
  return Number(rows[0]?.n ?? 0);
}

/** What a new key is created with. */
export interface NewApiKey {
  discordId: string;
  name: string;
  origin: 'manual' | 'app_login';
  permissions: readonly ApiPermission[];
  /** Days without use before the key expires; the column's default when omitted. */
  inactivityDays?: number;
}

/**
 * Creates a key and its permissions, unless the owner is at {@link API_KEY_LIMIT}. Only the secret's hash and last few characters are stored.
 * @param conn Connection inside a transaction that holds {@link lockKeyOwner}, so the key never exists
 *   without its permissions and two creates can't both pass the limit.
 * @param key The owner, name, origin, permissions and inactivity limit of the new key.
 * @returns The key's id, the plaintext secret (only ever returned here) and its hash.
 * @throws {ApiKeyLimitError} when the owner is at the limit.
 */
export async function insertApiKey(conn: mysql.PoolConnection, key: NewApiKey): Promise<{ id: number; secret: string; hash: string }> {
  const [counted] = await conn.execute<mysql.RowDataPacket[]>(
    'SELECT COUNT(*) AS n FROM api_key WHERE discord_id = ? AND revoked_at IS NULL',
    [key.discordId],
  );
  // COUNT of one user's keys: far within Number's safe range.
  if (Number(counted[0]?.n ?? 0) >= API_KEY_LIMIT) throw new ApiKeyLimitError('API key limit reached');

  const { secret, hash } = generateApiKeySecret();
  const [result] = await conn.execute<mysql.ResultSetHeader>(
    `INSERT INTO api_key
       (discord_id, name, key_hash, key_hint, origin, inactivity_days, created_at, secret_created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW(), UTC_TIMESTAMP(3), NOW())`,
    [key.discordId, key.name, hash, secret.slice(-KEY_HINT_LENGTH), key.origin, key.inactivityDays ?? 90],
  );
  for (const permission of key.permissions) {
    await conn.execute(
      'INSERT INTO api_key_permission (api_key_id, permission) VALUES (?, ?)',
      [result.insertId, permission],
    );
  }
  return { id: Number(result.insertId), secret, hash };
}
