/**
 * The owner's push subscriptions as the sender sees them: a cache that keeps alerts deliverable while the database is
 * down, the queue of dead subscriptions waiting to be deleted, and when each one last took a push. All of it is in this
 * process's memory (single instance only, see CLAUDE.md).
 */
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { listOwnerPushSubscriptions, deletePushSubscriptionByHash, onPushSubscriptionsChanged, recordPushSubscriptionSuccess } from '../db';
import type { PushSubscriptionRow } from '../db';

const log = createLogger('OwnerPush');

/**
 * How long a send waits for the database to list the subscriptions before using the cached list. The pool has no
 * connection-acquire timeout, so a wedged connection could otherwise hold an alert (and the owner-alert state that
 * waits on its result) for minutes.
 */
export const SUBSCRIPTION_LOOKUP_TIMEOUT_MS = 1_500;
/** Shortest time between two writes of one subscription's last success, so a burst of alerts writes it once. */
export const SUCCESS_WRITE_INTERVAL_MS = 5 * 60_000;

/** Subscriptions as of the last successful lookup, used when the database can't be read. */
let cachedSubscriptions: PushSubscriptionRow[] = [];
/** Endpoint hashes the push service reported gone, whose rows could not be deleted yet (database down). */
const pendingPrunes = new Set<string>();
/**
 * Endpoint hashes already pruned, each with the number of the newest lookup started by then. That lookup and older ones
 * may still return the deleted row, so it is filtered out of them.
 */
const prunedAt = new Map<string, number>();
/**
 * When each subscription's last success was last written (epoch milliseconds), keyed by row id, endpoint, keys, VAPID
 * key and user. Emptied whenever a subscription changes, because the change may have cleared a stored time.
 */
const successWrittenAt = new Map<string, number>();
/** True while the latest subscription lookup has failed, so no optional write is sent to a database that is down. */
let lookupFailing = false;
/** Start order of the lookup that last set {@link lookupFailing}. */
let healthLoadNumber = 0;
/** Set once shutdown is about to close the database pool; nothing here may use the database after that. */
let databaseClosed = false;
/** Number of the most recently started lookup. */
let loadsStarted = 0;
/** Number of the lookup whose rows the cache holds, so an older lookup finishing late can't replace a newer one. */
let cacheLoadNumber = 0;
/** Stops the change listener {@link primeSubscriptionCache} started, or null when it has not been started. */
let stopListening: (() => void) | null = null;
/** The prune flush in progress, so concurrent callers share it. */
let flushing: Promise<void> | null = null;

/**
 * Builds the throttle key of a subscription from everything that, when changed, clears its stored last success.
 * @param row - The subscription.
 * @returns The key.
 */
function successKey(row: PushSubscriptionRow): string {
  return JSON.stringify([row.id, row.endpointHash, row.p256dh, row.auth, row.vapidKeyId, row.discordId]);
}

/**
 * Records whether the database could be read, unless a lookup started later has already said.
 * @param loadNumber - Start order of the lookup reporting.
 * @param failing - True when that lookup failed or timed out.
 */
function noteLookupHealth(loadNumber: number, failing: boolean): void {
  if (loadNumber < healthLoadNumber) return;
  healthLoadNumber = loadNumber;
  lookupFailing = failing;
}

/**
 * Reloads the owner's subscriptions from the database into the cache, dropping rows waiting to be pruned.
 * @returns The current owner subscriptions; rejects when the database can't be read.
 */
async function loadSubscriptions(): Promise<PushSubscriptionRow[]> {
  const loadNumber = ++loadsStarted;
  const rows = await listOwnerPushSubscriptions();
  if (loadNumber > cacheLoadNumber) {
    cacheLoadNumber = loadNumber;
    cachedSubscriptions = rows.filter(
      (row) => !pendingPrunes.has(row.endpointHash) && loadNumber > (prunedAt.get(row.endpointHash) ?? 0),
    );
  }
  return cachedSubscriptions;
}

/**
 * Starts keeping the cache fresh: whenever a subscription is added or removed it is reloaded in the background, so a
 * database outage that follows still finds the new rows.
 * @returns A function that stops listening.
 */
export function startSubscriptionCache(): () => void {
  return onPushSubscriptionsChanged(() => {
    // Here rather than when the reload answers: a push may be accepted before it does.
    successWrittenAt.clear();
    if (databaseClosed) return;
    const loading = loadSubscriptions();
    const loadNumber = loadsStarted; // taken by the call just made
    loading.then(
      () => { noteLookupHealth(loadNumber, false); },
      (err: unknown) => {
        noteLookupHealth(loadNumber, true);
        log.warn('Could not refresh push subscriptions after a change:', err);
      },
    );
  });
}

/**
 * Gets the cache ready at startup: starts the change listener (once) and loads the subscriptions, so even a first alert
 * that coincides with a database outage has the owner's browsers to send to. Never rejects: a failed or stalled load
 * (after {@link SUBSCRIPTION_LOOKUP_TIMEOUT_MS}) is logged and the cache stays empty.
 * @returns Resolves once the first load has finished, failed or timed out.
 */
