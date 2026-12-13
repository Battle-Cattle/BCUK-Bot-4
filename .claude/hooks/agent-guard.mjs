// agent-guard: PreToolUse hook for the subagents in .claude/agents/. It turns the scope rules
// their prompts state into checks the harness enforces, so a subagent that drifts is stopped
// before the main session has to catch it in diff review. It guards against accidents, not a
// determined bypass: diff review of every subagent's changes stays the real gate.
//
//   node .claude/hooks/agent-guard.mjs auto     (hook input JSON on stdin)
//
// This is the only enforcement of the subagent scopes: .claude/settings.json wires it for every
// Bash and file-edit call, and it applies the rules to calls made by one of this repo's
// subagents, found from the `agent_type` the hook input carries. The main session and other
// agents go through. The agent files carry no `hooks:` frontmatter on purpose (#1407): those
// blocks are not applied to subagents in cloud sessions (#1400), so a second copy would be
// untested and could drift from this one.
//
//   Bash        may not change git state (only read-only git verbs pass), install packages, call
//               gh (read-only `gh api` GETs are fine: cloud sessions have no GitHub MCP tools),
//               edit files in place, run a shell wrapper (`bash -c`, `eval`) or redirect output
//               into the project (every subagent). /tmp and the session's scratchpad directory
//               are writable.
//   tests-only  Edit/Write may only touch *.test.ts files (coverage-filler).
//   lint-fix    Edit/Write may not touch config, CI, migrations, .claude/ or token crypto, and
//               may not silence a finding with eslint-disable or @ts-ignore (lint-docs-fixer).
//
// Exit 2 blocks the tool call; Claude Code shows the subagent the stderr message.

import { readFileSync } from 'node:fs';
import path from 'node:path';

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();

// Paths lint-docs-fixer must leave to the main session (CLAUDE.md "Delegation").
const LINT_FIX_PROTECTED = [
  /^migrations\//, /^\.github\//, /^\.claude\//, /^package(-lock)?\.json$/, /^tsconfig[^/]*$/,
  /^eslint\.config\.js$/, /^vitest[^/]*$/, /^knip\.json$/, /^src\/shared\/crypto\.ts$/,
];

const SILENCERS = /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck/;

// `git` and any global options before the subcommand (-C <path>, -c <k=v>, --no-pager, --git-dir=...).
const GIT = String.raw`(?<![\w.-])git(?:[ \t]+(?:-[Cc][ \t]*\S+|--(?:git-dir|work-tree|namespace)[ \t]+\S+|--[\w-]+(?:=\S+)?|-[pP]))*[ \t]+`;

// Git subcommands a subagent may run: they only read (fetch updates remote-tracking refs and
// nothing in the working tree). Anything else, including a verb not listed here, is blocked, so a
// git writer nobody thought of is refused by default. `branch`, `stash`, `worktree`, `remote`,
// `config`, `tag`, `reflog` and `symbolic-ref` read or write depending on their arguments and have
// their own rule in GIT_ARGUMENT_RULES.
const GIT_READ_ONLY = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'ls-remote', 'rev-parse', 'rev-list', 'cat-file',
  'describe', 'merge-base', 'show-ref', 'for-each-ref', 'shortlog', 'whatchanged', 'diff-tree', 'diff-files', 'diff-index',
  'name-rev', 'count-objects', 'check-ignore', 'check-attr', 'fsck', 'fetch', 'version', 'help', 'range-diff', 'cherry',
  'verify-commit', 'verify-tag', 'show-branch', 'merge-tree', 'var',
]);

/**
 * Tells whether a `git branch` invocation only lists branches: no flag that creates, renames,
 * copies, deletes or reconfigures one, and no bare branch name to create.
 * @param rest the arguments after `git branch`, up to the next shell separator
 * @returns true when the call only lists
 */
function branchOnlyLists(rest) {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  const valueFlags = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--format', '--sort', '--list', '-l', '--abbrev']);
  for (const [i, token] of tokens.entries()) {
    if (token.startsWith('-')) {
      if (/^-[a-zA-Z]*[dDmMcCfuU]|^--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|track|no-track)\b/.test(token) && !valueFlags.has(token)) return false;
    } else if (!valueFlags.has(tokens[i - 1] ?? '')) {
      return false;
    }
  }
  return true;
}

