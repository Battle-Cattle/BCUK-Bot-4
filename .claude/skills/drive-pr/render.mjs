// render: formats a status.mjs summary as the short report drive-pr works from. Pure.

import { pageUrl } from './changeStack.mjs';

/**
 * Formats the findings of CodeRabbit's latest review body as report lines.
 * @param review the `review` field of a summary, or undefined when CodeRabbit has not reviewed
 * @returns the report lines: one heading, then one per finding group
 */
function renderReview(review) {
  if (!review) return ['CodeRabbit review body: none yet'];
  const named = review.sha ? review.sha.slice(0, 7) : 'unknown commit';
  const { findings } = review;
  const name = (g) => (g.section ? `${g.section} ${g.label}` : g.label);
  const prefix = `CodeRabbit review body (${named}${review.stale ? ' STALE (covers an older commit)' : ''}): `;
  if (review.unreadable) return [`${prefix}findings: could not read the review body, read it by hand. CodeRabbit's layout has probably changed: raise an issue so parsers.mjs learns it (issue-management)`];
  const head = `${prefix}${findings.length ? findings.map((g) => `${name(g)} ${g.count}`).join(', ') : 'no findings'}`;
  const detail = findings.flatMap((g) => g.titles.map((t) => `  ${name(g)}${g.inThread ? ' (inline thread)' : ' (BODY ONLY: no thread, read the review body)'}: ${t}`));
  return [head, ...detail];
}

/**
 * Formats what the Change Stack page holds behind the ratings, as one line pointing at the full text.
 * @param stack the `stack` of a summary's `coderabbit` part, or null when the page wasn't read
 * @param pr the pull request number
 * @returns the report lines: none when the page wasn't read
 */
function renderStack(stack, pr) {
  if (!stack) return [];
  if (stack.unreadable) return [`CodeRabbit Change Stack findings: could not read the page (${stack.unreadable}). NOT "no findings": open ${pageUrl(pr)}`];
  const severities = stack.severities ?? [];
  const counts = [...new Set(severities)].map((s) => `${severities.filter((x) => x === s).length} ${s}`).join(', ');
  const security = stack.severities ? counts || 'none listed' : 'no review on the page';
  return [`CodeRabbit Change Stack findings (${stack.sha.slice(0, 7)}${stack.stale ? ' STALE (covers an older commit)' : ''}): Security architecture ${security}; Merge Risk drivers ${stack.drivers}. Read them before fixing, accepting or asking to accept: node .claude/skills/drive-pr/changeStack.mjs ${pr}`];
}

/**
 * Formats a summary as the short report drive-pr works from.
 * @param s the object `summarize` returns
 * @param pr the pull request number, for the Change Stack address
 * @returns the report text
 */
export function render(s, pr) {
  const failing = s.checks.filter((c) => !['success', 'skipped', 'neutral'].includes(c.state));
  const gone = (part) => s.unavailable?.[part];
  const out = [`Head: ${s.head}`];
  if (gone('checks')) out.push(`Checks: unavailable (${gone('checks')})`);
  else out.push(failing.length ? `Checks: ${failing.map((c) => `${c.name} ${c.state.toUpperCase()}`).join('; ')} (${s.checks.length - failing.length} ok)` : `Checks: all ${s.checks.length} green`);
  out.push(gone('threads') ? `Unresolved threads: unavailable (${gone('threads')})` : `Unresolved threads: ${s.threads.length}`);
  for (const t of s.threads) out.push(`  ${t.path}:${t.line ?? '?'}${t.outdated ? ' (outdated)' : ''}`);
  if (s.otherOpen?.length) out.push(`Other open PRs not in draft: ${s.otherOpen.map((n) => `#${n}`).join(', ')} (they share CodeRabbit's review limit with this one: take one PR at a time and keep the next in draft until this one has merged)`);
  out.push(...renderCodeRabbit(s, pr), `Qlty report: ${gone('comments') ? `unavailable (${gone('comments')})` : s.qlty.sha ? `${s.qlty.sha.slice(0, 7)}${s.qlty.stale ? ' STALE (covers an older commit)' : ''}` : 'none yet'}`);
  return out.join('\n');
}

/**
 * Words the review-limit note on the Merge Risk line.
 * @param waitSpent whether the wait the limit notice stated has passed
 * @param waitEndsAt when that wait ends (milliseconds since the epoch), or null when the notice stated none
 * @returns the note: the limit is in force, or its stated wait has passed and it may have lifted
 */
function limitNote(waitSpent, waitEndsAt) {
  return waitSpent ? `; review limit notice's stated wait ended at ${new Date(waitEndsAt).toISOString().slice(11, 16)}Z, so the limit may have lifted` : '; review limit reached';
}

/**
 * Formats the Security architecture risk line.
 * @param archRisk the `archRisk` of a summary's `coderabbit` part, or null
 * @returns the report lines: none when there is no rating
 */
function renderArchitectureRisk(archRisk) {
  if (!archRisk) return [];
  const notes = `${archRisk.stale ? ' STALE (covers an older commit)' : ''}${archRisk.partial ? ' (partial coverage)' : ''}${archRisk.fromPage ? ' (from the Change Stack page: the walkthrough prints none)' : ''}`;
  return [`CodeRabbit Security architecture risk: ${archRisk.level} up to ${archRisk.sha}${notes}`];
}

/**
 * Formats the CodeRabbit lines of the report: its review, its Merge Risk and the request to post next.
 * @param s the object `summarize` returns
 * @param pr the pull request number
 * @returns the report lines
 */
function renderCodeRabbit(s, pr) {
  const { risk, archRisk, limited, waitEndsAt, waitSpent, cleanAtHead, carried, skipped, next } = s.coderabbit;
  const missing = ['comments', 'reviews'].filter((part) => s.unavailable?.[part]);
  if (missing.length) return [`CodeRabbit review and Merge Risk: unavailable (${missing.map((part) => `${part}: ${s.unavailable[part]}`).join(', ')})`];
  if (skipped) return ['CodeRabbit review body: skipped (path filters)', 'CodeRabbit Merge Risk: skipped (path filters)'];
  const reviewCoversHead = s.review && !s.review.stale;
  return [
    ...(cleanAtHead && !reviewCoversHead ? [carried
      ? 'CodeRabbit review: no new findings at head, but earlier Architecture findings still apply (read them in the walkthrough)'
      : 'CodeRabbit review: clean at head (no actionable comments, no review body to read)'] : renderReview(s.review)),
    `CodeRabbit Merge Risk: ${risk ? `${risk.level} up to ${risk.sha}${risk.stale ? ' STALE (covers an older commit)' : ''}` : 'none yet'}${limited ? limitNote(waitSpent, waitEndsAt) : ''}`,
    ...renderArchitectureRisk(archRisk),
    ...renderStack(s.coderabbit.stack, pr),
    `Next CodeRabbit request: ${next}${limited ? '' : ' (only for a review a rate limit stopped)'}`,
  ];
}

