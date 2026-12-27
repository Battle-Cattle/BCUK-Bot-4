import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import {
  approveApiKey, denyApiKey, getAllApiKeys, getGuildStatusForKey, getPendingRequests, requestServerAccess,
  revokeApiKey, revokeApiKeyAsAdmin, getApiKeyServers, getApprovedGuildIdsForKey, isKeyApprovedForGuild,
  GrantChangedError,
} from './streamdeckKeys';
import { findActiveKeyByHash, getApiKeyDetails } from './apiKeys';
import { regenerateApiKey } from './apiKeyManagement';
import { makeKey } from '../test-utils/apiKeyRows';
import { createHash } from 'node:crypto';
import { AccessLevel } from './users';
import { insertRow } from '../test-utils/realDbRows';
import { getPool } from './pool';

// Server access against a real MySQL (npm run test:db): what a request does to each state of the
// (user, guild) row, and that a revoke holds against older keys.

async function keyAndGuild(): Promise<{ discordId: string; guildId: string }> {
  const discordId = String((await insertRow('user')).discord_id);
  return { discordId, guildId: String((await insertRow('guild')).guild_id) };
}

/** Identifies the request an Admin's revoke form was drawn for. */
async function markerOf(discordId: string, guildId: string): Promise<string> {
  const marker = (await getAllApiKeys(guildId)).find((r) => r.discord_id === discordId)?.requested_at_marker;
  if (!marker) throw new Error(`No approval row listed for ${discordId}`);
  return marker;
}

describe('requestServerAccess (real MySQL)', () => {
  it('inserts a pending request and leaves it as it is when asked again', async () => {
    const { discordId, guildId } = await keyAndGuild();

    expect(await requestServerAccess(discordId, AccessLevel.USER, guildId)).toBe('pending');
    const first = await getGuildStatusForKey(discordId, guildId);

    expect(await requestServerAccess(discordId, AccessLevel.MANAGER, guildId)).toBe('pending');
    expect(await getGuildStatusForKey(discordId, guildId)).toEqual(first);
  });

  it('keeps an approval when a now lower-level user asks again', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);

    expect(await requestServerAccess(discordId, AccessLevel.USER, guildId)).toBe('approved');
  });

  it('starts again after a revoke: pending for a user, approved for a Manager', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);

    await revokeApiKey(discordId, guildId);
    expect(await requestServerAccess(discordId, AccessLevel.USER, guildId)).toBe('pending');
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'pending', approved_by: null });

    await approveApiKey(discordId, discordId, guildId);
    await revokeApiKey(discordId, guildId);
    expect(await requestServerAccess(discordId, AccessLevel.MANAGER, guildId)).toBe('approved');
  });

  it('leaves a denied request untouched', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestServerAccess(discordId, AccessLevel.USER, guildId);
    await denyApiKey(discordId, guildId);
    const denied = await getGuildStatusForKey(discordId, guildId);

    expect(await requestServerAccess(discordId, AccessLevel.MANAGER, guildId)).toBe('denied');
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
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);
    expect(await lastRevokedAt(discordId, guildId)).toBeNull();

    await revokeApiKey(discordId, guildId);
    const revoked = await lastRevokedAt(discordId, guildId);
    expect(revoked).toBeInstanceOf(Date);

    await revokeApiKey(discordId, guildId);
    await requestServerAccess(discordId, AccessLevel.USER, guildId);
    expect(await lastRevokedAt(discordId, guildId)).toEqual(revoked);
  });

  it('is not stamped on a request that was never approved', async () => {
    const { discordId, guildId } = await keyAndGuild();
    await requestServerAccess(discordId, AccessLevel.USER, guildId);

    await revokeApiKey(discordId, guildId);

    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'pending' });
    expect(await lastRevokedAt(discordId, guildId)).toBeNull();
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
    const key = await makeKey(discordId);
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);
    await requestServerAccess(discordId, AccessLevel.MANAGER, otherGuildId);
    return { discordId, guildId, otherGuildId, keyId: key.id, version: key.version };
  }

  it('stays refused there after re-approval, until its secret is replaced', async () => {
    const { discordId, guildId, otherGuildId, keyId, version } = await memberWithKey();
    await tick();
    await revokeApiKey(discordId, guildId);
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);

    expect(await isKeyApprovedForGuild(keyId, guildId)).toBe(false);
    expect(await getApprovedGuildIdsForKey(keyId)).toEqual([otherGuildId]);
    expect((await getApiKeyServers(keyId)).find((s) => s.guildId === guildId))
      .toMatchObject({ status: 'approved', regenerateRequired: true });

    await tick();
    const { secret } = await regenerateApiKey(discordId, keyId, version);
    const newId = await idOf(secret);
    expect(await isKeyApprovedForGuild(newId, guildId)).toBe(true);
    expect((await getApiKeyServers(newId)).map((s) => s.regenerateRequired)).toEqual([false, false]);
  });

  it('does not block a key made after the revoke', async () => {
    const { discordId, guildId, keyId } = await memberWithKey();
    await tick();
    await revokeApiKey(discordId, guildId);
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);
    await tick();
    const newer = (await makeKey(discordId, ['companion.events'])).id;

    expect(await isKeyApprovedForGuild(newer, guildId)).toBe(true);
    expect(await isKeyApprovedForGuild(keyId, guildId)).toBe(false);
  });

  it('lists no server the owner has been removed from', async () => {
    const { discordId, guildId, otherGuildId, keyId } = await memberWithKey();

    await getPool().execute('DELETE FROM guild_member WHERE guild_id = ? AND discord_id = ?', [guildId, discordId]);

    expect((await getApiKeyServers(keyId)).map((s) => s.guildId)).toEqual([otherGuildId]);
  });

  it('names the key and its owner, only while it has the secret asked about', async () => {
    const { discordId, keyId, version } = await memberWithKey();
    const hash = String((await getPool().execute<mysql.RowDataPacket[]>('SELECT key_hash FROM api_key WHERE id = ?', [keyId]))[0][0]?.key_hash);

    expect(await getApiKeyDetails(keyId, hash)).toMatchObject({ name: 'Test key' });
    await regenerateApiKey(discordId, keyId, version);
    expect(await getApiKeyDetails(keyId, hash)).toBeNull();
  });
});

