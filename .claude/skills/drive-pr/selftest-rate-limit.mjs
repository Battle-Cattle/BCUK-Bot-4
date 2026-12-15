// Tests for status.mjs's reading of a spent CodeRabbit rate-limit notice (#1463). selftest.mjs
// imports this file, so `node --test .claude/skills/drive-pr/selftest.mjs` runs them too.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeVerdict } from './mergeable.mjs';
import { parseLimitWaitMs, render, summarize } from './status.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = 'c8356aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OK_RUN = { name: 'Build & Test', status: 'completed', conclusion: 'success' };
const cr = (body, updated_at) => ({ user: { login: 'coderabbitai[bot]' }, body, updated_at });
const risk = (level, sha) => `**Merge Risk:** **🔵 ${level}** · up to \`${sha}\`\n`;
const notice = (wait) => `> [!WARNING]\n> ## Review limit reached\n> **Next included review available in ${wait}.**\n`;
// The notice was last written at 09:22 UTC, so a 50 minute wait ends at 10:12 UTC.
const NOTICE_AT = '2026-12-15T09:22:00Z';
const BEFORE = Date.parse('2026-12-15T10:00:00Z');
const AFTER = Date.parse('2026-12-15T10:14:00Z');

/**
 * Summarises a PR whose only CodeRabbit comments are an older Merge Risk and a limit notice.
 * @param wait the wait the notice states, or null for a notice that states none
 * @param now the clock, in milliseconds
 * @param lastRisk the level of the older Merge Risk
 * @returns the summary
 */
function limited(wait, now, lastRisk = 'Low') {
  const body = wait === null ? 'Review limit reached' : notice(wait);
  return summarize({ head: HEAD, checkRuns: [OK_RUN], comments: [cr(risk(lastRisk, OLD.slice(0, 5)), '2026-12-15T08:00:00Z'), cr(body, NOTICE_AT)], now });
}

describe('the wait a limit notice states (#1463)', () => {
  it('reads minutes, hours, seconds and several units added together', () => {
    assert.equal(parseLimitWaitMs(notice('53 minutes')), 53 * 60_000);
    assert.equal(parseLimitWaitMs(notice('1 hour')), 3_600_000);
    assert.equal(parseLimitWaitMs(notice('1 hour 5 minutes')), 3_900_000);
    assert.equal(parseLimitWaitMs(notice('30 seconds')), 30_000);
  });

  it('returns null when the notice states no wait', () => {
    assert.equal(parseLimitWaitMs('Review limit reached'), null);
    assert.equal(parseLimitWaitMs(notice('a while')), null);
  });
});

describe('a limit notice whose wait has passed (#1463)', () => {
  it('still reads as limited, and says to wait, while the stated wait has not ended', () => {
    const s = limited('50 minutes', BEFORE);
    assert.equal(s.coderabbit.waitSpent, false);
    assert.match(render(s), /Merge Risk: Low up to c8356 STALE.*; review limit reached$/m);
    assert.match(mergeVerdict(s), /\(CodeRabbit is rate-limited: schedule the send_later wake-up now\)/);
  });

  it('says the wait has passed, with when it ended, once the stated wait is over', () => {
    const s = limited('50 minutes', AFTER);
    assert.equal(s.coderabbit.waitSpent, true);
    assert.equal(s.coderabbit.waitEndsAt, Date.parse('2026-12-15T10:12:00Z'));
    assert.match(render(s), /stated wait ended at 10:12Z, so the limit may have lifted/);
    assert.doesNotMatch(render(s), /review limit reached/);
  });

  it('counts the wait as spent exactly at its end and not a millisecond before', () => {
    const ends = Date.parse('2026-12-15T10:12:00Z');
    assert.equal(limited('50 minutes', ends - 1).coderabbit.waitSpent, false);
    assert.equal(limited('50 minutes', ends).coderabbit.waitSpent, true);
  });

  it('points the verdict at the next CodeRabbit request instead of telling the session to wait', () => {
    assert.match(mergeVerdict(limited('50 minutes', AFTER)), /\(the rate limit's stated wait has passed: post @coderabbitai review now\)/);
    assert.match(mergeVerdict(limited('50 minutes', AFTER, 'Moderate')), /post @coderabbitai full review now\)/);
    assert.doesNotMatch(mergeVerdict(limited('50 minutes', AFTER)), /send_later/);
  });

  it('is never spent for a notice that states no wait, because there is nothing to compare', () => {
    const s = limited(null, AFTER);
    assert.equal(s.coderabbit.waitSpent, false);
    assert.match(mergeVerdict(s), /schedule the send_later wake-up now/);
  });

  it('is not limited at all once a review of the head has arrived', () => {
    const review = { user: { login: 'coderabbitai[bot]' }, commit_id: HEAD, body: 'No actionable comments.', submitted_at: '2026-12-15T10:20:00Z' };
    const s = summarize({ head: HEAD, checkRuns: [OK_RUN], comments: [cr(notice('50 minutes'), NOTICE_AT), cr(risk('Low', HEAD.slice(0, 5)), '2026-12-15T10:20:00Z')], reviews: [review], now: AFTER });
    assert.equal(s.coderabbit.limited, false);
    assert.equal(s.coderabbit.waitSpent, false);
  });
});
