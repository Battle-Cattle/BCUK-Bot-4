// Interim, in-memory record of streamers whose stored Twitch token is missing the `clips:edit`
// scope. `!clip` sets it when Twitch refuses to create a clip with a 401 (a 403 can mean the channel
// restricts who may clip, which reconnecting wouldn't fix, so it is not recorded), and the user
// settings page and dashboard read it to ask the streamer to reconnect. Twitch gives the same
// answer for a missing scope and an invalid token, and the bot doesn't store a token's scopes,
// so this is only learned after someone tries `!clip`. It resets on restart. Issue #1333
// replaces it with stored scopes.
//
// Kept apart from `hasAuthFailedSubs`: that flag also hides the Channel Points rewards, which a
// streamer who only lacks `clips:edit` still needs. Keyed by `streamer.id`, not the Twitch
// login, so a rename or a differently-cased login can't leave a stale entry.

const clipScopeMissing = new Set<number>();

// A global, ever-increasing clear counter, and the value it had at each streamer's latest clear. A request notes the
// counter before it looks up the streamer record (which carries the token it will use); if that streamer was cleared after
// the noted value, a reconnect, disconnect or successful clip replaced the token meanwhile, so a refusal of the old token
// must not set the flag again. A counter, not a timestamp, so two events in one millisecond can't tie. Comparing against
// the token owner's own last clear means another streamer's clear can't hide a real refusal, and the owner need not be known
// when the counter is noted.
let clearCounter = 0;
const lastClearAt = new Map<number, number>();

/**
 * Reads the global clear counter, to be noted before a request looks up the streamer and token it will use.
 * @returns How many clears (of any streamer) have happened so far.
 */
export function getClipScopeSequence(): number {
  return clearCounter;
}

/**
 * Records that a streamer's stored token was refused when creating a clip.
 * @param streamerId - The streamer's `streamer.id`.
 * @param since - The global clear counter as noted before the refused request looked up its streamer and token; the refusal is ignored if this streamer was cleared after it, because the refused token may be stale.
 */
export function markClipScopeMissing(streamerId: number, since: number = clearCounter): void {
  if ((lastClearAt.get(streamerId) ?? 0) > since) return;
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
 * Clears the record, after the streamer reconnects Twitch, disconnects it from their settings page, or a clip succeeds.
 * Other ways a token goes away (admin disconnect, EventSub revocation, failed refresh) leave it set; both views show it
 * only while a token is stored, and a reconnect clears it.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function clearClipScopeMissing(streamerId: number): void {
  clipScopeMissing.delete(streamerId);
  clearCounter++;
  lastClearAt.set(streamerId, clearCounter);
}
