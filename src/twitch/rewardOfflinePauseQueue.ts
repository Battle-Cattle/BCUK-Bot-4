// The Twitch work of the offline reward pause (#1485), queued per streamer so passes, opt-outs and releases never run
// side by side, and the holds that stop pauses while a streamer's credentials are being removed or replaced (#1493).
import { createMutationQueue } from '../shared/mutationQueue';
import { getStreamerById, type DbStreamerEventSub } from '../db';
import { pauseRewards } from './rewardOfflinePausePass';
import { unpauseRewards, type WarnFn } from './rewardOfflineUnpausePass';

const queue = createMutationQueue();
const inFlight = new Set<Promise<void>>();
/** Streamers whose credentials are being removed or replaced, with how many such changes are under way. */
const held = new Map<number, number>();

/**
 * Runs a task in a streamer's queue, after any work already under way for them, and tracks it so shutdown waits for it.
 * @param streamerId - The streamer's `streamer.id`.
 * @param task - The work to run.
 * @returns What the task returned.
 */
export function queueForStreamer<T>(streamerId: number, task: () => Promise<T>): Promise<T> {
  const result = queue.run(String(streamerId), task);
  const settled: Promise<void> = result.then(() => undefined, () => undefined).finally(() => { inFlight.delete(settled); });
  inFlight.add(settled);
  return result;
}

/**
 * Counts one more change under way for a streamer's credentials.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function addHold(streamerId: number): void {
  held.set(streamerId, (held.get(streamerId) ?? 0) + 1);
}

/**
 * Counts one change less for a streamer.
 * @param streamerId - The streamer's `streamer.id`.
 */
export function removeHold(streamerId: number): void {
  const count = (held.get(streamerId) ?? 0) - 1;
  if (count > 0) held.set(streamerId, count);
  else held.delete(streamerId);
}

/**
 * Whether a streamer's pauses are held.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns True while a change to their credentials is under way.
 */
export function isHeld(streamerId: number): boolean {
  return held.has(streamerId);
}

/**
 * Runs one pass with the streamer's credentials as they are now. A pause is dropped when the streamer is held, or when
 * the row no longer holds the Twitch account the decision was made for.
 * @param streamer - The streamer as listed when this was decided.
 * @param action - Which pass to run.
 * @param isCurrent - Whether the pass is still the latest decision.
 * @param warn - Reports a failure.
 * @returns Whether it ran to the end, or null when it was dropped.
 */
export async function runPass(
  streamer: DbStreamerEventSub, action: 'pause' | 'unpause', isCurrent: () => boolean, warn: WarnFn,
): Promise<boolean | null> {
  const current = await getStreamerById(streamer.id);
  if (!current) return null;
  if (action === 'unpause') return unpauseRewards(current, isCurrent, warn);
  if (current.twitch_user_id !== streamer.twitch_user_id) return null;
  return pauseRewards(current, () => isCurrent() && !isHeld(streamer.id), warn);
}

/**
 * Waits for the work under way, then forgets it, so work stuck on Twitch isn't waited for again.
 * @param ms - The longest to wait.
 * @returns Resolves once everything has settled, or after `ms`.
 */
export async function waitForPasses(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); timer.unref(); });
  await Promise.race([Promise.allSettled([...inFlight]), bound]);
  clearTimeout(timer);
  inFlight.clear();
}

/** Forgets every hold, when the pause starts afresh. */
export function clearPassQueue(): void {
  held.clear();
}
