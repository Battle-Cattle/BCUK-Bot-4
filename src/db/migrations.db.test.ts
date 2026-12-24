import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { runMigrations } from './migrations';
import { createdTables, loadMigrationFiles, MIGRATIONS_DIR } from '../shared/migrationFiles';
import { workerDatabase } from '../test-utils/realDb';
import { insertRow } from '../test-utils/realDbRows';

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
