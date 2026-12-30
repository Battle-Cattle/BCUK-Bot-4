import { createHash } from 'crypto';
import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { insertApiKey, lockKeyOwner } from './apiKeys';
import { generateSecretAndHash } from '../shared/crypto';
import { isApiPermission, type ApiPermission } from '../shared/apiPermissions';

const CODE_TTL_SECONDS = 60;

/** What a code is issued for: who allowed the login, and the key the exchange makes from it. */
export interface CodeGrant {
  discordId: string;
  /** The app's PKCE S256 challenge; the code only exchanges with the matching verifier. */
  codeChallenge: string | null;
  /** Name of the key. */
  keyName: string;
  /** What the user allowed the key to do. */
  permissions: readonly ApiPermission[];
  /** The user's `session_generation` in the session that allowed the login; the exchange refuses it once it moves on. */
  sessionGeneration: number;
}

/**
 * Creates a short-lived, single-use authorization code for an app's loopback OAuth login.
 * Only the SHA-256 hash is persisted. The expiry is computed by the DB server
 * (`DATE_ADD(NOW(), ...)`) rather than the app clock, so it stays consistent with
 * `consumeCodeOnConnection`'s `expires_at > NOW()` check even if the app and DB clocks drift.
 * @param grant - The user, PKCE challenge, key name, permissions and session generation the code carries.
 * @returns The plaintext code (only ever returned here — only the hash is stored).
 */
export async function createCode(grant: CodeGrant): Promise<string> {
  const { secret: plain, hash } = generateSecretAndHash(24);
  await getPool().execute(
    `INSERT INTO companion_oauth_codes (code_hash, discord_id, expires_at, used_at, code_challenge, key_name, permissions,
       session_generation)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), NULL, ?, ?, ?, ?)`,
    [
      hash, grant.discordId, CODE_TTL_SECONDS, grant.codeChallenge, grant.keyName, grant.permissions.join(' '),
      grant.sessionGeneration,
    ],
  );
  return plain;
}

/**
 * The PKCE S256 challenge for a verifier: base64url (no padding) of its SHA-256 (RFC 7636 §4.2).
 * @param codeVerifier - The app's plaintext code verifier.
 * @returns The challenge to compare against the one stored with the code.
 */
export function pkceS256Challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

/**
 * Marks a code used (if it exists, hasn't expired, and hasn't already been consumed) and returns
 * what it was issued for. The UPDATE's `used_at IS NULL AND expires_at > NOW()` guard makes this
 * safe against the same code being redeemed twice concurrently. Called within a transaction.
 *
 * A code issued with a PKCE challenge only matches when `verifierChallenge` equals it, and a code
 * issued without one only matches when no verifier was sent (RFC 9700 §4.8.2: a verifier with no
 * stored challenge means the login didn't come from this client, e.g. an injected code).
 * `code_challenge = NULL` is never true, so a missing verifier never satisfies a stored challenge.
 *
 * @param conn - Transaction connection to run the queries on.
 * @param hash - SHA-256 hash of the plaintext code.
 * @param verifierChallenge - S256 challenge of the presented code verifier, or null if none was sent.
 * @returns The code's user, key name, permissions and session generation, or null if invalid/expired/already used, or
 *   its PKCE challenge doesn't match.
 */
async function consumeCodeOnConnection(
  conn: mysql.PoolConnection, hash: string, verifierChallenge: string | null,
): Promise<Omit<CodeGrant, 'codeChallenge'> | null> {
  const [result] = await conn.execute<mysql.ResultSetHeader>(
    `UPDATE companion_oauth_codes
     SET used_at = NOW()
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > NOW()
       AND ((code_challenge IS NULL AND ? IS NULL) OR code_challenge = ?)`,
    [hash, verifierChallenge, verifierChallenge],
  );
  if (result.affectedRows === 0) return null;

  const [rows] = await conn.execute<mysql.RowDataPacket[]>(
    // A locking read, so no snapshot is taken before the key owner is locked (see lockKeyOwner).
    `SELECT discord_id, key_name, permissions, session_generation FROM companion_oauth_codes WHERE code_hash = ? FOR UPDATE`,
    [hash],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    discordId: String(row.discord_id),
    keyName: String(row.key_name),
    permissions: String(row.permissions).split(' ').filter(isApiPermission),
    sessionGeneration: Number(row.session_generation),
  };
}

/** A newly-made app login key, plus who it belongs to. */
export interface CompanionTokenExchange {
  /** The plaintext key (only ever returned here — only the hash is stored). */
  token: string;
  discordId: string;
}

/**
 * Atomically exchanges a login code for a new key: marks the code used and creates the key the code
 * describes, in one DB transaction, so a failure creating the key rolls back the "used" mark instead
 * of permanently burning the code. The user's other keys are left alone. A code allowed by a session
 * that has since been signed out ("sign out other sessions") makes no key.
 *
 * @param code - Plaintext code presented by the app.
 * @param codeVerifier - The app's PKCE code verifier, or null if it didn't send one. Required when
 *   the code was issued with a challenge.
 * @returns The plaintext key and its owner's Discord ID, or null if the code is
 *   invalid/expired/already used, fails its PKCE check, or its session has been signed out.
 * @throws {ApiKeyLimitError} when the user holds as many keys as they can; the code stays unused.
 */
export async function exchangeCodeForToken(code: string, codeVerifier: string | null = null): Promise<CompanionTokenExchange | null> {
  const hash = createHash('sha256').update(code).digest('hex');
  const verifierChallenge = codeVerifier === null ? null : pkceS256Challenge(codeVerifier);
  class CodeNotFoundError extends Error {}
  try {
    return await withTransaction(async (conn) => {
      const grant = await consumeCodeOnConnection(conn, hash, verifierChallenge);
      // Throwing (rather than returning null) rolls back the "used" mark applied above, so a row
      // that vanishes between the UPDATE and the SELECT doesn't burn the code with no key to show.
      if (!grant) throw new CodeNotFoundError();
      // Read under the lock, which a sign-out has to wait for, so none can land between this and the key.
      if ((await lockKeyOwner(conn, grant.discordId)) !== grant.sessionGeneration) throw new CodeNotFoundError();
      const { secret } = await insertApiKey(conn, {
        discordId: grant.discordId, name: grant.keyName, origin: 'app_login', permissions: grant.permissions,
      });
      return { token: secret, discordId: grant.discordId };
    });
  } catch (err) {
    if (err instanceof CodeNotFoundError) return null;
    throw err;
  }
}
