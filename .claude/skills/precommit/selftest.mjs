// Tests for diffCoverage.mjs. Not part of `npm test`; precommit.mjs runs them when this folder
// changes, or run them directly:
//
//   node --test .claude/skills/precommit/selftest.mjs

import { CSS_LINT_PATHS } from './precommit.mjs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeComplexity, complexityReport, FILE_COMPLEXITY_THRESHOLD, isComplexityTarget } from './complexity.mjs';
import { addedLines, formatRanges, formatReport, isCoverable, mergeCoverage, parseLcov, uncoveredAdded } from './diffCoverage.mjs';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -3,0 +4,2 @@ context',
  '+x',
  '+y',
  '@@ -10 +12 @@',
  '-old',
  '+new',
  '@@ -20,2 +21,0 @@',
  'diff --git a/src/a.test.ts b/src/a.test.ts',
  '--- a/src/a.test.ts',
  '+++ b/src/a.test.ts',
  '@@ -0,0 +1 @@',
  '+t',
  'diff --git a/src/gone.ts b/src/gone.ts',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1,3 +0,0 @@',
].join('\n');

describe('isCoverable', () => {
  it('counts source files and skips tests, helpers and declarations', () => {
    assert.equal(isCoverable('src/a.ts'), true);
    assert.equal(isCoverable('src/a.test.ts'), false);
    assert.equal(isCoverable('src/__tests__/a.ts'), false);
    assert.equal(isCoverable('src/test-utils/a.ts'), false);
    assert.equal(isCoverable('src/types.d.ts'), false);
    assert.equal(isCoverable('views/a.ts'), false);
  });
});

describe('addedLines', () => {
  it('collects added line numbers per source file, ignoring removals, tests and deleted files', () => {
    const added = addedLines(DIFF);
    assert.deepEqual([...added.keys()], ['src/a.ts']);
    assert.deepEqual([...(added.get('src/a.ts') ?? [])], [4, 5, 12]);
  });
});

describe('parseLcov', () => {
  it('maps lines to hits and strips the repository root', () => {
    const files = parseLcov('SF:/repo/src/a.ts\nDA:4,0\nDA:5,3\nend_of_record\n', '/repo');
    assert.deepEqual([...(files.get('src/a.ts') ?? [])], [[4, 0], [5, 3]]);
  });
});

describe('uncoveredAdded', () => {
  const added = new Map([['src/a.ts', new Set([4, 5, 6, 12])], ['src/b.ts', new Set([1])], ['src/c.ts', new Set([1])]]);
  const covered = parseLcov('SF:/r/src/a.ts\nDA:4,0\nDA:5,2\nDA:12,0\nend_of_record\nSF:/r/src/c.ts\nDA:1,1\nend_of_record\n', '/r');

  it('reports only tracked lines with no hits, and files no test loaded', () => {
    const result = uncoveredAdded(added, covered);
    assert.deepEqual(result.get('src/a.ts'), [4, 12]); // 6 isn't executable, 5 is covered
    assert.equal(result.get('src/b.ts'), null);
    assert.equal(result.has('src/c.ts'), false);
  });

  it('formats ranges and the report', () => {
    assert.equal(formatRanges([1, 2, 3, 7, 9, 10]), '1-3, 7, 9-10');
    assert.deepEqual(formatReport(uncoveredAdded(added, covered)), ['  src/a.ts: 4, 12', '  src/b.ts: no test loads this file']);
  });
});

describe('mergeCoverage', () => {
  const main = parseLcov('SF:/r/src/a.ts\nDA:4,0\nDA:5,2\nend_of_record\n', '/r');
  const scripts = parseLcov('SF:/r/src/a.ts\nDA:4,3\nend_of_record\nSF:/r/src/b.ts\nDA:1,0\nend_of_record\n', '/r');

  it('sums the hits of a line the reports share, keeps lines and files only one tracks', () => {
    const merged = mergeCoverage(main, scripts);
    assert.deepEqual([...(merged.get('src/a.ts') ?? [])], [[4, 3], [5, 2]]);
    assert.deepEqual([...(merged.get('src/b.ts') ?? [])], [[1, 0]]);
  });

  it('counts a line as run when only the other report ran it', () => {
    const added = new Map([['src/a.ts', new Set([4, 5])], ['src/b.ts', new Set([1])]]);
    assert.deepEqual([...uncoveredAdded(added, main)], [['src/a.ts', [4]], ['src/b.ts', null]]);
    assert.deepEqual([...uncoveredAdded(added, mergeCoverage(main, scripts))], [['src/b.ts', [1]]]);
  });

  it('merges nothing into an empty map, and leaves its inputs alone', () => {
    assert.equal(mergeCoverage().size, 0);
    mergeCoverage(main, scripts);
    assert.deepEqual([...(main.get('src/a.ts') ?? [])], [[4, 0], [5, 2]]);
  });
});

