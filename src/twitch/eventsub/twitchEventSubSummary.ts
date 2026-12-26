import type { SubscribeAttempt } from './twitchEventSubCreate';

// Counting what one EventSub subscribe pass did and turning it into the single line logged for it,
// so a reconnect doesn't log a line per subscription type. Used by twitchEventSubSubscriptions.ts.

/** A spec that didn't end up live, and why. */
interface FailedSpec {
  type: string;
  kind: 'auth' | 'transient';
}

/** What one pass did with its specs. */
export interface SubscribeTally {
  /** Specs freshly created. */
  created: number;
  /** Specs already live and enabled on this session. */
  kept: number;
  /** Specs Twitch reported as already existing (409 Conflict). */
  existed: number;
  /** Stale subscriptions deleted before their spec was recreated. */
  replaced: number;
  failed: FailedSpec[];
}

/** The one line to log for a pass, and the level to log it at. */
export interface SubscribeSummary {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

/** Characters of the session id shown in the summary: enough to tell sessions apart. */
const SHORT_SESSION_ID_LENGTH = 12;

/**
 * A tally with nothing counted yet.
 * @returns A fresh, empty {@link SubscribeTally}.
 */
export function newSubscribeTally(): SubscribeTally {
  return { created: 0, kept: 0, existed: 0, replaced: 0, failed: [] };
}

/**
 * Adds one spec's result to the tally.
 * @param tally - The pass's running counts, updated in place.
 * @param type - Subscription type of the spec.
 * @param attempt - How the create (or keep) attempt ended.
 * @param replaced - True if a stale subscription was deleted for this spec first.
 */
export function recordAttempt(tally: SubscribeTally, type: string, attempt: SubscribeAttempt, replaced: boolean): void {
  if (replaced) tally.replaced++;
  if (attempt.kind === 'live') tally[attempt.how]++;
  else tally.failed.push({ type, kind: attempt.kind });
}

/**
 * How loudly a pass is logged: ERROR for a transient failure, WARN for an auth failure, DEBUG when
 * nothing was created or deleted (every spec kept, or reported by Twitch as already existing),
 * otherwise INFO.
 * @param tally - The pass's counts.
 * @param pruned - Unwanted or duplicate subscriptions deleted after the creates.
 * @returns The log level for the summary line.
 */
function summaryLevel(tally: SubscribeTally, pruned: number): SubscribeSummary['level'] {
  if (tally.failed.some((f) => f.kind === 'transient')) return 'error';
  if (tally.failed.length > 0) return 'warn';
  return tally.created + tally.replaced + pruned > 0 ? 'info' : 'debug';
}

/**
 * Builds the summary line of one subscribe pass, naming every failed type.
 * @param pass - The pass: `name` is the streamer's Twitch login, `sessionId` the EventSub session,
 *   `desired` the number of subscription types wanted, `tally` what happened to them and `pruned`
 *   the unwanted or duplicate subscriptions deleted afterwards.
 * @returns The message and the level to log it at.
 */
export function formatSubscribeSummary(pass: {
  name: string; sessionId: string; desired: number; tally: SubscribeTally; pruned: number;
}): SubscribeSummary {
  const { name, sessionId, desired, tally, pruned } = pass;
  const live = tally.created + tally.kept + tally.existed;
  const deleted = [
    ...(tally.replaced > 0 ? [`deleted ${tally.replaced} stale`] : []),
    ...(pruned > 0 ? [`pruned ${pruned} unwanted/duplicate`] : []),
  ];
  const failed = tally.failed.map(({ type, kind }) =>
    `${type} (${kind === 'auth' ? 'auth, user must reconnect Twitch' : 'transient'})`);
  const counts = `${tally.created} created, ${tally.kept} kept, ${tally.existed} already existed`;
  let message = `${name}: subscribed ${live}/${desired} on session ${sessionId.slice(0, SHORT_SESSION_ID_LENGTH)} (${counts})`;
  if (deleted.length > 0) message += ` — ${deleted.join(', ')}`;
  if (failed.length > 0) message += ` — failed: ${failed.join(', ')}`;
  return { level: summaryLevel(tally, pruned), message };
}
