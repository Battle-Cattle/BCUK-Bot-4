import { describe, it, expect } from 'vitest';
import { consumePasskeyEnrollmentCode, savePasskeyEnrollmentCode } from './passkeyEnrollmentCodes';
import { getPool } from './pool';
import { insertRow } from '../test-utils/realDbRows';

// savePasskeyEnrollmentCode's resend cooldown against a real MySQL (npm run test:db): the table is
// keyed by discord_id, so a second code inside the cooldown hits the primary key and is refused.
// And consumePasskeyEnrollmentCode's attempt limit and expiry, which stop a code being brute-forced.

const HOUR = 3600;

describe('savePasskeyEnrollmentCode (real MySQL)', () => {
  it('refuses a second code while the first is inside the resend cooldown', async () => {
    const discordId = String((await insertRow('user')).discord_id);

    expect(await savePasskeyEnrollmentCode(discordId, 'a'.repeat(64), HOUR, HOUR)).toBe(true);
    expect(await savePasskeyEnrollmentCode(discordId, 'b'.repeat(64), HOUR, HOUR)).toBe(false);
  });

  it('replaces the code once the cooldown has passed', async () => {
    const discordId = String((await insertRow('user')).discord_id);
    await savePasskeyEnrollmentCode(discordId, 'a'.repeat(64), HOUR, HOUR);

    // A zero-second cooldown has always passed: the old code is cleared and the new one stored.
    expect(await savePasskeyEnrollmentCode(discordId, 'b'.repeat(64), HOUR, 0)).toBe(true);
  });

  it('keeps cooldowns per user', async () => {
    await savePasskeyEnrollmentCode(String((await insertRow('user')).discord_id), 'a'.repeat(64), HOUR, HOUR);

    expect(await savePasskeyEnrollmentCode(String((await insertRow('user')).discord_id), 'b'.repeat(64), HOUR, HOUR)).toBe(true);
  });
});

/**
 * Creates a user with an outstanding enrollment code of 64 `a`s.
 * @returns The user's Discord id.
 */
async function userWithCode(): Promise<string> {
  const discordId = String((await insertRow('user')).discord_id);
  await savePasskeyEnrollmentCode(discordId, 'a'.repeat(64), HOUR, HOUR);
  return discordId;
}

describe('consumePasskeyEnrollmentCode (real MySQL)', () => {
  const MAX = 5;

  it('accepts the right code once, after a wrong guess', async () => {
    const discordId = await userWithCode();

    expect(await consumePasskeyEnrollmentCode(discordId, 'b'.repeat(64), MAX)).toBe('invalid');
    expect(await consumePasskeyEnrollmentCode(discordId, 'a'.repeat(64), MAX)).toBe('ok');
    expect(await consumePasskeyEnrollmentCode(discordId, 'a'.repeat(64), MAX)).toBe('expired');
  });

  it('spends no more than the maximum attempts on concurrent wrong guesses', async () => {
    const discordId = await userWithCode();

    const results = await Promise.all(
      Array.from({ length: MAX * 3 }, () => consumePasskeyEnrollmentCode(discordId, 'b'.repeat(64), MAX)),
    );

    expect(results.filter((r) => r === 'invalid')).toHaveLength(MAX);
    expect(results.filter((r) => r === 'expired')).toHaveLength(MAX * 2);
    expect(await consumePasskeyEnrollmentCode(discordId, 'a'.repeat(64), MAX)).toBe('expired');
  });

  it('refuses the right code once it has expired', async () => {
    const discordId = await userWithCode();
    await getPool().execute(
      'UPDATE passkey_enrollment_codes SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE discord_id = ?',
      [discordId],
    );

    expect(await consumePasskeyEnrollmentCode(discordId, 'a'.repeat(64), MAX)).toBe('expired');
  });
});
