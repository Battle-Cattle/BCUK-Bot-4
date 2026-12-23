// workflow-guard-notify: decides whether PR activity returned by ReadNotifications gets the reminder to dispatch
// pr-triage. Split from workflow-guard.mjs, which calls `triageReminder` in its notify mode. It skips echoes of the
// session's own comments, bots' in-place comment edits, CodeRabbit's skip notices, Qlty's no-coverage-change comment,
// check_suite.completed, CodeRabbit marking a finding addressed, a Qlty comment at 100% diff coverage, a PR turned back into a draft and a ready_for_review that follows an acceptance check recorded
// on HEAD, and never blocks anything.

import { execFileSync } from 'node:child_process';

/**
 * PR events with nothing for pr-triage to find: the notice that a subscription started, the PR
 * being merged or closed, a PR turned back into a draft (the session's own doing), and a check suite
 * completing. The guarantee for the last one comes from the harness: its `check_suite.completed` note says it is
 * sent only when no check on the head is still running or failed, and the event carries just `head_sha` and `pr`,
 * no conclusion. If a payload ever does carry one, `carriesFailure` still lets a failing one through.
 */
const NO_TRIAGE_KINDS = new Set(['subscription.created', 'pull_request.closed', 'pull_request.converted_to_draft', 'check_suite.completed']);
/** Check-suite conclusions that need no triage. */
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
/** Phrases of a CodeRabbit review (findings, a rate limit, a Merge Risk) that a skip notice never holds. */
const REVIEW_CONTENT = /actionable comment|Prompt to fix|Merge Risk|Review limit reached|Outside diff|Nitpick/i;
/** Phrases of a Qlty comment that reports a coverage loss. */
const COVERAGE_LOSS = /\b(?:decreas|reduc|lower|drop|declin)\w*/i;

/** A Qlty coverage table whose total diff coverage is 100%, with the tags between the cells written out or JSON-escaped. */
const FULL_DIFF_COVERAGE = /Total(?:<[^>]*>|\\u003c.{0,12}?\\u003e|\\n|\s)*100\.0%/;
/**
 * CodeRabbit's marks that a finding is fixed, each at the start of a line of the JSON-escaped body, so a finding that
 * only quotes one doesn't match. The first is added by editing the finding; the second sits in its closing reply.
 */
const ADDRESSED_EDIT = /(?:^|\\n)✅ (?:Addressed in commits? |Confirmed as addressed by )/;
const ADDRESSED_REPLY = /(?:^|\\n)<!-- <review_comment_addressed> -->/;

/**
 * Bot comments that report nothing to fix: CodeRabbit saying it skipped the PR (a draft, or only
 * path-filtered files changed) and Qlty saying the PR leaves total coverage unchanged. Each is
 * matched on the bot's login and a phrase from its body; anything else from those bots (a review,
 * a rate limit, a coverage drop) still gets the reminder.
 */
const NO_FINDING_COMMENTS = [
  { author: 'coderabbitai[bot]', marker: 'skip review by coderabbit.ai', finding: REVIEW_CONTENT },
  { author: 'qltysh[bot]', marker: 'will not change total coverage', finding: COVERAGE_LOSS },
];

/** Events a bot's review-thread comment comes in as when it marks the finding fixed. */
const THREAD_KINDS = new Set(['pull_request_review_comment.created', 'pull_request_review_comment.edited']);

/** Comment events the session's own replies come back as. */
const COMMENT_KINDS = new Set(['issue_comment.created', 'issue_comment.edited', 'pull_request_review_comment.created', 'pull_request_review_comment.edited']);

/**
 * Finds the GitHub login this session posts as: `CLAUDE_GITHUB_USER` when set, else the token's user.
 * @returns the login, or null when it can't be found (then no event counts as the session's own)
 */
function sessionLogin() {
  if (process.env.CLAUDE_GITHUB_USER) return process.env.CLAUDE_GITHUB_USER.toLowerCase();
  try {
    const login = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return login ? login.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Splits a ReadNotifications result into its GitHub events.
 * @param text the tool_response as text (plain or JSON-escaped)
 * @returns each event's kind, the author it carries (lowercased, or null) and its raw text
 */
function parseEvents(text) {
  const heads = [...text.matchAll(/source=\\?"github\\?"\s+kind=\\?"([\w.]+)\\?"/g)];
  return heads.map((m, i) => {
    const chunk = text.slice(m.index, heads[i + 1]?.index ?? text.length);
    const author = /\bauthor=\\?"([^"\\]+)/.exec(chunk) ?? /\\?"author\\?"\s*:\s*\\?"([^"\\]+)/.exec(chunk);
    return { kind: m[1], author: author?.[1]?.toLowerCase() ?? null, chunk };
  });
}

/**
 * Reads the comment text out of an event: the `comment` field of its JSON, which may be cut short by the harness.
 * @param chunk the raw text of one event
 * @returns the comment body (JSON escapes left as written), or '' when the event has none
 */
function commentBody(chunk) {
  return /"comment"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(chunk)?.[1] ?? '';
}

/**
 * Whether a CodeRabbit thread comment only says a finding is now fixed.
 * @param event the parsed event
 * @param body the comment text
 * @returns true when the body carries one of CodeRabbit's addressed marks
 */
