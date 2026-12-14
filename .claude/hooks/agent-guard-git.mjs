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

// `--output=<file>` (or `--output <file>`) makes the diff machinery (diff, log, show, whatchanged, diff-tree,
// range-diff, `stash show` and so on) write its result to a file, which the `>` redirect rule never sees. git only
// accepts the exact spelling, because every shorter prefix also matches the `--output-indicator-*` options and is
// ambiguous, so `--output-indicator-new` (which writes nothing) is left alone by the lookahead. A subagent that
// wants the text in a file redirects it with `>` into /tmp or the scratchpad instead.
const OUTPUT_FLAG = /(?:^|\s)--output(?![\w-])/;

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
    if (readOnly && OUTPUT_FLAG.test(match[2] ?? '')) {
      return `\`git ${verb} --output\` writes a file, which a read-only git command must not. Redirect the output with \`>\` into /tmp or the scratchpad directory instead.`;
    }
    if (!readOnly) return `\`git ${verb}${(match[2] ?? '').trim() ? ' …' : ''}\` changes git state, or isn't on the read-only list. Subagents only run read-only git commands (status, diff, log, show, fetch and the like); the main session does the rest.`;
  }
  return null;
}
