import { describe, it, expect } from 'vitest';
import { denyApiKey, getGuildStatusForKey, requestGuildAccessForExistingKey, revokeApiKeyAsAdmin } from './streamdeckKeys';
import { AccessLevel } from './users';
import { insertRow } from '../test-utils/realDbRows';
import { getPool } from './pool';

// requestGuildAccessForExistingKey's upsert against a real MySQL (npm run test:db): a request
// inserts the (key, guild) row, a repeat updates it, and a denied row keeps every column as it was.

async function keyAndGuild(): Promise<{ discordId: string; guildId: string }> {
  const discordId = String((await insertRow('user')).discord_id);
  await insertRow('streamdeck_api_keys', { discord_id: discordId });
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
      await conn.execute('SELECT 1 FROM streamdeck_key_guild_status WHERE discord_id = ? AND guild_id = ? FOR UPDATE', [discordId, guildId]);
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
  });
});
