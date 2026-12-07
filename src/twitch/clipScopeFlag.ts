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

// When each streamer's record was last cleared. A refusal for a request that began before then used a token that
// has since been replaced (or a clip has since succeeded), so it must not set the flag again.
const clearedAt = new Map<number, number>();

/**
 * Records that a streamer's stored token was refused when creating a clip.
 * @param streamerId - The streamer's `streamer.id`.
 * @param requestStartedAt - Epoch milliseconds when the refused request began; ignored if the record was cleared after that, because the refused token is then stale.
 */
export function markClipScopeMissing(streamerId: number, requestStartedAt: number = Date.now()): void {
  if (requestStartedAt < (clearedAt.get(streamerId) ?? 0)) return;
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
  clearedAt.set(streamerId, Date.now());
}
