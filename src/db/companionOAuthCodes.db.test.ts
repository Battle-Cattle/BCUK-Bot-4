import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { createCode, exchangeCodeForToken, pkceS256Challenge } from './companionOAuthCodes';
import { API_KEY_LIMIT, ApiKeyLimitError } from './apiKeys';
import { bumpSessionGeneration } from './users';
import { insertRow } from '../test-utils/realDbRows';
import { makeKey } from '../test-utils/apiKeyRows';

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
  const code = await issue(discordId, verifier);
  return { code, discordId };
}

/** A code for a user, carrying a key name and two permissions. */
const issue = (discordId: string, verifier: string | null = VERIFIER) => createCode({
  discordId,
  codeChallenge: verifier === null ? null : pkceS256Challenge(verifier),
  keyName: 'Deck (Desk PC)',
  permissions: ['sfx.play', 'companion.events'],
  sessionGeneration: 0,
});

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

/** How many unrevoked keys a user has. */
const activeKeys = async (discordId: string): Promise<number> => {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT id FROM api_key WHERE discord_id = ? AND revoked_at IS NULL', [discordId],
  );
  return rows.length;
};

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

  it('makes a key with the code\'s name and permissions', async () => {
    const { code, discordId } = await setup(VERIFIER);

    const { token } = (await exchangeCodeForToken(code, VERIFIER))!; // a fresh code with its verifier

    expect(token).toMatch(/^bcuk_/);
    const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
      `SELECT k.name, k.origin, p.permission FROM api_key k JOIN api_key_permission p ON p.api_key_id = k.id
       WHERE k.discord_id = ? ORDER BY p.permission`, [discordId],
    );
    expect(rows.map((r) => [r.name, r.origin, r.permission])).toEqual([
      ['Deck (Desk PC)', 'app_login', 'companion.events'],
      ['Deck (Desk PC)', 'app_login', 'sfx.play'],
    ]);
  });

  it('keeps every login\'s key, also when two codes are exchanged at once', async () => {
    const { code, discordId } = await setup(VERIFIER);
    await exchangeCodeForToken(code, VERIFIER);
    const [second, third] = [await issue(discordId), await issue(discordId)];

    await Promise.all([exchangeCodeForToken(second, VERIFIER), exchangeCodeForToken(third, VERIFIER)]);

    expect(await activeKeys(discordId)).toBe(3);
  });

  it('refuses at the key limit and leaves the code unconsumed', async () => {
    const { code, discordId } = await setup(VERIFIER);
    for (let i = 0; i < API_KEY_LIMIT; i++) await makeKey(discordId);

    await expect(exchangeCodeForToken(code, VERIFIER)).rejects.toBeInstanceOf(ApiKeyLimitError);

    expect(await isUsed(discordId)).toBe(false);
    expect(await activeKeys(discordId)).toBe(API_KEY_LIMIT);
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

  it('makes no key when other sessions are signed out between the Allow and the exchange', async () => {
    const { code, discordId } = await setup(VERIFIER);

    await bumpSessionGeneration(discordId);

    expect(await exchangeCodeForToken(code, VERIFIER)).toBeNull();
    expect(await activeKeys(discordId)).toBe(0);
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
