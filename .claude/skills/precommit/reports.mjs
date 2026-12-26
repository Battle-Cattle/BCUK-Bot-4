// The advice precommit.mjs prints after its checks: added lines no test ran, and files over Qlty's
// complexity thresholds. Neither can fail the run.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { git } from '../../hooks/workflow-state.mjs';
import { complexityReport, FILE_COMPLEXITY_THRESHOLD, isComplexityTarget } from './complexity.mjs';
import { addedLines, formatReport, mergeCoverage, parseLcov, uncoveredAdded } from './diffCoverage.mjs';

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
export function reportComplexity(cwd, files) {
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
