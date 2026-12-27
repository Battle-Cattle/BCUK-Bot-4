import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import {
  approveApiKey, createApiKeyAndRequestGuildAccess, denyApiKey, getAllApiKeys, getGuildStatusForKey, getPendingRequests,
  requestGuildAccessForExistingKey, revokeApiKey, revokeApiKeyAsAdmin, getApiKeyServers, getApprovedGuildIdsForKey,
  isKeyApprovedForGuild, rotateApiKey,
} from './streamdeckKeys';
import { findActiveKeyByHash, getApiKeyDetails } from './apiKeys';
import { issueToken } from './companionTokens';
import { createHash } from 'node:crypto';
import { AccessLevel } from './users';
import { insertRow } from '../test-utils/realDbRows';
import { getPool } from './pool';

// requestGuildAccessForExistingKey's upsert against a real MySQL (npm run test:db): a request
// inserts the (key, guild) row, a repeat updates it, and a denied row keeps every column as it was.

async function keyAndGuild(): Promise<{ discordId: string; guildId: string }> {
  const discordId = String((await insertRow('user')).discord_id);
  return { discordId, guildId: String((await insertRow('guild')).guild_id) };
}

describe('requestGuildAccessForExistingKey (real MySQL)', () => {
  it('inserts a pending request, then updates it when a manager asks again', async () => {
    const { discordId, guildId } = await keyAndGuild();

    expect(await requestGuildAccessForExistingKey(discordId, AccessLevel.USER, guildId)).toEqual({ status: 'pending' });
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'pending', approved_by: null });

    expect(await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId)).toEqual({ status: 'approved' });
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'approved', approved_by: discordId });
  });

  it('leaves a denied request untouched and refuses the new one', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestGuildAccessForExistingKey(discordId, AccessLevel.USER, guildId);
    await denyApiKey(discordId, guildId);
    const denied = await getGuildStatusForKey(discordId, guildId);

    await expect(requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId)).rejects.toThrow('previous request was denied');
    expect(await getGuildStatusForKey(discordId, guildId)).toEqual(denied);
  });
});

/** When access was last taken away for this user in this guild, or null. */
async function lastRevokedAt(discordId: string, guildId: string): Promise<Date | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT last_revoked_at FROM api_guild_approval WHERE discord_id = ? AND guild_id = ?', [discordId, guildId],
  );
  return (rows[0]?.last_revoked_at as Date | null) ?? null;
}

describe('last_revoked_at (real MySQL)', () => {
  it('is stamped by a revoke, and kept by a repeat revoke and a new request', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId);
    expect(await lastRevokedAt(discordId, guildId)).toBeNull();

    await revokeApiKey(discordId, guildId);
    const revoked = await lastRevokedAt(discordId, guildId);
    expect(revoked).toBeInstanceOf(Date);

    await revokeApiKey(discordId, guildId);
    await requestGuildAccessForExistingKey(discordId, AccessLevel.USER, guildId);
    expect(await lastRevokedAt(discordId, guildId)).toEqual(revoked);
  });
});

describe('a key older than a server\'s revoke (real MySQL)', () => {
  const idOf = async (secret: string) => (await findActiveKeyByHash(createHash('sha256').update(secret).digest('hex')))!.id;
  /** Longer than the millisecond the two times are stored to. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  /** A member of two servers with a key approved in both. */
  async function memberWithKey() {
    const { discordId, guildId } = await keyAndGuild();
    const otherGuildId = String((await insertRow('guild')).guild_id);
    for (const id of [guildId, otherGuildId]) await insertRow('guild_member', { guild_id: id, discord_id: discordId });
    const { plain } = await createApiKeyAndRequestGuildAccess(discordId, AccessLevel.MANAGER, guildId);
    await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, otherGuildId);
    return { discordId, guildId, otherGuildId, keyId: await idOf(plain) };
  }

  it('stays refused there after re-approval, until its secret is replaced', async () => {
    const { discordId, guildId, otherGuildId, keyId } = await memberWithKey();
    await tick();
    await revokeApiKey(discordId, guildId);
    await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId);

    expect(await isKeyApprovedForGuild(keyId, guildId)).toBe(false);
    expect(await getApprovedGuildIdsForKey(keyId)).toEqual([otherGuildId]);
    expect((await getApiKeyServers(keyId)).find((s) => s.guildId === guildId))
      .toMatchObject({ status: 'approved', regenerateRequired: true });

    await tick();
    const { plain } = await rotateApiKey(discordId);
    const newId = await idOf(plain);
    expect(await isKeyApprovedForGuild(newId, guildId)).toBe(true);
    expect((await getApiKeyServers(newId)).map((s) => s.regenerateRequired)).toEqual([false, false]);
  });

  it('does not block a key made after the revoke', async () => {
    const { discordId, guildId, keyId } = await memberWithKey();
    await tick();
    await revokeApiKey(discordId, guildId);
    await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId);
    await tick();
    const newer = await idOf(await issueToken(discordId));

    expect(await isKeyApprovedForGuild(newer, guildId)).toBe(true);
    expect(await isKeyApprovedForGuild(keyId, guildId)).toBe(false);
  });

  it('lists no server the owner has been removed from', async () => {
    const { discordId, guildId, otherGuildId, keyId } = await memberWithKey();

    await getPool().execute('DELETE FROM guild_member WHERE guild_id = ? AND discord_id = ?', [guildId, discordId]);

    expect((await getApiKeyServers(keyId)).map((s) => s.guildId)).toEqual([otherGuildId]);
  });

  it('names the key and its owner, only while it has the secret asked about', async () => {
    const { discordId, keyId } = await memberWithKey();
    const hash = String((await getPool().execute<mysql.RowDataPacket[]>('SELECT key_hash FROM api_key WHERE id = ?', [keyId]))[0][0]!.key_hash);

    expect(await getApiKeyDetails(keyId, hash)).toMatchObject({ name: 'Stream Deck' });
    await rotateApiKey(discordId);
    expect(await getApiKeyDetails(keyId, hash)).toBeNull();
  });
});

