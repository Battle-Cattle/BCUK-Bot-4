// Tells interested code that which user a Twitch channel name belongs to may have changed. The user write wrappers
// (src/db/userWrites.ts) fire it; caches of that mapping outside the DB layer subscribe, so neither imports the other.

const listeners = new Set<() => void>();

let generation = 0;
/** The generation each user's link was last written at, by Discord ID. */
const changedAt = new Map<string, number>();

/**
 * Counts link changes. Read it before awaiting something, to pass to {@link twitchChannelLinkChangedSince} after.
 * @returns A number that goes up with every change.
 */
export function twitchChannelLinksGeneration(): number {
  return generation;
}

/**
 * Reports whether a user's Twitch link was written after a point in time, including a change since reverted.
 * Another user's write doesn't count: a channel name is unique, so moving one writes its old owner too.
 * @param discordId - Discord snowflake of the user.
 * @param since - What {@link twitchChannelLinksGeneration} returned at that point.
 * @returns True when the user's link may have changed since.
 */
export function twitchChannelLinkChangedSince(discordId: string, since: number): boolean {
  return (changedAt.get(discordId) ?? 0) > since;
}

/**
 * Registers a listener for Twitch channel link changes.
 * @param listener - Called synchronously after a write that may have relinked a channel has committed.
 */
export function onTwitchChannelLinksChanged(listener: () => void): void {
  listeners.add(listener);
}

/**
 * Tells every listener that a Twitch channel may now belong to a different user, or to none.
 * @param discordId - Discord snowflake of the user whose link was written.
 */
export function notifyTwitchChannelLinksChanged(discordId: string): void {
  changedAt.set(discordId, ++generation);
  for (const listener of listeners) listener();
}
