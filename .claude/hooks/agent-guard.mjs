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
// The git and gh rules live in agent-guard-git.mjs and agent-guard-gh.mjs (pure: they return a
// reason, this file blocks).
//
// Accepted limits (#1460): every rule reads the command with quoted strings removed (`stripQuotes`), so a
// whole quoted argument is invisible to it. Most git rules fail closed on that (`git branch "-D" x` and
// `git stash "drop"` are still refused, because what is left isn't a plain list), but the rules that look for a
// forbidden option can't see it: `git diff "--output=x"` passes, and so does a flag held in a variable
// (`O=--output=x; git diff $O`) or built by a command substitution. Reading quoted tokens
// instead would make `grep "git" file` or `grep "rm" file` look like a git or rm command, and the guard is for
// accidents (a subagent writing a quoted flag by mistake is not one), so the limit stays; the test "accepts a quoted
// or variable-held flag" pins it, so changing it is a decision, not a drift.
// The same goes for `tee`: it is found by name, so `/usr/bin/tee /x` and `tee -- -x` (a file called `-x`) pass, while
// a quoted target (`tee "/tmp/a"`) is refused, because the empty token fails closed.
//
// Heredocs (#1464): the body of `cat > /tmp/x <<'EOF'` is text, so it is removed before the rules run, and the
// command line around the `<<` (the redirect target) is still checked. A body fed to a shell or interpreter
// (`bash <<EOF`, `python3 - <<EOF`, `node`, `perl`, `ruby`, `php`, `source`, `eval`, `ssh`) runs, so it is kept and scanned.
// An interpreter missing from that list (HEREDOC_RUNNERS) gets its body treated as text: an accepted limit, in the
// same class as the quoted-text one above; the tests "ignores a heredoc body that is only text" and "still scans a
// heredoc body that a shell or interpreter runs" pin both sides.
//
// Exit 2 blocks the tool call; Claude Code shows the subagent the stderr message.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ghBlockReason } from './agent-guard-gh.mjs';
import { gitBlockReason } from './agent-guard-git.mjs';

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();

// Paths lint-docs-fixer must leave to the main session (CLAUDE.md "Delegation").
const LINT_FIX_PROTECTED = [
  /^migrations\//, /^\.github\//, /^\.claude\//, /^package(-lock)?\.json$/, /^tsconfig[^/]*$/,
  /^eslint\.config\.js$/, /^vitest[^/]*$/, /^knip\.json$/, /^src\/shared\/crypto\.ts$/,
];

const SILENCERS = /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck/;

// Shell wrappers that run a string as a command: stripQuotes hides their payload from every rule.
const SHELL_WRAPPERS = /(?:^|[\s;&|(])(?:(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-\w*c\b|eval\b)/;

const BASH_RULES = [
  [/\bnpm\s+(?:install|i|ci|uninstall|update|add)\b/, 'changes node_modules'],
  [/\bsed\s+(?:-\S+\s+)*-[a-zA-Z]*i/, 'edits a file in place'],
  [/(?:^|[\s;&|(])(?:rm|mv)\s/, 'deletes or moves files'],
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

/** A command that runs what it reads from stdin, so a heredoc fed to it is a script, not text (shells, interpreters, `source`, `eval`, `ssh`). */
const HEREDOC_RUNNERS = /(?:^|[\s;&|(])(?:(?:ba|z|da|k)?sh|ssh|python[\d.]*|node|deno|bun|perl|ruby|php|source|eval)\b/;

/**
 * Removes heredoc bodies, so notes or a script written with `cat > /tmp/x <<'EOF'` aren't read as
 * commands (#1464). A body fed to a shell or interpreter (`bash <<EOF`, `python3 - <<EOF`) is kept,
 * because that text runs. The command line around the `<<` stays, so the redirect target is still checked.
 * @param command the Bash command line
 * @returns the command with the text of each heredoc that only feeds a file or a plain command replaced by `<<heredoc`
 */
function stripHeredocs(command) {
  return command.replace(/(?<!<)<<(?!<)-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g, (match, _quote, _tag, rest, offset) => {
    const header = command.slice(command.lastIndexOf('\n', offset - 1) + 1, offset) + rest;
    return HEREDOC_RUNNERS.test(header) ? match : `<<heredoc${rest}`;
  });
}

/**
 * Removes heredoc bodies and quoted strings so a pattern inside them (grep "git push") isn't read as a command.
 * @param command the Bash command line
 * @returns the command with the contents of '…' and "…" removed, after the heredoc bodies that are only text
 */
function stripQuotes(command) {
  return stripHeredocs(command).replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * Checks one place a command writes to: only /dev/null, /tmp and the scratchpad are allowed.
 * @param target the path written to, as it appears in the command
 * @param scratchpad the session's scratchpad directory from the hook input, or empty
 * @param how what writes there ("redirecting output to", "tee writes to"), for the message
 */
function checkWriteTarget(target, scratchpad, how) {
  if (target.startsWith('&') || target === '/dev/null') return;
  if (/[$`]/.test(target)) {
    block(`${how} ${target} uses a variable the guard can't expand. Write to the literal path (/tmp/... or the scratchpad directory).`);
  }
  const resolved = path.posix.normalize(target);
  const roots = ['/tmp/', ...(scratchpad ? [`${path.posix.normalize(scratchpad).replace(/\/$/, '')}/`] : [])];
  if (!roots.some((root) => resolved.startsWith(root))) {
    block(`${how} ${target} writes a file. Read output directly, or write to /tmp/ or the scratchpad directory.`);
  }
}

/**
 * Checks where a Bash command writes through `>`, `>>` and `tee`: the same places for both (#1461).
 * @param bare the Bash command line with quoted strings removed
 * @param scratchpad the session's scratchpad directory from the hook input, or empty
 */
function checkRedirects(bare, scratchpad) {
  for (const match of bare.matchAll(/\d*>>?\s*([^\s;&|)]+)/g)) checkWriteTarget(match[1] ?? '', scratchpad, 'redirecting output to');
  for (const match of bare.matchAll(/(?:^|[\s;&|(])tee\b([^;&|)\n]*)/g)) {
    for (const target of (match[1] ?? '').split(/\s+/).filter((token) => token && !token.startsWith('-'))) {
      checkWriteTarget(target, scratchpad, 'tee writing to');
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
  const reason = ghBlockReason(bare) ?? gitBlockReason(bare);
  if (reason) block(reason);
  for (const [re, what] of BASH_RULES) {
    if (re.test(bare)) block(`this command ${what}. Subagents leave that to the main session; edit files with the Edit tool.`);
  }
  checkRedirects(bare, scratchpad);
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
