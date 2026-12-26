// workflow-guard: hooks for the main session that turn CLAUDE.md's "before you commit / push /
// leave draft" rules into checks the harness runs on every matching tool call, so a step can't
// be skipped by misjudging whether it applies. The markers it checks are kept by
// workflow-state.mjs; see that file for how each one is recorded.
//
//   node .claude/hooks/workflow-guard.mjs pre      PreToolUse: Bash, create_pull_request, update_pull_request
//   node .claude/hooks/workflow-guard.mjs notify   PostToolUse: ReadNotifications
//
// pre blocks (exit 2, the reason on stderr):
//   git commit                     unless precommit.mjs passed on exactly the current working tree
//   git push                       unless a full (not --quick) precommit run passed on exactly the working tree
//   git push, create_pull_request  unless the advisor was consulted about the branch's current diff
//                                  to a migration, startup, auth middleware or token crypto file
//   leaving draft                  unless acceptance-checker ran on the current HEAD (create_pull_request
//                                  without draft: true, or update_pull_request with draft: false)
//   resolving a review thread      always: the reviewer (CodeRabbit, Qlty or a person) closes its own thread
// The last three apply both to the GitHub MCP tools and to the matching `gh api` calls in Bash (workflow-guard-gh.mjs),
// which is all a cloud session has: POST …/pulls, …/ccr/ready_for_review, PATCH …/pulls/N with draft=false and
// …/ccr/comments/N/resolve. A `gh api` create counts as a draft only with a literal draft=true field and no --input
// (gh then leaves fields out of the body). They are checked
// against the session's folder, whatever `cd` the line holds, since the call names its repository itself.
// notify adds a reminder to dispatch pr-triage when PR activity arrives; it never blocks (the rules are in workflow-guard-notify.mjs). It skips echoes of the
// session's own comments (author = CLAUDE_GITHUB_USER or the `gh` user), bots' in-place comment edits, CodeRabbit's
// skip notices and addressed marks, Qlty's 100% diff coverage comment (a batch of only rate limits asks for a wake-up), Qlty's no-coverage-change comment, check_suite.completed (sent only when nothing failed), a PR going back to
// draft and a ready_for_review that follows a recorded acceptance check on HEAD. A skip or
// no-change phrase counts only in the comment body and only when the body holds no review section, rate limit or coverage
// loss; a check_suite.completed whose payload carries a failing conclusion still gets the reminder.
// A commit or push is recognised through `git` options (`--no-pager`, `-c x=y`, `-C dir`, `--git-dir=x`) and an absolute
// path to git, after a quoted or unquoted `cd` or `-C`; a folder that is no repository (one held in a variable) is
// checked as the session's folder. The commit and push rules apply only to a repository holding the precommit
// script, so clones of sibling repositories keep their own rules. One written inside bash -c, sh -c or eval is not (quoted text is stripped so a quoted "git commit" isn't read as one).
//
// A git or filesystem error lets the call through: the guard must never wedge a session over a
// broken check. The person running the session can turn it off with CLAUDE_WORKFLOW_GUARD=off in
// Claude Code's own environment (a Bash command can't set it for the hook).

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { advisorScope, git, markerCovers, readMarker, worktreeTree } from './workflow-state.mjs';
import { folderUnsure, gitFolders } from './workflow-guard-folder.mjs';
import { ghPullActions } from './workflow-guard-gh.mjs';
import { triageReminder } from './workflow-guard-notify.mjs';

const PRECOMMIT_SCRIPT = '.claude/skills/precommit/precommit.mjs';
const PRECOMMIT = `node ${PRECOMMIT_SCRIPT}`;
const RECORD = 'node .claude/hooks/workflow-state.mjs record';

/**
 * Reads the hook input Claude Code sends on stdin.
 * @returns the parsed hook input: tool_name, tool_input, tool_response and cwd of the call
 */
function readHookInput() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Blocks the tool call with a message the session sees.
 * @param reason what is missing and how to do it
 */
