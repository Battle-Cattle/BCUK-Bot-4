// Tests for status.mjs on recorded fixtures (no network). precommit.mjs runs them when this folder
// changes, or run them directly:
//
//   node --test .claude/skills/drive-pr/selftest.mjs

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readPart } from './ghFetch.mjs';
import { mergeVerdict } from './mergeable.mjs';
import { parseMergeRisk, parseQltyCommit, parseReviewCoverage, parseReviewFindings, render, summarize } from './status.mjs';
// Tests for the other-open-PRs warning (#1442) live in their own file, so this one stays under Qlty's total-complexity limit.
import './selftest-other-prs.mjs';
// So are the tests for a spent rate-limit notice (#1463).
import './selftest-rate-limit.mjs';
// And those for CodeRabbit's v1 review layout, its Security architecture risk and unknown layouts (#1490, #1494).
import './selftest-review-layout.mjs';
// And those for which CodeRabbit request to post next (#1414).
import './selftest-next-request.mjs';
// And those for the findings on CodeRabbit's Change Stack page (#1713).
import './selftest-change-stack.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = 'c8356aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const risk = (sha) => `<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Low</strong> · up to <code>${sha}</code></summary>\n\n**Merge Risk:** **🔵 Low** · up to \`${sha}\`\n`;
const cr = (body, updated_at) => ({ user: { login: 'coderabbitai[bot]' }, body, updated_at });
const qlty = (sha) => ({ user: { login: 'qltysh[bot]' }, body: `<p>Coverage</p>\nCommit ${sha} · <a href="x">report</a>` });
// Trimmed from real CodeRabbit review bodies: an Outside diff finding (no inline thread) and an inline Minor one.
const badge = (label, n) => `<details>\n<summary><sub><picture><source media="(prefers-color-scheme: dark)" srcset="d.svg" /><img width="72" height="16" alt="${label}" src="l.svg" /></picture></sub> ${n}</summary>\n<br>\n\n<dl><dd>\n<ol>\n`;
const OUTSIDE = `${badge('Outside diff', 1)}<li><div><strong>Keep hidden-row danger buttons fully opaque.</strong></div>\n<div><code>public/style.css</code>, lines <code>484</code></div>\n<details><summary>Prompt to fix issue</summary></details>\n</li>\n</ol>\n</dd></dl>\n</details>\n\n---\n<details><summary>Review info</summary></details>`;
const INLINE = `${badge('Minor', 1)}<li><!-- actionable-inline:abc --><a href="https://github.com/o/r/pull/1#discussion_r123">Keep inline links distinguishable.</a> (<a href="x"><code>public/style.css:47</code></a>)</li>\n</ol>\n</dd></dl>\n</details>\n\n---\n`;
const review = (body, sha) => ({ user: { login: 'coderabbitai[bot]' }, commit_id: sha, body });
// Trimmed from the real walkthrough CodeRabbit left on a clean re-review (no review object is posted for one).
const WALKTHROUGH = `<!-- recent_review_status_start -->\n\nNo actionable comments were generated in the recent review.\n\n<!-- recent_review_status_end -->\n<details>\n<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Minimal</strong> · up to <code>a1b2c</code></summary>\n\n<!-- final_review_risk_label\n**Merge Risk:** **⚪ Minimal** · up to \`a1b2c\`\n-->\n<!-- final_review_risk_coverage:{"sourceCommitId":"${HEAD}","coveredCommitId":"${HEAD}","kind":"reviewed"} -->\n`;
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
    const text = render(summarize({ head: HEAD, checkRuns: runs, threads, comments: [cr(risk('c8356')), qlty(OLD), cr('Review limit reached', '2026-12-10T16:00:00Z')] }));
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

  it('reads Merge Risk Minimal and the covered commit from a walkthrough with the current markup', () => {
    assert.deepEqual(parseMergeRisk(WALKTHROUGH), { level: 'Minimal', sha: 'a1b2c' });
    assert.deepEqual(parseReviewCoverage(WALKTHROUGH), { sha: HEAD, clean: true });
    assert.equal(parseReviewCoverage('<!-- walkthrough -->'), null);
  });

  it('reports a clean re-review at the head instead of the older review body, and no limit once a review ran', () => {
    const limit = cr('Review limit reached, next review in 5 minutes', '2026-12-10T16:00:00Z');
    const old = { ...review(OUTSIDE, OLD), submitted_at: '2026-12-10T15:00:00Z' };
    const text = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [limit, cr(WALKTHROUGH, '2026-12-10T17:00:00Z')], reviews: [old] }));
    assert.match(text, /CodeRabbit review: clean at head/);
    assert.doesNotMatch(text, /BODY ONLY|review limit reached/);
    assert.match(text, /Merge Risk: Minimal up to a1b2c\n/);
  });

  it('reads a re-review made while automatic reviews are paused as clean at head', () => {
    // Trimmed from #1654: the paused banner, coverage moved to the head, and no "No actionable comments" line.
    const banner = '<!-- This is an auto-generated comment: review paused by coderabbit.ai -->\n> ## Reviews paused\n';
    const moved = WALKTHROUGH.replace('No actionable comments were generated in the recent review.', 'Architecture findings still apply to this revision.');
    assert.deepEqual(parseReviewCoverage(banner + moved), { sha: HEAD, clean: true, carried: true });
    const silent = WALKTHROUGH.replace('No actionable comments were generated in the recent review.', '');
    assert.deepEqual(parseReviewCoverage(silent), { sha: HEAD, clean: false });
    const text = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(banner + moved)], reviews: [review(OUTSIDE, OLD)] }));
    assert.match(text, /earlier Architecture findings still apply/);
    // A review with findings posts a review object for the head, which is what gets reported.
    const found = render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(banner + moved)], reviews: [review(OUTSIDE, HEAD)] }));
    assert.doesNotMatch(found, /clean at head|still apply \(read/);
  });

  it('reads a re-review that only carries Architecture findings forward as clean at head (#1658)', () => {
    // Trimmed from #1672: automatic reviews not paused, and no review object for the head.
    const carried = WALKTHROUGH.replace('No actionable comments were generated in the recent review.', 'Architecture findings still apply to this revision. See Security Architecture Review.');
    assert.deepEqual(parseReviewCoverage(carried), { sha: HEAD, clean: true, carried: true });
    const summary = summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(carried)], reviews: [review(OUTSIDE, OLD)] });
    assert.match(render(summary), /no new findings at head, but earlier Architecture findings still apply/);
    // Reviewed at head, but the findings it carries still need fixing or the owner's acceptance.
    assert.match(mergeVerdict(summary), /earlier Architecture findings still apply/);
    assert.doesNotMatch(mergeVerdict(summary), /CodeRabbit's review is/);
    // Accepting a Merge Risk doesn't accept the carried findings.
    assert.match(mergeVerdict(summary, { acceptedRisk: true }), /earlier Architecture findings still apply/);
    assert.doesNotMatch(mergeVerdict(summary, { acceptedCarried: true }), /Architecture findings/);
    // The sentence outside the review status block says nothing about this review.
    const quoted = `${WALKTHROUGH.replace('No actionable comments were generated in the recent review.', '')}\nArchitecture findings still apply to this revision.`;
    assert.deepEqual(parseReviewCoverage(quoted), { sha: HEAD, clean: false });
  });

  it('keeps reporting the limit until a review or a walkthrough for the head arrives, and survives a review with no commit', () => {
    const limit = cr('Review limit reached', '2026-12-10T16:00:00Z');
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [limit], reviews: [] })), /review limit reached/);
    const earlier = { ...review(INLINE, OLD), submitted_at: '2026-12-10T15:00:00Z' };
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [limit], reviews: [earlier] })), /review limit reached/);
    const later = { ...review(INLINE, OLD), submitted_at: '2026-12-10T17:00:00Z' };
    assert.doesNotMatch(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [limit], reviews: [later] })), /review limit reached/);
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [], reviews: [review(INLINE, undefined)] })), /unknown commit/);
  });
});

