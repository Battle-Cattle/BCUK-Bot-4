import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { createCode, exchangeCodeForToken, pkceS256Challenge } from './companionOAuthCodes';
import { insertRow } from '../test-utils/realDbRows';

// The login code exchange against a real MySQL (npm run test:db): which codes and verifiers the
// UPDATE accepts, including its NULL comparisons and NOW(), and that a refusal consumes nothing.

const VERIFIER = 'a-code-verifier-of-reasonable-length-0123456789';

/**
 * Creates a user and a code for them.
 * @param verifier - The PKCE verifier the code is bound to, or null for a code with no challenge.
 * @returns The plaintext code and the user's Discord id.
 */
async function setup(verifier: string | null): Promise<{ code: string; discordId: string }> {
  const discordId = String((await insertRow('user')).discord_id);
  const code = await createCode(discordId, verifier === null ? null : pkceS256Challenge(verifier));
  return { code, discordId };
}

/**
 * Says whether a user's code has been marked used.
 * @param discordId - The user's Discord snowflake.
 * @returns True once the code is consumed.
 */
async function isUsed(discordId: string): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT used_at FROM companion_oauth_codes WHERE discord_id = ?', [discordId],
  );
  return rows[0]!.used_at !== null; // every caller has just created this user's one code
}

describe('exchangeCodeForToken (real MySQL)', () => {
  it('exchanges a code with its verifier once', async () => {
    const { code, discordId } = await setup(VERIFIER);

    expect(await exchangeCodeForToken(code, VERIFIER)).toMatchObject({ discordId });
    expect(await isUsed(discordId)).toBe(true);
    expect(await exchangeCodeForToken(code, VERIFIER)).toBeNull();
  });

  it('gives one token when two exchanges of a code run at the same time', async () => {
    const { code } = await setup(VERIFIER);

    const results = await Promise.all([exchangeCodeForToken(code, VERIFIER), exchangeCodeForToken(code, VERIFIER)]);

    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it('leaves one active companion key when two codes of one user are exchanged at once', async () => {
    const { code, discordId } = await setup(VERIFIER);
    const second = await createCode(discordId, pkceS256Challenge(VERIFIER));

    await Promise.all([exchangeCodeForToken(code, VERIFIER), exchangeCodeForToken(second, VERIFIER)]);

    const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
      'SELECT origin FROM api_key WHERE discord_id = ? AND revoked_at IS NULL', [discordId],
    );
    expect(rows.map((r) => r.origin)).toEqual(['app_login']);
  });

  it('exchanges a code issued without a challenge when no verifier is sent', async () => {
    const { code, discordId } = await setup(null);

    expect(await exchangeCodeForToken(code)).toMatchObject({ discordId });
  });

  it.each([
    ['the wrong verifier', VERIFIER, 'some-other-verifier'],
    ['no verifier for a code with a challenge', VERIFIER, null],
    ['a verifier for a code without a challenge', null, VERIFIER],
  ])('refuses %s and leaves the code unconsumed', async (_case, issuedWith, presented) => {
    const { code, discordId } = await setup(issuedWith);

    expect(await exchangeCodeForToken(code, presented)).toBeNull();

    expect(await isUsed(discordId)).toBe(false);
    expect(await exchangeCodeForToken(code, issuedWith)).toMatchObject({ discordId });
  });

  it('refuses an expired code', async () => {
    const { code, discordId } = await setup(VERIFIER);
    await getPool().execute(
      'UPDATE companion_oauth_codes SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE discord_id = ?', [discordId],
    );

    expect(await exchangeCodeForToken(code, VERIFIER)).toBeNull();
    expect(await isUsed(discordId)).toBe(false);
  });
});
