// Which companion keys were sent each event that awaits an acknowledgement, so one companion that
// can't run it doesn't refund the viewer while another still might. The first success resolves the
// event; a failure only counts once every recipient has failed or is disconnected. A disconnect on
// its own never refunds: the app can still acknowledge over REST until the timeout. In memory, like
// the ledgers' timers (single bot instance, see CLAUDE.md).

/** An event still waiting on its recipients. */
interface Recipients {
  discordId: string;
  keyIds: readonly number[];
  /** Keys that reported they couldn't run it. */
  failed: Set<number>;
  /** Error text of the latest failure. */
  error: string | null;
  /** A companion ran it, so no failure may refund it, even if recording the success failed. */
  succeeded: boolean;
  /** A disconnect has started the refund, so later disconnects don't start another. */
  refunding: boolean;
  onAllFailed: (error: string | null) => void;
}

/** Events with recipients, by event id in lower case (see {@link keyOf}). */
const events = new Map<string, Recipients>();

/**
 * The map key for an event. The acknowledgement routes and the database ignore an id's case, so
 * this does too, whatever case the id was produced in.
 * @param eventId - The event id.
 * @returns The id in lower case.
 */
const keyOf = (eventId: string): string => eventId.toLowerCase();

/** Which of a user's keys have a stream open. Until the event stream registers, every key counts as connected. */
let connectedKeys: ((discordId: string) => ReadonlySet<number>) | null = null;

/**
 * Registers how to tell which of a user's keys are connected.
 * @param lookup - Returns the ids of a Discord user's keys that have a stream open.
 */
export function registerConnectedCompanionKeys(lookup: (discordId: string) => ReadonlySet<number>): void {
  connectedKeys = lookup;
}

/**
 * Records which keys an event was sent to. With none, the event is left to the ledger's own rules.
 * @param eventId - The event id.
 * @param discordId - Discord snowflake of the keys' owner.
 * @param keyIds - Ids of the keys whose open streams were sent the event.
 * @param onAllFailed - Refunds the event, when the last recipient still waited for disconnects after
 *   another has failed; gets the latest failure's error text.
 */
export function expectCompanionAcks(
  eventId: string, discordId: string, keyIds: readonly number[] | undefined, onAllFailed: (error: string | null) => void,
): void {
  if (!keyIds?.length) return;
  events.set(keyOf(eventId), { discordId, keyIds, failed: new Set(), error: null, succeeded: false, refunding: false, onAllFailed });
}

/**
 * Whether no recipient can still run an event.
 * @param event - The event.
 * @returns True if every recipient has failed or is disconnected now.
 */
function nobodyLeft(event: Recipients): boolean {
  const connected = connectedKeys?.(event.discordId);
  return event.keyIds.every((keyId) => event.failed.has(keyId) || connected?.has(keyId) === false);
}

/**
 * Records that one companion couldn't run an event.
 * @param eventId - The event id.
 * @param keyId - Id of the key that reported the failure.
 * @param error - The app's error text.
 * @returns True if the failure should refund now; false while another recipient may still succeed,
 *   or after one already has.
 */
export function isFinalCompanionFailure(eventId: string, keyId: number, error: string | null): boolean {
  const event = events.get(keyOf(eventId));
  if (!event) return true;
  // A key that was never sent the event says nothing about whether a recipient can still run it.
  if (event.succeeded || !event.keyIds.includes(keyId)) return false;
  event.failed.add(keyId);
  event.error = error;
  return nobodyLeft(event);
}

/**
 * Records that a companion ran an event. Call {@link forgetCompanionAcks} once that is saved.
 * @param eventId - The event id.
 */
export function recordCompanionSuccess(eventId: string): void {
  const event = events.get(keyOf(eventId));
  if (event) event.succeeded = true;
}

/**
 * Whether a companion has said it ran an event that is not yet recorded as settled.
 * @param eventId - The event id.
 * @returns True if a success was recorded and the event not forgotten since.
 */
export function hasCompanionSuccess(eventId: string): boolean {
  return events.get(keyOf(eventId))?.succeeded === true;
}

/**
 * Refunds a user's events that have failed and now have no one left to run them. Call when one of
 * their streams closes.
 * @param discordId - Discord snowflake of the keys' owner.
 */
export function recheckCompanionAcks(discordId: string): void {
  for (const event of events.values()) {
    if (event.discordId !== discordId || event.succeeded || event.refunding) continue;
    if (event.failed.size === 0 || !nobodyLeft(event)) continue;
    // Kept until the ledger resolves or times out the event: if this refund can't be saved, a
    // success arriving meanwhile must still be remembered.
    event.refunding = true;
    event.onAllFailed(event.error);
  }
}

/**
 * Forgets an event that has been resolved or has timed out.
 * @param eventId - The event id.
 */
export function forgetCompanionAcks(eventId: string): void {
  events.delete(keyOf(eventId));
}
