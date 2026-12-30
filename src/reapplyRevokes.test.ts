// Run it with `npm run test:scripts -- <this file>`: the default vitest config excludes it, so `npx vitest run <file>` finds no tests.
import { describe, it, expect } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { SCRIPT_TEST_TIMEOUT_MS, notLinux, read, sandbox, useSandbox, write } from './test-utils/deploySandbox';

/**
 * End-to-end tests for scripts/reapply-revokes.sh against stub mysql. What its SQL does to real
 * data is covered by src/db/reapplyRevokes.db.test.ts. Linux only; see deploySandbox.ts.
 */
describe.skipIf(notLinux)('reapply-revokes.sh', { timeout: SCRIPT_TEST_TIMEOUT_MS }, () => {
  let dump: string;

  useSandbox(() => {
    dump = path.join(sandbox.root, 'bcuk-20200101T000000Z-1-pre-restore.sql.gz');
    fs.writeFileSync(dump, zlib.gzipSync('CREATE TABLE t (id INT);\n'));
  });

  /** Runs reapply-revokes.sh in the work checkout. */
  function reapply(args: string[], env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
    return spawnSync('bash', ['scripts/reapply-revokes.sh', ...args], {
      cwd: sandbox.work, env: { ...sandbox.env, ...env }, encoding: 'utf8', input: '',
    });
  }

  const calls = (): string[] => read(path.join(sandbox.state, 'mysql-calls')).split('\n');

  it('loads the dump into a temporary database, runs the SQL on the live one and drops the temporary one', () => {
    const result = reapply([dump]);

    expect(result.status).toBe(0);
    const input = read(path.join(sandbox.state, 'mysql-input'));
    expect(input).toContain('CREATE TABLE t');
    expect(input).toContain('LEFT JOIN `bcuk_before_restore`.api_key b');
    expect(input).not.toContain('__BEFORE__');
    expect(calls()[0]).toContain('CREATE DATABASE `bcuk_before_restore`');
    expect(calls().at(-2)).toMatch(/-N -B bcuk$/);
    expect(calls().at(-1)).toContain('DROP DATABASE IF EXISTS `bcuk_before_restore`');
  });

  it('drops the temporary database, and fails, when the SQL does', () => {
    // The stub fails any call once its input holds a CREATE TABLE, so make the SQL the first to.
    fs.writeFileSync(dump, zlib.gzipSync('SELECT 1;\n'));
    write(path.join(sandbox.work, 'scripts/lib/reapplyRevokes.sql'), 'CREATE TABLE fails (id INT);\n');
    const result = reapply([dump], { MYSQL_IMPORT_EXIT: '3' });

    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('==> Done');
    expect(calls().at(-1)).toContain('DROP DATABASE IF EXISTS `bcuk_before_restore`');
  });

  it('drops the temporary database when loading the dump fails part way', () => {
    const result = reapply([dump], { MYSQL_IMPORT_EXIT: '3' });

    expect(result.status).not.toBe(0);
    expect(read(path.join(sandbox.state, 'mysql-input'))).not.toContain('__BEFORE__');
    expect(read(path.join(sandbox.state, 'mysql-input'))).not.toContain('api_key');
    expect(calls().at(-1)).toContain('DROP DATABASE IF EXISTS `bcuk_before_restore`');
  });

  it('leaves a database that already has the temporary name alone', () => {
    const result = reapply([dump], { MYSQL_FAIL_ON: 'CREATE DATABASE `' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('If it already exists');
    expect(calls().join('\n')).not.toContain('DROP DATABASE');
    expect(read(path.join(sandbox.state, 'mysql-input'))).not.toContain('CREATE TABLE t');
  });

  it('fails when the temporary database cannot be dropped', () => {
    const result = reapply([dump], { MYSQL_FAIL_ON: 'DROP DATABASE' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('==> Done');
    expect(result.stderr).toContain("Couldn't drop 'bcuk_before_restore'");
  });

  it('refuses while another run holds the lock', () => {
    const result = spawnSync('bash', ['-c', 'exec 8< scripts/reapply-revokes.sh; flock -n 8; bash scripts/reapply-revokes.sh "$1"; exit $?', '_', dump], {
      cwd: sandbox.work, env: sandbox.env, encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('already running');
    expect(read(path.join(sandbox.state, 'mysql-calls'))).toBe('');
  });

  it('refuses while the service is running', () => {
    write(path.join(sandbox.state, 'service-state'), 'active');
    const result = reapply([dump]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is running. Stop it first');
    expect(read(path.join(sandbox.state, 'mysql-calls'))).toBe('');
  });

  it('refuses a dump that restore-db.sh did not save before a restore', () => {
    const other = path.join(sandbox.root, 'bcuk-20200101T000000Z-1-pre-deploy.sql.gz');
    fs.copyFileSync(dump, other);
    const result = reapply([other]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pre-restore');
    expect(read(path.join(sandbox.state, 'mysql-calls'))).toBe('');
  });

  it('needs exactly one existing dump', () => {
    expect(reapply([]).status).toBe(1);
    expect(reapply([`${dump}.missing`]).stderr).toContain("doesn't exist");
  });
});
