/**
 * Per-user ordering for Stream Deck key changes. Revokes need to serialize with requests and
 * rotations without holding the user's {@link userMutationQueue} slot, which admin user removal
 * and role changes also wait on: a stalled revoke would make those fail (tried in PR #1539).
 *
 * So there is a second queue, for key changes only. A request or rotation takes the key slot
 * *first* and the user slot inside it; a revoke takes only the key slot. Nothing that holds a user
 * slot may wait for a key slot, or the two queues could deadlock.
 *
 * The queue is in memory, so a revoke is also written at once, ahead of it: a restart can't drop
 * what was already written.
 */
import { createMutationQueue } from './mutationQueue';
import { userMutationQueue } from './userMutationQueue';
import { withTimeout } from './withTimeout';
import { createLogger } from './logger';

const log = createLogger('StreamdeckKeys');
const keyQueue = createMutationQueue();

const KEY_CHANGE_TIMEOUT_MS = 15_000;

/** How many revokes are still waiting for their turn, by key owner and guild. */
const pendingRevokes = new Map<string, number>();

/**
 * Whether a revoke for this user and guild has yet to finish its turn. A key change asking from
 * inside its slot was queued before that revoke, so it should not grant access.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild being revoked.
 * @returns True while such a revoke is queued or running.
 */
export function isStreamdeckKeyRevokePending(discordId: string, guildId: string): boolean {
  return pendingRevokes.has(`${discordId}:${guildId}`);
}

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
 * @returns `operation`'s result; rejects with a `TimeoutError` if it is still queued or
 *   running after 15s, in which case it will still run.
 */
export function runStreamdeckKeyChange<T>(discordId: string, operation: () => Promise<T>): Promise<T> {
  return bounded(keyQueue.run(discordId, () => userMutationQueue.run(discordId, operation)));
}

/**
 * Runs a key revoke twice: at once, so it is stored even if the bot restarts while other key
 * changes are ahead of it, and again in the user's key slot, to undo one of those changes that
 * granted access in between.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild being revoked.
 * @param revoke - The revoke, safe to repeat. The second call's result is the one returned.
 * @returns `revoke`'s result; rejects with a `TimeoutError` if the second call is still queued or
 *   running after 15s, in which case it will still run unless the bot restarts first.
 */
export function runStreamdeckKeyRevoke<T>(discordId: string, guildId: string, revoke: () => Promise<T>): Promise<T> {
  // Handled here, not in the queued step, which may not start for a while.
  const first = revoke().then(
    () => {},
    (err: unknown) => log.warn('Immediate Stream Deck key revoke failed; it is retried in turn:', err),
  );
  const pendingKey = `${discordId}:${guildId}`;
  pendingRevokes.set(pendingKey, (pendingRevokes.get(pendingKey) ?? 0) + 1);
  return bounded(keyQueue.run(discordId, async () => {
    try {
      await first;
      return await revoke();
    } finally {
      const left = (pendingRevokes.get(pendingKey) ?? 1) - 1;
      if (left > 0) pendingRevokes.set(pendingKey, left);
      else pendingRevokes.delete(pendingKey);
    }
  }));
}
