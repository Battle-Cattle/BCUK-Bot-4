/**
 * Resolves after `ms` milliseconds. For a delay that must be cancellable, use a raw
 * `setTimeout` and keep the handle instead.
 *
 * @param ms - Delay in milliseconds.
 * @returns A promise that resolves once the delay has elapsed.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}
