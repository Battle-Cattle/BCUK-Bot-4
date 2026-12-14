// complexity: per-file total cyclomatic complexity for the files a branch adds or changes under
// src/, public/ (the browser scripts), scripts/ and .claude/ (hooks and skill scripts), so Qlty's
// "High total complexity" smell shows up before the push instead of after it.
// Advice only: precommit prints the report and never fails on it.
//
// Calibration (#1437, approximate by design). Counting `&&`, `||` and `??` as branches put this
// report about a quarter above Qlty's, so they are not counted. `.claude/hooks/agent-guard.mjs`
// (fetched from refs/pull/1433/head), with Qlty's own "High total complexity" figure:
//
//   counting rule                                  at 86cfc82 (Qlty 57)   at 50a211e (Qlty 59)
//   if/loops/case/catch/?: plus && || ??                 71                     73
//   if/loops/case/catch/?: only (this file's rule)       56                     56
//   without ?: as well                                   50                     50
//
// The remaining gap is 1 to 3 points, which is within the "a few points" this advice needs; it
// can't tell "Qlty counts only some operators" from "only inside conditions" (it saw +2 between the
// two commits where the file gained one `&&` and one `||`). Recalibrate here when a new Qlty row
// disagrees with this report; the owner reads Qlty's page for any one file's exact figure.

import { createRequire } from 'node:module';

/**
 * Total complexity above which a file is listed. This is Qlty's default threshold for a file's
 * summed function complexity; `.qlty/qlty.toml` doesn't override it. Change it here if that does.
 */
export const FILE_COMPLEXITY_THRESHOLD = 55;

/**
 * Return statements per function above which a function is listed. Qlty only flags a function with
 * 6 or more returns, so a function with 5 is not listed.
 */
export const RETURNS_THRESHOLD = 5;

/**
 * Says whether Qlty analyses a changed file, so the report should measure it: source under `src/`
 * (not tests or test helpers), the browser scripts in `public/`, `scripts/`, and the `.claude/`
 * hook and skill scripts (Qlty flagged `public/shared-overlay-sync.js` on #1412 and
 * `.claude/hooks/agent-guard.mjs` on #1433, each after the push). Tests are excluded by Qlty's own
 * `test_patterns`, and minified or vendored files by its `exclude_patterns`.
 * @param file repository-relative path with forward slashes
 * @returns true when the file's complexity should be reported
 */
export function isComplexityTarget(file) {
  if (/\.test\.[cm]?[jt]s$|\/(__tests__|test-utils|vendor)\/|\.min\./.test(file)) return false;
  return /^src\/.*\.m?ts$/.test(file) || /^(?:public|scripts|\.claude)\/.*\.m?js$/.test(file);
}

/** TypeScript's compiler API, loaded on first use so a missing install only affects this advice. */
let tsApi;

/**
 * Loads the project's `typescript` package (the 6.x one that keeps its JS API).
 * @returns the compiler API module
 */
function getTs() {
  tsApi ??= createRequire(import.meta.url)('typescript');
  return tsApi;
}

/**
 * Says whether a node is a function-like declaration or expression.
 * @param node the syntax node
 * @returns true for functions, methods, accessors, constructors and arrows
 */
function isFunctionLike(node) {
  return getTs().isFunctionLike(node) && node.body !== undefined;
}

/**
 * Counts the decision points a single node adds to its function's cyclomatic complexity.
 * @param node the syntax node
 * @returns 1 for a branch, loop, case, catch or conditional expression, else 0; `&&`, `||` and `??` add 0 (see the calibration above)
 */
function branchWeight(node) {
  const k = getTs().SyntaxKind;
  switch (node.kind) {
    case k.IfStatement: case k.ForStatement: case k.ForInStatement: case k.ForOfStatement:
    case k.WhileStatement: case k.DoStatement: case k.CaseClause: case k.CatchClause: case k.ConditionalExpression:
      return 1;
    default:
      return 0;
  }
}

/**
 * Measures one function: its cyclomatic complexity and return count, not counting nested functions.
 * @param fn the function-like node
 * @param sf the source file it belongs to, for names and line numbers
 * @returns the function's name, line, complexity and number of return statements
 */
function measure(fn, sf) {
  let complexity = 1;
  let returns = 0;
  const visit = (node) => {
    if (node !== fn && isFunctionLike(node)) return;
    complexity += branchWeight(node);
    if (getTs().isReturnStatement(node)) returns += 1;
    getTs().forEachChild(node, visit);
  };
  getTs().forEachChild(fn.body, visit);
  const name = fn.name?.getText(sf) ?? (getTs().isVariableDeclaration(fn.parent) ? fn.parent.name.getText(sf) : '(anonymous)');
  const line = sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1;
  return { name, line, complexity, returns };
}

/**
 * Computes a source file's complexity figures.
 * @param fileName the file name, which picks the TypeScript or JavaScript parser
 * @param source the file's text
 * @returns the summed complexity of its functions and each function's own figures
 */
export function analyzeComplexity(fileName, source) {
  const sf = getTs().createSourceFile(fileName, source, getTs().ScriptTarget.Latest, true);
  const functions = [];
  const visit = (node) => {
    if (isFunctionLike(node)) functions.push(measure(node, sf));
    getTs().forEachChild(node, visit);
  };
  visit(sf);
  return { total: functions.reduce((sum, f) => sum + f.complexity, 0), functions };
}

/**
 * Builds the advice lines for the files whose totals or functions pass Qlty's thresholds.
 * @param files file name and source text of each added or changed source file
 * @returns lines to print; empty when nothing is over a threshold
 */
export function complexityReport(files) {
  const out = [];
  for (const { name, source } of files) {
    const { total, functions } = analyzeComplexity(name, source);
    if (total > FILE_COMPLEXITY_THRESHOLD) out.push(`  ${name}: total complexity ${total} (threshold ${FILE_COMPLEXITY_THRESHOLD})`);
    for (const f of functions.filter((fn) => fn.returns > RETURNS_THRESHOLD)) {
      out.push(`  ${name}:${f.line} ${f.name}: ${f.returns} returns (threshold ${RETURNS_THRESHOLD})`);
    }
  }
  return out;
}