// Per-subcommand check on the rest of the command, for verbs that only sometimes write. Each
// returns true when the call only reads. Anything not recognised as a read counts as a write.
const GIT_ARGUMENT_RULES = {
  branch: branchOnlyLists,
  stash: (rest) => /^\s*(?:list|show)\b/.test(rest),
  worktree: (rest) => /^\s*list\b/.test(rest),
  remote: (rest) => !/^\s*(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)\b/.test(rest),
  config: (rest) => rest.trim().split(/\s+/).filter(Boolean).length === 1 && !rest.trim().startsWith('-') || /(?:^|\s)(?:--get\S*|--list|-l|--show-origin|--show-scope)\b/.test(rest) && !/(?:^|\s)--(?:add|unset\S*|replace-all|edit|rename-section|remove-section)\b|(?:^|\s)-e\b/.test(rest),
  tag: (rest) => /^\s*(?:-l\b|--list\b|-n\d*\b|--contains\b|--points-at\b|--merged\b|--no-merged\b|$)/.test(rest),
  reflog: (rest) => !/^\s*(?:expire|delete|exists)\b/.test(rest),
  'symbolic-ref': (rest) => !/(?:^|\s)(?:-d|--delete)\b/.test(rest) && rest.trim().split(/\s+/).filter((a) => !a.startsWith('-')).length <= 1,
};

