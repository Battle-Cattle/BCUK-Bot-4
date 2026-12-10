// status: one-call state of a pull request for drive-pr and pr-triage.
//
//   node .claude/skills/drive-pr/status.mjs <pr-number>
//
// Prints the head sha, each check's state, unresolved review threads, the findings in CodeRabbit's
// latest review body (Outside diff, Nitpick, Duplicate and the like have no thread, so the thread
// list never shows them), CodeRabbit's Merge Risk line and the commit it covers, and the commit
// Qlty's latest report is for, marking any comment that covers an older commit as STALE. A clean
// re-review posts no review object, only a walkthrough edit, so that is read too. Reads through
// `gh api` (REST); `summarize` and `render` are pure so selftest.mjs runs them on recorded fixtures
// with no network.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODERABBIT = 'coderabbitai[bot]';
const QLTY = 'qltysh[bot]';

/**
 * Reads the Merge Risk level and the commit it covers from a CodeRabbit walkthrough comment.
 * @param body the comment text
 * @returns the level and short commit sha, or null when the comment has no Merge Risk line
 */
export function parseMergeRisk(body) {
  const m = /\*\*Merge Risk:\*\*\s*\*{0,2}\s*(?:\S+\s+)?(Minimal|Low|Moderate|High|Critical)\*{0,2}\s*·\s*up to\s*`([0-9a-f]{5,40})`/i.exec(body);
  return m ? { level: m[1], sha: m[2] } : null;
}

/**
 * Reads which commit a CodeRabbit walkthrough's latest review covered, and whether it found nothing to act on.
 * @param body the walkthrough comment text
 * @returns the covered commit sha and whether the review had no actionable comments, or null when the comment has no coverage marker
 */
export function parseReviewCoverage(body) {
  const m = /final_review_risk_coverage:\s*(?:&#123;|\{)"sourceCommitId":"[0-9a-f]+","coveredCommitId":"([0-9a-f]{40})"/.exec(body);
  return m ? { sha: m[1], clean: /No actionable comments were generated/i.test(body) } : null;
}

/**
 * Reads the commit a Qlty report is for.
 * @param body the comment text
 * @returns the full commit sha, or null when the comment names none
 */
export function parseQltyCommit(body) {
  return /Commit\s+([0-9a-f]{40})/.exec(body)?.[1] ?? null;
}

/**
 * Reads the finding groups from a CodeRabbit review body: each group has a badge label (Minor, Outside
 * diff, Nitpick, Duplicate, ...), a count and the title of each finding. Findings that sit in a diff
 * line link to their inline thread; the others (Outside diff and the like) exist only in this body.
 * @param body the review body text
 * @returns the groups, each with its label, count, titles and whether every finding has an inline thread
 */
export function parseReviewFindings(body) {
  const groups = [];
  const re = /<summary><sub><picture>[\s\S]*?alt="([^"]+)"[^>]*\/><\/picture><\/sub>\s*(\d+)<\/summary>([\s\S]*?)(?=<summary><sub><picture>|\n---\n|$)/g;
  for (const m of body.matchAll(re)) {
    const items = m[3].split('<li>').slice(1);
    const titles = items.map((item) => /<strong>([^<]+)<\/strong>|<a [^>]*>([^<]+)<\/a>/.exec(item)).map((t) => (t ? (t[1] ?? t[2]).trim() : '(untitled)'));
    groups.push({ label: m[1], count: Number(m[2]), titles, inThread: items.length > 0 && items.every((item) => item.includes('discussion_r')) });
  }
  return groups;
}

/**
 * Says whether a commit named by a comment is the PR's current head.
 * @param named the (possibly abbreviated) sha the comment covers, or null
 * @param head the PR's head sha
 * @returns true when it names a different commit
 */
function isStale(named, head) {
  return named !== null && !head.startsWith(named) && !named.startsWith(head);
}

/**
 * Condenses the raw API answers into the facts drive-pr needs.
 * @param raw the head sha `head`, the `checkRuns` array, the `threads` array, the issue `comments` and the PR `reviews`
 * @returns the head sha, check states, unresolved threads, CodeRabbit's review-body findings, Merge Risk and Qlty's commit
 */
