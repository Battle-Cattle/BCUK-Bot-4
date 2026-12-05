// status: one-call state of a pull request for drive-pr and pr-triage.
//
//   node .claude/skills/drive-pr/status.mjs <pr-number>
//
// Prints the head sha, each check's state, unresolved review threads, CodeRabbit's Merge Risk line
// and the commit it covers, and the commit Qlty's latest report is for, marking any comment that
// covers an older commit as STALE. Reads through `gh api` (REST); `summarize` and `render` are pure
// so selftest.mjs runs them on recorded fixtures with no network.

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
  const m = /\*\*Merge Risk:\*\*\s*\*{0,2}\s*(?:\S+\s+)?(Low|Moderate|High|Critical)\*{0,2}\s*·\s*up to\s*`([0-9a-f]{5,40})`/i.exec(body);
  return m ? { level: m[1], sha: m[2] } : null;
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
 * @param raw the head sha `head`, the `checkRuns` array, the `threads` array and the issue `comments`
 * @returns the head sha, check states, unresolved threads, CodeRabbit's Merge Risk and Qlty's commit
 */
export function summarize({ head, checkRuns, threads, comments }) {
  const coderabbit = comments.filter((c) => c.user?.login === CODERABBIT);
  const risk = coderabbit.map((c) => parseMergeRisk(c.body)).findLast(Boolean) ?? null;
  const limited = coderabbit.some((c) => /Review limit reached/i.test(c.body));
  const qltyCommit = comments.filter((c) => c.user?.login === QLTY).map((c) => parseQltyCommit(c.body)).findLast(Boolean) ?? null;
  return {
    head,
    checks: checkRuns.map((r) => ({ name: r.name, state: r.status === 'completed' ? (r.conclusion ?? 'unknown') : r.status })),
    threads: threads.filter((t) => !t.resolved).map((t) => ({ path: t.path, line: t.line, outdated: t.outdated })),
    coderabbit: { risk: risk && { ...risk, stale: isStale(risk.sha, head) }, limited },
    qlty: { sha: qltyCommit, stale: isStale(qltyCommit, head) },
  };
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
  const { risk, limited } = s.coderabbit;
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
