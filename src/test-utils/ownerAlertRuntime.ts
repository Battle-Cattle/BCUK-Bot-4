/**
 * Wraps a test double for the owner-alert runtime's `send` so it receives the alert text as a string.
 * The real runtime is handed a deferred message as a function and calls it after its own last wait; the
 * wrapper calls it at the moment of sending, which is what the real runtime does.
 * @param send - The double that records the text sent to the owner.
 * @returns A `send` for `registerOwnerAlertRuntime` that resolves a deferred message before calling `send`.
 */
export function resolvingSend(send: (discordId: string, message: string) => Promise<void>): (discordId: string, message: string | (() => string)) => Promise<void> {
  return (discordId, message) => send(discordId, typeof message === 'function' ? message() : message);
}
