/**
 * Resolves after `ms` milliseconds, or rejects as soon as `signal` fires.
 *
 * @param ms - Delay in milliseconds.
 * @param signal - Cancels the delay; an already-aborted one rejects at once.
 * @returns A promise that resolves once the delay has elapsed.
 * @throws The signal's reason if it fires first.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const cancel = (): void => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
