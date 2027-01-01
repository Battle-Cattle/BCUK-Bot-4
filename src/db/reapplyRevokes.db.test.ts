import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { bumpSessionGeneration } from './users';
import { workerDatabase } from '../test-utils/realDb';
import { openTestServerConnection } from '../test-utils/realDbServer';
import { readTestDbSettings } from '../test-utils/realDbSettings';
import { insertRow } from '../test-utils/realDbRows';
import { makeKey, findUsableKey } from '../test-utils/apiKeyRows';

// scripts/lib/reapplyRevokes.sql against a real MySQL (npm run test:db). The worker database plays
// the restored (older) data, and a copy of it, changed afterwards, the data from before the restore.

const SQL_FILE = path.join(__dirname, '../../scripts/lib/reapplyRevokes.sql');

/** The name of the copy holding the data from before the restore. */
const beforeName = (): string => `${workerDatabase().name}_before`;

/**
 * Runs `sql` on a connection of its own, in the database `database`.
 * @param database Database to select.
 * @param sql One or more statements.
 */
async function runIn(database: string, sql: string): Promise<void> {
  const conn = await openTestServerConnection(readTestDbSettings(process.env));
  try {
    await conn.query(`USE \`${database}\`; ${sql}`);
  } finally {
    await conn.end();
  }
}

/** Copies every table of the worker database into {@link beforeName}. */
async function snapshot(): Promise<void> {
  const [rows] = await getPool().query<mysql.RowDataPacket[]>(
    'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema = DATABASE()',
  );
  const source = workerDatabase().name;
  const copies = rows.map((r) => `CREATE TABLE \`${r.name}\` LIKE \`${source}\`.\`${r.name}\`;
    INSERT INTO \`${r.name}\` SELECT * FROM \`${source}\`.\`${r.name}\``);
  await getPool().query(`CREATE DATABASE \`${beforeName()}\``);
  await runIn(beforeName(), `SET FOREIGN_KEY_CHECKS = 0; ${copies.join('; ')}`);
}

/** Runs the script's SQL against the worker database, as reapply-revokes.sh does. */
async function reapply(): Promise<void> {
  await runIn(workerDatabase().name, fs.readFileSync(SQL_FILE, 'utf8').replaceAll('__BEFORE__', beforeName()));
}

/** The first column of every row `sql` returns from the worker database. */
async function column(sql: string): Promise<unknown[]> {
  const [rows] = await getPool().query<mysql.RowDataPacket[]>(sql);
  return rows.map((r) => Object.values(r)[0]);
}

/** A member of a new server with one key approved there, a passkey, a session and a Twitch connection. */
async function memberWithAccess() {
  const discordId = String((await insertRow('user', { is_owner: 0 })).discord_id);
  const guildId = String((await insertRow('guild')).guild_id);
  await insertRow('guild_member', { guild_id: guildId, discord_id: discordId, access_level: 2 });
  await insertRow('api_guild_approval', { discord_id: discordId, guild_id: guildId, status: 'approved' });
  await insertRow('webauthn_credentials', { discord_id: discordId });
  await insertRow('sessions', { session_id: `s${discordId}`, expires: 4_000_000_000 });
  await insertRow('streamer', { discord_id: discordId, eventsub_refresh_token: 'stored' });
  const key = await makeKey(discordId);
  return { discordId, guildId, keyId: key.id };
}

