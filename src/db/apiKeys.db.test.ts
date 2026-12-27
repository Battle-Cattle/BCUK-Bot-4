import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { findDiscordIdByTokenHash } from './companionTokens';
import { makeKey } from '../test-utils/apiKeyRows';
import { findActiveKeyByHash } from './apiKeys';
import { STREAMDECK_PERMISSIONS } from '../shared/apiPermissions';
import { insertRow } from '../test-utils/realDbRows';

// API keys against a real MySQL (npm run test:db): which routes a key can reach, whose keys count,
// and what deleting a user takes with it.

/** The stored form of a key's secret. */
const sha256Hex = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** The owner of the active key with this hash, or null. */
const ownerOf = async (hash: string) => (await findActiveKeyByHash(hash))?.discordId ?? null;

/** A user who belongs to a new guild, with one key of each kind. */
async function memberWithKeys() {
  const discordId = String((await insertRow('user', { is_owner: 0 })).discord_id);
  const guildId = String((await insertRow('guild')).guild_id);
  await insertRow('guild_member', { guild_id: guildId, discord_id: discordId });
  const streamdeck = sha256Hex((await makeKey(discordId)).secret);
  const companion = sha256Hex((await makeKey(discordId, ['companion.events'])).secret);
  return { discordId, guildId, streamdeck, companion };
}

describe('API keys (real MySQL)', () => {
  it('lets many users make their first keys at the same time', async () => {
    const users: string[] = [];
    for (let i = 0; i < 8; i++) users.push(String((await insertRow('user', { is_owner: 0 })).discord_id));

    await Promise.all(users.flatMap((discordId) => [
      makeKey(discordId),
    ]));

    const [rows] = await getPool().query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM api_key');
    expect(Number(rows[0]!.n)).toBe(8);
  });

  it('gives each kind of key only its own permissions', async () => {
    const { discordId, streamdeck, companion } = await memberWithKeys();

    expect((await findActiveKeyByHash(streamdeck))?.permissions.sort()).toEqual([...STREAMDECK_PERMISSIONS].sort());
    expect((await findActiveKeyByHash(companion))?.permissions).toEqual(['companion.events']);
    expect(await findDiscordIdByTokenHash(companion)).toBe(discordId);
    expect(await findDiscordIdByTokenHash(streamdeck)).toBeNull();
  });

  it('refuses keys once their owner belongs to no guild, unless they own the bot', async () => {
    const { discordId, streamdeck, companion } = await memberWithKeys();
    await getPool().execute('DELETE FROM guild_member WHERE discord_id = ?', [discordId]);

    expect(await ownerOf(streamdeck)).toBeNull();
    expect(await findDiscordIdByTokenHash(companion)).toBeNull();

    await getPool().execute('UPDATE `user` SET is_owner = 1 WHERE discord_id = ?', [discordId]);
    expect(await ownerOf(streamdeck)).toBe(discordId);
  });

  it('removes a deleted user\'s keys, permissions and approvals', async () => {
    const { discordId, guildId } = await memberWithKeys();
    await insertRow('api_guild_approval', { discord_id: discordId, guild_id: guildId, status: 'approved' });

    await getPool().execute('DELETE FROM `user` WHERE discord_id = ?', [discordId]);

    const [rows] = await getPool().query<mysql.RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM api_key WHERE discord_id = ?) AS apiKeys,
              (SELECT COUNT(*) FROM api_key_permission p LEFT JOIN api_key k ON k.id = p.api_key_id WHERE k.id IS NULL) AS orphans,
              (SELECT COUNT(*) FROM api_guild_approval WHERE discord_id = ?) AS approvals`,
      [discordId, discordId],
    );
    expect(Object.values(rows[0]!).map(Number)).toEqual([0, 0, 0]);
  });
});
