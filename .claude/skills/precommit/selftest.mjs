// Tests for diffCoverage.mjs, qlty.mjs and precommit.mjs's path rules. Not part of `npm test`; precommit.mjs runs them when this folder
// changes, or run them directly:
//
//   node --test .claude/skills/precommit/selftest.mjs

import { CSS_LINT_PATHS } from './precommit.mjs';
import { reportQltySmells } from './reports.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { addedLines, formatRanges, formatReport, isCoverable, mergeCoverage, parseLcov, uncoveredAdded } from './diffCoverage.mjs';
import { BUILDS, findSmells, formatSmells, parseSarif, qltyPath, verifyChecksum } from './qlty.mjs';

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

/**
 * Makes a repository with one clean file, one too complex and one with a function with many returns.
 * @returns the folder, for the caller to remove
 */
function smellyRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'precommit-selftest-'));
  const returns = Array.from({ length: 5 }, (_, i) => `if (x > ${i}) return ${i};`).join(' ');
  const branches = Array.from({ length: 30 }, (_, i) => `if (x > ${i}) { if (x) { x += 1; } }`).join('\n');
  mkdirSync(path.join(dir, '.qlty'));
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, '.qlty', 'qlty.toml'), 'config_version = "0"\n[smells]\nmode = "comment"\n');
  writeFileSync(path.join(dir, 'src', 'clean.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(dir, 'src', 'big.ts'), `export function big(x: number) {\n${branches}\nreturn x; }\n`);
  writeFileSync(path.join(dir, 'src', 'returns.ts'), `export function many(x: number) { ${returns} return -1; }\n`);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

describe('qlty smells (#1488)', () => {
  const sarif = JSON.stringify({ runs: [{ results: [
    { ruleId: 'qlty:return-statements', message: { text: 'Function with many returns (count = 6): g' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: 7 } } }] },
    { ruleId: 'qlty:file-complexity', message: { text: 'High total complexity (count = 54)' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }] },
  ] }] });

  it('names the file of each finding, with a line for the ones inside it', () => {
    assert.deepEqual(formatSmells(parseSarif(sarif)), [
      '  src/a.ts: High total complexity (count = 54)',
      '  src/b.ts:7: Function with many returns (count = 6): g',
    ]);
  });

  it('rejects a download whose checksum differs from the pinned one', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'precommit-selftest-')), 'archive');
    writeFileSync(file, 'abc');
    try {
      verifyChecksum(file, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
      assert.throws(() => verifyChecksum(file, '0'.repeat(64)), /expected 0{64}/);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('pins a full SHA-256 for every build', () => {
    for (const build of Object.values(BUILDS)) assert.match(build.sha256, /^[0-9a-f]{64}$/);
  });

  // Needs the CLI already downloaded, so that the self-test never reaches the network.
  it('flags a complex file and a function with many returns, and no clean file', { skip: !existsSync(qltyPath()) && 'Qlty CLI not downloaded yet' }, () => {
    const dir = smellyRepo();
    try {
      const smells = findSmells(dir, qltyPath());
      assert.deepEqual([...new Set(smells.map((s) => s.file))].sort(), ['src/big.ts', 'src/returns.ts']);
      assert.equal(existsSync(path.join(dir, '.qlty', 'logs')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reportQltySmells (#1488)', () => {
  /**
   * Runs the report on a folder with a Qlty config, capturing what it prints.
   * @param t the test context, which restores stdout and removes the folder
   * @param paths the changed paths
   * @param find the stand-in for the smell checks
   * @returns the printed text
   */
  function report(t, paths, find) {
    const dir = mkdtempSync(path.join(tmpdir(), 'precommit-selftest-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, '.qlty'));
    writeFileSync(path.join(dir, '.qlty', 'qlty.toml'), '');
    const write = t.mock.method(process.stdout, 'write', () => true);
    reportQltySmells(dir, paths, find);
    const printed = write.mock.calls.map((call) => call.arguments[0]).join('');
    write.mock.restore();
    return printed;
  }
  const smells = () => ['src/a.ts', 'src/b.ts'].map((file) => ({ file, line: 1, message: 'High total complexity (count = 54)', wholeFile: true }));

  it('lists only the smells in changed files', (t) => {
    const printed = report(t, ['src/a.ts'], smells);
    assert.match(printed, /src\/a\.ts: High total complexity/);
    assert.doesNotMatch(printed, /src\/b\.ts/);
  });

  it('says so when the changed files have none', (t) => {
    assert.match(report(t, ['src/c.ts'], smells), /Qlty smells: none/);
  });

  it('reports a CLI that fails, without throwing', (t) => {
    assert.match(report(t, ['src/a.ts'], () => { throw new Error('no download'); }), /Couldn't run the Qlty smell check.*no download/);
  });
});

describe('CSS lint paths (#1357)', () => {
  it('matches the public stylesheets and the Stylelint config, and nothing else', () => {
    for (const file of ['public/style.css', 'public/nested/a.css', 'stylelint.config.mjs']) assert.equal(CSS_LINT_PATHS.test(file), true, file);
    for (const file of ['public/app.js', 'views/a.ejs', 'src/a.ts', 'docs/a.css']) assert.equal(CSS_LINT_PATHS.test(file), false, file);
  });
});
