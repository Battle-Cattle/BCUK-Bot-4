// Tests for which CodeRabbit request to post next (#1414). Imported by selftest.mjs.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextCodeRabbitRequest } from './mergeable.mjs';
import { render, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = 'c8356aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const risk = (sha) => `<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Low</strong> · up to <code>${sha}</code></summary>\n\n**Merge Risk:** **🔵 Low** · up to \`${sha}\`\n`;
const cr = (body, updated_at) => ({ user: { login: 'coderabbitai[bot]' }, body, updated_at });
const badge = (label, n) => `<details>\n<summary><sub><picture><source media="(prefers-color-scheme: dark)" srcset="d.svg" /><img width="72" height="16" alt="${label}" src="l.svg" /></picture></sub> ${n}</summary>\n<br>\n\n<dl><dd>\n<ol>\n`;
const review = (body, sha) => ({ user: { login: 'coderabbitai[bot]' }, commit_id: sha, body });
const WALKTHROUGH = `<!-- recent_review_status_start -->\n\nNo actionable comments were generated in the recent review.\n\n<!-- recent_review_status_end -->\n<details>\n<summary><strong>Merge Risk:</strong> <strong><picture><img alt=""></picture> Minimal</strong> · up to <code>a1b2c</code></summary>\n\n<!-- final_review_risk_label\n**Merge Risk:** **⚪ Minimal** · up to \`a1b2c\`\n-->\n<!-- final_review_risk_coverage:{"sourceCommitId":"${HEAD}","coveredCommitId":"${HEAD}","kind":"reviewed"} -->\n`;

describe('the next CodeRabbit request (#1414)', () => {
  const finding = (label) => `<!-- actionable-findings-layout:v1 -->\n${badge(label, 1)}<li><strong>Finding.</strong></li>\n</ol>`;
  const next = (reviews, comments = []) => summarize({ head: HEAD, checkRuns: [], threads: [], comments, reviews }).coderabbit.next;

  it('is a plain review when every finding is Minor or lower, or there is none', () => {
    for (const label of ['Minor', 'Trivial', 'Info']) assert.equal(next([review(finding(label), HEAD)]), '@coderabbitai review', label);
    assert.equal(next([]), '@coderabbitai review');
  });

  it('is a full review after a finding above Minor, however the body marks it', () => {
    const bodies = [finding('Major'), finding('Critical'), '<!-- severity:major -->', '<li><code>a.ts</code> · <strong>Major</strong></li>'];
    for (const body of bodies) assert.equal(next([review(body, HEAD)]), '@coderabbitai full review', body);
  });

  it('follows the latest review body, not a finding the walkthrough carries forward (#1555)', () => {
    const list = cr('**Architecture findings**\n- **Major · reliability · observed:** Declined earlier.');
    assert.equal(next([review(finding('Major'), OLD), review(finding('Minor'), HEAD)], [list]), '@coderabbitai review');
    assert.equal(next([], [list]), '@coderabbitai review');
  });

  it('is not hidden by the empty review a thread reply creates', () => {
    assert.equal(next([review(finding('Major'), HEAD), review('', HEAD)]), '@coderabbitai full review');
  });

  it('ignores the Merge Risk level', () => {
    const high = risk('a1b2c').replaceAll('Low', 'High');
    assert.match(render(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [cr(high)] })), /Next CodeRabbit request: @coderabbitai review \(/);
  });

  it('says the request is only for a rate-limited review, unless one is rate-limited now (#1673)', () => {
    const text = (comments) => render(summarize({ head: HEAD, checkRuns: [], threads: [], comments, reviews: [] }));
    assert.match(text([]), /Next CodeRabbit request: @coderabbitai review \(only for a review a rate limit stopped\)/);
    assert.match(text([cr('## Review limit reached', '2026-12-22T10:00:00Z')]), /Next CodeRabbit request: @coderabbitai review(\n|$)/);
  });

  it('keeps a rate limit in force past a later thread reply', () => {
    const notice = cr('## Review limit reached', '2026-12-22T10:00:00Z');
    const reply = { ...review('', HEAD), submitted_at: '2026-12-22T10:05:00Z' };
    assert.equal(summarize({ head: HEAD, checkRuns: [], threads: [], comments: [notice], reviews: [reply] }).coderabbit.limited, true);
  });

  it('drops an older review\'s findings once a later review of the head is clean', () => {
    assert.equal(next([review(finding('Major'), OLD)]), '@coderabbitai full review');
    assert.equal(next([review(finding('Major'), OLD)], [cr(WALKTHROUGH)]), '@coderabbitai review');
  });

  it('is a full review when the review body cannot be read', () => {
    assert.equal(nextCodeRabbitRequest({ stale: false, unreadable: true }), '@coderabbitai full review');
    assert.equal(nextCodeRabbitRequest(undefined), '@coderabbitai review');
  });
});
