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
// command line around the `<<` (the redirect target) is still checked. Only a plain text consumer (cat, tee, head,
// tail, wc, sort, uniq, grep, jq, diff, cut, tr, nl, fold, fmt, column, base64, xxd, md5sum, sha*sum) on a line with no
// pipe, chain or substitution has its body removed: a body fed to a shell, an interpreter, `awk`, `mysql`, a
// path-prefixed or piped runner, or any command not on that list is kept and scanned (so is a `<<` inside quotes, which
// opens no heredoc). Accepted limits, pinned by "accepts a script written from a heredoc and run later": text written
// to a file with `cat > /tmp/a.sh <<EOF` and run afterwards is not scanned, in the same class as the quoted-text limit
// above; the tests "ignores a heredoc body that is only text" and "still scans a heredoc body that anything but a text
// consumer reads" pin the rest.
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

/**
 * Commands that only read their stdin as text, so a heredoc fed to one is notes or data, never a script. Anything
 * else (a shell, an interpreter, `awk`, `mysql`, a command the guard has never heard of) keeps its body scanned.
 */
const HEREDOC_TEXT_CONSUMERS = /^\s*(?:\S*\/)?(?:cat|tee|head|tail|wc|sort|uniq|grep|jq|diff|cut|tr|nl|fold|fmt|column|base64|xxd|md5sum|sha\d*sum)(?=\s|$)/;

/** Anything that chains, pipes, backgrounds, substitutes or continues (a trailing backslash) a command on the line that opens a heredoc. */
const HEREDOC_CHAINING = /[;&|()`\\\n]|\$\(/;

/**
 * Tells whether the line opening a heredoc is one plain text command, so its body can be dropped.
 * @param before the text of the line before the `<<`
 * @param rest the text of the line after the heredoc tag (a redirect such as `> /tmp/x`, or nothing)
 * @returns true when the line is a single text consumer with no pipe, chain or substitution
 */
function feedsTextOnly(before, rest) {
  return HEREDOC_TEXT_CONSUMERS.test(before) && !HEREDOC_CHAINING.test(before) && !HEREDOC_CHAINING.test(rest);
}

/** A heredoc at the current position: its tag, the rest of its opening line and its body up to the closing tag line. */
const HEREDOC_AT = /<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\n|$)/y;

/**
 * Removes the body of each heredoc that only feeds text to a plain command, so notes or a script written with
 * `cat > /tmp/x <<'EOF'` aren't read as commands (#1464). The scan walks the command and skips quoted
 * strings, so a `<<` inside quotes opens nothing. A body is kept when its tag is unquoted (bash expands `$(…)` in it) or when it is fed to anything but a text consumer, because
 * that text may run, and the command line around the `<<` always stays, so the redirect target is still checked.
 * @param command the Bash command line
 * @returns the command with the body of each text-only heredoc replaced by `<<heredoc`
 */
function stripHeredocs(command) {
  let out = '';
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    const step = ch === "'" || ch === '"' ? quotedStep(command, i) : ch === '<' ? heredocStep(command, i) : null;
    out += step ? step.text : ch;
    i = step ? step.next : i + 1;
  }
  return out;
}

/**
 * Copies a quoted string through unchanged, so a `<<` inside it opens nothing.
 * @param command the Bash command line
 * @param open the index of the opening `'` or `"`
 * @returns the quoted text and the index just after it (the end of the command when it is never closed)
 */
function quotedStep(command, open) {
  const end = command[open] === "'" ? command.indexOf("'", open + 1) : closingDoubleQuote(command, open);
  const next = end === -1 ? command.length : end + 1;
  return { text: command.slice(open, next), next };
}

/**
 * Handles a `<`: drops the body of a heredoc that only feeds text to a plain command, and passes any other `<` on.
 * @param command the Bash command line
 * @param at the index of the `<`
 * @returns the replacement text and the index to resume from, or null when this `<` opens no heredoc
 */
function heredocStep(command, at) {
  if (command[at + 1] !== '<' || command[at + 2] === '<' || command[at - 1] === '<') return null;
  HEREDOC_AT.lastIndex = at;
  const m = HEREDOC_AT.exec(command);
  const before = command.slice(command.lastIndexOf('\n', at - 1) + 1, at);
  if (m && m[1] && feedsTextOnly(before, m[3] ?? '')) return { text: `<<heredoc${m[3]}`, next: at + m[0].length };
  return { text: '<<', next: at + 2 };
}

/**
 * Finds the quote that closes a double-quoted string, skipping backslash escapes.
 * @param command the Bash command line
 * @param open the index of the opening `"`
 * @returns the index of the closing `"`, or -1 when it is never closed
 */
function closingDoubleQuote(command, open) {
  for (let j = open + 1; j < command.length; j += 1) {
    if (command[j] === '\\') j += 1;
    else if (command[j] === '"') return j;
  }
  return -1;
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
