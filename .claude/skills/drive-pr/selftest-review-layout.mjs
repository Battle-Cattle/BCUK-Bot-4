// Tests for CodeRabbit's `actionable-findings-layout:v1` review body (#1490), its Security architecture
// risk (#1494) and the loud failure for a layout the parser doesn't know. Imported by selftest.mjs.
// The review body is the real one CodeRabbit left on #1487 (review 6367208720), cut before its
// "Prompt to fix all issues" block.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { mergeVerdict, nextCodeRabbitRequest } from './mergeable.mjs';
import { parseArchitectureRisk, parseReviewFindings, render, reviewBodyUnreadable, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const V1 = readFileSync(new URL('./fixtures/review-v1-1487.md', import.meta.url), 'utf8');
const cr = (body) => ({ user: { login: 'coderabbitai[bot]' }, body });
const review = (body) => ({ user: { login: 'coderabbitai[bot]' }, commit_id: HEAD, body });
// A walkthrough for a clean re-review at the head: no actionable comments, a Low Merge Risk and the coverage marker.
const merge = `No actionable comments were generated in the recent review.\n**Merge Risk:** **🔵 Low** · up to \`${HEAD.slice(0, 7)}\`\n<!-- final_review_risk_coverage:{"sourceCommitId":"${HEAD}","coveredCommitId":"${HEAD}","kind":"reviewed"} -->\n`;
const arch = (level, sha = HEAD.slice(0, 7)) => `<!-- architecture_review_partial_coverage -->\n**Security architecture risk:** **🟡 ${level}** · up to \`${sha}\`\n`;
const base = { head: HEAD, checkRuns: [{ name: 'Build', status: 'completed', conclusion: 'success' }], threads: [] };
const qlty = { user: { login: 'qltysh[bot]' }, body: `Commit ${HEAD}` };
const summary = (comments, reviews = []) => summarize({ ...base, comments: [...comments, qlty], reviews });
const verdict = (comments, reviews, options) => mergeVerdict(summary(comments, reviews), options);

describe('the v1 review body layout (#1490)', () => {
  it('reads the four groups of the real #1487 review: Architecture Minor 2, Major, Minor and Outside diff', () => {
    const groups = parseReviewFindings(V1);
    assert.deepEqual(groups.map((g) => [g.section ?? '', g.label, g.count, g.titles.length, g.inThread]), [
      ['Architecture', 'Minor', 2, 2, false],
      ['', 'Major', 1, 1, true],
      ['', 'Minor', 1, 1, true],
      ['', 'Outside diff', 1, 1, false],
    ]);
    assert.equal(groups[3].titles[0], 'Allow reward_not_found through the GET error filter.');
  });

  it('lists the six findings in the report and says which have no thread', () => {
    const text = render(summary([cr(merge)], [review(V1)]));
    assert.match(text, /\(a1b2c3d\): Architecture Minor 2, Major 1, Minor 1, Outside diff 1/);
    assert.match(text, /Architecture Minor \(BODY ONLY: no thread, read the review body\): The pricing endpoint now owns/);
    assert.match(text, /Major \(inline thread\): Changed limit numbers can turn off their limit\./);
    assert.match(text, /Outside diff \(BODY ONLY: no thread, read the review body\): Allow reward_not_found/);
  });

  it('says no for the body-only Architecture and Outside diff findings even when Merge Risk is Low', () => {
    assert.match(verdict([cr(merge)], [review(V1)]), /3 CodeRabbit review-body findings with no thread/);
  });
});

describe('a finding in a block of its own (#1546)', () => {
  const badge = (label) => `<sub><picture><source media="(prefers-color-scheme: dark)" srcset="x.svg" /><img width="36" height="16" alt="${label}" src="y.svg" /></picture></sub>`;
  const body = [
    '<!-- actionable-findings-layout:v1 -->',
    '## Review comments',
    '#### Architecture Findings',
    `<details>\n<summary>&nbsp;&nbsp;${badge('Major')} · Self-revoke now shares a failure boundary.</summary>\n<div>detail</div>\n</details>`,
    `<details>\n<summary>&nbsp;&nbsp;${badge('Major')} · A queued request can use an old role.</summary>\n<div>detail</div>\n</details>`,
    `<details>\n<summary>&nbsp;&nbsp;${badge('Minor')} · 2</summary>\n${badge('Minor')} · First minor.\n${badge('Minor')} · Second minor.\n</details>`,
  ].join('\n\n');

  it('keeps a lone title that carries markup, and reads one outside the Architecture section', () => {
    const lone = `<!-- actionable-findings-layout:v1 -->\n#### Inline Comments\n<summary>${badge('Major')} · Guard <code>retry()</code> first.</summary>`;
    assert.deepEqual(parseReviewFindings(lone), [{ label: 'Major', count: 1, titles: ['Guard retry() first.'], inThread: false }]);
  });

  it('lists each Major finding and still reads the grouped Minor ones', () => {
    const groups = parseReviewFindings(body);
    assert.deepEqual(groups.map((g) => [g.section, g.label, g.count, g.titles]), [
      ['Architecture', 'Major', 1, ['Self-revoke now shares a failure boundary.']],
      ['Architecture', 'Major', 1, ['A queued request can use an old role.']],
      ['Architecture', 'Minor', 2, ['First minor.', 'Second minor.']],
    ]);
  });
});

describe('a review body in a layout the parser does not know', () => {
  const unknown = V1.replace('actionable-findings-layout:v1', 'actionable-findings-layout:v2');
  const headerless = V1.replaceAll('<summary>', '<x>');

  it('is unreadable for a new layout version, or for findings markup with no recognised group', () => {
    assert.equal(reviewBodyUnreadable(V1), false);
    assert.equal(reviewBodyUnreadable(unknown), true);
    assert.equal(reviewBodyUnreadable(headerless), true);
    assert.equal(reviewBodyUnreadable('No actionable comments were generated in the recent review.'), false);
    assert.equal(reviewBodyUnreadable('Looks good.'), false);
  });

  it('prints "could not read the review body" and an issue prompt instead of "no findings"', () => {
    const text = render(summary([cr(merge)], [review(headerless)]));
    assert.match(text, /findings: could not read the review body, read it by hand\. CodeRabbit's layout has probably changed: raise an issue/);
    assert.doesNotMatch(text, /no findings/);
  });

  it('says no, naming the layout change, until the owner accepts', () => {
    assert.match(verdict([cr(merge)], [review(unknown)]), /Mergeable: no — .*review body could not be read \(its layout has probably changed; raise an issue/);
    assert.equal(verdict([cr(merge)], [review(unknown)], { acceptedRisk: true }), 'Mergeable: yes');
  });
});

describe('the Security architecture risk (#1494)', () => {
  it('reads the level, commit and partial coverage from the walkthrough', () => {
    assert.deepEqual(parseArchitectureRisk(arch('Moderate', 'ae6e3')), { level: 'Moderate', sha: 'ae6e3', partial: true });
    assert.equal(parseArchitectureRisk(merge), null);
  });

  it('prints it after the Merge Risk line', () => {
    assert.match(render(summary([cr(`${merge}${arch('Moderate')}`)])), /Merge Risk: Low up to a1b2c3d\nCodeRabbit Security architecture risk: Moderate up to a1b2c3d \(partial coverage\)\nNext/);
  });

  it('says no for Moderate or higher until the owner accepts it, however low the Merge Risk reads', () => {
    const comments = [cr(`${merge}${arch('Moderate')}`)];
    assert.match(verdict(comments), /Security architecture risk is Moderate: resolve it or get the owner's explicit acceptance/);
    assert.equal(verdict(comments, [], { acceptedRisk: true }), 'Mergeable: yes');
  });

  it('does not block a Low rating or a walkthrough with none, and blocks a Moderate one that covers an older commit', () => {
    assert.equal(verdict([cr(`${merge}${arch('Low')}`)]), 'Mergeable: yes');
    assert.equal(verdict([cr(merge)]), 'Mergeable: yes');
    assert.match(verdict([cr(`${merge}${arch('Moderate', 'c8356')}`)], [], { acceptedRisk: true }), /Security architecture risk is Moderate for c8356, not the head a1b2c3d/);
  });

  it('asks for a full review after a Moderate or higher rating from either risk', () => {
    assert.equal(nextCodeRabbitRequest({ level: 'Low' }, { level: 'Moderate' }), '@coderabbitai full review');
    assert.equal(nextCodeRabbitRequest({ level: 'Low' }, { level: 'Low' }), '@coderabbitai review');
    assert.match(render(summary([cr(`${merge}${arch('High')}`)])), /Next CodeRabbit request: @coderabbitai full review/);
  });
});
