import { defineConfig } from 'vitest/config';
import { CI_TEST_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, SCRIPT_TESTS } from './vitest.config.mts';

/**
 * Runs only the shell-script, `git` and hook-process tests that the main config excludes
 * (`npm run test:scripts`). Same pool and timeouts as the main config; these files spend their
 * time waiting on child processes, so they need no coverage or transform-cache settings.
 */
export default defineConfig({
  test: {
    testTimeout: process.env.CI ? CI_TEST_TIMEOUT_MS : DEFAULT_TEST_TIMEOUT_MS,
    include: SCRIPT_TESTS,
    pool: 'vmThreads',
    vmMemoryLimit: '300MB',
    // In CI this pool starts alongside test:coverage, the build, lint and the type-check
    // (scripts/ci-parallel.sh). At a worker per core three deploy health tests overshot a 4s
    // wall-clock bound on a loaded Ubuntu runner (#1219); they now assert the sleeps deploy.sh asked
    // for instead (#1222), so they no longer depend on runner speed. The cap stays because
    // deploy.interrupt.test.ts still checks a (generous, 15s) wall-clock bound and every test here
    // spawns real processes against a 30s timeout; two workers leave them room. A local run keeps one
    // per core.
    maxWorkers: process.env.CI ? 2 : '100%',
    // `npm run test:scripts:coverage` (CI, Ubuntu): src/test-utils/deploySandbox.ts and the other src/
    // files only these tests reach. Qlty merges this report with the main and real-MySQL ones, so
    // moving the tests out of `npm test` doesn't count that code as uncovered.
    coverage: {
      provider: 'v8',
      reporter: ['lcov'],
      reportsDirectory: 'coverage-scripts',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
    },
    fsModuleCache: true,
    fsModuleCachePath: '.vitest-cache',
  },
});
