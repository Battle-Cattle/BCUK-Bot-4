/**
 * The `code` of a thrown error: a Node errno such as `ENOENT`, or one of this app's own codes.
 *
 * @param err - Whatever was thrown.
 * @returns The code, or undefined when `err` has no string `code`.
 */
export function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { code } = err as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}
