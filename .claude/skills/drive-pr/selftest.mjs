// Tests for status.mjs on recorded fixtures (no network). precommit.mjs runs them when this folder
// changes, or run them directly:
//
//   node --test .claude/skills/drive-pr/selftest.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseMergeRisk, parseQltyCommit, parseReviewFindings, render, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = 'c8356aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const risk = (sha) => `<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Low</strong> · up to <code>${sha}</code></summary>\n\n**Merge Risk:** **🔵 Low** · up to \`${sha}\`\n`;
const cr = (body) => ({ user: { login: 'coderabbitai[bot]' }, body });
const qlty = (sha) => ({ user: { login: 'qltysh[bot]' }, body: `<p>Coverage</p>\nCommit ${sha} · <a href="x">report</a>` });
// Trimmed from real CodeRabbit review bodies: an Outside diff finding (no inline thread) and an inline Minor one.
const badge = (label, n) => `<details>\n<summary><sub><picture><source media="(prefers-color-scheme: dark)" srcset="d.svg" /><img width="72" height="16" alt="${label}" src="l.svg" /></picture></sub> ${n}</summary>\n<br>\n\n<dl><dd>\n<ol>\n`;
const OUTSIDE = `${badge('Outside diff', 1)}<li><div><strong>Keep hidden-row danger buttons fully opaque.</strong></div>\n<div><code>public/style.css</code>, lines <code>484</code></div>\n<details><summary>Prompt to fix issue</summary></details>\n</li>\n</ol>\n</dd></dl>\n</details>\n\n---\n<details><summary>Review info</summary></details>`;
const INLINE = `${badge('Minor', 1)}<li><!-- actionable-inline:abc --><a href="https://github.com/o/r/pull/1#discussion_r123">Keep inline links distinguishable.</a> (<a href="x"><code>public/style.css:47</code></a>)</li>\n</ol>\n</dd></dl>\n</details>\n\n---\n`;
const review = (body, sha) => ({ user: { login: 'coderabbitai[bot]' }, commit_id: sha, body });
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

describe('CodeRabbit review-body findings', () => {
  it('reads an Outside diff finding as body-only and an inline one as having a thread', () => {
    assert.deepEqual(parseReviewFindings(OUTSIDE), [{ label: 'Outside diff', count: 1, titles: ['Keep hidden-row danger buttons fully opaque.'], inThread: false }]);
    assert.deepEqual(parseReviewFindings(INLINE), [{ label: 'Minor', count: 1, titles: ['Keep inline links distinguishable.'], inThread: true }]);
    assert.deepEqual(parseReviewFindings('No actionable comments were generated in the recent review.'), []);
  });

  it('keeps several groups apart and counts their findings', () => {
    const groups = parseReviewFindings(`${OUTSIDE}\n${INLINE}`);
    assert.deepEqual(groups.map((g) => [g.label, g.count, g.inThread]), [['Outside diff', 1, false], ['Minor', 1, true]]);
  });

  it('prints body-only findings in the report, with no thread to find them by', () => {
    const text = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [], reviews: [review(OUTSIDE, HEAD)] }));
    assert.match(text, /CodeRabbit review body \(a1b2c3d\): Outside diff 1/);
    assert.match(text, /Outside diff \(BODY ONLY: no thread, read the review body\): Keep hidden-row danger buttons fully opaque\./);
  });

  it('uses the latest CodeRabbit review, marks one for an older commit STALE, and says when there is none', () => {
    const text = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [], reviews: [review(OUTSIDE, HEAD), review(INLINE, OLD)] }));
    assert.match(text, /\(c8356aa STALE \(covers an older commit\)\): Minor 1/);
    assert.match(text, /Minor \(inline thread\): Keep inline links distinguishable\./);
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [] })), /CodeRabbit review body: none yet/);
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [], reviews: [review('No actionable comments.', HEAD)] })), /: no findings/);
  });

  it('reads a Nitpick group whose items have no bold title or link as untitled and body-only', () => {
    const nit = `${badge('Nitpick', 2)}<li>plain text item</li>\n<li><code>a.ts</code>: another</li>\n</ol>\n</dd></dl>\n</details>\n`;
    assert.deepEqual(parseReviewFindings(nit), [{ label: 'Nitpick', count: 2, titles: ['(untitled)', '(untitled)'], inThread: false }]);
  });

  it('judges the latest review alone: a later clean review replaces an earlier one\'s findings', () => {
    const text = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [], reviews: [review(OUTSIDE, OLD), review('No actionable comments.', HEAD)] }));
    assert.match(text, /: no findings/);
    assert.doesNotMatch(text, /BODY ONLY: no thread/);
  });
});
