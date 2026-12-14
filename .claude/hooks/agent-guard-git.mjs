// agent-guard's git rules for subagents: only read-only git commands are allowed. Pure: it returns
// the reason a command is refused and leaves blocking to agent-guard.mjs, which is the only module
// that reads stdin or exits.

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

// Options that make an otherwise read-only verb write or run something, checked on every allowed verb. Each is matched
// as a whole option (the lookahead keeps `--output-indicator-new`, which writes nothing, and `--textconv-foo` apart; a
// `--no-` prefix is a different option and doesn't match).
//   --output       the diff machinery (diff, log, show, diff-tree, range-diff, `stash show`...) writes its result to a
//                  file, which the `>` redirect rule never sees (#1435). git accepts only the exact spelling, because
//                  every shorter prefix also matches the `--output-indicator-*` options and is ambiguous.
//   --ext-diff, --textconv   run the program git config names for a diff driver or a file type (#1461).
//   --lost-found   `git fsck` writes the dangling objects it finds under .git.
//   --write-tree   `git merge-tree` writes the merged tree's objects into .git.
// A subagent that wants a command's text in a file redirects it with `>` into /tmp or the scratchpad instead. Accepted
// limits (the guard is for accidents, #1460, #1461): `-c diff.external=...` and similar config set on the command
// line, a flag written as a variable or inside a command substitution, and a fully quoted flag (see agent-guard.mjs).
const UNSAFE_FLAGS = [
  { re: /(?:^|\s)--output(?![\w-])/, why: 'writes a file' },
  { re: /(?:^|\s)--(?:ext-diff|textconv)(?![\w-])/, why: 'runs a program named in git config' },
  { re: /(?:^|\s)--lost-found(?![\w-])/, why: 'writes under .git' },
  { re: /(?:^|\s)--write-tree(?![\w-])/, why: 'writes objects into .git' },
];

/**
 * Finds an option in a git command's arguments that makes a read-only verb write or run something.
 * @param rest the arguments after the verb, up to the next shell separator
 * @returns the option as written and why it is refused, or null when none of the listed options is present
 */
function unsafeFlag(rest) {
  for (const { re, why } of UNSAFE_FLAGS) {
    const found = re.exec(rest);
    if (found) return { flag: found[0].trim(), why };
  }
  return null;
}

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

/**
 * Checks the git invocations in a Bash command against the read-only allow-list.
 * @param bare the Bash command line with quoted strings removed
 * @returns the message to block the call with, or null when every git command in it only reads
 */
export function gitBlockReason(bare) {
  for (const match of bare.matchAll(new RegExp(`${GIT}([a-z][\\w-]*)([^;&|\\n]*)`, 'g'))) {
    const verb = match[1] ?? '';
    const rule = Object.hasOwn(GIT_ARGUMENT_RULES, verb) ? GIT_ARGUMENT_RULES[verb] : undefined;
    const readOnly = rule ? rule(match[2] ?? '') : GIT_READ_ONLY.has(verb);
    const unsafe = readOnly ? unsafeFlag(match[2] ?? '') : null;
    if (unsafe) {
      return `\`git ${verb} ${unsafe.flag}\` ${unsafe.why}, which a read-only git command must not. Leave the flag off (to keep the output, redirect it with \`>\` into /tmp or the scratchpad directory).`;
    }
    if (!readOnly) return `\`git ${verb}${(match[2] ?? '').trim() ? ' …' : ''}\` changes git state, or isn't on the read-only list. Subagents only run read-only git commands (status, diff, log, show, fetch and the like); the main session does the rest.`;
  }
  return null;
}
