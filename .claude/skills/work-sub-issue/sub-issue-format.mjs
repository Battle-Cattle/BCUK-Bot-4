// Formatting for list-sub-issues.mjs: one line per sub-issue, with its dependencies and how it stands.

import { parseDependsOn } from './sub-issue-parsers.mjs';

/**
 * The "n" of an "n/N" part number in a title.
 * @param issue - A sub-issue.
 * @returns The part number, or null when the title has none.
 */
export function partOf(issue) {
  const part = /\b(\d+)\/\d+\b/.exec(issue.title);
  return part ? Number(part[1]) : null;
}

/**
 * Builds what formatLine needs to know about the sub-issues around one.
 * @param issues - Every sub-issue listed.
 * @param prs - `{ closedBy, mentionedBy }` from findClosingPrs (empty maps when not looked up).
 * @returns `{ states, parts, closedBy, mentionedBy }`: issue number to state, part number to issue number, and the PR maps.
 */
export function buildContext(issues, prs = { closedBy: new Map(), mentionedBy: new Map() }) {
  const parts = new Map(issues.filter((i) => partOf(i) !== null).map((i) => [partOf(i), i.number]));
  return { states: new Map(issues.map((i) => [i.number, i.state])), parts, ...prs };
}

/**
 * The dependencies no listed sub-issue accounts for, whose state has to be looked up.
 * @param issues - Every sub-issue listed.
 * @returns Their issue numbers, ascending without duplicates.
 */
export function outsideDependencies(issues) {
  const listed = new Set(issues.map((i) => i.number));
  const referenced = issues.filter((i) => i.state !== 'closed').flatMap((i) => parseDependsOn(i.body).issues);
  return [...new Set(referenced.filter((n) => !listed.has(n)))].sort((a, b) => a - b);
}

/**
 * The status after the dependencies for a closed sub-issue.
 * @param issue - The closed sub-issue (`number`, `state_reason`?).
 * @param ctx - From buildContext.
 * @returns E.g. `closed by PR #1100`, `closed as not planned`.
 */
function closedStatus(issue, ctx) {
  if (issue.state_reason === 'not_planned') return 'closed as not planned';
  if (ctx.closedBy.has(issue.number)) return `closed by PR #${ctx.closedBy.get(issue.number)}`;
  if (ctx.mentionedBy.has(issue.number)) return `closed by hand; merged PR #${ctx.mentionedBy.get(issue.number)} mentions it`;
  return 'closing PR not found';
}

/**
 * The status after the dependencies for an open sub-issue.
 * @param issue - The open sub-issue (`issue_dependencies_summary`?).
 * @param deps - Its dependencies as issue numbers.
 * @param ctx - From buildContext.
 * @returns `ready`, `waiting on a dependency` or a GitHub dependency-link note.
 */
function openStatus(issue, deps, ctx) {
  if (deps.some((n) => ctx.states.get(n) !== 'closed')) return 'waiting on a dependency';
  const nativeBlocks = issue.issue_dependencies_summary?.blocked_by ?? 0;
  return nativeBlocks > 0 ? `blocked by ${nativeBlocks} open GitHub dependency link(s)` : 'ready';
}

/**
 * Formats one sub-issue as a single line, resolving part-number dependencies to sibling issues.
 * @param issue - The sub-issue (`number`, `state`, `state_reason`?, `title`, `body`, `issue_dependencies_summary`?).
 * @param ctx - From buildContext.
 * @returns The line, e.g. `#1074 open   Dashboard refresh 4/13: … | deps: none | ready`.
 */
export function formatLine(issue, ctx) {
  const { issues, parts } = parseDependsOn(issue.body);
  const unresolved = parts.filter((p) => !ctx.parts.has(p)).map((p) => `part ${p} ?`);
  const deps = [...new Set([...issues, ...parts.filter((p) => ctx.parts.has(p)).map((p) => ctx.parts.get(p))])].sort((a, b) => a - b);
  const listed = [...deps.map((n) => `#${n} ${ctx.states.get(n) ?? '?'}`), ...unresolved];
  const status = issue.state === 'closed' ? closedStatus(issue, ctx) : openStatus(issue, deps, ctx);
  return `#${issue.number} ${issue.state.padEnd(6)} ${issue.title} | deps: ${listed.length ? listed.join(', ') : 'none'} | ${status}`;
}