function block(reason) {
  process.stderr.write(`Blocked by .claude/hooks/workflow-guard.mjs: ${reason}\n`);
  process.exit(2);
}

/**
 * Removes heredoc bodies, so text written to a file isn't read as a command.
 * @param command the Bash command line
 * @returns the command with each heredoc body replaced by `<<heredoc`; the rest of its opening line stays
 */
function stripHeredocBodies(command) {
  return command.replace(/<<-?\s*\\?(['"]?)([\w-]+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, '<<heredoc$3');
}

/**
 * Removes heredoc bodies and quoted strings, so text written to a file or passed as a commit
 * message or grep pattern ("git push") isn't read as a command.
 * @param command the Bash command line
 * @returns the command without heredoc bodies and with the contents of '…' and "…" removed
 */
function stripQuotes(command) {
  return stripHeredocBodies(command)
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

/**
 * What may sit between `git` and its subcommand: `-c name=value`, `-C dir`, the short `-p`/`-P`, `--no-pager` and other
 * long options (`--git-dir=x`, `--work-tree=x`), with a value either joined by `=` or, for the five that take one
 * (`--git-dir`, `--work-tree`, `--namespace`, `--exec-path`, `--config-env`), after a space.
 */
const GIT_OPTIONS = String.raw`(?:\s+(?:-[Cc]\s+\S+|-[pP](?![\w-])|--(?:git-dir|work-tree|namespace|exec-path|config-env)\s+\S+|--[\w-]+(?:=\S+)?))*`;
/** `git` as a command word, with an optional path before it (`/usr/bin/git`). */
const GIT_WORD = String.raw`(?:\S*/)?git`;

/**
 * Commands that may come before a commit or push on the same command line: they change neither
 * the files nor the commits the hook checks (`git add` only stages what is already there).
 */
const SAFE_BEFORE = new RegExp(String.raw`^\s*(?:cd(?:\s+-[\w-]*)?\s+\S+|${GIT_WORD}${GIT_OPTIONS}\s+(?:add|status|diff|log|fetch|show|rev-parse)\b[^\n]*)?\s*$`);

/**
 * Finds a git subcommand in a Bash command line, with the folder it runs in.
 * @param command the Bash command line
 * @param subcommand commit or push
 * @param cwd the folder the command starts in
 * @returns where each run of the subcommand happens, whether those folders are unsure, and whether anything before it on the line could change
 *   the files or commits (the hook sees the state before the whole line runs); null when the
 *   command doesn't run it
 */
function findGitCommand(command, subcommand, cwd) {
  const bare = stripQuotes(command);
  const re = new RegExp(String.raw`(^|[\s;&|(])${GIT_WORD}${GIT_OPTIONS}\s+${subcommand}(?![\w-])`);
  const match = re.exec(bare);
  if (!match) return null;
  const before = bare.slice(0, match.index + (match[1] ?? '').length);
  const unsafeBefore = before.split(/&&|\|\||[;|\n(]/).some((part) => !SAFE_BEFORE.test(part));
  const folders = gitFolders(stripHeredocBodies(command), subcommand, cwd);
  // Only what comes before the last run can move it: a pipe after `git push` changes no folder.
  const last = [...bare.matchAll(new RegExp(re, 'g'))].at(-1) ?? match;
  return { folders, unsure: folderUnsure(bare.slice(0, last.index + (last[1] ?? '').length)), unsafeBefore };
}

/**
 * Finds the top folder of the repository a folder is in.
 * @param dir the folder
 * @returns the top folder, or null when the folder is missing or in no repository
 */
function repoRoot(dir) {
  try {
    return git(['rev-parse', '--show-toplevel'], { cwd: dir });
  } catch {
    return null;
  }
}

/**
 * Says whether a repository is this project: it holds the precommit script, or some commit on any of its refs did, so
 * that a checkout or branch without the file is still checked.
 * @param root the repository's top folder
 * @returns true when the commit and push rules apply to it
 */
function isThisProject(root) {
  if (existsSync(path.join(root, PRECOMMIT_SCRIPT))) return true;
  try {
    return git(['log', '--all', '-1', '--format=%h', '--', PRECOMMIT_SCRIPT], { cwd: root }) !== '';
  } catch {
    return true;
  }
}

/**
 * Picks the repository a commit or push is checked against. A target that is no repository (a
 * folder held in a variable, say) falls back to the session's folder rather than going unchecked.
 * The rules are this repository's, so a clone without the precommit skill is left alone.
 * @param target the folder the command names
 * @param cwd the session's working folder
 * @returns the folder to check, or null when the rules don't apply to it
 */
function guardedFolder(target, cwd) {
  const dir = repoRoot(target) ? target : cwd;
  const root = repoRoot(dir);
  return root && !isThisProject(root) ? null : dir;
}

/**
 * Blocks a commit or push that shares its command line with something that could change what
 * it acts on, since the hook can only check the state from before the line runs.
 * @param found what findGitCommand returned
 * @param subcommand commit or push
 */
function requireOwnCommand(found, subcommand) {
  if (!found.unsafeBefore) return;
  block(
    `run \`git ${subcommand}\` in its own Bash call (only cd and git add/status/diff/log/fetch may come before it), ` +
    'so this hook checks the files and commits it will actually act on.',
  );
}

/**
 * Requires a precommit run that covered exactly what would be committed.
 * @param dir the repository folder
 */
function requirePrecommit(dir) {
  const tree = worktreeTree(dir); // first, so a broken repository throws rather than reading as "no marker"
  const marker = readMarker(dir, 'precommit');
  if (!marker) block(`no precommit run is recorded. Run \`${PRECOMMIT}\` (the precommit skill) and commit once it passes.`);
  if (marker.tree !== tree) {
    block(`files changed since precommit last passed (${marker.at}). Run \`${PRECOMMIT}\` again and commit once it passes.`);
  }
}

/**
 * Requires a full precommit run (tests included, not --quick) on exactly what would be pushed.
 * @param dir the repository folder
 */
function requireVerified(dir) {
  const tree = worktreeTree(dir);
  const marker = readMarker(dir, 'verified');
  if (marker?.tree === tree) return;
  const why = marker
    ? `files changed since the last full precommit run (${marker.at}).`
    : 'no full precommit run is recorded (a --quick pass covers commits only).';
  block(`${why} Run \`${PRECOMMIT}\` without --quick and push once it passes.`);
}

/**
 * Requires an advisor consult covering the branch's current diff to advisor-sensitive files.
 * @param dir the repository folder
 */
function requireAdvisor(dir) {
  const { files, key } = advisorScope(dir);
  if (!key || markerCovers(dir, 'advisor', 'keys', 'key', key)) return;
  block(
    `this branch changes ${files.join(', ')}, which CLAUDE.md says to take to the advisor subagent before pushing ` +
    `(a migration, startup, auth middleware or token crypto). Consult it about the change, act on what it raises, then run \`${RECORD} advisor\`. ` +
    'A later change to these files needs a new consult.',
  );
}

/**
 * Says whether an acceptance check is recorded for the current HEAD, without blocking anything.
 * @param dir the repository folder
 * @returns true when the acceptance marker covers HEAD; false when it doesn't or can't be read
 */
function acceptanceCovers(dir) {
  try {
    return markerCovers(dir, 'acceptance', 'heads', 'head', git(['rev-parse', 'HEAD'], { cwd: dir }));
  } catch {
    return false;
  }
}

/**
 * Requires an acceptance check on the current HEAD before a PR leaves draft.
 * @param dir the repository folder
 */
function requireAcceptance(dir) {
  const head = git(['rev-parse', 'HEAD'], { cwd: dir });
  if (markerCovers(dir, 'acceptance', 'heads', 'head', head)) return;
  block(
    'a PR leaves draft only after the acceptance-checker subagent has checked the current commit against the issue it closes ' +
    `(or, with no issue, the PR's stated scope). Run it, fix or report anything missing, then run \`${RECORD} acceptance\`.`,
  );
}

/** Blocks resolving a review thread. */
function blockThreadResolve() {
  block(
    'review threads are closed by the reviewer who opened them, not by this session: reply on the thread with the fixing commit ' +
    'and let CodeRabbit (or the person) confirm and resolve it. A thread it reopens or disputes stays open until it agrees.',
  );
}

/**
 * Applies the rules for one pull request action.
 * @param action create, ready or resolve
 * @param draft whether a create asks for a draft
 * @param dir the repository folder
 */
function checkPullAction(action, draft, dir) {
  if (action === 'resolve') blockThreadResolve();
  if (action === 'create') requireAdvisor(dir);
  if (action === 'ready' || (action === 'create' && !draft)) requireAcceptance(dir);
}

/**
 * Applies one git subcommand's rules to every repository it may run in. A run after the first one on the line counts
 * as sharing the line with something unsafe, since the earlier run changes what it acts on.
 * @param found what findGitCommand returned
 * @param subcommand commit or push
 * @param requires the checks each repository must pass
 * @param cwd the session's working folder
 */
function checkGitRuns(found, subcommand, requires, cwd) {
  const targets = found.folders.map((folder, run) => ({ folder, repeated: run > 0 }));
  if (found.unsure) targets.push({ folder: cwd, repeated: false });
  for (const { folder, repeated } of targets) {
    const dir = guardedFolder(folder, cwd);
    if (!dir) continue;
    requireOwnCommand({ unsafeBefore: found.unsafeBefore || repeated }, subcommand);
    for (const require of requires) require(dir);
  }
}

/**
 * Applies the commit, push and `gh api` rules to a Bash command.
 * @param command the Bash command line
 * @param cwd the session's working folder
 */
function checkBash(command, cwd) {
  // First: these need no folder from the command line, so a git rule that can't run its check doesn't skip them.
  for (const { action, draft } of ghPullActions(stripHeredocBodies(command))) checkPullAction(action, draft, cwd);
  for (const [subcommand, requires] of [['commit', [requirePrecommit]], ['push', [requireVerified, requireAdvisor]]]) {
    const found = findGitCommand(command, subcommand, cwd);
    if (found) checkGitRuns(found, subcommand, requires, cwd);
  }
}

/** The GitHub MCP tools with a rule, and the pull request action each call makes. */
const MCP_ACTIONS = {
  mcp__github__create_pull_request: () => 'create',
  mcp__github__update_pull_request: (input) => (input.draft === false ? 'ready' : null),
  mcp__github__resolve_review_thread: () => 'resolve',
};

/**
 * Applies the PreToolUse rules to one tool call.
 * @param toolName the tool being called
 * @param input the tool_input of the call
 * @param cwd the session's working folder
 */
function checkPre(toolName, input, cwd) {
  if (toolName === 'Bash') {
    checkBash(String(input.command ?? ''), cwd);
    return;
  }
  const action = MCP_ACTIONS[toolName]?.(input);
  if (action) checkPullAction(action, input.draft === true, cwd);
}

/**
 * Runs the hook: reads the call from stdin and applies the mode named on the command line.
 * @param mode pre or notify
 */
function run(mode) {
  if (process.env.CLAUDE_WORKFLOW_GUARD === 'off') return;
  const { tool_name: toolName, tool_input: input = {}, tool_response: response, cwd } = readHookInput();
  const dir = cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    if (mode === 'pre') checkPre(toolName, input, dir);
    if (mode === 'notify' && toolName === 'ReadNotifications') {
      const reminder = triageReminder(response, () => acceptanceCovers(dir));
      if (reminder) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: reminder } }));
    }
  } catch (err) {
    process.stderr.write(`workflow-guard skipped its check: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2]);
  process.exit(0);
}
