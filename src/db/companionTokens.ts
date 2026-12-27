import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { findActiveKeyByHash, insertApiKey, lockKeyOwner } from './apiKeys';
import { COMPANION_PERMISSION } from '../shared/apiPermissions';

// A "companion token" is an `api_key` row holding `companion.events`.

/** A token made by an app login, and the keys it replaced. */
export interface IssuedCompanionToken {
  /** The plaintext token (only ever returned here — only the hash is stored). */
  token: string;
  /** Ids of the earlier login keys it revoked, whose open connections must be closed. */
  replacedKeyIds: number[];
}

/**
 * Issues the companion app token for an app login inside a transaction: the companion keys earlier
 * logins made are revoked and a new one created. Keys made on the web panel are left alone, whatever
 * their permissions. Takes a connection so it can be part of the OAuth code exchange.
 *
 * @param conn - Connection inside a transaction.
 * @param discordId - Discord snowflake to issue the token for.
 * @returns The plaintext token and the ids of the keys it replaced.
 * @throws {ApiKeyLimitError} when the user already holds as many keys as they can.
 */
export async function issueTokenOnConnection(conn: mysql.PoolConnection, discordId: string): Promise<IssuedCompanionToken> {
  await lockKeyOwner(conn, discordId);
  // A plain read, then updates by primary key: see lockKeyOwner on why this takes no gap lock.
  const [rows] = await conn.execute<mysql.RowDataPacket[]>(
    `SELECT k.id FROM api_key k
     JOIN api_key_permission p ON p.api_key_id = k.id AND p.permission = ?
     WHERE k.discord_id = ? AND k.origin = 'app_login' AND k.revoked_at IS NULL`,
    [COMPANION_PERMISSION, discordId],
  );
  const replacedKeyIds = rows.map((r) => Number(r.id));
  for (const id of replacedKeyIds) {
    await conn.execute('UPDATE api_key SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL', [id]);
  }
  const { secret } = await insertApiKey(conn, {
    discordId, name: 'Companion app', origin: 'app_login', permissions: [COMPANION_PERMISSION],
  });
  return { token: secret, replacedKeyIds };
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