// Shell wrappers that run a string as a command: stripQuotes hides their payload from every rule.
const SHELL_WRAPPERS = /(?:^|[\s;&|(])(?:(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-\w*c\b|eval\b)/;

const BASH_RULES = [
  [/\bnpm\s+(?:install|i|ci|uninstall|update|add)\b/, 'changes node_modules'],
  [/\bsed\s+(?:-\S+\s+)*-[a-zA-Z]*i/, 'edits a file in place'],
  [/(?:^|[\s;&|(])(?:rm|mv|tee)\s/, 'deletes, moves or writes files'],
  [/--fix\b/, 'rewrites files with --fix'],
  [SHELL_WRAPPERS, 'runs a string through a shell wrapper (bash -c, sh -c, eval), which no rule can read'],
];

/**
 * Reads the hook input Claude Code sends on stdin.
 * @returns the parsed hook input: tool_name and tool_input of the call being checked
 */
function readHookInput() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Blocks the tool call with a message the subagent sees.
 * @param reason why the call is out of the subagent's scope and what to do instead
 */
function block(reason) {
  process.stderr.write(`Blocked by .claude/hooks/agent-guard.mjs: ${reason}\n`);
  process.exit(2);
}

/**
 * Turns a tool's file path into a path relative to the project root.
 * @param filePath absolute or relative path from the Edit/Write tool input
 * @returns the path relative to the project root with forward slashes, or null when it is outside the project
 */
function projectRelative(filePath) {
  const rel = path.relative(PROJECT_DIR, path.resolve(PROJECT_DIR, filePath)).split(path.sep).join('/');
  return rel.startsWith('../') || rel === '..' || path.isAbsolute(rel) ? null : rel;
}

/**
 * Collects the text an Edit or Write call would add to a file.
 * @param input the tool_input of the Edit or Write call
 * @returns the new content, joined when the call carries several edits
 */
function addedText(input) {
  const edits = Array.isArray(input.edits) ? input.edits.map((e) => e.new_string ?? '') : [];
  return [input.content, input.new_string, ...edits].filter((s) => typeof s === 'string').join('\n');
}

/**
 * Checks an Edit/Write call against the tests-only or lint-fix scope.
 * @param mode the guard mode named on the command line
 * @param input the tool_input of the call
 */
function checkFileEdit(mode, input) {
  const rel = projectRelative(String(input.file_path ?? input.notebook_path ?? ''));
  if (rel === null) block('the file is outside the project.');
  if (mode === 'tests-only' && !rel.endsWith('.test.ts')) {
    block(`${rel} is not a *.test.ts file. If the lines can't be covered without changing source, stop and report why.`);
  }
  if (mode === 'lint-fix') {
    if (LINT_FIX_PROTECTED.some((re) => re.test(rel))) block(`${rel} is config, CI, a migration or token crypto: leave it to the main session.`);
    if (SILENCERS.test(addedText(input))) block('silencing a finding (eslint-disable, @ts-ignore) is not a fix. Report it to the caller instead.');
  }
}

/**
 * Removes quoted strings so a pattern inside quotes (grep "git push") isn't read as a command.
 * @param command the Bash command line
 * @returns the command with the contents of '…' and "…" removed
 */
function stripQuotes(command) {
  return command.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * Checks the git invocations in a Bash command against the read-only allow-list.
 * @param bare the Bash command line with quoted strings removed
 */
function checkGit(bare) {
  for (const match of bare.matchAll(new RegExp(`${GIT}([a-z][\\w-]*)([^;&|\\n]*)`, 'g'))) {
    const verb = match[1] ?? '';
    const rule = Object.hasOwn(GIT_ARGUMENT_RULES, verb) ? GIT_ARGUMENT_RULES[verb] : undefined;
    const readOnly = rule ? rule(match[2] ?? '') : GIT_READ_ONLY.has(verb);
    if (!readOnly) block(`\`git ${verb}${(match[2] ?? '').trim() ? ' …' : ''}\` changes git state, or isn't on the read-only list. Subagents only run read-only git commands (status, diff, log, show, fetch and the like); the main session does the rest.`);
  }
}

/**
 * Checks where a Bash command redirects its output: only /dev/null, /tmp and the scratchpad.
 * @param bare the Bash command line with quoted strings removed
 * @param scratchpad the session's scratchpad directory from the hook input, or empty
 */
function checkRedirects(bare, scratchpad) {
  for (const match of bare.matchAll(/\d*>>?\s*([^\s;&|)]+)/g)) {
    const target = match[1] ?? '';
    if (target.startsWith('&') || target === '/dev/null') continue;
    if (/[$`]/.test(target)) {
      block(`redirecting output to ${target} uses a variable the guard can't expand. Write to the literal path (/tmp/... or the scratchpad directory).`);
    }
    const resolved = path.posix.normalize(target);
    const roots = ['/tmp/', ...(scratchpad ? [`${path.posix.normalize(scratchpad).replace(/\/$/, '')}/`] : [])];
    if (!roots.some((root) => resolved.startsWith(root))) {
      block(`redirecting output to ${target} writes a file. Read output directly, or write to /tmp/ or the scratchpad directory.`);
    }
  }
}

/**
 * Checks a Bash command for anything that changes the repository, its packages or GitHub.
 * @param command the Bash command line
 * @param scratchpad the session's scratchpad directory from the hook input, or empty
 */
function checkBash(command, scratchpad) {
  const bare = stripQuotes(command);
  checkGh(bare);
  checkGit(bare);
  for (const [re, what] of BASH_RULES) {
    if (re.test(bare)) block(`this command ${what}. Subagents leave that to the main session; edit files with the Edit tool.`);
  }
  checkRedirects(bare, scratchpad);
}

/**
 * Checks any `gh` use in a Bash command: only read-only `gh api` calls are allowed, because the
 * main session does the GitHub writes. gh takes the last method flag it is given and sends a POST
 * when a field or input is present without one, so those are what is checked; a GET may carry
 * -f/-F fields (they become the query).
 * @param bare the Bash command line with quoted strings removed
 */
function checkGh(bare) {
  for (const match of bare.matchAll(/\bgh\s+(\S+)/g)) {
    if (match[1] !== 'api') block('this command calls GitHub through gh. Only read-only `gh api` calls are allowed; the main session does the rest.');
  }
  for (const segment of bare.split(/[;&|\n]/)) checkGhApi(segment);
}

/**
 * Checks one `gh api` invocation. Its method comes only from the flags in the same segment, so a
 * later `gh api -X GET` can't vouch for an earlier write in the same command line.
 * @param segment one command between shell separators (; && || | & or a newline)
 */
function checkGhApi(segment) {
  if (!/\bgh\s+api\b/.test(segment)) return;
  const methods = [...segment.matchAll(/(?:\s-X\s*|\s--method[\s=])(\S+)/g)].map((m) => m[1] ?? '');
  const method = methods.at(-1);
  if (method !== undefined && !/^[A-Za-z]+$/.test(method)) {
    block('gh api needs a literal method (`-X GET`): a quoted or variable method can\'t be checked.');
  }
  if (method !== undefined && method.toUpperCase() !== 'GET') block(`gh api -X ${method.toUpperCase()} writes to GitHub. Report what needs changing to the caller instead.`);
  if (method === undefined && /\s(?:-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(segment)) {
    block('gh api with -f, -F or --input is a POST (add `-X GET` for a query). Writes to GitHub are for the main session.');
  }
}

/** The repo's subagents and which file-edit scope each has (all of them get the Bash rules). */
const AGENT_SCOPES = {
  'acceptance-checker': null,
  advisor: null,
  'issue-gardener': null,
  'pr-triage': null,
  'coverage-filler': 'tests-only',
  'lint-docs-fixer': 'lint-fix',
};

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

const hookInput = readHookInput();
const { tool_name: toolName, tool_input: input = {} } = hookInput;

// The main session and agents this repo doesn't scope carry no (known) agent_type: let them through.
if (!Object.hasOwn(AGENT_SCOPES, String(hookInput.agent_type ?? ''))) process.exit(0);
const editScope = AGENT_SCOPES[hookInput.agent_type] ?? null;

if (toolName === 'Bash') checkBash(String(input.command ?? ''), String(hookInput.scratchpad_dir ?? ''));
if (EDIT_TOOLS.includes(toolName) && editScope !== null) checkFileEdit(editScope, input);
process.exit(0);
