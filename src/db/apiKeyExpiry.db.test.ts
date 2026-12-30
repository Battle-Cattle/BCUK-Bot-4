import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { deleteDeadApiKeys, findActiveKeyByHash, getApiKeyDetails, touchApiKeys } from './apiKeys';
import { ApiKeyNotFoundError, listApiKeys, reactivateApiKey, revokeApiKeyById, updateApiKey } from './apiKeyManagement';
import { findCompanionKeyByHash } from './companionTokens';
import { makeKey } from '../test-utils/apiKeyRows';
import { insertRow } from '../test-utils/realDbRows';

// API key expiry against a real MySQL (npm run test:db): the date arithmetic the mocked tests can't run.

/** A user who belongs to a guild, with one companion key. */
async function memberKey() {
  const discordId = String((await insertRow('user', { is_owner: 0 })).discord_id);
  const guildId = String((await insertRow('guild')).guild_id);
  await insertRow('guild_member', { guild_id: guildId, discord_id: discordId });
  const { id, secret } = await makeKey(discordId, ['companion.events']);
  return { discordId, guildId, id, hash: createHash('sha256').update(secret).digest('hex') };
}

/** Moves a key's last use into the past, by a MySQL interval such as `30 DAY`. */
const lastUsed = (id: number, ago: string, days = 90) => getPool().query(
  `UPDATE api_key SET inactivity_days = ?, last_used_at = NOW() - INTERVAL ${ago} WHERE id = ?`, [days, id],
);

/** The key's `last_used_at`. */
async function lastUsedAt(id: number): Promise<Date> {
  const [rows] = await getPool().query<mysql.RowDataPacket[]>('SELECT last_used_at FROM api_key WHERE id = ?', [id]);
  return rows[0]!.last_used_at as Date;
}

describe('API key expiry (real MySQL)', () => {
  it.each([30, 90, 180])('expires a %i-day key once that long has passed, and not before', async (days) => {
    const { id, hash, discordId } = await memberKey();

    await lastUsed(id, `${days * 24 * 60 - 1} MINUTE`, days);
    await expect(findActiveKeyByHash(hash)).resolves.toMatchObject({ expired: false, stale: true });
    const key = await findCompanionKeyByHash(hash);
    expect(key).toMatchObject({ discordId });
    // A minute short of the limit, in seconds.
    expect(key!.expiresInSeconds).toBeGreaterThan(0);
    expect(key!.expiresInSeconds).toBeLessThanOrEqual(60);

    await lastUsed(id, `${days * 24 * 60 + 1} MINUTE`, days);
    await expect(findActiveKeyByHash(hash)).resolves.toEqual({ expired: true });
    await expect(findCompanionKeyByHash(hash)).resolves.toBeNull();
  });

  it('writes a key\'s use once an hour, and never brings an expired or revoked key back', async () => {
    const { id, discordId } = await memberKey();
    await lastUsed(id, '59 MINUTE');
    const recent = await lastUsedAt(id);
    await touchApiKeys([id]);
    expect(await lastUsedAt(id)).toEqual(recent);

    await lastUsed(id, '2 HOUR');
    const stale = await lastUsedAt(id);
    await touchApiKeys([id]);
    expect((await lastUsedAt(id)).getTime()).toBeGreaterThan(stale.getTime());

    await lastUsed(id, '91 DAY');
    const expired = await lastUsedAt(id);
    await touchApiKeys([id]);
    expect(await lastUsedAt(id)).toEqual(expired);

    await lastUsed(id, '2 HOUR');
    await revokeApiKeyById(discordId, id);
    const revoked = await lastUsedAt(id);
    await touchApiKeys([id]);
    expect(await lastUsedAt(id)).toEqual(revoked);
  });

  it('lists an expired key, refuses to edit it, and turns it back on', async () => {
    const { id, hash, discordId, guildId } = await memberKey();
    await lastUsed(id, '91 DAY');
    const settings = { name: 'Longer', permissions: ['companion.events' as const], inactivityDays: 180 };

    expect((await listApiKeys(discordId, guildId)).keys[0]).toMatchObject({ expired: true });
    await expect(updateApiKey(discordId, id, settings)).rejects.toBeInstanceOf(ApiKeyNotFoundError);

    await expect(reactivateApiKey(discordId, id)).resolves.toBe(true);
    await expect(reactivateApiKey(discordId, id)).resolves.toBe(true);
    await expect(findActiveKeyByHash(hash)).resolves.toMatchObject({ expired: false });
    expect((await listApiKeys(discordId, guildId)).keys[0]).toMatchObject({ expired: false, expiresSoon: false });
  });

  it('does not turn on a revoked key or another user\'s', async () => {
    const { id, discordId } = await memberKey();

    await expect(reactivateApiKey((await memberKey()).discordId, id)).resolves.toBe(false);
    await revokeApiKeyById(discordId, id);
    await expect(reactivateApiKey(discordId, id)).resolves.toBe(false);
  });

  it('warns from 14 days before expiry', async () => {
    const { id, discordId, guildId } = await memberKey();

    await lastUsed(id, '75 DAY');
    expect((await listApiKeys(discordId, guildId)).keys[0]).toMatchObject({ expiresSoon: false });
    await lastUsed(id, '77 DAY');
    expect((await listApiKeys(discordId, guildId)).keys[0]).toMatchObject({ expiresSoon: true, expired: false });
  });

  it('reports the stored expiry, which moves once this use is written', async () => {
    const { id, hash } = await memberKey();
    await lastUsed(id, '80 DAY');
    const daysLeft = async () => ((await getApiKeyDetails(id, hash))!.expiresAt.getTime() - Date.now()) / 86_400_000;

    expect(await daysLeft()).toBeCloseTo(10, 0);
    await touchApiKeys([id]);
    expect(await daysLeft()).toBeCloseTo(90, 0);
  });

  it('deletes keys revoked or expired for over a year, and no others', async () => {
    const [longRevoked, newlyRevoked, longExpired, newlyExpired, live] = await Promise.all(
      [memberKey(), memberKey(), memberKey(), memberKey(), memberKey()],
    );
    const revokedAgo = (id: number, ago: string) => getPool().query(`UPDATE api_key SET revoked_at = NOW() - INTERVAL ${ago} WHERE id = ?`, [id]);
    await revokedAgo(longRevoked.id, '366 DAY');
    await revokedAgo(newlyRevoked.id, '300 DAY');
    await lastUsed(longExpired.id, '457 DAY');
    await lastUsed(newlyExpired.id, '400 DAY');

    await expect(deleteDeadApiKeys()).resolves.toBe(2);

    const [rows] = await getPool().query<mysql.RowDataPacket[]>('SELECT id FROM api_key ORDER BY id');
    expect(rows.map((r) => Number(r.id))).toEqual([newlyRevoked.id, newlyExpired.id, live.id].sort((a, b) => a - b));
  });
});
