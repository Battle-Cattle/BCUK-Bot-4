// parsers: read the facts status.mjs needs out of CodeRabbit's and Qlty's comments. Pure, so
// selftest.mjs runs them on recorded fixtures.

/**
 * Picks the other pull requests that compete with this one for CodeRabbit's review limit.
 * @param pulls the open pull requests, as the REST API lists them
 * @param pr the number of the pull request being driven
 * @returns the numbers of the other open pull requests that are not drafts (CodeRabbit skips drafts), in the order given
 */
export function otherReviewablePrs(pulls, pr) {
  return pulls.filter((p) => p.number !== pr && !p.draft).map((p) => p.number);
}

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
export function isStale(named, head) {
  return named !== null && !head.startsWith(named) && !named.startsWith(head);
}


const WAIT_UNIT_MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/**
 * Reads the wait CodeRabbit's "Review limit reached" notice states ("Next included review available in 53 minutes").
 * @param body the notice text
 * @returns the stated wait in milliseconds (the sum when it names several units, such as "1 hour 5 minutes"), or null when the notice states none
 */
export function parseLimitWaitMs(body) {
  const stated = /review available in ([^.\n]+)/i.exec(body)?.[1];
  if (!stated) return null;
  const parts = [...stated.matchAll(/(\d+)\s*(second|minute|hour|day)s?/gi)];
  return parts.length ? parts.reduce((sum, m) => sum + Number(m[1]) * WAIT_UNIT_MS[m[2].toLowerCase()], 0) : null;
}
