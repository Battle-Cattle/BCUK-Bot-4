import { configDefaults, defineConfig } from 'vitest/config';

/**
 * The ts-node smoke test spawns a fresh Node process that type-checks the whole project
 * (~7s of CPU), so it runs on its own via `npm run test:toolchain` (see vitest.toolchain.config.mts)
 * instead of in every `npm test` — CI still runs it on every push.
 */
export const TOOLCHAIN_TEST = 'src/shared/tsNodeDevToolchain.test.ts';

/**
 * Tests that run against a real MySQL server, via `npm run test:db` (see vitest.db.config.mts),
 * so `npm test` stays fast and needs no database.
 */
export const DB_TESTS = 'src/**/*.db.test.ts';

/**
 * Tests that spawn real shell scripts, `git` and hook processes (deploy.sh, backup/restore, the
 * systemd installer, the .claude workflow hooks and precommit). They are ~85% of the suite's CPU
 * time (~25s of a ~36s `npm test` on 4 cores), so they run via `npm run test:scripts` (see
 * vitest.scripts.config.mts): CI runs that on every push, and precommit runs it whenever a change
 * touches what they exercise (SCRIPT_TEST_PATHS in .claude/skills/precommit/precommit.mjs).
 */
export const SCRIPT_TESTS = [
  'src/workflowGuard.test.ts',
  'src/deploy.*.test.ts',
  'src/restoreDb.test.ts',
  'src/reapplyRevokes.test.ts',
  'src/backupDb.test.ts',
  'src/systemdInstaller.test.ts',
  'src/updateNode.test.ts',
  'src/shellEnvSettings.test.ts',
  'src/test-utils/deploySandbox.test.ts',
];

/** Vitest's own default per-test timeout, kept for local runs. */
export const DEFAULT_TEST_TIMEOUT_MS = 5_000;

/** Per-test timeout when `CI` is set: headroom for a loaded GitHub Actions runner (see `testTimeout` below). */
export const CI_TEST_TIMEOUT_MS = 15_000;

/**
 * The lowest line coverage any one source file may have (#1692). A run with `--coverage` fails on a
 * file under it, and nothing asks for more on coverage alone. A run of only some tests has to turn it
 * off (`--coverage.thresholds.lines=0`), because every file those tests don't load counts as 0%.
 */
export const LINE_COVERAGE_MIN = 80;

/**
 * Files no coverage report measures: tests and test helpers. Shared with the database and script-test
 * configs, because Qlty merges all three reports, and a helper one run alone lists would count as 0%.
 */
export const COVERAGE_EXCLUDE = ['src/**/*.test.ts', 'src/test-utils/**'];

export default defineConfig({
  test: {
    // Vitest's 5s default is tight for a CI runner that stalls under load: on windows-latest, tests
    // that render a view or call a mocked route (10-25ms locally) have timed out at 5s, a different
    // one on each run, with no assertion failing. GitHub Actions sets CI, so CI gets 15s of headroom
    // while a local run keeps the fast 5s default that flags a test that really hangs.
    testTimeout: process.env.CI ? CI_TEST_TIMEOUT_MS : DEFAULT_TEST_TIMEOUT_MS,
    include: ['src/**/*.test.ts'],
    exclude: [...configDefaults.exclude, TOOLCHAIN_TEST, DB_TESTS, ...SCRIPT_TESTS],
    // Run each test file in a fresh VM context on a reused worker thread instead of a fresh
    // child process per file (the default `forks` pool). Module isolation between files is the
    // same, but skipping the per-file process spawn and Node bootstrap roughly halves `npm test`
    // (~22s -> ~10s). vm contexts hold more memory, so workers are recycled once they pass
    // `vmMemoryLimit`. 300MB peaks around +1.4GB over idle (vs ~+0.3GB for forks) — fine on the
    // 12GB deploy server, where deploy.sh runs this next to tsc and the live bot; 75MB would hold
    // it to ~+0.6GB for ~2s more test time if memory ever gets tight.
    // If a new test trips over a cross-context `instanceof` on a Node built-in, prefer fixing the
    // assertion (e.g. check `.name`/`.code`); a separate `projects` entry with `pool: 'forks'` is the fallback.
    pool: 'vmThreads',
    vmMemoryLimit: '300MB',
    // One worker per core, not Vitest's default of one fewer. The shell-script tests (deploy.sh,
    // backup/restore, systemd installer) leave their worker blocked on a child process, so the spare
    // core otherwise sits mostly idle: on 4 cores this takes `npm test` from ~25s to ~23s. On the
    // 6-vCPU deploy server it adds one worker (5 -> 6), up to one more vmMemoryLimit of memory.
    maxWorkers: '100%',
    coverage: {
      provider: 'v8',
      reporter: [['text', { file: 'coverage-report.txt' }], 'lcov'],
      include: ['src/**/*.ts'],
      exclude: COVERAGE_EXCLUDE,
      thresholds: { perFile: true, lines: LINE_COVERAGE_MIN },
    },
    // Persist transformed modules across runs, so a rerun skips most of the esbuild transform
    // work. Kept outside node_modules so it survives `npm ci` (which deploy.sh runs every time);
    // deploy.sh and CI drop it whenever package-lock.json changes.
    fsModuleCache: true,
    fsModuleCachePath: '.vitest-cache',
  },
});
