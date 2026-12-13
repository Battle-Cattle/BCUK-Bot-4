// agent-guard's gh rules for subagents: only read-only `gh api` calls are allowed. Pure: it returns
// the reason a command is refused and leaves blocking to agent-guard.mjs.

/**
 * Checks any `gh` use in a Bash command: only read-only `gh api` calls are allowed, because the
 * main session does the GitHub writes. gh takes the last method flag it is given and sends a POST
 * when a field or input is present without one, so those are what is checked; a GET may carry
 * -f/-F fields (they become the query).
 * @param bare the Bash command line with quoted strings removed
 * @returns the message to block the call with, or null when it uses gh only for read-only api calls
 */
export function ghBlockReason(bare) {
  for (const match of bare.matchAll(/\bgh\s+(\S+)/g)) {
    if (match[1] !== 'api') return 'this command calls GitHub through gh. Only read-only `gh api` calls are allowed; the main session does the rest.';
  }
  for (const segment of bare.split(/[;&|\n]/)) {
    const reason = ghApiReason(segment);
    if (reason) return reason;
  }
  return null;
}

/**
 * Checks one `gh api` invocation. Its method comes only from the flags in the same segment, so a
 * later `gh api -X GET` can't vouch for an earlier write in the same command line.
 * @param segment one command between shell separators (; && || | & or a newline)
 * @returns the message to block the call with, or null when the segment is not a write
 */
function ghApiReason(segment) {
  if (!/\bgh\s+api\b/.test(segment)) return null;
  const methods = [...segment.matchAll(/(?:\s-X\s*|\s--method[\s=])(\S+)/g)].map((m) => m[1] ?? '');
  const method = methods.at(-1);
  if (method !== undefined && !/^[A-Za-z]+$/.test(method)) {
    return 'gh api needs a literal method (`-X GET`): a quoted or variable method can\'t be checked.';
  }
  if (method !== undefined && method.toUpperCase() !== 'GET') return `gh api -X ${method.toUpperCase()} writes to GitHub. Report what needs changing to the caller instead.`;
  if (method === undefined && /\s(?:-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(segment)) {
    return 'gh api with -f, -F or --input is a POST (add `-X GET` for a query). Writes to GitHub are for the main session.';
  }
  return null;
}
