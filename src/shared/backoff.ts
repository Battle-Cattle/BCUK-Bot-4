/**
 * The delay before retry number `attempt` under capped exponential backoff: `baseMs` doubled
 * `attempt` times, never more than `maxMs`.
 *
 * @param attempt - Retries already made, so the first retry is 0.
 * @param baseMs - Delay before the first retry, in milliseconds.
 * @param maxMs - Upper bound on the delay, in milliseconds.
 * @returns The delay in milliseconds.
 */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** attempt);
}