describe('approval pages (real MySQL)', () => {
  it('lists a pending request, then shows it approved by the admin', async () => {
    const { discordId, guildId } = await keyAndGuild();
    const adminId = String((await insertRow('user')).discord_id);
    await requestServerAccess(discordId, AccessLevel.USER, guildId);
    expect((await getPendingRequests(guildId)).map((r) => r.discord_id)).toEqual([discordId]);

    await approveApiKey(discordId, adminId, guildId);

    expect(await getPendingRequests(guildId)).toEqual([]);
    expect(await getAllApiKeys(guildId)).toMatchObject([{ discord_id: discordId, status: 'approved', approved_by: adminId }]);
  });
});

describe('revokeApiKeyAsAdmin (real MySQL)', () => {
  /** An approved key, and an Admin of its guild who may revoke it. */
  async function approvedKeyAndAdmin() {
    const { discordId, guildId } = await keyAndGuild();
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);
    const actorId = String((await insertRow('user', { is_owner: 0 })).discord_id);
    await insertRow('guild_member', { guild_id: guildId, discord_id: actorId, access_level: AccessLevel.ADMIN });
    return { discordId, guildId, actorId, marker: await markerOf(discordId, guildId) };
  }

  const DEMOTE = 'UPDATE guild_member SET access_level = ? WHERE guild_id = ? AND discord_id = ?';
  /** Long enough for a statement that isn't blocked to have finished. */
  const pause = () => new Promise((resolve) => setTimeout(resolve, 250));

  it('waits for a demotion in progress, then writes nothing', async () => {
    const { discordId, guildId, actorId, marker } = await approvedKeyAndAdmin();
    const conn = await getPool().getConnection();
    let revoke: Promise<boolean> | undefined;
    try {
      await conn.beginTransaction();
      await conn.execute(DEMOTE, [AccessLevel.MANAGER, guildId, actorId]);
      let settled = false;
      revoke = revokeApiKeyAsAdmin(actorId, discordId, guildId, marker).finally(() => { settled = true; });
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
    const { discordId, guildId, actorId, marker } = await approvedKeyAndAdmin();
    const conn = await getPool().getConnection();
    let revoke: Promise<boolean> | undefined;
    let demotion: Promise<unknown> | undefined;
    let demoted = false;
    try {
      // Locking the key's row stalls the revoke between its authorisation reads and its write.
      await conn.beginTransaction();
      await conn.execute('SELECT 1 FROM api_guild_approval WHERE discord_id = ? AND guild_id = ? FOR UPDATE', [discordId, guildId]);
      revoke = revokeApiKeyAsAdmin(actorId, discordId, guildId, marker);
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

  it('refuses a form drawn for a request since replaced, or against a pending one', async () => {
    const { discordId, guildId, actorId, marker } = await approvedKeyAndAdmin();
    await revokeApiKey(discordId, guildId);
    await requestServerAccess(discordId, AccessLevel.USER, guildId);

    await expect(revokeApiKeyAsAdmin(actorId, discordId, guildId, marker)).rejects.toBeInstanceOf(GrantChangedError);
    await expect(revokeApiKeyAsAdmin(actorId, discordId, guildId, await markerOf(discordId, guildId)))
      .rejects.toBeInstanceOf(GrantChangedError);
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'pending' });
  });

  it('refuses an old form against a grant replaced within the same second', async () => {
    const { discordId, guildId, actorId, marker } = await approvedKeyAndAdmin();
    await revokeApiKey(discordId, guildId);
    await requestServerAccess(discordId, AccessLevel.MANAGER, guildId);

    await expect(revokeApiKeyAsAdmin(actorId, discordId, guildId, marker)).rejects.toBeInstanceOf(GrantChangedError);
    expect(await getGuildStatusForKey(discordId, guildId)).toMatchObject({ status: 'approved' });
  });

  it('succeeds when the same form is sent twice', async () => {
    const { discordId, guildId, actorId, marker } = await approvedKeyAndAdmin();

    expect(await revokeApiKeyAsAdmin(actorId, discordId, guildId, marker)).toBe(true);
    expect(await revokeApiKeyAsAdmin(actorId, discordId, guildId, marker)).toBe(true);
  });
});
