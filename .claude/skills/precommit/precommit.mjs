// precommit: the precommit skill's checks as one command, so they run the same way every time
// and the commit hook (.claude/hooks/workflow-guard.mjs) can tell they passed.
//
//   node .claude/skills/precommit/precommit.mjs           pick the test scope from what changed
//   node .claude/skills/precommit/precommit.mjs --full    always run the full suite
//   node .claude/skills/precommit/precommit.mjs --quick   typecheck and ESLint only, for work-in-progress commits
//
// Runs typecheck, the tests (the full suite when shared infrastructure changed, otherwise the
// tests that import a changed file), the shell-script tests (`npm run test:scripts`, which
// `npm test` leaves out) on a full run or when a change touches what they exercise, the self-test
// of each skill whose folder changed, and ESLint on every file the branch adds or changes, and
// reports every failure rather than stopping at the first. Only when all pass, and nothing changed
// while they ran, does it record the working tree it checked; the commit hook allows a commit of
// exactly that content.
//
// A full pass also records the tree as verified, which the push hook requires: a --quick pass lets
// the commit through but not the push. The test run measures coverage, and the lines the branch
// adds that no test ran are listed (Qlty's diff-coverage gap), counting the shell-script tests' own
// report when they ran; that list is advice, not a failure, because lines only the real-MySQL tests
// reach (`npm run test:db`) show as uncovered here.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, worktreeTree, writeMarker } from '../../hooks/workflow-state.mjs';
import { complexityReport, FILE_COMPLEXITY_THRESHOLD, isComplexityTarget } from './complexity.mjs';
import { addedLines, formatReport, mergeCoverage, parseLcov, uncoveredAdded } from './diffCoverage.mjs';

/**
 * Changes that need the full suite (CLAUDE.md "ALWAYS: Before Committing"). The hooks and this script
 * are tested by src/workflowGuard.test.ts, which runs them as child processes rather than importing
 * them, so `vitest --changed` can't see that it depends on them.
 */
export const FULL_SUITE_PATHS = /^(src\/db\.ts|migrations\/|DATABASE-SCHEMA\.md|src\/shared\/|src\/test-utils\/|package(-lock)?\.json|tsconfig[^/]*|vitest[^/]*|eslint[^/]*|\.claude\/hooks\/|\.claude\/skills\/precommit\/)/;

/**
 * Changes, beyond FULL_SUITE_PATHS, that the shell-script tests exercise (`npm run test:scripts`, the
 * SCRIPT_TESTS list in vitest.config.mts): the scripts they run, their settings and the test files
 * themselves. `npm test` leaves those tests out, and `vitest --changed` can't link them to what they
 * spawn, so a change here runs them in full. A full run (FULL_SUITE_PATHS or `--full`) always does.
 */
export const SCRIPT_TEST_PATHS = /^(deploy\.sh|deploy\/|scripts\/|\.claude\/settings\.json|src\/(workflowGuard|deploy\.[^/]+|restoreDb|backupDb|systemdInstaller|updateNode|shellEnvSettings)\.test\.ts)/;

const LINTED = /\.(ts|js|mjs|mts)$/;

/**
 * Splits git output into a list of paths.
 * @param output git's stdout, one path per line
 * @returns the non-empty lines
 */
function lines(output) {
  return output.split('\n').filter(Boolean);
}

/**
 * Lists every path the branch changes against main: committed, staged, unstaged and untracked.
 * @param cwd the repository folder
 * @param base the merge-base with origin/main
 * @returns the changed paths, deletions included
 */
function changedPaths(cwd, base) {
  return [...new Set([
    ...lines(git(['diff', '--name-only', base], { cwd })),
    ...lines(git(['ls-files', '--others', '--exclude-standard'], { cwd })),
  ])];
}

/**
 * Lists the files ESLint should check: what the branch adds or changes, minus deletions.
 * @param cwd the repository folder
 * @param base the merge-base with origin/main
 * @returns the script and TypeScript files to lint
 */
function lintTargets(cwd, base) {
  return [...new Set([
    ...lines(git(['diff', '--name-only', '--diff-filter=d', base], { cwd })),
    ...lines(git(['ls-files', '--others', '--exclude-standard'], { cwd })),
  ])].filter((f) => LINTED.test(f)).sort();
}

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
 * Lists the skill self-tests to run: `.claude/skills/<name>/selftest.mjs` for each skill folder the
 * branch changes. They sit outside Vitest's `src/**` include, so nothing else runs them. One that
 * loads Playwright (names `'playwright'` in an import or require) is skipped, with a note, where
 * Playwright isn't installed.
 * @param cwd the repository folder
 * @param paths the paths the branch changes
 * @returns the self-test paths, relative to the repository
 */
