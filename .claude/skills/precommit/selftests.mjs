// selftests: which skill self-tests can run here. precommit.mjs runs the ones for the skill folders a
// branch changes; CI runs all of them, through `npm run test:skills`:
//
//   node .claude/skills/precommit/selftests.mjs
//
// They sit outside Vitest's `src/**` include, so nothing else runs them.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Says whether the pre-installed Playwright can be loaded from here (it isn't a project dependency).
 * @returns true when `require('playwright')` would resolve
 */
function playwrightAvailable() {
  try {
    createRequire(import.meta.url).resolve('playwright');
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists `.claude/skills/<name>/selftest.mjs` for the named skills. One that loads Playwright (names
 * `'playwright'` in an import or require) is skipped, with a note, where Playwright isn't installed.
 * @param cwd the repository folder
 * @param names the skill folder names
 * @returns the self-test paths that exist and can run, relative to the repository
 */
export function runnableSelftests(cwd, names) {
  const tests = [...names].sort().map((name) => `.claude/skills/${name}/selftest.mjs`).filter((t) => existsSync(path.join(cwd, t)));
  return tests.filter((t) => {
    const needsBrowser = /['"]playwright['"]/.test(readFileSync(path.join(cwd, t), 'utf8'));
    if (needsBrowser && !playwrightAvailable()) {
      process.stdout.write(`Skipping ${t}: it needs the pre-installed Playwright, which isn't available here.\n`);
      return false;
    }
    return true;
  });
}

/**
 * Runs every skill's self-test.
 * @param cwd the repository folder
 * @returns the exit code of `node --test`; 1 when there is no self-test to run or it was killed
 */
function runAll(cwd) {
  const tests = runnableSelftests(cwd, readdirSync(path.join(cwd, '.claude/skills')));
  // `node --test` with no file would search the whole tree instead.
  if (!tests.length) return 1;
  return spawnSync(process.execPath, ['--test', ...tests], { cwd, stdio: 'inherit' }).status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runAll(process.cwd()));
}
