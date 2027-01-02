// status: one-call state of a pull request for drive-pr and pr-triage.
//
//   node .claude/skills/drive-pr/status.mjs <pr-number> [--accepted-risk=<sha>] [--accepted-carried]
//
// Prints the head sha, each check's state, unresolved review threads, the findings in CodeRabbit's
// latest review body (Outside diff, Nitpick, Duplicate and Architecture findings have no thread, so
// the thread list never shows them; a body in a layout the parser can't read says so and is never
// "no findings"), CodeRabbit's Merge Risk and Security architecture risk lines and the commit each
// covers, a count of the findings behind those ratings from CodeRabbit's Change Stack page
// (changeStack.mjs), and the commit
// Qlty's latest report is for, marking any comment that covers an older commit as STALE. A clean
// re-review posts no review object, only a walkthrough edit, so that is read too. A PR CodeRabbit
// skipped by path filters is reported as skipped, the CodeRabbit request to post next is named, a part
// GitHub couldn't serve (a 5xx after retries) prints as unavailable while the rest still prints, and
// the last line is a one-line `Mergeable: yes` or `Mergeable: no — <reasons>` verdict
// (`--accepted-risk=<sha>` records that the owner accepted a Moderate or higher Merge Risk or Security
// architecture risk, or body findings, as of that commit; it covers nothing once the head moves; `--accepted-carried` that they accepted the carried-forward Architecture findings). Reads through
// `gh api` (REST); `summarize` and `render` are pure so selftest.mjs runs them on recorded fixtures
// with no network.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasNewConcernAboveMinor, readChangeStack } from './changeStack.mjs';
import { ghPages, readPart } from './ghFetch.mjs';
import { mergeVerdict, needsAcceptance, nextCodeRabbitRequest } from './mergeable.mjs';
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
 * Takes what the Change Stack page adds to the walkthrough (#1713): its Security architecture rating when
 * the walkthrough prints none, the finding counts, and whether the findings ask for a full review.
 * @param page what readChangeStack returns, or undefined when the page wasn't read
 * @param comments `risk` and `archRisk` from the walkthrough (each may be null), `cleanAtHead`, and the PR's `head` sha
 * @returns `archRisk` (the walkthrough's, else the page's), `stack` for the report (null when the page wasn't read) and `aboveMinor`
 */
function fromChangeStack(page, { risk, archRisk, cleanAtHead, head }) {
  if (!page) return { archRisk, stack: null, aboveMinor: false };
  // An unreadable page only matters when a rating needs its findings; then it counts as higher than Minor.
  if (page.unreadable) return { archRisk, stack: { unreadable: page.unreadable }, aboveMinor: [risk, archRisk].some((r) => r && needsAcceptance(r.level)) };
  const { security, merge } = page;
  // The two ratings can be assessed at different commits: show an older one if either is.
  const shas = [security?.sha, merge?.sha].filter(Boolean);
  const sha = shas.find((s) => isStale(s, head)) ?? shas[0];
  const stale = isStale(sha, head);
  // A rating the walkthrough gives but the page has no review for is as unread as an unreadable page.
  const unread = !security && Boolean(archRisk && needsAcceptance(archRisk.level));
  return {
    archRisk: archRisk ?? (security && { level: security.level, sha: security.sha.slice(0, 7), partial: false, fromPage: true }),
    stack: { sha, stale, severities: security?.concerns.map((c) => c.severity) ?? null, drivers: merge?.drivers.length ?? 0 },
    aboveMinor: unread || (!(cleanAtHead && stale) && hasNewConcernAboveMinor(page)),
  };
}

/**
 * Condenses the raw API answers into the facts drive-pr needs.
 * @param raw the head sha `head`, the `checkRuns` array, the `threads` array, the issue `comments`, the PR `reviews` and their inline `reviewComments`, `otherOpen`: the numbers of the other open non-draft PRs, `unavailable`: the parts that couldn't be read, by name, with why, `changeStack`: what readChangeStack returned, if it ran, and `now`: the current time in milliseconds (a parameter so the self-tests can fix the clock)
 * @returns the head sha, check states, unresolved threads, CodeRabbit's review-body findings, Merge Risk, its Security architecture risk, whether CodeRabbit's limit notice is still in force and when its stated wait ends, the next CodeRabbit request, whether CodeRabbit skipped the PR by path filters, Qlty's commit, the other open non-draft PRs and the unavailable parts
 */
export function summarize({ head, checkRuns = [], threads = [], comments = [], reviews = [], reviewComments = [], otherOpen = [], unavailable = {}, changeStack, now = Date.now() }) {
  const coderabbit = comments.filter((c) => c.user?.login === CODERABBIT);
  const risk = coderabbit.map((c) => parseMergeRisk(c.body)).findLast(Boolean) ?? null;
  const walkthroughArchRisk = coderabbit.map((c) => parseArchitectureRisk(c.body)).findLast(Boolean) ?? null;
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
  // Top-level comments of that review only: a reply belongs to another review object.
  const inline = review ? reviewComments.filter((c) => c.pull_request_review_id === review.id && !c.in_reply_to_id && c.user?.login === CODERABBIT).map((c) => c.body) : [];
  const latest = review && { sha: review.commit_id ?? null, stale: isStale(review.commit_id ?? null, head), findings: parseReviewFindings(review.body ?? ''), unreadable: reviewBodyUnreadable(review.body ?? ''), aboveMinor: reportsAboveMinor(review.body ?? '', inline) };
  const page = fromChangeStack(skipped ? undefined : changeStack, { risk, archRisk: walkthroughArchRisk, cleanAtHead, head });
  const { archRisk } = page;
  const next = nextCodeRabbitRequest(latest, { cleanAtHead, pageAboveMinor: page.aboveMinor });
  return {
    head,
    unavailable,
    otherOpen,
    review: latest,
    checks: checkRuns.map((r) => ({ name: r.name, state: r.status === 'completed' ? (r.conclusion ?? 'unknown') : r.status })),
    threads: threads.filter((t) => !t.resolved).map((t) => ({ path: t.path, line: t.line, outdated: t.outdated })),
    coderabbit: { risk: risk && { ...risk, stale: isStale(risk.sha, head) }, archRisk: archRisk && { ...archRisk, stale: isStale(archRisk.sha, head) }, stack: page.stack, limited, waitEndsAt, waitSpent: limited && waitEndsAt !== null && now >= waitEndsAt, cleanAtHead, carried, skipped, next },
    qlty: { sha: qltyCommit, stale: isStale(qltyCommit, head) },
  };
}

/**
 * Reads the Change Stack page once a walkthrough has rated the PR; before that there is nothing behind a rating to read.
 * @param pr the pull request number
 * @param comments the PR's issue comments, or undefined when they couldn't be read
 * @param read function that reads the page
 * @returns what `read` returns, or undefined when no CodeRabbit comment carries a rating
 */
export function readRatedChangeStack(pr, comments, read = readChangeStack) {
  const rated = comments?.some((c) => c.user?.login === CODERABBIT && (parseMergeRisk(c.body) || parseArchitectureRisk(c.body)));
  return rated ? read(pr) : undefined;
}

/**
 * Fetches a PR's state and prints the report.
 * @param pr the pull request number
 * @param acceptedRisk the commit the owner's explicit acceptance of the risks and body findings covers, or undefined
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
    // Only chooses the next request, so a failed read never blocks: an inline-only review then counts as above Minor.
    reviewComments: readPart(() => ghPages(`pulls/${pr}/comments`).flat()),
    // Advisory only (it never changes the verdict), so a failure to read it just leaves the line out.
    pulls: readPart(() => ghPages('pulls?state=open').flat()),
  };
  const unavailable = Object.fromEntries(Object.entries(parts).filter(([name, part]) => !['pulls', 'reviewComments'].includes(name) && part.unavailable).map(([name, part]) => [name, part.unavailable]));
  const summary = summarize({
    head,
    changeStack: readRatedChangeStack(pr, parts.comments.data),
    checkRuns: parts.checks.data,
    threads: parts.threads.data,
    comments: parts.comments.data,
    reviews: parts.reviews.data,
    reviewComments: parts.reviewComments.data,
    otherOpen: parts.pulls.data ? otherReviewablePrs(parts.pulls.data, pr) : [],
    unavailable,
  });
  process.stdout.write(`${render(summary, pr)}\n${mergeVerdict(summary, { acceptedRisk, acceptedCarried })}\n`);
}

/**
 * Reads the command line. An acceptance names the commit it covers, so that a later push isn't covered by it.
 * @param args the arguments after the script's path
 * @returns `pr`, `acceptedRisk` (the accepted commit, or undefined) and `acceptedCarried`, or null when the arguments are not usable
 */
export function parseArgs([number, ...flags]) {
  const pr = Number(number);
  if (!Number.isInteger(pr) || pr < 1) return null;
  const out = { pr, acceptedRisk: undefined, acceptedCarried: false };
  for (const flag of flags) {
    const sha = /^--accepted-risk=([0-9a-f]{7,40})$/.exec(flag)?.[1];
    if (sha) out.acceptedRisk = sha;
    else if (flag === '--accepted-carried') out.acceptedCarried = true;
    else return null;
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    process.stderr.write('usage: node .claude/skills/drive-pr/status.mjs <pr-number> [--accepted-risk=<sha the owner accepted>] [--accepted-carried]\n');
    process.exit(2);
  }
  main(args.pr, args.acceptedRisk, args.acceptedCarried);
}
