// status: one-call state of a pull request for drive-pr and pr-triage.
//
//   node .claude/skills/drive-pr/status.mjs <pr-number> [--accepted-risk] [--accepted-carried]
//
// Prints the head sha, each check's state, unresolved review threads, the findings in CodeRabbit's
// latest review body (Outside diff, Nitpick, Duplicate and Architecture findings have no thread, so
// the thread list never shows them; a body in a layout the parser can't read says so and is never
// "no findings"), CodeRabbit's Merge Risk and Security architecture risk lines and the commit each
// covers, and the commit
// Qlty's latest report is for, marking any comment that covers an older commit as STALE. A clean
// re-review posts no review object, only a walkthrough edit, so that is read too. A PR CodeRabbit
// skipped by path filters is reported as skipped, the CodeRabbit request to post next is named, a part
// GitHub couldn't serve (a 5xx after retries) prints as unavailable while the rest still prints, and
// the last line is a one-line `Mergeable: yes` or `Mergeable: no — <reasons>` verdict
// (`--accepted-risk` records that the owner accepted a Moderate or higher Merge Risk or Security
// architecture risk; `--accepted-carried` that they accepted the carried-forward Architecture findings). Reads through
// `gh api` (REST); `summarize` and `render` are pure so selftest.mjs runs them on recorded fixtures
// with no network.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghPages, readPart } from './ghFetch.mjs';
import { mergeVerdict, nextCodeRabbitRequest } from './mergeable.mjs';
import { isStale, otherReviewablePrs, parseArchitectureRisk, parseLimitWaitMs, parseMergeRisk, parseQltyCommit, parseReviewCoverage, parseReviewFindings, reportsAboveMinor, reviewBodyUnreadable } from './parsers.mjs';
import { render } from './render.mjs';

export { otherReviewablePrs, parseArchitectureRisk, parseLimitWaitMs, parseMergeRisk, parseQltyCommit, parseReviewCoverage, parseReviewFindings, reviewBodyUnreadable } from './parsers.mjs';
export { render } from './render.mjs';

const CODERABBIT = 'coderabbitai[bot]';
const QLTY = 'qltysh[bot]';

/** CodeRabbit's "Review skipped" comment for a PR whose changed files are all path-filtered (a draft's skip notice never mentions path filters). */
const SKIPPED_BY_PATH_FILTERS = /skip review by coderabbit\.ai[\s\S]*path filters/i;

/** The commit a CodeRabbit run-configuration block names. */
const RUN_COMMIT = /\*\*Commit\*\*:\s*\[([0-9a-f]{7,40})\]/;

/**
 * Says whether a CodeRabbit comment is a path-filter skip of the PR's current head.
 * @param body the comment text
 * @param head the PR's head sha
 * @returns true for a path-filter skip notice that names the head (one that names no commit can't be shown to cover the head)
 */
function skipsHead(body, head) {
  const named = RUN_COMMIT.exec(body)?.[1];
  return SKIPPED_BY_PATH_FILTERS.test(body) && named !== undefined && !isStale(named, head);
}

/**
 * Condenses the raw API answers into the facts drive-pr needs.
 * @param raw the head sha `head`, the `checkRuns` array, the `threads` array, the issue `comments` and the PR `reviews`, `otherOpen`: the numbers of the other open non-draft PRs, `unavailable`: the parts that couldn't be read, by name, with why, and `now`: the current time in milliseconds (a parameter so the self-tests can fix the clock)
 * @returns the head sha, check states, unresolved threads, CodeRabbit's review-body findings, Merge Risk, its Security architecture risk, whether CodeRabbit's limit notice is still in force and when its stated wait ends, the next CodeRabbit request, whether CodeRabbit skipped the PR by path filters, Qlty's commit, the other open non-draft PRs and the unavailable parts
 */
