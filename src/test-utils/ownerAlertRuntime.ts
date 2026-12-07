/**
 * Wraps a test double for the owner-alert runtime's `send` so it receives the alert text as a string.
 * The real runtime is handed a deferred message as a function and calls it after its own last wait; the
 * wrapper calls it at the moment of sending, which is what the real runtime does, and sends nothing when it
 * returns null (dropped as no longer relevant).
 * @param send - The double that records the text sent to the owner.
 * @returns A `send` for `registerOwnerAlertRuntime` that resolves a deferred message before calling `send`; it
 * resolves false, without calling `send`, when the message was dropped.
 */
export function resolvingSend(
  send: (discordId: string, message: string) => Promise<void>,
): (discordId: string, message: string | (() => string | null)) => Promise<boolean> {
  return async (discordId, message) => {
    const text = typeof message === 'function' ? message() : message;
    if (text === null) return false;
    await send(discordId, text);
    return true;
  };
}
