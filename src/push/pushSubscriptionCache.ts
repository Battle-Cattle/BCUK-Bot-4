/**
 * The owner's push subscriptions as the sender sees them: a cache that keeps alerts deliverable while the database is
 * down, plus the queue of dead subscriptions waiting to be deleted.
 */
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { listOwnerPushSubscriptions, deletePushSubscriptionByHash, onPushSubscriptionsChanged } from '../db';
import type { PushSubscriptionRow } from '../db';

const log = createLogger('OwnerPush');

/**
 * How long a send waits for the database to list the subscriptions before using the cached list. The pool has no
 * connection-acquire timeout, so a wedged connection could otherwise hold an alert (and the owner-alert state that
 * waits on its result) for minutes.
 */
export const SUBSCRIPTION_LOOKUP_TIMEOUT_MS = 1_500;

/** Subscriptions as of the last successful lookup, used when the database can't be read. */
let cachedSubscriptions: PushSubscriptionRow[] = [];
/** Endpoint hashes the push service reported gone, whose rows could not be deleted yet (database down). */
const pendingPrunes = new Set<string>();
/** Number of the most recently started lookup. */
let loadsStarted = 0;
/** Number of the lookup whose rows the cache holds, so an older lookup finishing late can't replace a newer one. */
let cacheLoadNumber = 0;
/** Stops the change listener {@link primeSubscriptionCache} started, or null when it has not been started. */
let stopListening: (() => void) | null = null;
/** The prune flush in progress, so concurrent callers share it. */
let flushing: Promise<void> | null = null;

/**
 * Reloads the owner's subscriptions from the database into the cache, dropping rows waiting to be pruned.
 * @returns The current owner subscriptions; rejects when the database can't be read.
 */
async function loadSubscriptions(): Promise<PushSubscriptionRow[]> {
  const loadNumber = ++loadsStarted;
  const rows = await listOwnerPushSubscriptions();
  if (loadNumber > cacheLoadNumber) {
    cacheLoadNumber = loadNumber;
    cachedSubscriptions = rows.filter((row) => !pendingPrunes.has(row.endpointHash));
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
    loadSubscriptions().catch((err: unknown) => { log.warn('Could not refresh push subscriptions after a change:', err); });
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
      await deletePushSubscriptionByHash(hash);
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
  try {
    return await withTimeout(loadSubscriptions(), SUBSCRIPTION_LOOKUP_TIMEOUT_MS, 'Push subscription lookup');
  } catch (err) {
    log.error('Failed to load push subscriptions — falling back to the cached list:', err);
    return cachedSubscriptions.filter((row) => !pendingPrunes.has(row.endpointHash));
  }
}

/** Test-only: forgets the cached subscriptions and queued prunes, and stops the listener, so each test starts clean. */
export function __resetSubscriptionCacheForTests(): void {
  cachedSubscriptions = [];
  pendingPrunes.clear();
  loadsStarted = 0;
  cacheLoadNumber = 0;
  stopListening?.();
  stopListening = null;
  flushing = null;
}
