// Tells interested code that which user a Twitch channel name belongs to may have changed. The user write wrappers
// (src/db/userWrites.ts) fire it; caches of that mapping outside the DB layer subscribe, so neither imports the other.

const listeners = new Set<() => void>();

/**
 * Registers a listener for Twitch channel link changes.
 * @param listener - Called synchronously after a write that may have relinked a channel has committed.
 */
export function onTwitchChannelLinksChanged(listener: () => void): void {
  listeners.add(listener);
}

/** Tells every listener that a Twitch channel may now belong to a different user, or to none. */
export function notifyTwitchChannelLinksChanged(): void {
  for (const listener of listeners) listener();
}
