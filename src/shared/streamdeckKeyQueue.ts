/**
 * Per-user ordering for Stream Deck key changes. Revokes need to serialize with requests and
 * rotations without holding the user's {@link userMutationQueue} slot, which admin user removal
 * and role changes also wait on: a stalled revoke would make those fail (tried in PR #1539).
 *
 * So there is a second queue, for key changes only. A request or rotation takes the key slot
 * *first* and the user slot inside it; a revoke takes only the key slot. Nothing that holds a user
 * slot may wait for a key slot, or the two queues could deadlock.
 */
import { createMutationQueue } from './mutationQueue';
import { userMutationQueue } from './userMutationQueue';
import { withTimeout } from './withTimeout';

const keyQueue = createMutationQueue();

const KEY_CHANGE_TIMEOUT_MS = 15_000;

/**
 * Bounds what the caller waits for. The queued work carries on after a timeout and keeps its
 * slots until it settles, so a later change still can't overtake it.
 * @param queued - The queued work to wait for.
 * @returns `queued`'s result, or a `TimeoutError` rejection if it takes too long.
 */
function bounded<T>(queued: Promise<T>): Promise<T> {
  return withTimeout(queued, KEY_CHANGE_TIMEOUT_MS, 'Stream Deck key change');
}

/**
 * Runs a key request or rotation, serialized against the user's other key changes and against
 * other mutations of the user (so it sees their current access level).
 * @param discordId - Discord snowflake of the key's owner.
 * @param operation - The check-then-write to run once both slots are held.
 * @param beforeUserSlot - Read to run once the key slot is held but before the user slot is taken,
 *   so that a stalled read can't hold up admin changes to the user.
 * @returns `operation`'s result; rejects with a `TimeoutError` if it is still queued or
 *   running after 15s, in which case it will still run.
 */
export function runStreamdeckKeyChange<T>(
  discordId: string,
  operation: () => Promise<T>,
  beforeUserSlot?: () => Promise<void>,
): Promise<T> {
  return bounded(keyQueue.run(discordId, async () => {
    await beforeUserSlot?.();
    return userMutationQueue.run(discordId, operation);
  }));
}

/**
 * Runs a key revoke, serialized against the user's key changes only.
 * @param discordId - Discord snowflake of the key's owner.
 * @param operation - The revoke to run once the key slot is held.
 * @returns `operation`'s result; rejects with a `TimeoutError` if it is still queued or
 *   running after 15s, in which case it will still run.
 */
export function runStreamdeckKeyRevoke<T>(discordId: string, operation: () => Promise<T>): Promise<T> {
  return bounded(keyQueue.run(discordId, operation));
}