describe('reapplyRevokes.sql (real MySQL)', () => {
  afterEach(async () => {
    await getPool().query(`DROP DATABASE IF EXISTS \`${beforeName()}\``);
  });

  it('changes nothing but the sessions when nothing was revoked', async () => {
    const { discordId, keyId } = await memberWithAccess();
    await snapshot();

    await reapply();

    expect(await column('SELECT session_id FROM sessions')).toEqual([]);
    expect(await column('SELECT id FROM api_key WHERE revoked_at IS NULL')).toEqual([keyId]);
    expect(await column('SELECT status FROM api_guild_approval')).toEqual(['approved']);
    expect(await column('SELECT access_level FROM guild_member')).toEqual([2]);
    expect(await column('SELECT discord_id FROM webauthn_credentials')).toEqual([discordId]);
    expect(await column('SELECT eventsub_refresh_token FROM streamer')).toEqual(['stored']);
    expect(await column('SELECT COUNT(*) FROM api_key_permission')).toEqual(['6']);
  });

  it('takes away what was revoked since the restored data, and leaves the rest', async () => {
    const gone = await memberWithAccess();
    const kept = await memberWithAccess();
    await snapshot();
    await bumpSessionGeneration(gone.discordId);
    await runIn(beforeName(), `
      UPDATE api_key SET revoked_at = NOW() WHERE id = ${gone.keyId};
      UPDATE api_guild_approval SET status = 'revoked', last_revoked_at = UTC_TIMESTAMP(3) WHERE discord_id = ${gone.discordId};
      UPDATE guild_member SET access_level = 0 WHERE discord_id = ${gone.discordId};
      DELETE FROM webauthn_credentials WHERE discord_id = ${gone.discordId};
      UPDATE streamer SET eventsub_refresh_token = NULL WHERE discord_id = ${gone.discordId}`);

    await reapply();

    expect(await column('SELECT id FROM api_key WHERE revoked_at IS NULL')).toEqual([kept.keyId]);
    const of = (id: string) => `WHERE discord_id = ${id}`;
    expect(await column(`SELECT status FROM api_guild_approval ${of(gone.discordId)}`)).toEqual(['revoked']);
    expect(await column(`SELECT last_revoked_at IS NOT NULL FROM api_guild_approval ${of(gone.discordId)}`)).toEqual(['1']);
    expect(await column(`SELECT status FROM api_guild_approval ${of(kept.discordId)}`)).toEqual(['approved']);
    expect(await column(`SELECT access_level FROM guild_member ${of(gone.discordId)}`)).toEqual([0]);
    expect(await column('SELECT discord_id FROM webauthn_credentials')).toEqual([kept.discordId]);
    expect(await column(`SELECT eventsub_refresh_token FROM streamer ${of(gone.discordId)}`)).toEqual([null]);
    expect(await column(`SELECT eventsub_refresh_token FROM streamer ${of(kept.discordId)}`)).toEqual(['stored']);
  });

  it('refuses a restored key that was regenerated, deleted or lost a permission since', async () => {
    const regenerated = await memberWithAccess();
    const deleted = await memberWithAccess();
    const narrowed = await memberWithAccess();
    await snapshot();
    await runIn(beforeName(), `
      UPDATE api_key SET key_hash = REPEAT('0', 64) WHERE id = ${regenerated.keyId};
      DELETE FROM api_key WHERE id = ${deleted.keyId};
      DELETE FROM api_key_permission WHERE api_key_id = ${narrowed.keyId} AND permission = 'sfx.play'`);
    const [hashes] = await getPool().query<mysql.RowDataPacket[]>('SELECT id, key_hash FROM api_key');
    const hashOf = (id: number) => {
      const row = hashes.find((r) => r.id === id);
      if (!row) throw new Error(`no key ${id}`);
      return String(row.key_hash);
    };

    await reapply();

    expect(await findUsableKey(hashOf(regenerated.keyId))).toBeNull();
    expect(await findUsableKey(hashOf(deleted.keyId))).toBeNull();
    expect((await findUsableKey(hashOf(narrowed.keyId)))?.permissions).not.toContain('sfx.play');
  });

  it('removes a membership, owner flag and push subscription that were taken away', async () => {
    const { discordId } = await memberWithAccess();
    await getPool().execute('UPDATE `user` SET is_owner = 1 WHERE discord_id = ?', [discordId]);
    await insertRow('push_subscription', { discord_id: discordId });
    await snapshot();
    await runIn(beforeName(), `
      DELETE FROM guild_member; DELETE FROM push_subscription; UPDATE \`user\` SET is_owner = 0`);

    await reapply();

    expect(await column('SELECT discord_id FROM guild_member')).toEqual([]);
    expect(await column('SELECT discord_id FROM push_subscription')).toEqual([]);
    expect(await column('SELECT is_owner FROM `user`')).toEqual([0]);
  });

  it('shortens a key expiry, turns the bot off and drops a changed Twitch account', async () => {
    const { discordId, keyId } = await memberWithAccess();
    await getPool().execute('UPDATE `user` SET is_twitch_bot_enabled = 1 WHERE discord_id = ?', [discordId]);
    await getPool().execute("UPDATE streamer SET twitch_user_id = 'first'");
    await snapshot();
    await runIn(beforeName(), `
      UPDATE api_key SET inactivity_days = 7 WHERE id = ${keyId};
      UPDATE \`user\` SET is_twitch_bot_enabled = 0;
      UPDATE streamer SET twitch_user_id = 'second'`);

    await reapply();

    expect(await column('SELECT inactivity_days FROM api_key')).toEqual([7]);
    expect((await column('SELECT is_twitch_bot_enabled + 0 FROM `user`')).map(Number)).toEqual([0]);
    expect(await column('SELECT eventsub_refresh_token FROM streamer')).toEqual([null]);
  });

  it.each([
    { restored: 'approved', before: 'denied', expected: 'denied' },
    { restored: 'approved', before: 'pending', expected: 'pending' },
    { restored: 'pending', before: 'revoked', expected: 'revoked' },
    { restored: 'revoked', before: 'denied', expected: 'denied' },
    { restored: 'pending', before: 'approved', expected: 'pending' },
  ])('leaves a $restored approval that was $before since as $expected', async ({ restored, before, expected }) => {
    await insertRow('api_guild_approval', { status: restored });
    await snapshot();
    await runIn(beforeName(), `UPDATE api_guild_approval SET status = '${before}'`);

    await reapply();

    expect(await column('SELECT status FROM api_guild_approval')).toEqual([expected]);
  });

  it('keeps a later revoke of an approval that was given again', async () => {
    await insertRow('api_guild_approval', { status: 'approved' });
    await snapshot();
    await runIn(beforeName(), "UPDATE api_guild_approval SET last_revoked_at = '2030-01-02 03:04:05'");

    await reapply();

    expect(await column('SELECT status FROM api_guild_approval WHERE last_revoked_at IS NOT NULL')).toEqual(['approved']);
  });

  it('brings across a refusal of an approval asked for since, and withdraws one with no record', async () => {
    const asked = await insertRow('api_guild_approval', { status: 'approved' });
    await snapshot();
    const approvalOf = `discord_id = ${asked.discord_id} AND guild_id = ${asked.guild_id}`;
    await getPool().query(`DELETE FROM api_guild_approval WHERE ${approvalOf}`);
    const unrecorded = await insertRow('api_guild_approval', { status: 'approved' });
    await runIn(beforeName(), `UPDATE api_guild_approval SET status = 'denied' WHERE ${approvalOf}`);

    await reapply();

    expect(await column(`SELECT status FROM api_guild_approval WHERE ${approvalOf}`)).toEqual(['denied']);
    expect(await column(`SELECT status FROM api_guild_approval WHERE discord_id = ${unrecorded.discord_id}`)).toEqual(['revoked']);
  });

  it('never brings back as approved an approval given again since', async () => {
    const asked = await insertRow('api_guild_approval', { status: 'approved', last_revoked_at: '2030-01-02 03:04:05' });
    await snapshot();
    await getPool().query('DELETE FROM api_guild_approval WHERE discord_id = ?', [asked.discord_id]);

    await reapply();

    expect(await column('SELECT status FROM api_guild_approval WHERE last_revoked_at IS NOT NULL')).toEqual(['revoked']);
  });

  it('cancels a pending app login code', async () => {
    await insertRow('companion_oauth_codes');
    await snapshot();

    await reapply();

    expect(await column('SELECT code_hash FROM companion_oauth_codes')).toEqual([]);
  });

  it('keeps a key in use alive when carrying over its shorter expiry', async () => {
    const { keyId } = await memberWithAccess();
    await getPool().execute('UPDATE api_key SET last_used_at = NOW() - INTERVAL 30 DAY');
    await snapshot();
    await runIn(beforeName(), `UPDATE api_key SET inactivity_days = 7, last_used_at = NOW() WHERE id = ${keyId}`);

    await reapply();

    expect(await column('SELECT inactivity_days FROM api_key')).toEqual([7]);
    expect((await column('SELECT last_used_at + INTERVAL inactivity_days DAY > NOW() FROM api_key')).map(Number)).toEqual([1]);
  });

  it('never moves a key expiry later than the restored one', async () => {
    const { keyId } = await memberWithAccess();
    await getPool().execute('UPDATE api_key SET inactivity_days = 90, last_used_at = NOW() - INTERVAL 89 DAY');
    await snapshot();
    await runIn(beforeName(), `UPDATE api_key SET inactivity_days = 70, last_used_at = NOW() WHERE id = ${keyId}`);

    await reapply();

    const days = await column('SELECT TIMESTAMPDIFF(HOUR, NOW(), last_used_at + INTERVAL inactivity_days DAY) FROM api_key');
    expect(Number(days[0])).toBeLessThanOrEqual(24);
    expect(Number(days[0])).toBeGreaterThan(0);
  });

  it('does not revive a key already expired in the restored data', async () => {
    const { keyId } = await memberWithAccess();
    await getPool().execute('UPDATE api_key SET last_used_at = NOW() - INTERVAL 100 DAY');
    await snapshot();
    await runIn(beforeName(), `UPDATE api_key SET inactivity_days = 7, last_used_at = NOW() WHERE id = ${keyId}`);

    await reapply();

    expect((await column('SELECT last_used_at + INTERVAL inactivity_days DAY > NOW() FROM api_key')).map(Number)).toEqual([0]);
  });

  it('takes a counter made private since off the public page, and leaves a public one', async () => {
    const guildId = String((await insertRow('guild')).guild_id);
    await insertRow('counter', { guild_id: guildId, trigger_command: '!hidden', check_command: '!hiddencheck', is_public: 1 });
    await insertRow('counter', { guild_id: guildId, trigger_command: '!shown', check_command: '!showncheck', is_public: 1 });
    await snapshot();
    await runIn(beforeName(), "UPDATE counter SET is_public = 0 WHERE trigger_command = '!hidden'");

    await reapply();

    expect(await column('SELECT trigger_command FROM counter WHERE is_public = 1')).toEqual(['!shown']);
  });

  it('still applies to a restored dump from before counters could be public', async () => {
    const { keyId } = await memberWithAccess();
    await insertRow('counter');
    await snapshot();
    await getPool().query('ALTER TABLE counter DROP COLUMN is_public');
    try {
      await runIn(beforeName(), `UPDATE api_key SET revoked_at = NOW() WHERE id = ${keyId}`);

      await reapply();

      expect(await column('SELECT id FROM api_key WHERE revoked_at IS NULL')).toEqual([]);
    } finally {
      await getPool().query('ALTER TABLE counter ADD COLUMN is_public TINYINT(1) NOT NULL DEFAULT 0');
    }
  });

  it('unpublishes every counter when the data from before the restore has no public column', async () => {
    await insertRow('counter', { is_public: 1 });
    await snapshot();
    await runIn(beforeName(), 'ALTER TABLE counter DROP COLUMN is_public');

    await reapply();

    expect(await column('SELECT COUNT(*) FROM counter WHERE is_public = 1')).toEqual(['0']);
  });
});
