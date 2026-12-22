import { createMutationQueue } from '../../shared/mutationQueue';

/** One queue for everything that changes a reward's Twitch settings or its pricing config in this process. */
const rewardQueue = createMutationQueue();

/**
 * Runs `operation` once any earlier edit, pricing save or pricing delete of the same reward has finished, so a save can't
 * write values read before a newer change (a reward edit's cooldown, a Disable Pricing) landed. The reward ID is lowercased,
 * so differently-cased spellings of one UUID share a slot. The bot runs as a single process, so this is the only lock needed;
 * the queue has no timeout of its own, so keep `operation` to calls that are bounded. Its writes to the reward's pricing
 * config and companion confirmation use a short lock wait (`withShortLockTimeout`), which the server enforces, so a slot is freed only after a write has finished or been
 * rolled back. Don't bound a write by only stopping the wait for it: it would still land after a newer change.
 * @param streamerId - Database ID of the streamer who owns the reward.
 * @param twitchRewardId - Twitch UUID of the reward.
 * @param operation - The work to run exclusively for this reward.
 * @returns Resolves or rejects with `operation`'s own result.
 */
export function runRewardExclusive<T>(streamerId: number, twitchRewardId: string, operation: () => Promise<T>): Promise<T> {
  return rewardQueue.run(`${streamerId}:${twitchRewardId.toLowerCase()}`, operation);
}
