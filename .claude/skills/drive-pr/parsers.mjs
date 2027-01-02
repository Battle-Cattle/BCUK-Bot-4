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
 * Two clean re-reviews don't say "No actionable comments": while automatic reviews are paused one only moves
 * the coverage to the new commit, and one that carries earlier Architecture findings forward says only that they
 * still apply (`carried`, which blocks the verdict until they are accepted). A review with new findings
 * still posts a review object for that commit.
 * @param body the walkthrough comment text
 * @returns the covered commit sha, whether the walkthrough shows no new comments and, when it says so, `carried: true` for
 * earlier Architecture findings that still apply; null when the comment has no coverage marker
 */
export function parseReviewCoverage(body) {
  const m = /final_review_risk_coverage:\s*(?:&#123;|\{)"sourceCommitId":"[0-9a-f]+","coveredCommitId":"([0-9a-f]{40})"(?:,"kind":"(\w+)")?/.exec(body);
  if (!m) return null;
  const reviewedWhilePaused = m[2] === 'reviewed' && /<!-- This is an auto-generated comment: review paused by coderabbit\.ai -->/.test(body);
  const status = /<!-- recent_review_status_start -->([\s\S]*?)<!-- recent_review_status_end -->/.exec(body)?.[1] ?? '';
  const carriedForward = m[2] === 'reviewed' && /Architecture findings still apply to this revision/i.test(status);
  const clean = reviewedWhilePaused || carriedForward || /No actionable comments were generated/i.test(body);
  return { sha: m[1], clean, ...(carriedForward && { carried: true }) };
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
 * Reads the Security architecture risk level and the commit it covers from a CodeRabbit walkthrough comment (#1494).
 * @param body the comment text
 * @returns the level, short commit sha and whether CodeRabbit marked its coverage partial, or null when the comment has no Security architecture risk line
 */
export function parseArchitectureRisk(body) {
  const m = /\*\*Security architecture risk:\*\*\s*\*{0,2}\s*(?:\S+\s+)?(Minimal|Low|Moderate|High|Critical)\*{0,2}\s*·\s*up to\s*`([0-9a-f]{5,40})`/i.exec(body);
  return m ? { level: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(), sha: m[2], partial: /architecture_review_partial_coverage/.test(body) } : null;
}

// A finding group's header in a review body: a severity badge and a count. The old layout is
// `<summary><sub><picture>…</picture></sub> 2</summary>`; the `actionable-findings-layout:v1` layout
// leads with `&nbsp;&nbsp;` and puts `· ` before the count. The picture is matched without crossing a
// `</picture>`, so a nested finding's own summary (`· Architecture context`) never swallows the next header.
// A lone finding has no group: its summary is `· <the finding>` in place of the count (#1546). The
// `Architecture context` block nested under a finding looks the same, so it is excluded by name.
const GROUP_HEADER = /<summary>(?:&nbsp;|\s)*<sub><picture>(?:(?!<\/picture>)[\s\S])*?alt="([^"]+)"(?:(?!<\/picture>)[^>])*\/><\/picture><\/sub>\s*(?:(?:·\s*)?(\d+)|·(?!\s*Architecture context\s*<)\s*([^\n]+?))\s*<\/summary>/g;

/**
 * Reads the title of one finding in a review body's list: its bold title or its link text.
 * @param item the markup of one list item
 * @returns the title with inline markup removed, or "(untitled)" when the item has none
 */
function itemTitle(item) {
  const raw = /<strong>([\s\S]*?)<\/strong>/.exec(item)?.[1] ?? /<a [^>]*>([^<]+)<\/a>/.exec(item)?.[1];
  return raw ? raw.replace(/<[^>]+>/g, '').trim() : '(untitled)';
}

/**
 * Reads the findings of one group in the v1 layout's Architecture Findings section: each is a badge
 * line with a truncated title, and none has a review thread.
 * @param segment the markup between this group's header and the next
 * @returns the truncated titles, one per finding
 */
function architectureTitles(segment) {
  return [...segment.matchAll(/<\/picture><\/sub>\s*·\s*([^\n<]+)/g)].map((t) => t[1].trim());
}

/**
 * Reads the finding groups from a CodeRabbit review body: each group has a badge label (Minor, Outside
 * diff, Nitpick, Duplicate, ...), a count and the title of each finding. Findings that sit in a diff
 * line link to their inline thread; the others (Outside diff, Architecture findings and the like) exist
 * only in this body. Reads the old layout and the `actionable-findings-layout:v1` one (#1490).
 * @param body the review body text
 * @returns the groups, each with its label, count, titles, whether every finding has an inline thread and, for Architecture findings, `section: 'Architecture'`
 */
export function parseReviewFindings(body) {
  const headers = [...body.matchAll(GROUP_HEADER)];
  return headers.map((m, i) => {
    const segment = body.slice(m.index + m[0].length, headers[i + 1]?.index ?? body.length).split('\n---\n')[0];
    const heading = [...body.slice(0, m.index).matchAll(/^#### (.+)$/gm)].at(-1)?.[1] ?? '';
    const lone = m[3]?.replace(/<[^>]+>/g, '').trim();
    if (/architecture/i.test(heading)) {
      return { label: m[1], count: lone ? 1 : Number(m[2]), titles: lone ? [lone] : architectureTitles(segment), inThread: false, section: 'Architecture' };
    }
    if (lone) return { label: m[1], count: 1, titles: [lone], inThread: false };
    const items = segment.split('<li>').slice(1);
    const hasThread = (item) => item.includes('discussion_r') || item.includes('actionable-inline:');
    return { label: m[1], count: Number(m[2]), titles: items.map(itemTitle), inThread: items.length > 0 && items.every(hasThread) };
  });
}

/** The `actionable-findings-layout` versions parseReviewFindings knows. */
const KNOWN_LAYOUTS = new Set(['v1']);

/**
 * Reads how many inline comments a review body says it posted.
 * @param body the review body text
 * @returns the count, 0 when the body states none
 */
function postedCount(body) {
  return Number(/Actionable comments posted:\s*\[?(\d+)/.exec(body)?.[1] ?? 0);
}

/**
 * Says whether a review body is for a review whose findings are all inline comments: it counts the comments
 * posted, carries one marker for each and lists no finding of its own (#1753).
 * @param body the review body text
 * @returns true when every finding has its own thread
 */
function isInlineOnly(body) {
  const posted = postedCount(body);
  const marked = body.match(/<!-- actionable-inline:/g)?.length ?? 0;
  return posted > 0 && posted === marked && !/review-body-findings|review-finding-badges/.test(body);
}

/**
 * Says whether a review body is in a layout this parser can't be trusted to read: a layout version it
 * doesn't know (CodeRabbit changed it, even if some groups still parse), or findings markup with no
 * finding group recognised. Such a body must never read as "no findings", and the session raises an
 * issue so the parser learns the new layout (#1490).
 * @param body the review body text
 * @returns true when the body must be read by hand
 */
export function reviewBodyUnreadable(body) {
  if (/No actionable comments were generated/i.test(body)) return false;
  const version = /actionable-findings-layout:(\w+)/.exec(body)?.[1];
  if (version !== undefined && !KNOWN_LAYOUTS.has(version)) return true;
  if (parseReviewFindings(body).length > 0 || isInlineOnly(body)) return false;
  return version !== undefined || /^## Review comments|Actionable comments posted:\s*\[?[1-9]/m.test(body);
}

// The ways CodeRabbit marks a finding above Minor: a review body's badge, severity comment or location
// line.
const ABOVE_MINOR = /alt="(?:Critical|Major|High)"|<!-- severity:(?:critical|major|high) -->|· <strong>(?:Critical|Major|High)<\/strong>/i;

// An inline comment's header badge above Minor, and one at Minor or lower: `</picture> Minor** · …`.
const INLINE_ABOVE_MINOR = /<\/picture>\s*(?:Critical|Major|High)\*\*/;
const INLINE_MINOR_OR_LOWER = /<\/picture>\s*(?:Minor|Trivial|Info)\*\*/;

/**
 * Says whether a CodeRabbit review reports a finding above Minor severity. An inline-only body states no
 * severity, so its comments are read: one that is missing or shows no Minor-or-lower badge counts as above.
 * @param body the review text
 * @param inline the texts of the review's inline comments
 * @returns true when any finding is Major or higher, or its severity can't be read
 */
export function reportsAboveMinor(body, inline = []) {
  if (ABOVE_MINOR.test(body) || inline.some((c) => INLINE_ABOVE_MINOR.test(c))) return true;
  if (!isInlineOnly(body)) return false;
  return inline.length < postedCount(body) || !inline.every((c) => INLINE_MINOR_OR_LOWER.test(c));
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
