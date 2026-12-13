// Tests for status.mjs's warning about other open PRs (#1442). selftest.mjs imports this file, so
// `node --test .claude/skills/drive-pr/selftest.mjs` runs them too.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeVerdict } from './mergeable.mjs';
import { otherReviewablePrs, render, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OK_RUN = { name: 'Build & Test', status: 'completed', conclusion: 'success' };
const risk = `**Merge Risk:** **🔵 Low** · up to \`${HEAD.slice(0, 7)}\`\n`;
const comments = [
  { user: { login: 'coderabbitai[bot]' }, body: risk },
  { user: { login: 'qltysh[bot]' }, body: `Commit ${HEAD} · <a href="x">report</a>` },
];

describe('other open PRs share CodeRabbit\'s review limit (#1442)', () => {
  const pulls = [{ number: 5, draft: false }, { number: 6, draft: false }, { number: 7, draft: true }];

  it('lists the other open PRs that are not drafts, never this one or a draft', () => {
    assert.deepEqual(otherReviewablePrs(pulls, 5), [6]);
    assert.deepEqual(otherReviewablePrs(pulls, 7), [5, 6]);
    assert.deepEqual(otherReviewablePrs([], 5), []);
  });

  it('prints a warning line naming them, and nothing when there are none', () => {
    const base = { head: HEAD, checkRuns: [OK_RUN], comments };
    assert.match(render(summarize({ ...base, otherOpen: [6, 9] })), /Other open PRs not in draft: #6, #9 .*one PR at a time/);
    assert.doesNotMatch(render(summarize(base)), /Other open PRs/);
  });

  it('is advisory: it never changes the Mergeable verdict', () => {
    const base = { head: HEAD, checkRuns: [OK_RUN], comments, reviews: [{ user: { login: 'coderabbitai[bot]' }, commit_id: HEAD, body: '' }] };
    assert.equal(mergeVerdict(summarize({ ...base, otherOpen: [6] })), mergeVerdict(summarize(base)));
  });
});
