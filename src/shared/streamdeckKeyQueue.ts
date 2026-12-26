/**
 * Ordering for Stream Deck key changes.
 *
 * Requests and rotations serialize per user. Such a change takes the key slot *first* and the
 * user's {@link userMutationQueue} slot inside it. Nothing that holds a user slot may wait for a
 * key slot, or the two queues could deadlock.
 *
 * A revoke takes neither: admin user removal and role changes wait on the user slot, so a stalled
 * revoke would make those fail (tried in PR #1539), and a revoke waiting behind other changes
 * would exist only in memory, lost on restart. It is written at once. Changes asked for before it
 * can't undo it, because their grants go through {@link runStreamdeckKeyGrant}, which shares a
 * short per-(user, guild) write slot with revokes and refuses once a revoke has landed.
 */
import { createMutationQueue } from './mutationQueue';
import { userMutationQueue } from './userMutationQueue';
import { withTimeout } from './withTimeout';

const keyQueue = createMutationQueue();
const writeQueue = createMutationQueue();

const KEY_CHANGE_TIMEOUT_MS = 15_000;

/** How many revokes have been written since startup, by key owner and guild. */
const revokeCounts = new Map<string, number>();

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
 * A mark to take when a key change is asked for, and to hand to {@link runStreamdeckKeyGrant}
 * when it comes to write.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild.
 * @returns The number of revokes written for them so far.
 */
export function streamdeckKeyRevokeCount(discordId: string, guildId: string): number {
  return revokeCounts.get(`${discordId}:${guildId}`) ?? 0;
}

/**
 * Runs a write that grants or re-requests access, unless a revoke has been written since the
 * change was asked for.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild access is granted in.
 * @param since - {@link streamdeckKeyRevokeCount} from when the change was asked for.
 * @param grant - The write.
 * @returns `grant`'s result, or null when a later revoke means nothing was written.
 */
export function runStreamdeckKeyGrant<T>(
  discordId: string,
  guildId: string,
  since: number,
  grant: () => Promise<T>,
): Promise<T | null> {
  return writeQueue.run(`${discordId}:${guildId}`, async () =>
    streamdeckKeyRevokeCount(discordId, guildId) === since ? grant() : null,
  );
}

/**
 * Writes a revoke at once. It waits only for a grant write already under way for the same user
 * and guild.
 * @param discordId - Discord snowflake of the key's owner.
 * @param guildId - Discord snowflake of the guild being revoked.
 * @param revoke - The revoke. Resolving to false means it was refused and nothing was written.
 * @returns `revoke`'s result; rejects with a `TimeoutError` if it is still running after 15s, in
 *   which case it may still complete.
 */
export function runStreamdeckKeyRevoke<T>(discordId: string, guildId: string, revoke: () => Promise<T>): Promise<T> {
  const key = `${discordId}:${guildId}`;
  return bounded(writeQueue.run(key, async () => {
    const result = await revoke();
    if (result !== false) revokeCounts.set(key, streamdeckKeyRevokeCount(discordId, guildId) + 1);
    return result;
  }));
}