export async function primeSubscriptionCache(): Promise<void> {
  stopListening ??= startSubscriptionCache();
  try {
    // Bounded like a send: a query that never settles must not hold up startup. A late result still fills the cache.
    await withTimeout(loadSubscriptions(), SUBSCRIPTION_LOOKUP_TIMEOUT_MS, 'Push subscription lookup');
  } catch (err) {
    log.warn('Could not load push subscriptions at startup — the cache stays empty until the next send:', err);
  }
}

/**
 * Deletes the rows a push service reported gone and that an earlier send could not delete (database down), dropping
 * the ones that went.
 * @returns Resolves once every queued delete has been tried; a failure leaves that hash queued.
 */
function flushPendingPrunes(): Promise<void> {
  if (databaseClosed) return Promise.resolve();
  // One flush at a time: a send that starts while a delete is stalled would otherwise issue the same DELETE again.
  flushing ??= runPrunes().finally(() => { flushing = null; });
  return flushing;
}

/**
 * Deletes each queued dead subscription in turn, stopping at the first failure.
 * @returns Resolves once every queued delete has been tried; a failure leaves that hash queued.
 */
async function runPrunes(): Promise<void> {
  for (const hash of Array.from(pendingPrunes)) {
    try {
      if (databaseClosed) return;
      await deletePushSubscriptionByHash(hash);
      prunedAt.set(hash, loadsStarted);
      pendingPrunes.delete(hash);
    } catch (err) {
      log.warn('Could not prune a dead push subscription yet — will retry:', err);
      return;
    }
  }
}

/**
 * Records that the push service reported a subscription gone: it leaves the cache at once and its row is deleted in the
 * background, staying queued if the database can't take the delete yet.
 * @param endpointHash - SHA-256 hash of the dead subscription's endpoint.
 */
export function markSubscriptionGone(endpointHash: string): void {
  pendingPrunes.add(endpointHash);
  cachedSubscriptions = cachedSubscriptions.filter((row) => row.endpointHash !== endpointHash);
  // Not awaited: a slow delete must not hold up the send's result. It never rejects, and a failed delete stays queued.
  void flushPendingPrunes();
}

/**
 * Looks up the subscriptions to send to: a fresh read when the database answers within
 * {@link SUBSCRIPTION_LOOKUP_TIMEOUT_MS}, otherwise the last cached list (a lookup that finishes late still refreshes the cache).
 * @returns The owner's subscriptions, empty when the lookup fails and nothing is cached.
 */
export async function currentSubscriptions(): Promise<PushSubscriptionRow[]> {
  // Not awaited: a stalled delete must not hold up the send. It never rejects, and a failed delete stays queued.
  void flushPendingPrunes();
  if (databaseClosed) return cachedSubscriptions;
  const loading = loadSubscriptions();
  const loadNumber = loadsStarted; // taken by the call just made
  try {
    const rows = await withTimeout(loading, SUBSCRIPTION_LOOKUP_TIMEOUT_MS, 'Push subscription lookup');
    noteLookupHealth(loadNumber, false);
    return rows;
  } catch (err) {
    noteLookupHealth(loadNumber, true);
    log.error('Failed to load push subscriptions — falling back to the cached list:', err);
    return cachedSubscriptions.filter((row) => !pendingPrunes.has(row.endpointHash));
  }
}

/**
 * Writes, in the background, that a subscription has just taken a push. Skipped while the database can't be read or
 * is closing, and within {@link SUCCESS_WRITE_INTERVAL_MS} of the last write. A failed write is logged, not retried.
 * @param sent - The subscription as it was when the push was sent.
 */
export function noteDeliverySuccess(sent: PushSubscriptionRow): void {
  if (databaseClosed || lookupFailing) return;
  const key = successKey(sent);
  const now = Date.now();
  if (now - (successWrittenAt.get(key) ?? -Infinity) < SUCCESS_WRITE_INTERVAL_MS) return;
  successWrittenAt.set(key, now);
  recordPushSubscriptionSuccess(sent).catch((err: unknown) => {
    // A later attempt may own the marker by now.
    if (successWrittenAt.get(key) === now) successWrittenAt.delete(key);
    log.warn('Could not record a push subscription\'s last success:', err);
  });
}

/**
 * Stops every database use here, for shutdown: a push that finishes late must not reopen the pool once it is closed.
 * Pushes still go out, to the cached subscriptions.
 */
export function closeSubscriptionDatabase(): void {
  databaseClosed = true;
}

/** Test-only: forgets the cached subscriptions and queued prunes, and stops the listener, so each test starts clean. */
export function __resetSubscriptionCacheForTests(): void {
  cachedSubscriptions = [];
  pendingPrunes.clear();
  prunedAt.clear();
  successWrittenAt.clear();
  lookupFailing = false;
  healthLoadNumber = 0;
  databaseClosed = false;
  loadsStarted = 0;
  cacheLoadNumber = 0;
  stopListening?.();
  stopListening = null;
  flushing = null;
}