export function summarize({ head, checkRuns, threads, comments, reviews = [] }) {
  const coderabbit = comments.filter((c) => c.user?.login === CODERABBIT);
  const risk = coderabbit.map((c) => parseMergeRisk(c.body)).findLast(Boolean) ?? null;
  const coverage = coderabbit.map((c) => parseReviewCoverage(c.body)).findLast(Boolean) ?? null;
  const cleanAtHead = Boolean(coverage?.clean) && !isStale(coverage.sha, head);
  const at = (t) => Date.parse(t ?? '') || 0;
  const lastLimit = Math.max(0, ...coderabbit.filter((c) => /Review limit reached/i.test(c.body)).map((c) => at(c.updated_at ?? c.created_at)));
  const lastReview = Math.max(0, ...reviews.filter((r) => r.user?.login === CODERABBIT).map((r) => at(r.submitted_at)));
  const limited = lastLimit > lastReview && !(coverage && !isStale(coverage.sha, head));
  const qltyCommit = comments.filter((c) => c.user?.login === QLTY).map((c) => parseQltyCommit(c.body)).findLast(Boolean) ?? null;
  const review = reviews.filter((r) => r.user?.login === CODERABBIT).at(-1);
  return {
    head,
    review: review && { sha: review.commit_id ?? null, stale: isStale(review.commit_id ?? null, head), findings: parseReviewFindings(review.body ?? '') },
    checks: checkRuns.map((r) => ({ name: r.name, state: r.status === 'completed' ? (r.conclusion ?? 'unknown') : r.status })),
    threads: threads.filter((t) => !t.resolved).map((t) => ({ path: t.path, line: t.line, outdated: t.outdated })),
    coderabbit: { risk: risk && { ...risk, stale: isStale(risk.sha, head) }, limited, cleanAtHead },
    qlty: { sha: qltyCommit, stale: isStale(qltyCommit, head) },
  };
}

/**
 * Formats the findings of CodeRabbit's latest review body as report lines.
 * @param review the `review` field of a summary, or undefined when CodeRabbit has not reviewed
 * @returns the report lines: one heading, then one per finding group
 */
function renderReview(review) {
  if (!review) return ['CodeRabbit review body: none yet'];
  const named = review.sha ? review.sha.slice(0, 7) : 'unknown commit';
  const { findings } = review;
  const head = `CodeRabbit review body (${named}${review.stale ? ' STALE (covers an older commit)' : ''}): ${findings.length ? findings.map((g) => `${g.label} ${g.count}`).join(', ') : 'no findings'}`;
  const detail = findings.flatMap((g) => g.titles.map((t) => `  ${g.label}${g.inThread ? ' (inline thread)' : ' (BODY ONLY: no thread, read the review body)'}: ${t}`));
  return [head, ...detail];
}

/**
 * Formats a summary as the short report drive-pr works from.
 * @param s the object `summarize` returns
 * @returns the report text
 */
export function render(s) {
  const failing = s.checks.filter((c) => !['success', 'skipped', 'neutral'].includes(c.state));
  const out = [`Head: ${s.head}`];
  out.push(failing.length ? `Checks: ${failing.map((c) => `${c.name} ${c.state.toUpperCase()}`).join('; ')} (${s.checks.length - failing.length} ok)` : `Checks: all ${s.checks.length} green`);
  out.push(`Unresolved threads: ${s.threads.length}`);
  for (const t of s.threads) out.push(`  ${t.path}:${t.line ?? '?'}${t.outdated ? ' (outdated)' : ''}`);
  const { risk, limited, cleanAtHead } = s.coderabbit;
  const reviewCoversHead = s.review && !s.review.stale;
  out.push(...(cleanAtHead && !reviewCoversHead ? ['CodeRabbit review: clean at head (no actionable comments, no review body to read)'] : renderReview(s.review)));
  out.push(`CodeRabbit Merge Risk: ${risk ? `${risk.level} up to ${risk.sha}${risk.stale ? ' STALE (covers an older commit)' : ''}` : 'none yet'}${limited ? '; review limit reached' : ''}`);
  out.push(`Qlty report: ${s.qlty.sha ? `${s.qlty.sha.slice(0, 7)}${s.qlty.stale ? ' STALE (covers an older commit)' : ''}` : 'none yet'}`);
  return out.join('\n');
}

/**
 * Calls the GitHub REST API through `gh`, following pagination.
 * @param route the API path under the repository, e.g. `pulls/12`
 * @returns the parsed JSON of each page
 */
function ghPages(route) {
  const url = `repos/Battle-Cattle/BCUK-Bot-4/${route}${route.includes('?') ? '&' : '?'}per_page=100`;
  return JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', url], { encoding: 'utf8' }));
}

/**
 * Fetches a PR's state and prints the report.
 * @param pr the pull request number
 */
function main(pr) {
  const head = ghPages(`pulls/${pr}`)[0].head.sha;
  process.stdout.write(`${render(summarize({
    head,
    checkRuns: ghPages(`commits/${head}/check-runs`).flatMap((page) => page.check_runs),
    threads: ghPages(`pulls/${pr}/ccr/review_threads`).flat(),
    comments: ghPages(`issues/${pr}/comments`).flat(),
    reviews: ghPages(`pulls/${pr}/reviews`).flat(),
  }))}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pr = Number(process.argv[2]);
  if (!Number.isInteger(pr) || pr < 1) {
    process.stderr.write('usage: node .claude/skills/drive-pr/status.mjs <pr-number>\n');
    process.exit(2);
  }
  main(pr);
}