describe('complexity targets (#1418)', () => {
  it('covers the source, browser scripts, scripts and .claude scripts Qlty analyses', () => {
    for (const file of ['src/db.ts', 'src/a/b.mts', 'public/shared-overlay-sync.js', 'public/chunkedUpload.js', 'scripts/checkCircularDeps.js', '.claude/hooks/agent-guard.mjs', '.claude/skills/drive-pr/status.mjs']) {
      assert.equal(isComplexityTarget(file), true, file);
    }
  });

  it('skips tests, test helpers, minified and vendored files, styles and everything else', () => {
    for (const file of ['src/a.test.ts', 'src/__tests__/a.ts', 'src/test-utils/x.ts', 'public/a.test.js', 'public/vendor/lib.js', 'public/x.min.js', 'public/style.css', 'views/a.ejs', 'eslint.config.js', 'src/types.d.ts.map']) {
      assert.equal(isComplexityTarget(file), false, file);
    }
  });

  it('reports a public browser script over the threshold, with the same figures as for src', () => {
    const big = `function f(x) { ${'if (x) { x += 1; }\n'.repeat(FILE_COMPLEXITY_THRESHOLD)} }`;
    assert.deepEqual(complexityReport([{ name: 'public/big.js', source: big }]), [`  public/big.js: total complexity ${FILE_COMPLEXITY_THRESHOLD + 1} (threshold ${FILE_COMPLEXITY_THRESHOLD})`]);
    const sixReturns = 'function planSync(x) { if (x) return 1; if (x > 1) return 2; if (x > 2) return 3; if (x > 3) return 4; if (x > 4) return 5; return 6; }';
    assert.match(complexityReport([{ name: 'public/shared-overlay-sync.js', source: sixReturns }])[0] ?? '', /public\/shared-overlay-sync\.js:1 planSync: 6 returns/);
  });
});

describe('complexity', () => {
  const small = 'function a(x: number) { if (x > 1 && x < 5) { return 1; } return x ? 2 : 3; }\nconst b = () => { for (const i of []) { void i; } };\n';

  it('sums cyclomatic complexity per function and counts returns', () => {
    const { total, functions } = analyzeComplexity('a.ts', small);
    assert.deepEqual(functions.map((f) => [f.name, f.complexity, f.returns]), [['a', 3, 2], ['b', 2, 0]]);
    assert.equal(total, 5);
  });

  it('does not count && || ?? as branches (#1437: Qlty reads about a quarter lower with them uncounted)', () => {
    const { total } = analyzeComplexity('a.ts', 'function f(a, b) { return (a && b) || (a ?? b) || (b && a); }');
    assert.equal(total, 1);
  });

  it('lands within a few points of Qlty on a file shaped like agent-guard.mjs (Qlty 57 and 59)', () => {
    // 55 branches plus the file's operator mix (8 &&, 4 ||, 13 ??): 56 here against Qlty's 57.
    const branches = 'if (x) { x += 1; }\n'.repeat(55);
    const operators = `const o = ${Array(8).fill('x && y').join(' || ')} ${Array(13).fill('|| (x ?? y)').join(' ')} || x || x || x || x;`;
    const { total } = analyzeComplexity('hook.mjs', `function g(x, y) { ${branches} ${operators} }`);
    assert.equal(total, 56);
    assert.ok(Math.abs(total - 57) <= 3 && Math.abs(total - 59) <= 3);
  });

  it('does not charge a nested function to its parent', () => {
    const { functions } = analyzeComplexity('a.ts', 'function outer() { return () => { if (1) return 1; return 2; }; }');
    assert.deepEqual(functions.map((f) => [f.name, f.complexity]), [['outer', 1], ['(anonymous)', 2]]);
  });

  it('lists a file over the threshold and a function with many returns, and nothing otherwise', () => {
    assert.deepEqual(complexityReport([{ name: 'src/a.ts', source: small }]), []);
    const big = `function f(x: number) { ${'if (x) { x += 1; }\n'.repeat(FILE_COMPLEXITY_THRESHOLD)} }`;
    assert.deepEqual(complexityReport([{ name: 'src/big.ts', source: big }]), [`  src/big.ts: total complexity ${FILE_COMPLEXITY_THRESHOLD + 1} (threshold ${FILE_COMPLEXITY_THRESHOLD})`]);
    const fiveReturns = 'function g(x: number) { if (x) return 1; if (x > 1) return 2; if (x > 2) return 3; if (x > 3) return 4; return 5; }';
    assert.deepEqual(complexityReport([{ name: 'src/r.ts', source: fiveReturns }]), []);
    const sixReturns = 'function g(x: number) { if (x) return 1; if (x > 1) return 2; if (x > 2) return 3; if (x > 3) return 4; if (x > 4) return 5; return 6; }';
    assert.match(complexityReport([{ name: 'src/r.ts', source: sixReturns }])[0] ?? '', /src\/r\.ts:1 g: 6 returns \(threshold 5\)/);
  });
});

describe('CSS lint paths (#1357)', () => {
  it('matches the public stylesheets and the Stylelint config, and nothing else', () => {
    for (const file of ['public/style.css', 'public/nested/a.css', 'stylelint.config.mjs']) assert.equal(CSS_LINT_PATHS.test(file), true, file);
    for (const file of ['public/app.js', 'views/a.ejs', 'src/a.ts', 'docs/a.css']) assert.equal(CSS_LINT_PATHS.test(file), false, file);
  });
});