export function summarize({ head, checkRuns = [], threads = [], comments = [], reviews = [], otherOpen = [], unavailable = {}, now = Date.now() }) {
  const coderabbit = comments.filter((c) => c.user?.login === CODERABBIT);
  const risk = coderabbit.map((c) => parseMergeRisk(c.body)).findLast(Boolean) ?? null;
  const archRisk = coderabbit.map((c) => parseArchitectureRisk(c.body)).findLast(Boolean) ?? null;
  const coverage = coderabbit.map((c) => parseReviewCoverage(c.body)).findLast(Boolean) ?? null;
  const cleanAtHead = Boolean(coverage?.clean) && !isStale(coverage.sha, head);
  const carried = cleanAtHead && Boolean(coverage.carried);
  const at = (t) => Date.parse(t ?? '') || 0;
  const notices = coderabbit.filter((c) => /Review limit reached/i.test(c.body));
  const lastLimit = Math.max(0, ...notices.map((c) => at(c.updated_at ?? c.created_at)));
  const lastNotice = notices.findLast((c) => at(c.updated_at ?? c.created_at) === lastLimit);
  const waitMs = lastNotice ? parseLimitWaitMs(lastNotice.body) : null;
  const waitEndsAt = waitMs === null ? null : lastLimit + waitMs;
  const lastReview = Math.max(0, ...reviews.filter((r) => r.user?.login === CODERABBIT && r.body?.trim()).map((r) => at(r.submitted_at)));
  const limited = lastLimit > lastReview && !(coverage && !isStale(coverage.sha, head));
  const qltyCommit = comments.filter((c) => c.user?.login === QLTY).map((c) => parseQltyCommit(c.body)).findLast(Boolean) ?? null;
  // A reply on a review thread is also a review object, with an empty body: it isn't the latest review.
  const review = reviews.filter((r) => r.user?.login === CODERABBIT && r.body?.trim()).at(-1);
  const skipped = !risk && !review && coderabbit.some((c) => skipsHead(c.body, head));
  const latest = review && { sha: review.commit_id ?? null, stale: isStale(review.commit_id ?? null, head), findings: parseReviewFindings(review.body ?? ''), unreadable: reviewBodyUnreadable(review.body ?? ''), aboveMinor: reportsAboveMinor(review.body ?? '') };
  const next = nextCodeRabbitRequest(latest, { cleanAtHead });
  return {
    head,
    unavailable,
    otherOpen,
    review: latest,
    checks: checkRuns.map((r) => ({ name: r.name, state: r.status === 'completed' ? (r.conclusion ?? 'unknown') : r.status })),
    threads: threads.filter((t) => !t.resolved).map((t) => ({ path: t.path, line: t.line, outdated: t.outdated })),
    coderabbit: { risk: risk && { ...risk, stale: isStale(risk.sha, head) }, archRisk: archRisk && { ...archRisk, stale: isStale(archRisk.sha, head) }, limited, waitEndsAt, waitSpent: limited && waitEndsAt !== null && now >= waitEndsAt, cleanAtHead, carried, skipped, next },
    qlty: { sha: qltyCommit, stale: isStale(qltyCommit, head) },
  };
}

/**
 * Fetches a PR's state and prints the report.
 * @param pr the pull request number
 * @param acceptedRisk whether the owner has explicitly accepted a Moderate or higher Merge Risk
 * @param acceptedCarried whether the owner has explicitly accepted the carried-forward Architecture findings
 */
function main(pr, acceptedRisk, acceptedCarried) {
  const headPart = readPart(() => ghPages(`pulls/${pr}`)[0].head.sha);
  if (headPart.unavailable) {
    process.stderr.write(`Head: unavailable (${headPart.unavailable}); nothing else can be read without it.\n`);
    process.exit(1);
  }
  const head = headPart.data;
  const parts = {
    checks: readPart(() => ghPages(`commits/${head}/check-runs`).flatMap((page) => page.check_runs)),
    threads: readPart(() => ghPages(`pulls/${pr}/ccr/review_threads`).flat()),
    comments: readPart(() => ghPages(`issues/${pr}/comments`).flat()),
    reviews: readPart(() => ghPages(`pulls/${pr}/reviews`).flat()),
    // Advisory only (it never changes the verdict), so a failure to read it just leaves the line out.
    pulls: readPart(() => ghPages('pulls?state=open').flat()),
  };
  const unavailable = Object.fromEntries(Object.entries(parts).filter(([name, part]) => name !== 'pulls' && part.unavailable).map(([name, part]) => [name, part.unavailable]));
  const summary = summarize({
    head,
    checkRuns: parts.checks.data,
    threads: parts.threads.data,
    comments: parts.comments.data,
    reviews: parts.reviews.data,
    otherOpen: parts.pulls.data ? otherReviewablePrs(parts.pulls.data, pr) : [],
    unavailable,
  });
  process.stdout.write(`${render(summary)}\n${mergeVerdict(summary, { acceptedRisk, acceptedCarried })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pr = Number(process.argv[2]);
  if (!Number.isInteger(pr) || pr < 1) {
    process.stderr.write('usage: node .claude/skills/drive-pr/status.mjs <pr-number> [--accepted-risk] [--accepted-carried]\n');
    process.exit(2);
  }
  main(pr, process.argv.includes('--accepted-risk'), process.argv.includes('--accepted-carried'));
}
