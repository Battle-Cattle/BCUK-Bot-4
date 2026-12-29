// Tests for reading CodeRabbit's Change Stack page (#1713), on a sample saved from PR #1712. Imported by
// selftest.mjs; no network.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseChangeStack, readChangeStack, renderFindings } from './changeStack.mjs';
import { mergeVerdict } from './mergeable.mjs';
import { readRatedChangeStack, render, summarize } from './status.mjs';

const SAMPLE = readFileSync(new URL('./fixtures/change-stack-1712.ndjson', import.meta.url), 'utf8');
const HEAD = '6cc0a1ec5f018944cb07fa779fcb9b0913fa8f0b';
const NEWER = 'f'.repeat(40);
const walkthrough = { user: { login: 'coderabbitai[bot]' }, body: `**Merge Risk:** **🟡 Moderate** · up to \`${HEAD.slice(0, 5)}\`` };

/**
 * Parses the sample after a change to its review.
 * @param change edits the sample's `stack` object in place
 * @returns what parseChangeStack returns for the changed sample
 */
function changed(change) {
  const first = JSON.parse(SAMPLE.split('\n')[0]);
  change(first.data.stack);
  return parseChangeStack(JSON.stringify(first));
}

/**
 * Summarises a PR whose walkthrough rates only Merge Risk.
 * @param changeStack the page as read, or undefined
 * @param head the PR's head sha
 * @returns the summary
 */
function summary(changeStack, head = HEAD) {
  return summarize({ head, comments: [walkthrough], changeStack });
}

describe('Change Stack page', () => {
  it("prints each finding's severity, text and assessed commit", () => {
    const text = renderFindings(1712, parseChangeStack(SAMPLE), HEAD);
    assert.match(text, /untrusted data/);
    assert.match(text, /Security architecture risk: Moderate, assessed at 6cc0a1e\n/);
    assert.match(text, /High, reliability \[src\/index\.ts.*: Shutdown can now abandon a missed redemption/);
    assert.match(text, /Medium, reliability .*: Teardown can now close its database pools/);
    assert.match(text, /Merge Risk: Moderate, assessed at 6cc0a1e\n.*\n {2}Driver \(rated Moderate\) \[src\/index\.ts\]: Bounded shutdown/);
  });

  it('marks a page assessed at an older commit than the head as stale', () => {
    assert.match(renderFindings(1712, parseChangeStack(SAMPLE), NEWER), /assessed at 6cc0a1e STALE \(the head is fffffff\)/);
    assert.match(renderFindings(1712, parseChangeStack(SAMPLE), null), /head unknown/);
  });

  it('never reports a page it cannot read as having no findings', () => {
    const answers = {
      'sign-in': () => '<html>Sign in</html>\n401',
      'not the expected data': () => '<html>app shell</html>\n200',
      'HTTP 404': () => '{}\n404',
      'timed out': () => { throw Object.assign(new Error('curl'), { status: 28 }); },
      'layout has probably changed': () => '{"data":{"stack":{}}}\n200',
    };
    for (const [reason, request] of Object.entries(answers)) {
      const page = readChangeStack(1712, request);
      assert.match(page.unreadable, new RegExp(reason));
      assert.match(renderFindings(1712, page, HEAD), /Could not read.*\n.*NOT "no findings"/);
    }
  });

  it('treats a renamed or missing field as unreadable', () => {
    assert.match(changed((s) => { delete s.securityArchitectureReview.concerns; }).unreadable, /concerns list/);
    assert.match(changed((s) => { delete s.securityArchitectureReview.concerns[0].severity; }).unreadable, /concern/);
    assert.match(changed((s) => { s.mergeRisk.level = 'severe'; }).unreadable, /Merge Risk level/);
    assert.match(changed((s) => { delete s.securityArchitectureReview; delete s.mergeRisk; }).unreadable, /risk assessment/);
  });
});

describe('status.mjs with the Change Stack page', () => {
  it("takes the page's Security architecture rating when the walkthrough prints none", () => {
    const s = summary(parseChangeStack(SAMPLE));
    assert.match(render(s, 1712), /Security architecture risk: Moderate up to 6cc0a1e \(from the Change Stack page/);
    assert.match(render(s, 1712), /Change Stack findings \(6cc0a1e\): Security architecture 1 High, 1 Medium; Merge Risk drivers 1\..*changeStack\.mjs 1712/);
    assert.match(mergeVerdict(s), /Security architecture risk is Moderate/);
  });

  it('asks for a full review for a new finding above Minor, not for carried ones', () => {
    assert.equal(summary(parseChangeStack(SAMPLE)).coderabbit.next, '@coderabbitai full review');
    const carried = changed((s) => s.securityArchitectureReview.concerns.forEach((c, i) => { c.id = `earlier-${i + 1}`; }));
    assert.equal(summary(carried).coderabbit.next, '@coderabbitai review');
    const low = changed((s) => s.securityArchitectureReview.concerns.forEach((c) => { c.severity = 'low'; }));
    assert.equal(summary(low).coderabbit.next, '@coderabbitai review');
  });

  it('marks the summary stale when either rating was assessed at an older commit', () => {
    const olderMerge = changed((s) => { s.mergeRisk.assessedCommitId = 'a'.repeat(40); });
    assert.match(render(summary(olderMerge), 1712), /Change Stack findings \(aaaaaaa STALE/);
    assert.match(render(summary(parseChangeStack(SAMPLE), NEWER), 1712), /Change Stack findings \(6cc0a1e STALE/);
  });

  it('says a page with no security review has none, and asks for a full review when the walkthrough rates one', () => {
    const page = changed((s) => { delete s.securityArchitectureReview; });
    assert.match(render(summary(page), 1712), /Security architecture no review on the page;/);
    assert.equal(summary(page).coderabbit.next, '@coderabbitai review');
    const rated = { ...walkthrough, body: `${walkthrough.body}\n**Security architecture risk:** **🟡 Moderate** · up to \`${HEAD.slice(0, 5)}\`` };
    assert.equal(summarize({ head: HEAD, comments: [rated], changeStack: page }).coderabbit.next, '@coderabbitai full review');
  });

  it("drops an older page's findings once a later review of the head is clean", () => {
    const clean = { ...walkthrough, body: `No actionable comments were generated in the recent review.\n<!-- final_review_risk_coverage:{"sourceCommitId":"${NEWER}","coveredCommitId":"${NEWER}","kind":"reviewed"} -->` };
    const s = summarize({ head: NEWER, comments: [walkthrough, clean], changeStack: parseChangeStack(SAMPLE) });
    assert.equal(s.coderabbit.next, '@coderabbitai review');
  });

  it('reads the page only once a walkthrough has rated the PR', () => {
    const read = (pr) => ({ read: pr });
    assert.deepEqual(readRatedChangeStack(1712, [walkthrough], read), { read: 1712 });
    assert.equal(readRatedChangeStack(1712, [{ ...walkthrough, body: 'Review in progress' }], read), undefined);
    assert.equal(readRatedChangeStack(1712, undefined, read), undefined);
  });

  it('counts an unreadable page as above Minor while a rating needs its findings', () => {
    const s = summary({ unreadable: 'timed out after 30s' });
    assert.equal(s.coderabbit.next, '@coderabbitai full review');
    assert.match(render(s, 1712), /could not read the page \(timed out after 30s\)\. NOT "no findings"/);
    assert.equal(summary(undefined).coderabbit.next, '@coderabbitai review');
  });
});
