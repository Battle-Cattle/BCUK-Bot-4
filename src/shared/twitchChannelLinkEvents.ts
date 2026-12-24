// Tells interested code that which user a Twitch channel name belongs to may have changed. The user write wrappers
// (src/db/userWrites.ts) fire it; caches of that mapping outside the DB layer subscribe, so neither imports the other.

const listeners = new Set<() => void>();

let generation = 0;

/**
 * Counts link changes, so a caller can tell whether one happened while it was awaiting something.
 * @returns A number that goes up with every change.
 */
export function twitchChannelLinksGeneration(): number {
  return generation;
}

/**
 * Registers a listener for Twitch channel link changes.
 * @param listener - Called synchronously after a write that may have relinked a channel has committed.
 */
export function onTwitchChannelLinksChanged(listener: () => void): void {
  listeners.add(listener);
}

/** Tells every listener that a Twitch channel may now belong to a different user, or to none. */
export function notifyTwitchChannelLinksChanged(): void {
  generation++;
  for (const listener of listeners) listener();
}
