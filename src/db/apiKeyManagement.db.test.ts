import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import {
  ApiKeyNotFoundError, StaleKeyFormError, createApiKey, listApiKeys, regenerateApiKey, revokeAllApiKeys,
  revokeApiKeyById, updateApiKey,
} from './apiKeyManagement';
import { API_KEY_LIMIT, ApiKeyLimitError } from './apiKeys';
import { createCode, exchangeCodeForToken } from './companionOAuthCodes';
import { insertRow } from '../test-utils/realDbRows';
import { findUsableKey, makeKey } from '../test-utils/apiKeyRows';

// The panel's key changes against a real MySQL (npm run test:db).

/** The hash stored for a key, which is what authentication looks it up by. */
const storedHash = async (keyId: number): Promise<string> => {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT key_hash FROM api_key WHERE id = ?', [keyId]);
  return String(rows[0]!.key_hash); // every caller has just made this key
};
const settings = { name: 'Deck', permissions: ['sfx.play' as const], inactivityDays: 30 };
const newUser = async () => String((await insertRow('user')).discord_id);
const list = async (discordId: string) => (await listApiKeys(discordId, '0')).keys;

describe('createApiKey (real MySQL)', () => {
  it('makes one key when the same form arrives twice at once', async () => {
    const discordId = await newUser();

    const results = await Promise.allSettled([createApiKey(discordId, settings, 0), createApiKey(discordId, settings, 0)]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await list(discordId)).toHaveLength(1);
  });

  it('refuses a form resubmitted after its key was revoked', async () => {
    const discordId = await newUser();
    const key = await createApiKey(discordId, settings, 0);
    await revokeApiKeyById(discordId, key.id);

    await expect(createApiKey(discordId, settings, 0)).rejects.toBeInstanceOf(StaleKeyFormError);
  });

  it('lets only one of a create and an app login take the last free place', async () => {
    const discordId = await newUser();
    for (let i = 0; i < API_KEY_LIMIT - 1; i++) await makeKey(discordId);
    const { createMarker } = await listApiKeys(discordId, '0');

    const results = await Promise.allSettled([
      createApiKey(discordId, settings, createMarker),
      createCode({ discordId, codeChallenge: null, keyName: 'App', permissions: ['companion.events'], sessionGeneration: 0 }).then((code) => exchangeCodeForToken(code)),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await list(discordId)).toHaveLength(API_KEY_LIMIT);
  });

  it('does not count revoked keys against the limit', async () => {
    const discordId = await newUser();
    const first = await makeKey(discordId);
    for (let i = 1; i < API_KEY_LIMIT; i++) await makeKey(discordId);
    await expect(makeKey(discordId)).rejects.toBeInstanceOf(ApiKeyLimitError);

    await revokeApiKeyById(discordId, first.id);

    await expect(makeKey(discordId)).resolves.toMatchObject({ id: expect.any(Number) });
  });
});

describe('changing a key (real MySQL)', () => {
  it('saves a new name, permissions and limit, keeping the secret', async () => {
    const discordId = await newUser();
    const key = await makeKey(discordId, ['companion.events', 'sfx.play']);

    await expect(updateApiKey(discordId, key.id, settings)).resolves.toEqual({ closeStreams: true });
    await expect(updateApiKey(discordId, key.id, settings)).resolves.toEqual({ closeStreams: false });

    expect(await list(discordId)).toMatchObject([
      { name: 'Deck', permissions: ['sfx.play'], inactivityDays: 30, version: key.version },
    ]);
  });

  it('asks for a key\'s streams to be closed when its limit is shortened, and not when lengthened', async () => {
    const discordId = await newUser();
    const key = await makeKey(discordId, ['companion.events']); // made with a 90-day limit
    const withLimit = (inactivityDays: number) =>
      updateApiKey(discordId, key.id, { name: 'Deck', permissions: ['companion.events'], inactivityDays });

    await expect(withLimit(30)).resolves.toEqual({ closeStreams: true });
    await expect(withLimit(180)).resolves.toEqual({ closeStreams: false });
  });

  it('regenerates once for one form, and never revives a revoked key', async () => {
    const discordId = await newUser();
    const key = await makeKey(discordId);
    const replaced = await regenerateApiKey(discordId, key.id, key.version);
    await expect(regenerateApiKey(discordId, key.id, key.version)).rejects.toBeInstanceOf(StaleKeyFormError);

    await Promise.allSettled([regenerateApiKey(discordId, key.id, replaced.version), revokeApiKeyById(discordId, key.id)]);

    expect(await list(discordId)).toEqual([]);
  });

  it('treats another user\'s key id as not found, changing nothing', async () => {
    const owner = await newUser();
    const other = await newUser();
    const key = await makeKey(owner);
    const before = await list(owner);

    await expect(updateApiKey(other, key.id, settings)).rejects.toBeInstanceOf(ApiKeyNotFoundError);
    await expect(regenerateApiKey(other, key.id, key.version)).rejects.toBeInstanceOf(ApiKeyNotFoundError);
    await expect(revokeApiKeyById(other, key.id)).resolves.toBe(false);
    await expect(revokeAllApiKeys(other)).resolves.toEqual([]);

    expect(await list(owner)).toEqual(before);
  });

  it('stops a revoked key authenticating, and leaves its sibling working', async () => {
    // A key only authenticates while its owner can still use the panel.
    const discordId = String((await insertRow('user', { is_owner: 1 })).discord_id);
    const [gone, kept] = [await makeKey(discordId), await makeKey(discordId)];
    const [goneHash, keptHash] = [await storedHash(gone.id), await storedHash(kept.id)];
    expect(await findUsableKey(goneHash)).not.toBeNull();

    await revokeApiKeyById(discordId, gone.id);

    expect(await findUsableKey(goneHash)).toBeNull();
    expect(await findUsableKey(keptHash)).toMatchObject({ id: kept.id });
  });

  it('revokes every key at once', async () => {
    const discordId = await newUser();
    const ids = [(await makeKey(discordId)).id, (await makeKey(discordId)).id];

    expect((await revokeAllApiKeys(discordId)).sort()).toEqual(ids.sort());
    expect(await list(discordId)).toEqual([]);
  });
});

describe('listApiKeys (real MySQL)', () => {
  it('flags a key older than the server\'s last revoke, and shows a ported key without a hint', async () => {
    const discordId = await newUser();
    const guildId = String((await insertRow('guild')).guild_id);
    const key = await makeKey(discordId);
    await getPool().execute('UPDATE api_key SET key_hint = NULL WHERE id = ?', [key.id]);
    await insertRow('api_guild_approval', { discord_id: discordId, guild_id: guildId, status: 'approved' });
    await getPool().execute<mysql.ResultSetHeader>(
      'UPDATE api_guild_approval SET last_revoked_at = UTC_TIMESTAMP(3) + INTERVAL 1 SECOND WHERE discord_id = ?', [discordId],
    );

    expect((await listApiKeys(discordId, guildId)).keys).toMatchObject([{ hint: null, regenerateRequired: true }]);
    expect((await listApiKeys(discordId, '0')).keys).toMatchObject([{ regenerateRequired: false }]);
  });
});
