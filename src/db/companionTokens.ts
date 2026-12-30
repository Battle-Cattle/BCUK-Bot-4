import mysql from 'mysql2/promise';
import { getPool } from './pool';
import { findActiveKeyByHash } from './apiKeys';
import { COMPANION_PERMISSION } from '../shared/apiPermissions';

// A "companion token" is an `api_key` row holding `companion.events`.

/** An active companion key: whose it is and how long it has left unused. */
export interface CompanionKey {
  discordId: string;
  expiresInSeconds: number;
}

/**
 * Looks up an active (non-revoked, unexpired) companion token by its SHA-256 hash. The key must hold
 * `companion.events`, so a Stream Deck key is refused. A member removed from their last guild is
 * refused without their token being revoked (see `findActiveKeyByHash`), so it works again if they
 * are added back.
 *
 * @param hash - SHA-256 hash of the submitted plaintext token.
 * @returns The key's owner and remaining time, or null if no active token of a member with access matches.
 */
export async function findCompanionKeyByHash(hash: string): Promise<CompanionKey | null> {
  const key = await findActiveKeyByHash(hash);
  if (!key || key.expired || !key.permissions.includes(COMPANION_PERMISSION)) return null;
  return { discordId: key.discordId, expiresInSeconds: key.expiresInSeconds };
}

/**
 * Revokes the key a logout was made with, only if it isn't already revoked. A request
 * authenticated with a secret that has since been replaced therefore can't revoke the new one.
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
