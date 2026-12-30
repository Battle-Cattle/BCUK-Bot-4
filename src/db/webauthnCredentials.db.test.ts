import { describe, it, expect } from 'vitest';
import { findPasskey, insertPasskey, recordPasskeyUse, type NewPasskey } from './webauthnCredentials';
import { insertRow } from '../test-utils/realDbRows';

// insertPasskey against a real MySQL (npm run test:db): a credential id already stored (the
// primary key) comes back as 'duplicate', whichever user registers it. And recordPasskeyUse's
// sign-counter guard, which refuses a replayed or cloned authenticator's assertion.

function passkey(discordId: string, credentialId = 'credential-1'): NewPasskey {
  return {
    credentialId, discordId, userHandle: `handle-${discordId}`, publicKey: new Uint8Array([1, 2, 3]),
    signCount: 0, transports: ['internal'], deviceLabel: 'Laptop',
  };
}

async function newUserId(): Promise<string> {
  return String((await insertRow('user')).discord_id);
}

describe('insertPasskey (real MySQL)', () => {
  it("reports a credential id that's already registered as a duplicate", async () => {
    const discordId = await newUserId();
    expect(await insertPasskey(passkey(discordId), 10)).toBe('inserted');

    expect(await insertPasskey(passkey(discordId), 10)).toBe('duplicate');
    expect(await insertPasskey(passkey(await newUserId()), 10)).toBe('duplicate');
  });

  it('stores different credential ids up to the per-user limit', async () => {
    const discordId = await newUserId();
    expect(await insertPasskey(passkey(discordId, 'credential-1'), 2)).toBe('inserted');
    expect(await insertPasskey(passkey(discordId, 'credential-2'), 2)).toBe('inserted');

    expect(await insertPasskey(passkey(discordId, 'credential-3'), 2)).toBe('limit');
  });
});

/**
 * Registers a passkey with a given stored sign counter.
 * @param signCount The counter to store.
 * @returns The passkey's credential id.
 */
async function storedPasskey(signCount: number): Promise<string> {
  const stored = { ...passkey(await newUserId()), signCount };
  await insertPasskey(stored, 10);
  return stored.credentialId;
}

describe('recordPasskeyUse (real MySQL)', () => {
  it('refuses a stale or equal sign counter and leaves the stored one alone', async () => {
    const credentialId = await storedPasskey(5);

    expect(await recordPasskeyUse(credentialId, 4)).toBe(false);
    expect(await recordPasskeyUse(credentialId, 5)).toBe(false);
    expect(await recordPasskeyUse(credentialId, 0)).toBe(false);
    expect((await findPasskey(credentialId))?.signCount).toBe(5);
  });

  it('accepts a higher sign counter and stores it', async () => {
    const credentialId = await storedPasskey(5);

    expect(await recordPasskeyUse(credentialId, 6)).toBe(true);
    expect((await findPasskey(credentialId))?.signCount).toBe(6);
    expect(await recordPasskeyUse(credentialId, 6)).toBe(false);
  });

  it('keeps accepting 0 from an authenticator with no counter', async () => {
    const credentialId = await storedPasskey(0);

    expect(await recordPasskeyUse(credentialId, 0)).toBe(true);
    expect(await recordPasskeyUse(credentialId, 0)).toBe(true);
  });

  it('accepts one of two overlapping sign-ins reporting the same next counter', async () => {
    const credentialId = await storedPasskey(5);

    const results = await Promise.all([recordPasskeyUse(credentialId, 6), recordPasskeyUse(credentialId, 6)]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
