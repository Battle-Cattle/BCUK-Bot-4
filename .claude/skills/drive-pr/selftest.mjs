// Tests for status.mjs on recorded fixtures (no network). precommit.mjs runs them when this folder
// changes, or run them directly:
//
//   node --test .claude/skills/drive-pr/selftest.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseMergeRisk, parseQltyCommit, render, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = 'c8356aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const risk = (sha) => `<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Low</strong> · up to <code>${sha}</code></summary>\n\n**Merge Risk:** **🔵 Low** · up to \`${sha}\`\n`;
const cr = (body) => ({ user: { login: 'coderabbitai[bot]' }, body });
const qlty = (sha) => ({ user: { login: 'qltysh[bot]' }, body: `<p>Coverage</p>\nCommit ${sha} · <a href="x">report</a>` });
const runs = [
  { name: 'Build & Test', status: 'completed', conclusion: 'success' },
  { name: 'CodeRabbit', status: 'completed', conclusion: 'skipped' },
  { name: 'Database tests', status: 'completed', conclusion: 'failure' },
  { name: 'CodeQL', status: 'in_progress', conclusion: null },
];
const threads = [
  { resolved: true, outdated: false, path: 'src/a.ts', line: 3 },
  { resolved: false, outdated: true, path: 'src/b.ts', line: null },
  { resolved: false, outdated: false, path: 'src/c.ts', line: 40 },
];

describe('parsers', () => {
  it('reads the Merge Risk level and short sha', () => {
    assert.deepEqual(parseMergeRisk(risk('c8356')), { level: 'Low', sha: 'c8356' });
    assert.equal(parseMergeRisk('no risk here'), null);
  });
  it('reads the commit of a Qlty report', () => {
    assert.equal(parseQltyCommit(`Commit ${HEAD} · x`), HEAD);
    assert.equal(parseQltyCommit('nothing'), null);
  });
});

describe('summarize and render', () => {
  it('marks comments that cover an older commit as stale, and keeps only the latest of each', () => {
    const s = summarize({ head: HEAD, checkRuns: runs, threads, comments: [cr(risk('c8356')), qlty(OLD), qlty(HEAD), cr(risk('c8356'))] });
    assert.equal(s.coderabbit.risk.stale, true);
    assert.equal(s.qlty.stale, false);
    assert.deepEqual(s.threads, [{ path: 'src/b.ts', line: null, outdated: true }, { path: 'src/c.ts', line: 40, outdated: false }]);
  });

  it('prints one report with failing checks, threads and stale markers', () => {
    const text = render(summarize({ head: HEAD, checkRuns: runs, threads, comments: [cr(risk('c8356')), qlty(OLD), cr('Review limit reached')] }));
    assert.match(text, /^Head: a1b2c3d/);
    assert.match(text, /Database tests FAILURE; CodeQL IN_PROGRESS \(2 ok\)/);
    assert.match(text, /src\/b\.ts:\? \(outdated\)\n {2}src\/c\.ts:40/);
    assert.match(text, /Merge Risk: Low up to c8356 STALE.*review limit reached/);
    assert.match(text, /Qlty report: c8356aa STALE/);
  });

  it('is clean when everything covers the head and is green', () => {
    const text = render(summarize({ head: HEAD, checkRuns: [runs[0]], threads: [], comments: [cr(risk(HEAD.slice(0, 7))), qlty(HEAD)] }));
    assert.match(text, /Checks: all 1 green/);
    assert.doesNotMatch(text, /STALE/);
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [] })), /Merge Risk: none yet.*\nQlty report: none yet/s);
  });
});