function isAddressedThread(event, body) {
  if (event.author !== 'coderabbitai[bot]' || !THREAD_KINDS.has(event.kind)) return false;
  const text = body.replaceAll('\\u003c', '<').replaceAll('\\u003e', '>');
  return ADDRESSED_REPLY.test(text) || (event.kind.endsWith('.edited') && ADDRESSED_EDIT.test(text));
}

/**
 * Whether a Qlty coverage comment reports every changed line as covered and no coverage loss.
 * @param event the parsed event
 * @param body the comment text
 * @returns true when total diff coverage is 100%
 */
function isFullCoverage(event, body) {
  return event.author === 'qltysh[bot]' && FULL_DIFF_COVERAGE.test(body) && !COVERAGE_LOSS.test(body);
}

/**
 * Whether a bot comment is one of the no-finding notices: it carries its marker phrase in the comment body itself
 * (not in the event's surrounding text) and none of the phrases a finding, a rate limit or a coverage loss would add.
 * @param event the parsed event
 * @returns true for a CodeRabbit skip notice or a Qlty no-change comment
 */
function isNoFindingComment(event) {
  const body = commentBody(event.chunk);
  if (isAddressedThread(event, body) || isFullCoverage(event, body)) return true;
  return NO_FINDING_COMMENTS.some((c) => c.author === event.author && body.includes(c.marker) && !c.finding.test(body));
}

/**
 * Whether a check suite event reports a conclusion other than a passing one.
 * @param event the parsed event
 * @returns true when its payload carries a failing or unknown conclusion
 */
function carriesFailure(event) {
  const conclusion = /\\?"conclusion\\?"\s*:\s*\\?"(\w+)/.exec(event.chunk)?.[1];
  return conclusion !== undefined && !PASSING_CONCLUSIONS.has(conclusion);
}

/**
 * Whether an event is only an echo: a comment the session itself wrote, a bot's in-place comment edit, or a
 * bot comment that reports nothing to fix (a CodeRabbit skip, a Qlty no-change).
 * @param event the parsed event
 * @param self the session's own GitHub login, or null when unknown
 * @returns true when there is nothing new for pr-triage to find in it
 */
function isEcho(event, self) {
  if (!COMMENT_KINDS.has(event.kind) || !event.author) return false;
  if (self && event.author === self) return true;
  if (isNoFindingComment(event)) return true;
  return event.kind === 'issue_comment.edited' && event.author.endsWith('[bot]');
}

/**
 * Flattens a tool_response to the text the notifications are written in. A structured response (an object, or an
 * array of content blocks) is walked for its strings rather than stringified, because JSON.stringify would escape the
 * quotes inside each event and `commentBody` could then no longer read a comment (#1447).
 * @param response the tool_response of the ReadNotifications call
 * @returns every string in it, joined by newlines
 */
function responseText(response) {
  if (typeof response === 'string') return response;
  if (Array.isArray(response)) return response.map(responseText).join('\n');
  if (response && typeof response === 'object') return Object.values(response).map(responseText).join('\n');
  return '';
}

/**
 * Whether the PR was marked ready for review after its acceptance check already ran, which is the order the rules
 * ask for: the event is then just the session's own step coming back.
 * @param event the parsed event
 * @param acceptanceCurrent says whether the acceptance marker covers the current HEAD
 * @returns true when this is a ready_for_review event with nothing left to do
 */
function isCheckedReadyEvent(event, acceptanceCurrent) {
  return event.kind === 'pull_request.ready_for_review' && acceptanceCurrent();
}

/**
 * Whether an event is CodeRabbit saying its review limit is used up. There is nothing to triage in it, but it changes
 * when the next review can be asked for, so it gets its own reminder.
 * @param event the parsed event
 * @returns true for a rate-limit notice with no review in it
 */
function isRateLimitNotice(event) {
  if (event.author !== 'coderabbitai[bot]' || !event.kind.startsWith('issue_comment.')) return false;
  const body = commentBody(event.chunk);
  return /review limit (?:is currently )?reached|rate limited by coderabbit/i.test(body) && !/actionable comment|Prompt to fix|Merge Risk/i.test(body);
}

/**
 * Builds the reminder for PR activity in a ReadNotifications result.
 * @param response the tool_response of the ReadNotifications call
 * @param acceptanceCurrent says whether the acceptance marker covers the current HEAD (false when it can't be told)
 * @returns the reminder, or null when the result holds no PR activity to act on
 */
export function triageReminder(response, acceptanceCurrent = () => false) {
  const text = responseText(response);
  let events = parseEvents(text).filter((e) => !NO_TRIAGE_KINDS.has(e.kind) || (e.kind === 'check_suite.completed' && carriesFailure(e)));
  events = events.filter((e) => !isCheckedReadyEvent(e, acceptanceCurrent));
  if (events.some((e) => e.author)) {
    const self = sessionLogin();
    events = events.filter((e) => !isEcho(e, self));
  }
  if (events.length === 0) return null;
  if (events.every(isRateLimitNotice)) {
    return 'CodeRabbit is rate-limited: no pr-triage needed. Schedule the send_later wake-up for the stated wait (drive-pr skill).';
  }
  const kinds = events.map((e) => e.kind);
  return `PR activity arrived (${[...new Set(kinds)].join(', ')}). CLAUDE.md "Delegation": dispatch the pr-triage subagent for it ` +
    'before acting, and follow the drive-pr skill for what to do with its findings.';
}
