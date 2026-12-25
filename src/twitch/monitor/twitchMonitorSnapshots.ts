// Orders the answers of the monitor's Helix live-status reads. The poll, immediate checks, grace-period checks and the
// startup check each ask outside the login lock, so answers can arrive out of order.
//
// Each read takes a number before asking, and passes its answer to `applyAnswers` as soon as it has it. A caller that
// then queues for the login lock must do so before its next `await`: the queue is first in, first out, so answers are
// applied in the order they were asked for. An overtaken poll or immediate answer never joins the queue, so it can't
// supersede an announcement still sending. The grace-period check may still take a turn when overtaken, to finish its
// cleanup, and then acts on the newest answer. Immediate checks wait for the startup check, so nothing asked in the same
// run can overtake it.
import type { TwitchStream } from '../twitchApi';
import { recordStreamStatsPoll } from './streamStatsStore';

let lastSnapshot = 0;
/** The newest answer each lowercased login has had: the number of its read, and the stream if it was live. */
const newest = new Map<string, { snapshot: number; stream: TwitchStream | undefined }>();

/**
 * Numbers a Helix live-status read. Call it just before asking.
 * @returns A number higher than any handed out before.
 */
export function nextSnapshot(): number {
  return ++lastSnapshot;
}

/**
 * Takes in the answer to one read: for every login no later read has answered yet, keeps it as the newest and records
 * its stream stats.
 * @param loginToUserId - The lowercased logins asked about, each mapped to its Twitch user ID.
 * @param liveByUserId - The live streams Helix returned, by Twitch user ID.
 * @param snapshot - The number {@link nextSnapshot} gave the read.
 * @returns The entries this answer is the newest for. The others are out of date and must not be applied.
 */
export function applyAnswers(
  loginToUserId: ReadonlyMap<string, string>,
  liveByUserId: ReadonlyMap<string, TwitchStream>,
  snapshot: number,
): Map<string, string> {
  const current = new Map<string, string>();
  for (const [login, userId] of loginToUserId) {
    if (snapshot < (newest.get(login)?.snapshot ?? 0)) continue;
    newest.set(login, { snapshot, stream: liveByUserId.get(userId) });
    current.set(login, userId);
  }
  recordStreamStatsPoll(current, liveByUserId);
  return current;
}

/**
 * The stream in the newest answer for a login.
 * @param login - The already-lowercased Twitch login.
 * @returns The live stream, or undefined when that answer said offline or none has arrived.
 */
export function newestStream(login: string): TwitchStream | undefined {
  return newest.get(login)?.stream;
}

/** The startup live-check now running, or null. */
let startup: Promise<void> | null = null;

/**
 * Marks a startup live-check as running, so immediate checks wait for it: it alone decides what happens to the
 * announcements stored before a restart.
 * @param check - The running startup live-check.
 * @returns The same promise.
 */
export function holdImmediateChecks(check: Promise<void>): Promise<void> {
  closed = false;
  startup = check;
  /** Releases the hold, unless a later startup has taken it over. */
  const release = () => {
    if (startup === check) startup = null;
  };
  void check.then(release, release);
  return check;
}

/**
 * The wait for any startup live-check, including one a restart begins during the wait.
 * @returns Null when none is running, so the caller can carry on without yielding; otherwise a promise that resolves
 *   once none is. A failed startup is reported by its own caller.
 */
export function startupSettled(): Promise<void> | null {
  if (!startup) return null;
  return startup.catch(() => undefined).then(() => startupSettled() ?? undefined);
}

/** True from the start of a teardown until the next startup live-check begins. */
let closed = false;
/** Immediate checks now applying their answer, which may be posting an announcement. */
const applying = new Set<Promise<void>>();

/**
 * Applies an immediate check's answer, unless the monitor is being torn down: the next startup live-check covers it.
 * @param apply - Applies the answer. Called before this returns, so it keeps its place in the login queue.
 * @returns Resolves once the answer is applied, or at once when it was dropped.
 */
export async function applyImmediately(apply: () => Promise<void>): Promise<void> {
  if (closed) return;
  const run = apply();
  applying.add(run);
  try {
    await run;
  } finally {
    applying.delete(run);
  }
}

/**
 * Stops immediate checks applying answers, and waits for the ones already doing so, so that an announcement being posted
 * is recorded before the stored ones are reloaded.
 * @returns Resolves once none is applying.
 */
export async function closeImmediateChecks(): Promise<void> {
  closed = true;
  await Promise.allSettled(applying);
}
