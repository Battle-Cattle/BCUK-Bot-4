// Which companion keys were sent each event that awaits an acknowledgement, so one companion that
// can't run it doesn't refund the viewer while another still might. The first success resolves the
// event; a failure only counts once every recipient has failed or disconnected. A disconnect on its
// own never refunds: the app can still acknowledge over REST until the timeout. In memory, like the
// ledgers' timers (single bot instance, see CLAUDE.md).

/** An event still waiting on some of its recipients. */
interface Recipients {
  discordId: string;
  /** Keys sent the event that have neither failed nor disconnected. */
  waiting: Set<number>;
  /** Error text of the latest failure, or undefined while none has failed. */
  failure?: { error: string | null };
  onAllFailed: (error: string | null) => void;
}

/** Events with recipients still to answer, by event id. */
const events = new Map<string, Recipients>();

/**
 * Records which keys an event was sent to. With none, the event is left to the ledger's own rules.
 * @param eventId - The event id.
 * @param discordId - Discord snowflake of the keys' owner.
 * @param keyIds - Ids of the keys whose open streams were sent the event.
 * @param onAllFailed - Refunds the event, when the last recipient still waiting disconnects after
 *   another has failed; gets that failure's error text.
 */
export function expectCompanionAcks(
  eventId: string, discordId: string, keyIds: readonly number[] | undefined, onAllFailed: (error: string | null) => void,
): void {
  if (!keyIds?.length) return;
  events.set(eventId, { discordId, waiting: new Set(keyIds), onAllFailed });
}

/**
 * Records that one companion couldn't run an event.
 * @param eventId - The event id.
 * @param keyId - Id of the key that reported the failure.
 * @param error - The app's error text.
 * @returns True if the failure should refund now; false while another recipient may still succeed.
 */
export function isFinalCompanionFailure(eventId: string, keyId: number, error: string | null): boolean {
  const event = events.get(eventId);
  if (!event) return true;
  event.waiting.delete(keyId);
  event.failure = { error };
  return event.waiting.size === 0;
}

/**
 * Stops waiting for a user's keys that are no longer connected.
 * @param discordId - Discord snowflake of the keys' owner.
 * @param connectedKeyIds - Ids of the user's keys that still have a stream open.
 */
export function dropDisconnectedRecipients(discordId: string, connectedKeyIds: ReadonlySet<number>): void {
  for (const [eventId, event] of events) {
    if (event.discordId !== discordId) continue;
    for (const keyId of event.waiting) {
      if (!connectedKeyIds.has(keyId)) event.waiting.delete(keyId);
    }
    if (event.waiting.size === 0 && event.failure) {
      events.delete(eventId);
      event.onAllFailed(event.failure.error);
    }
  }
}

/**
 * Forgets an event that has been resolved or has timed out.
 * @param eventId - The event id.
 */
export function forgetCompanionAcks(eventId: string): void {
  events.delete(eventId);
}