describe('a PR CodeRabbit skipped by path filters (#1395)', () => {
  const SKIP = `<!-- This is an auto-generated comment: skip review by coderabbit.ai -->\n> ## Review skipped\n> Review was skipped due to path filters\n> * \`CLAUDE.md\` is excluded by \`!CLAUDE.md\`\n> - **Commit**: [${HEAD.slice(0, 7)}](<https://example/c>)`;
  const DRAFT = '<!-- This is an auto-generated comment: skip review by coderabbit.ai -->\n> ## Draft PR not reviewed\n> Draft PRs are not automatically reviewed by default.';

  it('says skipped (path filters) for the review and the Merge Risk instead of none yet', () => {
    const text = render(summarize({ head: HEAD, checkRuns: [runs[0]], threads: [], comments: [cr(SKIP), qlty(HEAD)] }));
    assert.match(text, /CodeRabbit review body: skipped \(path filters\)\nCodeRabbit Merge Risk: skipped \(path filters\)/);
    assert.doesNotMatch(text, /none yet/);
  });

  it("doesn't call a draft's skip notice, or a real review, a path-filter skip", () => {
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(DRAFT)] })), /review body: none yet/);
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(SKIP), cr(risk('a1b2c'))] })), /Merge Risk: Low up to a1b2c/);
  });
});

