import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { createHash } from 'node:crypto';
import { findCompanionKeyByHash } from './companionTokens';
import { getApprovedGuildIdsForKey, isKeyApprovedForGuild } from './streamdeckKeys';
import { getPool } from './pool';
import { runMigrations } from './migrations';
import { createdTables, loadMigrationFiles, MIGRATIONS_DIR } from '../shared/migrationFiles';
import { workerDatabase } from '../test-utils/realDb';
import { insertRow } from '../test-utils/realDbRows';

import { findUsableKey } from '../test-utils/apiKeyRows';

// The real migration runner against a real MySQL (npm run test:db): every file in migrations/
// applies cleanly to an empty database, end to end.

describe('migrations (real MySQL)', () => {
  it('applies every migration to an empty database and records each one', async () => {
    await workerDatabase().recreateEmpty();

    await runMigrations();

    const files = loadMigrationFiles(MIGRATIONS_DIR);
    const [recorded] = await getPool().query<mysql.RowDataPacket[]>('SELECT version, checksum FROM schema_migrations ORDER BY version');
    expect(recorded.map((r) => ({ version: r.version, checksum: r.checksum })))
      .toEqual(files.map((f) => ({ version: f.version, checksum: f.checksum })));

    const [tables] = await getPool().query<mysql.RowDataPacket[]>(
      'SELECT LOWER(TABLE_NAME) AS name FROM information_schema.tables WHERE table_schema = DATABASE()',
    );
    const existing = new Set(tables.map((t) => String(t.name)));
    expect(files.flatMap((f) => createdTables(f.sql)).filter((t) => !existing.has(t))).toEqual([]);
  });

  it('is a no-op on an up-to-date database', async () => {
    const [before] = await getPool().query<mysql.RowDataPacket[]>('SELECT version, applied_at FROM schema_migrations ORDER BY version');

    await runMigrations();

    const [after] = await getPool().query<mysql.RowDataPacket[]>('SELECT version, applied_at FROM schema_migrations ORDER BY version');
    expect(after).toEqual(before);
  });

  it('adds the nullable shared video hash and size (0017) and leaves existing rows NULL', async () => {
    // Apply everything before 0017 from a copy of the directory, add a row, then apply the rest.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-before-0017-'));
    try {
      for (const f of loadMigrationFiles(MIGRATIONS_DIR).filter((m) => m.version < '0017')) {
        fs.writeFileSync(path.join(before, `${f.version}.sql`), f.sql);
      }
      await workerDatabase().recreateEmpty();
      await runMigrations(before);
      await getPool().execute(`INSERT INTO shared_overlay_video (name, filename) VALUES ('Old', 'old.webm')`);

      await runMigrations();

      const [rows] = await getPool().query<mysql.RowDataPacket[]>(
        `SELECT content_sha256, size_bytes FROM shared_overlay_video WHERE filename = 'old.webm'`,
      );
      expect(rows).toEqual([{ content_sha256: null, size_bytes: null }]);
      const [columns] = await getPool().query<mysql.RowDataPacket[]>(
        `SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS type, COLUMN_DEFAULT AS dflt
         FROM information_schema.columns
         WHERE table_schema = DATABASE() AND table_name = 'shared_overlay_video'
           AND column_name IN ('content_sha256', 'size_bytes') ORDER BY column_name`,
      );
      expect(columns.map((c) => ({ ...c }))).toEqual([
        { name: 'content_sha256', nullable: 'YES', type: 'char(64)', dflt: null },
        { name: 'size_bytes', nullable: 'YES', type: 'int unsigned', dflt: null },
      ]);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
    }
  });

  it('clears outstanding login codes before adding their session generation (0028)', async () => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-before-0028-'));
    try {
      for (const f of loadMigrationFiles(MIGRATIONS_DIR).filter((m) => m.version < '0028')) {
        fs.writeFileSync(path.join(before, `${f.version}.sql`), f.sql);
      }
      await workerDatabase().recreateEmpty();
      await runMigrations(before);
      const user = await insertRow('user');
      await getPool().execute(
        `INSERT INTO companion_oauth_codes (code_hash, discord_id, expires_at, used_at, key_name, permissions)
         VALUES (?, ?, NOW() + INTERVAL 1 MINUTE, NULL, 'App', 'companion.events')`,
        ['a'.repeat(64), String(user.discord_id)],
      );

      await runMigrations();

      const [rows] = await getPool().query<mysql.RowDataPacket[]>('SELECT code_hash FROM companion_oauth_codes');
      expect(rows).toEqual([]);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
    }
  });

  it('fills the welcome account of already connected streamers only (0021)', async () => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-before-0021-'));
    try {
      for (const f of loadMigrationFiles(MIGRATIONS_DIR).filter((m) => m.version < '0021')) {
        fs.writeFileSync(path.join(before, `${f.version}.sql`), f.sql);
      }
      await workerDatabase().recreateEmpty();
      await runMigrations(before);
      const connected = await insertRow('user');
      const unconnected = await insertRow('user');
      await insertRow('streamer', { discord_id: connected.discord_id, twitch_user_id: 'acct' });
      await insertRow('streamer', { discord_id: unconnected.discord_id });

      await runMigrations();

      const [rows] = await getPool().query<mysql.RowDataPacket[]>(
        'SELECT twitch_user_id, welcome_twitch_user_id FROM streamer ORDER BY id',
      );
      expect(rows.map((r) => ({ ...r }))).toEqual([
        { twitch_user_id: 'acct', welcome_twitch_user_id: 'acct' },
        { twitch_user_id: null, welcome_twitch_user_id: null },
      ]);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
    }
  });
});

