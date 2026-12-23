// Heredoc handling for agent-guard.mjs (#1464): which heredoc bodies are only text, so the rules may skip them.

/**
 * Commands that only read their stdin as text, so a heredoc fed to one is notes or data, never a script. Anything
 * else (a shell, an interpreter, `awk`, `mysql`, a command the guard has never heard of) keeps its body scanned.
 */
const HEREDOC_TEXT_CONSUMERS = /^\s*(?:\S*\/)?(?:cat|tee|head|tail|wc|sort|uniq|grep|jq|diff|cut|tr|nl|fold|fmt|column|base64|xxd|md5sum|sha\d*sum)(?=\s|$)/;

/**
 * `sort --compress-program=<cmd>` (which GNU sort also takes shortened, to `--co`) pipes the sorted input to that
 * program, so `--compress-program=bash` runs the body. Such a `sort` is not a text consumer.
 */
const SORT_RUNS_PROGRAM = /^\s*(?:\S*\/)?sort\s[\s\S]*--co/;

/** Anything that chains, pipes, backgrounds, substitutes or continues (a trailing backslash) a command on the line that opens a heredoc. */
const HEREDOC_CHAINING = /[;&|()`\\\n]|\$\(/;

/**
 * Tells whether the line opening a heredoc is one plain text command, so its body can be dropped.
 * @param before the text of the line before the `<<`
 * @param rest the text of the line after the heredoc tag (a redirect such as `> /tmp/x`, or nothing)
 * @returns true when the line is a single text consumer with no pipe, chain or substitution
 */
function feedsTextOnly(before, rest) {
  if (SORT_RUNS_PROGRAM.test(`${before} ${rest}`.replace(/['"\\]/g, ''))) return false;
  return HEREDOC_TEXT_CONSUMERS.test(before) && !HEREDOC_CHAINING.test(before) && !HEREDOC_CHAINING.test(rest);
}

/**
 * A heredoc at the current position: its tag, the rest of its opening line and its body up to the closing tag line.
 * The closing line may be indented with spaces or tabs even without `<<-`, where bash accepts only tabs and only with
 * `<<-`. The guard can therefore end a body sooner than bash does and scan more, which fails closed.
 */
const HEREDOC_AT = /<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\n|$)/y;

/**
 * Removes the body of each heredoc that only feeds text to a plain command, so notes or a script written with
 * `cat > /tmp/x <<'EOF'` aren't read as commands (#1464). The scan walks the command and skips quoted
 * strings, so a `<<` inside quotes opens nothing. A body is kept when its tag is unquoted (bash expands `$(…)` in it) or when it is fed to anything but a text consumer, because
 * that text may run, and the command line around the `<<` always stays, so the redirect target is still checked.
 * @param command the Bash command line
 * @returns the command with the body of each text-only heredoc replaced by `<<heredoc`
 */
export function stripHeredocs(command) {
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
  // The whole logical line: a line ending in a backslash continues on the next one, so join those lines.
  let lineStart = command.lastIndexOf('\n', at - 1) + 1;
  while (lineStart > 1 && command[lineStart - 2] === '\\') lineStart = command.lastIndexOf('\n', lineStart - 2) + 1;
  const before = command.slice(lineStart, at);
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