describe('a part GitHub could not serve (#1401)', () => {
  const failure = (status) => Object.assign(new Error('gh failed'), { stderr: `gh: Service Unavailable (HTTP ${status})\n` });

  it('retries a 5xx and returns the data once it succeeds, waiting between attempts', () => {
    let calls = 0;
    const waits = [];
    const result = readPart(() => { calls += 1; if (calls < 3) throw failure(503); return ['ok']; }, (ms) => waits.push(ms));
    assert.deepEqual(result, { data: ['ok'] });
    assert.equal(calls, 3);
    assert.equal(waits.length, 2);
  });

  it('gives up after the last attempt and reports the status instead of throwing', () => {
    let calls = 0;
    assert.deepEqual(readPart(() => { calls += 1; throw failure(503); }, () => {}), { unavailable: 'HTTP 503' });
    assert.equal(calls, 3);
  });

  it("doesn't retry a 4xx, and rethrows a failure that isn't an HTTP answer", () => {
    let calls = 0;
    assert.deepEqual(readPart(() => { calls += 1; throw failure(404); }, () => {}), { unavailable: 'HTTP 404' });
    assert.equal(calls, 1);
    assert.throws(() => readPart(() => { throw new Error('spawn gh ENOENT'); }, () => {}), /ENOENT/);
  });

  it('prints the parts that loaded and marks the others unavailable, with a "no" verdict', () => {
    const s = summarize({ head: HEAD, checkRuns: [runs[0]], unavailable: { threads: 'HTTP 503', comments: 'HTTP 503' } });
    const text = render(s);
    assert.match(text, /Checks: all 1 green/);
    assert.match(text, /Unresolved threads: unavailable \(HTTP 503\)/);
    assert.match(text, /CodeRabbit review and Merge Risk: unavailable \(comments: HTTP 503\)/);
    assert.match(text, /Qlty report: unavailable \(HTTP 503\)/);
    assert.match(mergeVerdict(s), /^Mergeable: no — threads unavailable \(HTTP 503\); comments unavailable \(HTTP 503\)/);
  });
});