function skillSelftests(cwd, paths) {
  const skills = new Set(paths.map((p) => /^\.claude\/skills\/([^/]+)\//.exec(p)?.[1]).filter(Boolean));
  const tests = [...skills].sort().map((name) => `.claude/skills/${name}/selftest.mjs`).filter((t) => existsSync(path.join(cwd, t)));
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
 * Decides whether the change needs the full suite.
 * @param paths the paths the branch changes
 * @returns true when any of them is shared infrastructure
 */
function needsFullSuite(paths) {
  return paths.some((p) => FULL_SUITE_PATHS.test(p));
}

/**
 * Decides whether the shell-script tests (`npm run test:scripts`) need to run.
 * @param paths the paths the branch changes
 * @param full whether the full suite is running
 * @returns true on a full run, or when any path is one those tests exercise
 */
function needsScriptTests(paths, full) {
  return full || paths.some((p) => SCRIPT_TEST_PATHS.test(p));
}

/**
 * Runs one check with its output shown live.
 * @param cwd the repository folder
 * @param label the name to report it under
 * @param command the program to run
 * @param args its arguments
 * @returns the label when the check failed, otherwise null
 */
function runCheck(cwd, label, command, args) {
  process.stdout.write(`\n▶ ${label}: ${command} ${args.join(' ')}\n`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  return result.status === 0 ? null : label;
}

/**
 * Builds the vitest flags that write an lcov report outside the working tree.
 * @param reportsDir folder to write the report to
 * @param enable whether to add `--coverage` itself; false for a script that already passes it, since
 *   vitest rejects the flag twice
 * @returns the extra vitest arguments
 */
function coverageArgs(reportsDir, enable = true) {
  return [...(enable ? ['--coverage'] : []), '--coverage.reporter=lcov', `--coverage.reportsDirectory=${reportsDir}`];
}

/**
 * Says whether `npm test` runs vitest directly, so coverage flags can be passed through it.
 * @param cwd the repository folder
 * @returns true when package.json's test script starts with `vitest run`
 */
function npmTestTakesFlags(cwd) {
  try {
    return /^vitest run\b/.test(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).scripts?.test ?? '');
  } catch {
    return false;
  }
}

/**
 * Prints the lines the branch adds that the coverage reports show no test ran. A line any report
 * shows run counts as covered, so lines only the shell-script tests reach aren't listed when those
 * ran too.
 * @param cwd the repository folder
 * @param base the merge-base with origin/main
 * @param reportsDirs folders the lcov reports were written to (the main suite's, then the shell-script tests')
 * @param scriptsRan whether the shell-script tests ran, so their report is among them
 */
function reportDiffCoverage(cwd, base, reportsDirs, scriptsRan) {
  const lcovPaths = reportsDirs.map((dir) => path.join(dir, 'lcov.info')).filter((file) => existsSync(file));
  if (!lcovPaths.length) return;
  const diff = git(['diff', '-U0', '--diff-filter=d', base, '--', 'src'], { cwd });
  const untracked = git(['ls-files', '--others', '--exclude-standard', '--', 'src'], { cwd }).split('\n').filter(Boolean);
  const added = addedLines(diff);
  for (const file of untracked) {
    const total = readFileSync(path.join(cwd, file), 'utf8').split('\n').length;
    const lines = addedLines(`+++ b/${file}\n@@ -0,0 +1,${total} @@`).get(file);
    if (lines) added.set(file, lines);
  }
  const covered = mergeCoverage(...lcovPaths.map((file) => parseLcov(readFileSync(file, 'utf8'), cwd)));
  const report = formatReport(uncoveredAdded(added, covered));
  if (report.length) {
    const note = scriptsRan ? '' : ' (the shell-script tests did not run in this pass, so lines only they reach show here too)';
    process.stdout.write(`\n⚠ Added lines no test ran here (Qlty will flag these unless the MySQL tests cover them)${note}:\n${report.join('\n')}\n`);
  }
}

/**
 * Prints the added or changed files Qlty analyses (`src/`, `public/`, `scripts/`, `.claude/`) whose
 * total complexity, or a function's return count, passes Qlty's thresholds, so "High total
 * complexity" is caught before the push. Advice only.
 * @param cwd the repository folder
 * @param files the files the branch adds or changes (the ESLint targets)
 */
function reportComplexity(cwd, files) {
  const sources = files
    .filter(isComplexityTarget)
    .map((name) => ({ name, source: readFileSync(path.join(cwd, name), 'utf8') }));
  let report;
  try {
    report = complexityReport(sources);
  } catch (error) {
    process.stdout.write(`\nSkipping the Qlty complexity report: ${error instanceof Error ? error.message : String(error)}\n`);
    return;
  }
  if (report.length) {
    process.stdout.write(`\n⚠ Qlty complexity (total above ${FILE_COMPLEXITY_THRESHOLD} is "High total complexity"; split the file along its seams before pushing):\n${report.join('\n')}\n`);
  }
}

/**
 * Fetches origin/main and finds where the branch forked from it.
 * @param cwd the repository folder
 * @returns the merge-base of origin/main and HEAD
 */
function fetchBase(cwd) {
  try {
    git(['fetch', '-q', 'origin', 'main'], { cwd });
  } catch {
    process.stderr.write('Couldn\'t fetch origin/main; comparing with the copy already here.\n');
  }
  return git(['merge-base', 'origin/main', 'HEAD'], { cwd });
}

/**
 * Runs every check, then lists the added lines no test ran, and reports which checks failed.
 * @param plan what to run: the repository folder `cwd`, the merge-base `base`, whether it is a
 *   `quick` or `full` run, whether to run the shell-script tests (`scripts`), the ESLint `files` and
 *   the skill `selftests`
 * @returns the labels of the checks that failed
 */
function runChecks(plan) {
  const { cwd, base, quick, full, scripts, files, selftests } = plan;
  const reportsDir = mkdtempSync(path.join(tmpdir(), 'precommit-coverage-'));
  const scriptsReportsDir = mkdtempSync(path.join(tmpdir(), 'precommit-coverage-scripts-'));
  try {
    const flags = coverageArgs(reportsDir);
    const tests = full
      ? ['tests (full)', 'npm', ['test', ...(npmTestTakesFlags(cwd) ? ['--', ...flags] : [])]]
      : ['tests (changed)', 'npx', ['vitest', 'run', '--changed', 'origin/main', ...flags]];
    const failed = [
      runCheck(cwd, 'typecheck', 'npm', ['run', 'typecheck']),
      quick ? null : runCheck(cwd, ...tests),
      !quick && scripts ? runCheck(cwd, 'tests (scripts)', 'npm', ['run', 'test:scripts:coverage', '--', ...coverageArgs(scriptsReportsDir, false)]) : null,
      !quick && selftests.length ? runCheck(cwd, 'skill self-tests', 'node', ['--test', ...selftests]) : null,
      files.length ? runCheck(cwd, 'eslint', 'npx', ['eslint', ...files]) : null,
    ].filter(Boolean);
    if (!quick) reportComplexity(cwd, files);
    if (!quick && !failed.includes(tests[0])) reportDiffCoverage(cwd, base, [reportsDir, scriptsReportsDir], scripts);
    return failed;
  } finally {
    rmSync(reportsDir, { recursive: true, force: true });
    rmSync(scriptsReportsDir, { recursive: true, force: true });
  }
}

/**
 * Records what the passing checks covered and says what that allows.
 * @param cwd the repository folder
 * @param tree the working tree the checks covered
 * @param scope what was run, for the marker and the message
 * @param summary the check counts to print
 * @returns the process exit code (0)
 */
function recordPass(cwd, tree, scope, summary) {
  writeMarker(cwd, 'precommit', { tree, scope });
  if (scope.startsWith('quick')) {
    process.stdout.write(`\n✔ precommit passed (${scope}; ${summary}). Recorded: this exact working tree may be committed, but not pushed: run precommit without --quick before the push.\n`);
    return 0;
  }
  writeMarker(cwd, 'verified', { tree, scope });
  process.stdout.write(`\n✔ precommit passed (${scope}; ${summary}). Recorded: this exact working tree may be committed and pushed.\n`);
  return 0;
}

/**
 * Runs the checks and records the working tree when they all pass.
 * @param argv the arguments after the script name
 * @param cwd the repository folder
 * @returns the process exit code: 0 when everything passed
 */
function main(argv, cwd) {
  if (Number(process.versions.node.split('.')[0]) !== 24) {
    process.stderr.write(`Node ${process.versions.node}: switch to Node 24 first (CLAUDE.md "Node/npm version").\n`);
    return 1;
  }
  const base = fetchBase(cwd);
  const before = worktreeTree(cwd);
  const paths = changedPaths(cwd, base);
  const quick = argv.includes('--quick') && !argv.includes('--full');
  const full = argv.includes('--full') || needsFullSuite(paths);
  const files = lintTargets(cwd, base);
  const selftests = skillSelftests(cwd, paths);
  const scripts = needsScriptTests(paths, full);
  const failed = runChecks({ cwd, base, quick, full, scripts, files, selftests });

  const scope = quick ? 'quick: typecheck and eslint only' : (full ? 'full suite' : 'changed tests');
  if (failed.length) {
    process.stdout.write(`\n✖ precommit failed (${scope}): ${failed.join(', ')}. Nothing recorded.\n`);
    return 1;
  }
  if (worktreeTree(cwd) !== before) {
    process.stdout.write('\n✖ Files changed while the checks ran, so they may not have covered them. Run precommit again.\n');
    return 1;
  }
  const summary = quick ? `eslint on ${files.length} file(s)` : `${selftests.length} skill self-test(s); eslint on ${files.length} file(s)`;
  return recordPass(cwd, before, scope, summary);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2), process.cwd()));
}
