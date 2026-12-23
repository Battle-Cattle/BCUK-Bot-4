// Parsers for list-sub-issues.mjs: what a sub-issue body says it depends on, and what a PR body closes.

/**
 * Pulls what a body says it depends on: from the `## Depends on` section (up to the next heading) and
 * any inline "Depends on …" / "Blocked by …", both issue references (`#1071`) and sibling part
 * references (`2/9`, as #917's parts write them). A section that opens with "None" or "Nothing" has
 * no dependencies: what follows is a note ("Nothing. Can be done in parallel with 2/6.").
 * @param body - The issue body (markdown).
 * @returns `{ issues, parts }`: issue numbers and part numbers, each ascending without duplicates.
 */
export function parseDependsOn(body) {
  const text = body ?? '';
  const issues = new Set();
  const parts = new Set();
  const section = /^#{1,6}\s*Depends on\s*$([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/im.exec(text);
  const inline = text.match(/(?:depends on|blocked by)[^\n.]*/gi) ?? [];
  const sectionText = section?.[1].trim() ?? '';
  const none = /^(?:none|nothing)\b/i.test(sectionText);
  for (const chunk of [none ? '' : sectionText, ...inline]) {
    for (const [, n] of chunk.matchAll(/#(\d+)/g)) issues.add(Number(n));
    for (const [, n] of chunk.matchAll(/(?<![#\d])\b(\d+)\/\d+\b/g)) parts.add(Number(n));
  }
  const sorted = (set) => [...set].sort((a, b) => a - b);
  return { issues: sorted(issues), parts: sorted(parts) };
}

/**
 * Pulls the issue numbers a PR body closes: "Closes #N", "Fixes #N", "Resolves #N" in any tense,
 * including a comma-separated list after one keyword ("Closes #1, #2 and #3").
 * @param body - The PR body (markdown).
 * @returns The closed issue numbers.
 */
export function parseClosingRefs(body) {
  const clauses = (body ?? '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(#\d+(?:(?:\s*,\s*|\s+and\s+)#\d+)*)/gi);
  return [...clauses].flatMap((m) => [...m[1].matchAll(/#(\d+)/g)].map((r) => Number(r[1])));
}
