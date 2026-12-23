// workflow-guard-spans: finds where the quoted strings and substitutions on a Bash command line end, for
// workflow-guard-words.mjs.

/**
 * Tells whether a command substitution (or an unquoted process substitution) starts here.
 * @param command the Bash command line
 * @param at the position to test
 * @returns true at a backtick, `$(`, `<(` or `>(`
 */
export function startsSubstitution(command, at) {
  return command[at] === '`' || ('$<>'.includes(command[at]) && command[at + 1] === '(');
}

/**
 * Finds the backtick that closes a substitution.
 * @param command the Bash command line
 * @param from the position just after the opening backtick
 * @returns the closing position, or the end of the line when it is never closed
 */
export function closingTick(command, from) {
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
export function closingParen(command, from) {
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
  const double = command[open] === '"';
  while (i < command.length && command[i] !== command[open]) {
    // A "…" may hold a $(…) with quotes of its own, so jump over it.
    if (double && command.startsWith('$(', i)) i = closingParen(command, i + 2) + 1;
    else i += double && command[i] === '\\' ? 2 : 1;
  }
  return i;
}
