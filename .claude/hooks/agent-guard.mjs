// agent-guard: PreToolUse hook for the subagents in .claude/agents/. It turns the scope rules
// their prompts state into checks the harness enforces, so a subagent that drifts is stopped
// before the main session has to catch it in diff review. It guards against accidents, not a
// determined bypass: diff review of every subagent's changes stays the real gate.
//
//   node .claude/hooks/agent-guard.mjs <mode>     (hook input JSON on stdin)
//
// Modes:
//   tests-only  Edit/Write may only touch *.test.ts files (coverage-filler).
//   lint-fix    Edit/Write may not touch config, CI, migrations, .claude/ or token crypto, and
//               may not silence a finding with eslint-disable or @ts-ignore (lint-docs-fixer).
//   bash        Bash may not change git state, install packages, call gh (read-only `gh api` GETs
//               are fine: cloud sessions have no GitHub MCP tools), edit files in place or
//               redirect output into the project (every subagent).
//   auto        Wired in .claude/settings.json for every Bash and file-edit call. Applies the
//               rules above to calls made by one of this repo's subagents, found from the
//               `agent_type` the hook input carries, and lets the main session and other agents
//               through. The `hooks:` blocks in .claude/agents/*.md are not applied to subagents
//               in cloud sessions (#1400), so this is what actually enforces the scopes there.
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
const GIT = String.raw`\bgit(?:\s+(?:-[Cc]\s*\S+|--(?:git-dir|work-tree|namespace)\s+\S+|--[\w-]+(?:=\S+)?|-[pP]))*\s+`;

// Subcommands that change the repository; `stash list|show` and `worktree list` only read.
const GIT_MUTATING = String.raw`commit|push|checkout|switch|reset|rebase|merge|cherry-pick|revert|clean|add|rm|mv|apply|am|tag|restore|stash(?:\s+(?:push|pop|drop|apply|save|clear|branch|create|store))?(?!\s+(?:list|show))|worktree\s+(?:add|remove|move|prune|lock|unlock|repair)`;

const BASH_RULES = [
  [new RegExp(`${GIT}(?:${GIT_MUTATING})\\b`), 'changes git state'],
  [new RegExp(`${GIT}branch\\s+-[dDmMfc]`), 'changes git state'],
  [/\bnpm\s+(?:install|i|ci|uninstall|update|add)\b/, 'changes node_modules'],
  [/\bsed\s+(?:-\S+\s+)*-[a-zA-Z]*i/, 'edits a file in place'],
  [/(?:^|[\s;&|(])(?:rm|mv|tee)\s/, 'deletes, moves or writes files'],
  [/--fix\b/, 'rewrites files with --fix'],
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
 * Checks a Bash command for anything that changes the repository, its packages or GitHub.
 * @param command the Bash command line
 */
function checkBash(command) {
  const bare = stripQuotes(command);
  checkGh(bare);
  for (const [re, what] of BASH_RULES) {
    if (re.test(bare)) block(`this command ${what}. Subagents leave that to the main session; edit files with the Edit tool.`);
  }
  for (const match of bare.matchAll(/\d*>>?\s*([^\s;&|)]+)/g)) {
    const target = match[1] ?? '';
    if (!/^(?:&|\/dev\/null$|\/tmp\/)/.test(target)) block(`redirecting output to ${target} writes a file. Read output directly, or write to /tmp/.`);
  }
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

const mode = process.argv[2];
const hookInput = readHookInput();
const { tool_name: toolName, tool_input: input = {} } = hookInput;

let effectiveMode = mode;
let editScope = mode;
if (mode === 'auto') {
  // The main session and agents this repo doesn't scope carry no (known) agent_type: let them through.
  if (!Object.hasOwn(AGENT_SCOPES, String(hookInput.agent_type ?? ''))) process.exit(0);
  effectiveMode = 'bash';
  editScope = AGENT_SCOPES[hookInput.agent_type] ?? null;
}

if (toolName === 'Bash' && effectiveMode === 'bash') checkBash(String(input.command ?? ''));
if (EDIT_TOOLS.includes(toolName) && (editScope === 'tests-only' || editScope === 'lint-fix')) {
  checkFileEdit(editScope, input);
}
process.exit(0);
