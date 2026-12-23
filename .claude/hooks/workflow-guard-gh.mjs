// workflow-guard-gh: reads the `gh api` calls on a Bash command line, so workflow-guard.mjs can apply its pull request
// rules in sessions with no GitHub MCP tools (#1496). Pure: it reports what each call does and leaves blocking to the
// guard. Like the git rules, it doesn't look inside `bash -c`, `eval` or a `$(…)` written inside double quotes.

/** Unquoted characters that end one command and start the next. */
const COMMAND_BREAKS = new Set([';', '|', '&', '\n', '(', ')', '`']);
/** `gh api` flags that take the next word as their value, other than the method and field flags. */
const VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname', '--cache']);
/** A method, field or input flag, with a value joined to it (`-XPOST`, `--method=POST`, `-Fdraft=true`) or not. */
const WRITE_FLAG = /^(-[XfF]|--method|--field|--raw-field|--input)(?:=?(.+))?$/;

/**
 * Splits a command line into commands, each a list of words with the quotes removed.
 * @param command the Bash command line, without heredoc bodies
 * @returns each command's words, with the text before it so the caller can follow a `cd`
 */
function splitCommands(command) {
  const state = { commands: [], words: [], word: null, start: 0 };
  let i = 0;
  while (i < command.length) i = readChar(command, i, state);
  endCommand(command.length, state);
  return state.commands.map((c) => ({ words: c.words, before: command.slice(0, c.start) }));
}

/**
 * Takes the character (or quoted string, escape or comment) at one position into the word being built.
 * @param command the Bash command line
 * @param at the position to read
 * @param state the commands, words and current word built so far
 * @returns the position to read next
 */
function readChar(command, at, state) {
  const ch = command[at];
  if (ch === "'" || ch === '"') return readQuoted(command, at, state);
  if (ch === '\\') {
    if (command[at + 1] !== '\n') state.word = (state.word ?? '') + (command[at + 1] ?? '');
    return at + 2;
  }
  if (ch === '#' && state.word === null) {
    const end = command.indexOf('\n', at);
    return end === -1 ? command.length : end;
  }
  if (COMMAND_BREAKS.has(ch)) endCommand(at, state);
  else if (/\s/.test(ch)) endWord(state);
  else state.word = (state.word ?? '') + ch;
  return at + 1;
}

/**
 * Adds the contents of a quoted string to the current word.
 * @param command the Bash command line
 * @param open the position of the opening quote
 * @param state the commands, words and current word built so far
 * @returns the position after the closing quote, or the end of the line when it is never closed
 */
function readQuoted(command, open, state) {
  const quote = command[open];
  let text = '';
  let i = open + 1;
  while (i < command.length && command[i] !== quote) {
    if (quote === '"' && command[i] === '\\') i += 1;
    text += command[i] ?? '';
    i += 1;
  }
  state.word = (state.word ?? '') + text;
  return i + 1;
}

/**
 * Finishes the current word, if there is one.
 * @param state the commands, words and current word built so far
 */
function endWord(state) {
  if (state.word !== null) state.words.push(state.word);
  state.word = null;
}

/**
 * Finishes the current command at a break.
 * @param at the position of the break
 * @param state the commands, words and current word built so far
 */
function endCommand(at, state) {
  endWord(state);
  if (state.words.length) state.commands.push({ words: state.words, start: state.start });
  state.words = [];
  state.start = at + 1;
}

/**
 * Reads the arguments of one `gh api` call.
 * @param args the words after `gh api`
 * @returns the endpoint path (no query string), the method gh will use and the `name=value` fields
 */
function readApiArgs(args) {
  const call = { path: null, method: null, fields: [], hasBody: false };
  for (let i = 0; i < args.length; i += 1) {
    const flag = WRITE_FLAG.exec(args[i]);
    if (flag) {
      if (flag[2] === undefined) i += 1;
      addFlag(call, flag[1], flag[2] ?? args[i] ?? '');
    } else if (VALUE_FLAGS.has(args[i])) i += 1;
    else if (!args[i].startsWith('-')) call.path ??= args[i].split('?')[0].replace(/\/+$/, '');
  }
  return { path: call.path ?? '', method: (call.method ?? (call.hasBody ? 'POST' : 'GET')).toUpperCase(), fields: call.fields };
}

/**
 * Records one method, field or input flag.
 * @param call what has been read of the call so far
 * @param flag the flag's name
 * @param value the flag's value
 */
function addFlag(call, flag, value) {
  if (flag === '-X' || flag === '--method') {
    call.method = value;
    return;
  }
  call.hasBody = true;
  if (flag !== '--input') call.fields.push(value);
}

/** The pull request actions the guard has rules for: the method and path that make each, and when it applies. */
const ACTIONS = [
  { action: 'create', method: 'POST', path: /(?:^|\/)pulls$/ },
  { action: 'ready', method: 'POST', path: /\/pulls\/[^/]+\/ccr\/ready_for_review$/ },
  { action: 'ready', method: 'PATCH', path: /\/pulls\/[^/]+$/, field: 'draft=false' },
  { action: 'resolve', method: 'POST', path: /\/ccr\/comments\/[^/]+\/resolve$/ },
];

/**
 * Finds the pull request actions a command line makes through `gh api`.
 * @param command the Bash command line, without heredoc bodies
 * @returns for each: the action (create, ready or resolve), whether a create asks for a draft, and the text before it
 */
export function ghPullActions(command) {
  return splitCommands(command).flatMap(({ words, before }) => {
    const gh = words.findIndex((w, i) => /(?:^|\/)gh$/.test(w) && words[i + 1] === 'api');
    if (gh === -1) return [];
    const call = readApiArgs(words.slice(gh + 2));
    const found = ACTIONS.find((a) => a.method === call.method && a.path.test(call.path) && (!a.field || call.fields.includes(a.field)));
    return found ? [{ action: found.action, draft: call.fields.includes('draft=true'), before }] : [];
  });
}
