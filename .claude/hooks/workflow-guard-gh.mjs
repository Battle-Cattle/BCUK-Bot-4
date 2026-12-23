// workflow-guard-gh: reads the `gh api` calls on a Bash command line, so workflow-guard.mjs can apply its pull request
// rules in sessions with no GitHub MCP tools (#1496). Pure: it reports what each call does and leaves blocking to the
// guard. It can't see inside `bash -c` or `eval`, or know what a variable holds, so an endpoint or method written as
// `$VAR` isn't recognised.

import { splitCommands } from './workflow-guard-words.mjs';

/** `gh api` flags that take the next word as their value, other than the method and field flags. */
const VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname', '--cache']);
/** A method or field flag in short form, with a value joined to it or not. */
const SHORT_WRITE_FLAG = /^-([XfF])(?:=?([\s\S]+))?$/;
/** `-i` (include headers, which takes no value) joined in front of another short flag. */
const INCLUDE_PREFIX = /^-i+(?=[A-Za-z])/;
/** A method, field or input flag in long form, with a value joined to it by `=` or not. */
const LONG_WRITE_FLAG = /^--(method|field|raw-field|input)(?:=([\s\S]*))?$/;
/**
 * Reads the arguments of one `gh api` call.
 * @param args the words after `gh api`
 * @returns the endpoint path (no query string), the method gh will use, the `name=value` fields and whether it sends a body file
 */
function readApiArgs(args) {
  const call = { path: null, method: null, fields: [], hasBody: false, input: false };
  const words = args.map((a) => a.replace(INCLUDE_PREFIX, '-'));
  for (let i = 0; i < words.length; i += 1) {
    const flag = SHORT_WRITE_FLAG.exec(words[i]) ?? LONG_WRITE_FLAG.exec(words[i]);
    if (flag) {
      if (flag[2] === undefined) i += 1;
      addFlag(call, flag[1], flag[2] ?? words[i] ?? '');
    } else if (VALUE_FLAGS.has(words[i])) i += 1;
    else if (!words[i].startsWith('-')) call.path ??= words[i].split('?')[0].replace(/\/+$/, '');
  }
  const method = (call.method ?? (call.hasBody ? 'POST' : 'GET')).toUpperCase();
  return { path: call.path ?? '', method, fields: call.fields, input: call.input };
}

/**
 * Records one method, field or input flag.
 * @param call what has been read of the call so far
 * @param flag the flag's letter or long name
 * @param value the flag's value
 */
function addFlag(call, flag, value) {
  if (flag === 'X' || flag === 'method') {
    call.method = value;
    return;
  }
  call.hasBody = true;
  if (flag === 'input') call.input = true;
  else call.fields.push(value);
}

/**
 * The pull request actions the guard has rules for: the method and path that make each. A PATCH only counts when it
 * takes the PR out of draft, or sends a body file that could.
 */
const ACTIONS = [
  { action: 'resolve', method: 'POST', path: /\/ccr\/comments\/[^/]+\/resolve$/ },
  { action: 'create', method: 'POST', path: /(?:^|\/)pulls$/ },
  { action: 'ready', method: 'POST', path: /\/pulls\/[^/]+\/ccr\/ready_for_review$/ },
  { action: 'ready', method: 'PATCH', path: /\/pulls\/[^/]+$/, applies: (call, draft) => draft === 'draft=false' || call.input },
];

/**
 * Says what one command does to a pull request.
 * @param words the command's words
 * @returns the action and whether a create asks for a draft, or null when it is none of them
 */
function pullAction(words) {
  const gh = words.findIndex((w, i) => /(?:^|\/)gh$/.test(w) && words[i + 1] === 'api');
  if (gh === -1) return null;
  const call = readApiArgs(words.slice(gh + 2));
  const draft = call.fields.findLast((f) => f.startsWith('draft='));
  const found = ACTIONS.find((a) => a.method === call.method && a.path.test(call.path) && (a.applies?.(call, draft) ?? true));
  // With --input, gh sends the fields in the query string, not the body, so a draft field doesn't make the PR a draft.
  return found ? { action: found.action, draft: !call.input && draft === 'draft=true' } : null;
}

/**
 * Finds the pull request actions a command line makes through `gh api`.
 * @param command the Bash command line, without heredoc bodies
 * @returns for each, the action (create, ready or resolve) and whether a create asks for a draft; resolves come first
 */
export function ghPullActions(command) {
  const found = splitCommands(command).map(pullAction).filter(Boolean);
  return found.sort((a, b) => Number(b.action === 'resolve') - Number(a.action === 'resolve'));
}
