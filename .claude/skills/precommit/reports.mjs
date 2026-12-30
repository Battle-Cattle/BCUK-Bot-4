// The advice precommit.mjs prints after its checks: added lines no test ran, and Qlty smells in the
// changed files. Neither can fail the run.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { git } from '../../hooks/workflow-state.mjs';
import { addedLines, formatReport, mergeCoverage, parseLcov, uncoveredAdded } from './diffCoverage.mjs';
import { findSmells, formatSmells } from './qlty.mjs';

/**
 * Prints the lines the branch adds that the coverage reports show no test ran. A line any report
 * shows run counts as covered, so lines only the shell-script tests reach aren't listed when those
 * ran too.
 * @param cwd the repository folder
 * @param base the merge-base with origin/main
 * @param reportsDirs folders the lcov reports were written to (the main suite's, then the shell-script tests')
 * @param scriptsRan whether the shell-script tests ran, so their report is among them
 */
export function reportDiffCoverage(cwd, base, reportsDirs, scriptsRan) {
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
    process.stdout.write(`\n⚠ Added lines no test ran here (for information: they need no test while the file stays at 80% lines or more; behaviour changes still need one)${note}:\n${report.join('\n')}\n`);
  }
}

/**
 * Prints the Qlty smells (complexity, returns, duplication) in the files the branch changes, from the
 * Qlty CLI, so they are found before the push. Says so when there are none. Skipped in a repository
 * with no `.qlty/qlty.toml`. Advice only: a CLI that can't be fetched or run is reported, not failed.
 * @param cwd the repository folder
 * @param paths the paths the branch changes
 * @param find runs the smell checks on the repository; the self-test passes a stand-in
 */
export function reportQltySmells(cwd, paths, find = findSmells) {
  if (!existsSync(path.join(cwd, '.qlty', 'qlty.toml'))) return;
  let smells;
  try {
    const changed = new Set(paths);
    smells = find(cwd).filter((smell) => changed.has(smell.file));
  } catch (error) {
    process.stdout.write(`\n⚠ Couldn't run the Qlty smell check, so it is left to the PR: ${error instanceof Error ? error.message : String(error)}\n`);
    return;
  }
  process.stdout.write(smells.length
    ? `\n⚠ Qlty smells in files this branch changes (Qlty lists the ones the PR adds; fix those before pushing):\n${formatSmells(smells).join('\n')}\n`
    : '\nQlty smells: none in the files this branch changes.\n');
}