describe('approval pages (real MySQL)', () => {
  it('lists a pending request, then shows it approved by the admin', async () => {
    const { discordId, guildId } = await keyAndGuild();
    const adminId = String((await insertRow('user')).discord_id);
    await requestGuildAccessForExistingKey(discordId, AccessLevel.USER, guildId);
    expect((await getPendingRequests(guildId)).map((r) => r.discord_id)).toEqual([discordId]);

    await approveApiKey(discordId, adminId, guildId);

    expect(await getPendingRequests(guildId)).toEqual([]);
    expect(await getAllApiKeys(guildId)).toMatchObject([{ discord_id: discordId, status: 'approved', approved_by: adminId }]);
  });
});

describe('createApiKeyAndRequestGuildAccess (real MySQL)', () => {
  it('makes one key when two requests arrive together', async () => {
    const { discordId, guildId } = await keyAndGuild();

    const results = await Promise.allSettled([
      createApiKeyAndRequestGuildAccess(discordId, AccessLevel.USER, guildId),
      createApiKeyAndRequestGuildAccess(discordId, AccessLevel.USER, guildId),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT id FROM api_key WHERE discord_id = ?', [discordId]);
    expect(rows).toHaveLength(1);
  });
});

describe('revokeApiKeyAsAdmin (real MySQL)', () => {
  /** An approved key, and an Admin of its guild who may revoke it. */
  async function approvedKeyAndAdmin() {
    const { discordId, guildId } = await keyAndGuild();
    await requestGuildAccessForExistingKey(discordId, AccessLevel.MANAGER, guildId);
    const actorId = String((await insertRow('user', { is_owner: 0 })).discord_id);
    await insertRow('guild_member', { guild_id: guildId, discord_id: actorId, access_level: AccessLevel.ADMIN });
    return { discordId, guildId, actorId };
  }

  const DEMOTE = 'UPDATE guild_member SET access_level = ? WHERE guild_id = ? AND discord_id = ?';
  /** Long enough for a statement that isn't blocked to have finished. */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 250));

  it('waits for a demotion in progress, then writes nothing', async () => {
    const { discordId, guildId, actorId } = await approvedKeyAndAdmin();
    const conn = await getPool().getConnection();
    let revoke: Promise<boolean> | undefined;
    try {
      await conn.beginTransaction();
      await conn.execute(DEMOTE, [AccessLevel.MANAGER, guildId, actorId]);
      let settled = false;
      revoke = revokeApiKeyAsAdmin(actorId, discordId, guildId).finally(() => { settled = true; });
      await pause();
      expect(settled).toBe(false);

      await conn.commit();
      expect(await revoke).toBe(false);
    } finally {
      // Does nothing after the commit; after a failed assertion it drops the locks first.
      await conn.rollback();
      conn.release();
      await Promise.allSettled([revoke]);
    }
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'approved' });
  });

  it('holds off a demotion until the revoke it authorised has committed', async () => {
    const { discordId, guildId, actorId } = await approvedKeyAndAdmin();
    const conn = await getPool().getConnection();
    let revoke: Promise<boolean> | undefined;
    let demotion: Promise<unknown> | undefined;
    let demoted = false;
    try {
      // Locking the key's row stalls the revoke between its authorisation reads and its write.
      await conn.beginTransaction();
      await conn.execute('SELECT 1 FROM api_guild_approval WHERE discord_id = ? AND guild_id = ? FOR UPDATE', [discordId, guildId]);
      revoke = revokeApiKeyAsAdmin(actorId, discordId, guildId);
      await pause();
      demotion = getPool().execute(DEMOTE, [AccessLevel.MANAGER, guildId, actorId]).then(() => { demoted = true; });
      await pause();
      expect(demoted).toBe(false);
      await conn.commit();
    } finally {
      await conn.rollback();
      conn.release();
      await Promise.allSettled([revoke, demotion]);
    }
    expect(await revoke).toBe(true);
    await demotion;
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'revoked' });
    expect(await lastRevokedAt(discordId, guildId)).toBeInstanceOf(Date);
  });
});