// 0024 copies the keys and approvals in the old tables. `streamdeck_api_keys` and its status table
// have two shapes in the wild: the baseline's BIGINT ids, and older installs' VARCHAR(64).
describe('API key port (0023, 0024) (real MySQL)', () => {
  const MEMBER = '123456789012345678';
  const NEIGHBOUR = '123456789012345679'; // equal to MEMBER if compared as a double
  const APPROVER = '223456789012345678';
  const GUILDS = ['901', '902', '903', '904'];
  const STATUSES = ['pending', 'approved', 'revoked', 'denied'];
  const CREATED = '2025-03-04 05:06:07';
  const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');

  /** Recreates the old Stream Deck tables as older installs have them, with string ids. */
  async function useVarcharKeyTables(): Promise<void> {
    const id = 'VARCHAR(64) COLLATE utf8mb4_0900_ai_ci NOT NULL';
    await getPool().query('DROP TABLE streamdeck_key_guild_status, streamdeck_api_keys');
    await getPool().query(`CREATE TABLE streamdeck_api_keys (discord_id ${id} PRIMARY KEY, key_hash VARCHAR(64) NOT NULL,
      created_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await getPool().query(`CREATE TABLE streamdeck_key_guild_status (discord_id ${id}, guild_id BIGINT NOT NULL,
      status ENUM('pending','approved','revoked','denied') NOT NULL, requested_at DATETIME NOT NULL, approved_at DATETIME,
      approved_by BIGINT, PRIMARY KEY (discord_id, guild_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  }

  /** Fills the old tables, as they stand before the upgrade. */
  async function seed(): Promise<void> {
    for (const discordId of [MEMBER, NEIGHBOUR, APPROVER]) await insertRow('user', { discord_id: discordId, is_owner: 0 });
    for (const guildId of GUILDS) await insertRow('guild', { guild_id: guildId });
    for (const discordId of [MEMBER, NEIGHBOUR]) await insertRow('guild_member', { guild_id: GUILDS[0], discord_id: discordId });
    await insertRow('guild_member', { guild_id: GUILDS[1], discord_id: MEMBER }); // where their approval is
    const addKey = `INSERT INTO streamdeck_api_keys (discord_id, key_hash, created_at) VALUES (?, ?, '${CREATED}')`;
    await getPool().execute(addKey, [MEMBER, hashOf('deck-member')]);
    await getPool().execute(addKey, [NEIGHBOUR, hashOf('deck-neighbour')]);
    for (const [i, status] of STATUSES.entries()) {
      await getPool().execute(
        `INSERT INTO streamdeck_key_guild_status (discord_id, guild_id, status, requested_at, approved_at, approved_by)
         VALUES (?, ?, ?, NOW(), NULL, ?)`,
        [MEMBER, GUILDS[i]!, status, status === 'approved' ? APPROVER : null],
      );
    }
    const addToken = `INSERT INTO companion_app_tokens (discord_id, key_hash, created_at, revoked_at) VALUES (?, ?, '${CREATED}', ?)`;
    await getPool().execute(addToken, [MEMBER, hashOf('app-member'), null]);
    await getPool().execute(addToken, [NEIGHBOUR, hashOf('app-neighbour'), new Date()]);
  }

  /** Every row 0024 writes, for comparing one run with another. */
  async function ported(): Promise<unknown> {
    const tables = ['api_key', 'api_key_permission', 'api_guild_approval'];
    return Promise.all(tables.map(async (table) => (await getPool().query(`SELECT * FROM ${table} ORDER BY 1, 2`))[0]));
  }

  it.each([
    ['the baseline tables', async () => {}],
    ['VARCHAR(64) Stream Deck tables', useVarcharKeyTables],
  ])('keeps every key, token and approval working from %s', async (_shape, reshape) => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-before-0023-'));
    try {
      for (const f of loadMigrationFiles(MIGRATIONS_DIR).filter((m) => m.version < '0023')) {
        fs.writeFileSync(path.join(before, `${f.version}.sql`), f.sql);
      }
      await workerDatabase().recreateEmpty();
      await runMigrations(before);
      await reshape();
      await seed();

      await runMigrations();

      const deck = await findUsableKey(hashOf('deck-member'));
      expect(deck?.discordId).toBe(MEMBER);
      expect((await findUsableKey(hashOf('deck-neighbour')))?.discordId).toBe(NEIGHBOUR);
      expect(await findCompanionKeyByHash(hashOf('app-member'))).toMatchObject({ discordId: MEMBER });
      expect(await findCompanionKeyByHash(hashOf('app-neighbour'))).toBeNull();
      expect(await findCompanionKeyByHash(hashOf('deck-member'))).toBeNull();
      // Their approval was never revoked in this server, so the ported key may act there.
      expect(await isKeyApprovedForGuild(deck!.id, GUILDS[1]!)).toBe(true);
      expect(await getApprovedGuildIdsForKey(deck!.id)).toEqual([GUILDS[1]]);

      const [keys] = await getPool().query<mysql.RowDataPacket[]>(
        `SELECT k.name, k.origin, k.created_at = ? AND k.secret_created_at = ? AS keptAge,
                k.last_used_at > NOW() - INTERVAL 1 MINUTE AS usedNow, k.inactivity_days,
                GROUP_CONCAT(p.permission ORDER BY p.permission) AS permissions
         FROM api_key k JOIN api_key_permission p ON p.api_key_id = k.id
         WHERE k.discord_id = ? GROUP BY k.id ORDER BY k.name`,
        [CREATED, CREATED, MEMBER],
      );
      expect(keys.map((k) => [k.name, k.origin, Number(k.keptAge), Number(k.usedNow), Number(k.inactivity_days), k.permissions])).toEqual([
        ['Companion app', 'app_login', 1, 1, 90, 'companion.events'],
        ['Stream Deck', 'manual', 1, 1, 90, 'commands.manage,commands.trigger,raffle.start,sfx.play,videos.play,voice.control'],
      ]);

      const [approvals] = await getPool().query<mysql.RowDataPacket[]>(
        `SELECT status, approved_by, last_revoked_at IS NOT NULL AS stamped FROM api_guild_approval
         WHERE discord_id = ? ORDER BY guild_id`,
        [MEMBER],
      );
      expect(approvals.map((r) => [r.status, r.approved_by === null ? null : String(r.approved_by), Number(r.stamped)]))
        .toEqual([['pending', null, 0], ['approved', APPROVER, 0], ['revoked', null, 1], ['denied', null, 0]]);

      // A crash between the port committing and it being recorded runs it again: nothing may change.
      const first = await ported();
      await getPool().execute("DELETE FROM schema_migrations WHERE version LIKE '0024%'");
      await runMigrations();
      expect(await ported()).toEqual(first);
    } finally {
      fs.rmSync(before, { recursive: true, force: true });
    }
  });
});
