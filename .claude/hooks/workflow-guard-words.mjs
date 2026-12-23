// workflow-guard-words: splits a Bash command line into the words of each command, for workflow-guard-gh.mjs. It knows
// quoting, escapes, comments, redirections and substitutions; heredoc bodies are removed before it sees the line.

/** Unquoted characters that end one command and start the next. */
const COMMAND_BREAKS = new Set([';', '|', '&', '\n', '(', ')']);
/** What stands in a word for a `$(…)` or backtick substitution, whose commands are read separately. */
const SUBSTITUTED = '$_';

/**
 * Splits a command line into commands, each a list of words with quotes and redirections removed. The commands
 * inside `$(…)` and backticks come out as commands of their own.
 * @param command the Bash command line, without heredoc bodies
 * @returns each command's words
 */
export function splitCommands(command) {
  const state = { commands: [], words: [], word: null, redirect: false };
  let i = 0;
  while (i < command.length) i = readChar(command, i, state);
  endCommand(state);
  return state.commands;
}

/**
 * Takes what starts at one position (a character, quoted string, escape, redirection, substitution or comment).
 * @param command the Bash command line
 * @param at the position to read
 * @param state the commands, words and current word built so far
 * @returns the position to read next
 */
function readChar(command, at, state) {
  const ch = command[at];
  if (`'"\\`.includes(ch)) return (ch === '\\' ? readEscape : readQuoted)(command, at, state);
  if (ch === '#' && state.word === null) return commentEnd(command, at);
  if (startsSubstitution(command, at)) return readSubstitution(command, at, state);
  if (ch === '<' || ch === '>' || (ch === '&' && command[at + 1] === '>')) return readRedirect(command, at, state);
  readPlain(ch, state);
  return at + 1;
}

/**
 * Adds an escaped character to the current word; an escaped newline is a line continuation and adds nothing.
 * @param command the Bash command line
 * @param at the position of the backslash
 * @param state the commands, words and current word built so far
 * @returns the position after the escaped character
 */
function readEscape(command, at, state) {
  if (command[at + 1] !== '\n') addText(state, command[at + 1] ?? '');
  return at + 2;
}

/**
 * Takes a character with no quoting or operator of its own: a command break, a space or part of a word.
 * @param ch the character
 * @param state the commands, words and current word built so far
 */
function readPlain(ch, state) {
  if (COMMAND_BREAKS.has(ch)) endCommand(state);
  else if (/\s/.test(ch)) endWord(state);
  else addText(state, ch);
}

/**
 * Skips a comment.
 * @param command the Bash command line
 * @param at the position of the `#`
 * @returns the position of the newline that ends it, or the end of the line
 */
function commentEnd(command, at) {
  const end = command.indexOf('\n', at);
  return end === -1 ? command.length : end;
}

/**
 * Adds text to the current word.
 * @param state the commands, words and current word built so far
 * @param text the text to add
 */
function addText(state, text) {
  state.word = (state.word ?? '') + text;
}

/**
 * Tells whether a command substitution (or an unquoted process substitution) starts here.
 * @param command the Bash command line
 * @param at the position to test
 * @returns true at a backtick, `$(`, `<(` or `>(`
 */
function startsSubstitution(command, at) {
  return command[at] === '`' || ('$<>'.includes(command[at]) && command[at + 1] === '(');
}

/**
 * Reads a substitution as part of the current word, and its contents as commands of their own.
 * @param command the Bash command line
 * @param at the position it starts
 * @param state the commands, words and current word built so far
 * @returns the position after it
 */
function readSubstitution(command, at, state) {
  const tick = command[at] === '`';
  const open = tick ? at + 1 : at + 2;
  const close = tick ? closingTick(command, open) : closingParen(command, open);
  state.commands.push(...splitCommands(command.slice(open, close)));
  addText(state, SUBSTITUTED);
  return close + 1;
}

/**
 * Finds the backtick that closes a substitution.
 * @param command the Bash command line
 * @param from the position just after the opening backtick
 * @returns the closing position, or the end of the line when it is never closed
 */
function closingTick(command, from) {
  let i = from;
  while (i < command.length && command[i] !== '`') i += command[i] === '\\' ? 2 : 1;
  return i;
}

/**
 * Finds the parenthesis that closes a `$(`, skipping quoted text and nested pairs.
 * @param command the Bash command line
 * @param from the position just after the opening parenthesis
 * @returns the closing position, or the end of the line when it is never closed
 */
function closingParen(command, from) {
  let depth = 1;
  for (let i = from; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\\') i += 1;
    else if (ch === "'" || ch === '"') i = closingQuote(command, i);
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth === 0) return i;
  }
  return command.length;
}

/**
 * Finds the quote that closes a quoted string.
 * @param command the Bash command line
 * @param open the position of the opening quote
 * @returns the closing position, or the end of the line when it is never closed
 */
function closingQuote(command, open) {
  let i = open + 1;
  while (i < command.length && command[i] !== command[open]) i += command[open] === '"' && command[i] === '\\' ? 2 : 1;
  return i;
}

/**
 * Drops a redirection: its file descriptor, operator and target, none of which gh sees.
 * @param command the Bash command line
 * @param at the position of the operator
 * @param state the commands, words and current word built so far
 * @returns the position after the operator
 */
function readRedirect(command, at, state) {
  if (/^\d+$/.test(state.word ?? '')) state.word = null;
  endWord(state);
  state.redirect = true;
  let i = at + 1;
  while ('<>&|'.includes(command[i] ?? ' ')) i += 1;
  return i;
}

/**
 * Adds a quoted string to the current word. `$'…'` takes backslash escapes, as does `"…"`.
 * @param command the Bash command line
 * @param open the position of the opening quote
 * @param state the commands, words and current word built so far
 * @returns the position after the closing quote, or the end of the line when it is never closed
 */
function readQuoted(command, open, state) {
  const quote = command[open];
  const ansi = quote === "'" && command[open - 1] === '$';
  if (ansi) state.word = state.word?.slice(0, -1) ?? '';
  addText(state, '');
  let i = open + 1;
  while (i < command.length && command[i] !== quote) {
    if (quote === '"' && (command[i] === '`' || command.startsWith('$(', i))) i = readSubstitution(command, i, state);
    else {
      if ((ansi || quote === '"') && command[i] === '\\') i += 1;
      addText(state, command[i] ?? '');
      i += 1;
    }
  }
  return i + 1;
}

/**
 * Finishes the current word, if there is one; a redirection's target is thrown away.
 * @param state the commands, words and current word built so far
 */
function endWord(state) {
  if (state.word === null) return;
  if (!state.redirect) state.words.push(state.word);
  state.redirect = false;
  state.word = null;
}

/**
 * Finishes the current command at a break.
 * @param state the commands, words and current word built so far
 */
function endCommand(state) {
  endWord(state);
  if (state.words.length) state.commands.push(state.words);
  state.words = [];
  state.redirect = false;
}
