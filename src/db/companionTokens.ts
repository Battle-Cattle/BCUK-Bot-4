import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { findActiveKeyByHash, insertApiKey, lockKeyOwner, revokeKeysWith } from './apiKeys';
import { COMPANION_PERMISSION } from '../shared/apiPermissions';

export interface CompanionTokenStatus {
  hasToken: boolean;
  createdAt: Date;
}

// A "companion token" is an `api_key` row holding `companion.events`.

/**
 * Issues (or replaces) the companion app token for a Discord user inside a transaction: any
 * companion key they already have is revoked and a new one created, so a user has at most one
 * active token. Takes a connection so it can be part of a larger transaction (the OAuth code
 * exchange).
 *
 * @param conn - Connection inside a transaction.
 * @param discordId - Discord snowflake to issue the token for.
 * @param origin - How the key was made: on the web panel, or by the app's login.
 * @returns The plaintext token (only ever returned here — only the hash is stored).
 */
export async function issueTokenOnConnection(
  conn: mysql.PoolConnection,
  discordId: string,
  origin: 'manual' | 'app_login',
): Promise<string> {
  await lockKeyOwner(conn, discordId);
  await revokeKeysWith(conn, discordId, COMPANION_PERMISSION);
  const { secret } = await insertApiKey(conn, { discordId, name: 'Companion app', origin, permissions: [COMPANION_PERMISSION] });
  return secret;
}

/**
 * Issues (or replaces) the companion app token for a Discord user from the web panel. See
 * `issueTokenOnConnection` for the behaviour; this variant runs in its own transaction.
 *
 * @param discordId - Discord snowflake to issue the token for.
 * @returns The plaintext token (only ever returned here — only the hash is stored).
 */
export async function issueToken(discordId: string): Promise<string> {
  return withTransaction((conn) => issueTokenOnConnection(conn, discordId, 'manual'));
}

/**
 * Looks up the Discord ID owning an active (non-revoked) companion token by its SHA-256 hash. The
 * key must hold `companion.events`, so a Stream Deck key is refused. A member removed from their
 * last guild is refused without their token being revoked (see `findActiveKeyByHash`), so it
 * works again if they are added back.
 *
 * @param hash - SHA-256 hash of the submitted plaintext token.
 * @returns The owning Discord ID, or null if no active token of a member with access matches.
 */
export async function findDiscordIdByTokenHash(hash: string): Promise<string | null> {
  const key = await findActiveKeyByHash(hash);
  return key?.permissions.includes(COMPANION_PERMISSION) ? key.discordId : null;
}

/**
 * Gets the current companion token status for a Discord user.
 *
 * @param discordId - Discord snowflake to look up.
 * @returns Token presence/creation date, or null if the user never issued one.
 */
export async function getTokenStatus(discordId: string): Promise<CompanionTokenStatus | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT k.created_at, k.revoked_at FROM api_key k
     JOIN api_key_permission p ON p.api_key_id = k.id AND p.permission = ?
     WHERE k.discord_id = ?
     ORDER BY k.id DESC LIMIT 1`,
    [COMPANION_PERMISSION, discordId],
  );
  const row = rows[0];
  if (!row) return null;
  return { hasToken: row.revoked_at === null, createdAt: row.created_at };
}

/**
 * Revokes a Discord user's companion app token, regardless of its current status.
 *
 * @param discordId - Discord snowflake whose token should be revoked.
 * @returns A promise that resolves once the update completes.
 */
export async function revokeToken(discordId: string): Promise<void> {
  await withTransaction(async (conn) => {
    await lockKeyOwner(conn, discordId);
    await revokeKeysWith(conn, discordId, COMPANION_PERMISSION);
  });
}

/**
 * Revokes one specific companion app token, only if it isn't already revoked. A request
 * authenticated with a token that has since been replaced therefore can't revoke the new one.
 *
 * @param discordId - Discord snowflake the token belongs to.
 * @param keyHash - SHA-256 hash of the token to revoke.
 * @returns True if that token was active and is now revoked, false otherwise.
 */
export async function revokeTokenByHash(discordId: string, keyHash: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE api_key SET revoked_at = NOW()
     WHERE discord_id = ? AND key_hash = ? AND revoked_at IS NULL`,
    [discordId, keyHash],
  );
  return result.affectedRows > 0;
}
