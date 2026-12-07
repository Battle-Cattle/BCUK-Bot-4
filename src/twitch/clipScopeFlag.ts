// Interim, in-memory record of streamers whose stored Twitch token is missing the `clips:edit`
// scope. `!clip` sets it when Twitch refuses to create a clip with a 401/403, and the user
// settings page and dashboard read it to ask the streamer to reconnect. Twitch gives the same
// answer for a missing scope and an invalid token, and the bot doesn't store a token's scopes,
// so this is only learned after someone tries `!clip`. It resets on restart. Issue #1333
// replaces it with stored scopes.
//
// Kept apart from `hasAuthFailedSubs`: that flag also hides the Channel Points rewards, which a
// streamer who only lacks `clips:edit` still needs. Keyed by `streamer.id`, not the Twitch
// login, so a rename or a differently-cased login can't leave a stale entry.

const clipScopeMissing = new Set<number>();

// How many times each streamer's record has been cleared. A request notes it before it looks up the streamer and token
// it will use; if it has changed by the time Twitch refuses, a reconnect, disconnect or successful clip for that
// streamer happened in between, so the refusal may be for a replaced token and must not set the flag again. A counter,
// not a timestamp, so two events in one millisecond can't tie. Per streamer, so another streamer's clear can't hide a real refusal.
const clearSequence = new Map<number, number>();

/**
 * Reads a streamer's clear counter, to be noted before a request looks up the token it will use.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns How many times the streamer's record has been cleared so far.
 */
export function getClipScopeSequence(streamerId: number): number {
  return clearSequence.get(streamerId) ?? 0;
}

/**
 * Records that a streamer's stored token was refused when creating a clip.
 * @param streamerId - The streamer's `streamer.id`.
 * @param sequence - The streamer's clear counter as noted before the refused request looked up its token; the refusal is ignored if the record was cleared since, because the refused token may be stale.
 */
export function markClipScopeMissing(streamerId: number, sequence: number = getClipScopeSequence(streamerId)): void {
  if (sequence !== getClipScopeSequence(streamerId)) return;
  clipScopeMissing.add(streamerId);
}

/**
 * Tells whether a streamer's token was recently refused when creating a clip.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns True if the streamer should be asked to reconnect Twitch to allow clips.
 */
export function hasClipScopeMissing(streamerId: number): boolean {
  return clipScopeMissing.has(streamerId);
}

/**
 * Clears the record, after the streamer reconnects or disconnects Twitch, or a clip succeeds.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function clearClipScopeMissing(streamerId: number): void {
  clipScopeMissing.delete(streamerId);
  clearSequence.set(streamerId, getClipScopeSequence(streamerId) + 1);
}