describe('the Mergeable verdict (#1410)', () => {
  const green = [runs[0]];
  const base = { head: HEAD, checkRuns: green, threads: [], comments: [cr(risk('a1b2c')), qlty(HEAD)], reviews: [review('No actionable comments.', HEAD)] };
  const verdict = (over = {}, options) => mergeVerdict(summarize({ ...base, ...over }), options);

  it('says yes when everything is green, resolved and covers the head', () => {
    assert.equal(verdict(), 'Mergeable: yes');
    assert.equal(mergeVerdict(summarize({ ...base, comments: [cr(WALKTHROUGH), qlty(HEAD)], reviews: [] })), 'Mergeable: yes');
  });

  it('says yes for a PR CodeRabbit skipped by path filters', () => {
    const skip = `<!-- skip review by coderabbit.ai -->\nReview was skipped due to path filters\n- **Commit**: [${HEAD.slice(0, 7)}](<https://example/c>)`;
    assert.equal(verdict({ comments: [cr(skip), qlty(HEAD)], reviews: [] }), 'Mergeable: yes');
  });

  it('says no for a check that is failing or still running', () => {
    assert.match(verdict({ checkRuns: runs }), /^Mergeable: no — checks not green \(Database tests failure, CodeQL in_progress\)/);
  });

  it('says no for an unresolved review thread', () => {
    assert.match(verdict({ threads }), /Mergeable: no — 2 unresolved review threads/);
    assert.match(verdict({ threads: [threads[2]] }), /1 unresolved review thread$/);
  });

  it('says no when CodeRabbit has no review or Merge Risk, or only one for an older commit, and says when it is rate-limited', () => {
    assert.match(verdict({ comments: [qlty(HEAD)], reviews: [] }), /review is missing, not the head a1b2c3d; CodeRabbit's Merge Risk is missing/);
    const stale = verdict({ comments: [cr(risk('c8356')), qlty(HEAD), cr('Review limit reached', '2026-12-10T16:00:00Z')], reviews: [review('No actionable comments.', OLD)] });
    assert.match(stale, /review is for c8356aa, not the head a1b2c3d; CodeRabbit's Merge Risk covers c8356, not the head a1b2c3d \(CodeRabbit is rate-limited: schedule the send_later wake-up now\)$/);
  });

  it('says no for a Moderate or higher Merge Risk until the owner has accepted it', () => {
    const moderate = [cr(risk('a1b2c').replaceAll('Low', 'Moderate')), qlty(HEAD)];
    assert.match(verdict({ comments: moderate }), /Merge Risk is Moderate: resolve it or get the owner's explicit acceptance/);
    assert.equal(verdict({ comments: moderate }, { acceptedRisk: true }), 'Mergeable: yes');
  });

  it('says no when no check runs are reported, or no Qlty report exists yet', () => {
    assert.match(verdict({ checkRuns: [] }), /no check runs reported yet/);
    assert.match(verdict({ comments: [cr(risk('a1b2c'))] }), /no Qlty report yet/);
  });

  it('says no for review-body findings that have no thread, until the owner accepts them', () => {
    const outside = verdict({ reviews: [review(OUTSIDE, HEAD)] });
    assert.match(outside, /1 CodeRabbit review-body finding with no thread/);
    assert.equal(verdict({ reviews: [review(OUTSIDE, HEAD)] }, { acceptedRisk: true }), 'Mergeable: yes');
    assert.equal(verdict({ reviews: [review(INLINE, HEAD)] }), 'Mergeable: yes');
  });

  it('puts the rate-limit note on the review reason even when a Moderate risk follows it', () => {
    const moderate = risk('c8356').replaceAll('Low', 'Moderate');
    const text = verdict({ comments: [cr(moderate), qlty(HEAD), cr('Review limit reached', '2026-12-10T16:00:00Z')], reviews: [] });
    assert.match(text, /Merge Risk covers c8356, not the head a1b2c3d \(CodeRabbit is rate-limited: schedule the send_later wake-up now\)/);
    assert.doesNotMatch(text, /Moderate[^;]*rate-limited/);
  });

  it("doesn't take a path-filter skip of an older commit for a skip of the head", () => {
    const skip = (sha) => `<!-- skip review by coderabbit.ai -->\nReview was skipped due to path filters\n- **Commit**: [${sha}](<https://example/c>)`;
    assert.equal(verdict({ comments: [cr(skip(HEAD.slice(0, 7))), qlty(HEAD)], reviews: [] }), 'Mergeable: yes');
    assert.match(verdict({ comments: [cr(skip(OLD.slice(0, 7))), qlty(HEAD)], reviews: [] }), /^Mergeable: no — CodeRabbit's review is missing/);
    const noCommit = '<!-- skip review by coderabbit.ai -->\nReview was skipped due to path filters';
    assert.match(verdict({ comments: [cr(noCommit), qlty(HEAD)], reviews: [] }), /^Mergeable: no — CodeRabbit's review is missing/);
  });

  it('says no when the Qlty report is for an older commit', () => {
    assert.match(verdict({ comments: [cr(risk('a1b2c')), qlty(OLD)] }), /the Qlty report is for c8356aa, not the head/);
  });
});
