// list-sub-issues: one line per sub-issue of a parent issue (number, state, title, dependencies and
// whether they're closed, and the merged PR that closed it), so picking the next part doesn't need
// every sub-issue body in context. See step 1 of SKILL.md next to this file.
//
//   node .claude/skills/work-sub-issue/list-sub-issues.mjs <parent> [--from-file <saved.json>] [--repo owner/name]
//
// By default it reads through `gh api search/issues`: issues
// whose body mentions #<parent>, kept only when GitHub says <parent> is their parent, then merged PRs
// that mention those numbers, for the "Closes #N" link. A sub-issue whose body never mentions its
// parent isn't found that way, so the script prints how many it found: compare that with the parent's
// `sub_issues_summary.total`, and when they differ, save `issues/<parent>/sub_issues?per_page=100`
// (or the GitHub MCP `get_sub_issues` result) to a file and pass it with --from-file (bodies are parsed here, not read into the session).

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildContext, formatLine, outsideDependencies, partOf } from './sub-issue-format.mjs';
import { parseClosingRefs } from './sub-issue-parsers.mjs';

const DEFAULT_REPO = 'Battle-Cattle/BCUK-Bot-4';

/** Search allows five boolean operators, so at most five numbers per OR'd PR query. */
const PR_QUERY_BATCH = 5;

/**
 * Runs one read-only `gh api` search and returns every result page's items.
 * @param endpoint - The search endpoint, e.g. `search/issues`.
 * @param query - The search query string.
 * @returns The `items` of every page.
 */
function ghSearch(endpoint, query) {
  const out = execFileSync('gh', ['api', '-X', 'GET', endpoint, '-f', `q=${query}`, '-f', 'per_page=100', '--paginate', '--jq', '.items[]'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Reads saved sub-issues (the REST `sub_issues` reply or a GitHub MCP `get_sub_issues` result): a JSON array of issues, or that array wrapped in
 * the tool-result envelope (`[{ type: 'text', text: '[…]' }]`).
 * @param file - Path of the saved result.
 * @returns The issues.
 */
async function readSavedSubIssues(file) {
  let data = JSON.parse(await readFile(file, 'utf8'));
  if (Array.isArray(data) && data[0]?.type === 'text') data = JSON.parse(data.map((d) => d.text).join(''));
  if (!Array.isArray(data)) throw new Error(`${file}: expected a JSON array of issues`);
  return data;
}

/**
 * Finds the sub-issues of a parent through search, keeping only those GitHub links to that parent.
 * @param repo - `owner/name` of the repository.
 * @param parent - The parent issue number.
 * @returns The sub-issues found.
 */
function searchSubIssues(repo, parent) {
  const suffix = `/repos/${repo}/issues/${parent}`.toLowerCase();
  return ghSearch('search/issues', `repo:${repo} is:issue in:body "#${parent}"`)
    .filter((i) => i.parent_issue_url?.toLowerCase().endsWith(suffix));
}

/**
 * Looks up, for each closed sub-issue, the merged PR whose body closes it, and failing that a merged
 * PR that only mentions it (a part closed by hand after a PR that covered several parts). Searches
 * in batches.
 * @param repo - `owner/name` of the repository.
 * @param numbers - The closed sub-issue numbers.
 * @returns `{ closedBy, mentionedBy }`: issue number to PR number for each kind of match.
 */
function findClosingPrs(repo, numbers) {
  const closedBy = new Map();
  const mentionedBy = new Map();
  for (let i = 0; i < numbers.length; i += PR_QUERY_BATCH) {
    const batch = numbers.slice(i, i + PR_QUERY_BATCH);
    const terms = batch.map((n) => `"#${n}"`).join(' OR ');
    for (const pr of ghSearch('search/issues', `repo:${repo} is:pr is:merged in:body ${terms}`)) {
      const closes = parseClosingRefs(pr.body);
      for (const n of batch) {
        const mentioned = new RegExp(`#${n}\\b`).test(pr.body ?? '');
        if (closes.includes(n) && !closedBy.has(n)) closedBy.set(n, pr.number);
        else if (mentioned && !mentionedBy.has(n)) mentionedBy.set(n, pr.number);
      }
    }
  }
  return { closedBy, mentionedBy };
}

/**
 * Looks up the state of issues that aren't among the sub-issues. One that can't be read is left
 * out, so it prints as `?` and still counts as waiting.
 * @param repo - `owner/name` of the repository.
 * @param numbers - The issue (or pull request) numbers.
 * @returns Issue number to `open` or `closed`.
 */
function findStates(repo, numbers) {
  const states = new Map();
  for (const n of numbers) {
    try {
      const out = execFileSync('gh', ['api', `repos/${repo}/issues/${n}`, '--jq', '.state'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      states.set(n, out.trim());
    } catch (err) {
      console.error(`state of #${n} not looked up (gh failed: ${err.message.split('\n')[0]})`);
    }
  }
  return states;
}

/**
 * Reads the command line.
 * @param argv - The arguments after the script path.
 * @returns `{ parent, repo, fromFile }`.
 */
function parseArgs(argv) {
  const opts = { parent: null, repo: DEFAULT_REPO, fromFile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') opts.repo = argv[++i];
    else if (argv[i] === '--from-file') opts.fromFile = argv[++i];
    else opts.parent = Number(argv[i].replace(/^#/, ''));
  }
  if (!Number.isInteger(opts.parent) || opts.parent <= 0) {
    throw new Error('usage: node .claude/skills/work-sub-issue/list-sub-issues.mjs <parent> [--from-file <saved.json>] [--repo owner/name]');
  }
  return opts;
}

/**
 * Entry point: lists the parent's sub-issues, one line each, with a count to check against the parent.
 * @returns Resolves once printed.
 */
async function main() {
  const { parent, repo, fromFile } = parseArgs(process.argv.slice(2));
  const issues = fromFile ? await readSavedSubIssues(fromFile) : searchSubIssues(repo, parent);
  const closed = issues.filter((i) => i.state === 'closed').map((i) => i.number);
  let prs;
  try {
    prs = findClosingPrs(repo, closed);
  } catch (err) {
    console.error(`closing PRs not looked up (gh search failed: ${err.message.split('\n')[0]})`);
  }
  const ctx = buildContext(issues, prs);
  for (const [n, state] of findStates(repo, outsideDependencies(issues))) ctx.states.set(n, state);
  const order = (i) => partOf(i) ?? i.number;
  for (const issue of [...issues].sort((a, b) => order(a) - order(b))) console.log(formatLine(issue, ctx));
  console.log(`${issues.length} sub-issue(s) of #${parent}, ${closed.length} closed${fromFile ? '' : ' (found by search: compare with the parent\'s sub_issues_summary.total)'}`);
}

// Run only from the command line.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
