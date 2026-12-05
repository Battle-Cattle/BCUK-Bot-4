// Sends an owner alert as Web Push to every browser the owner has subscribed (#1251), alongside the Discord DM, so an
// alert still reaches the owner while Discord is down. Nothing calls this yet: `sendOwnerAlert` is wired to it in a
// later part.
//
// Single instance only: the subscription cache and the queue of rows waiting to be pruned live in this process,
// like the rest of the bot's in-memory state (see CLAUDE.md).
import webpush from 'web-push';
import { createLogger } from '../shared/logger';
import { VAPID_PUBLIC_KEY, WEB_PUSH_ENABLED } from '../shared/config';
import { listOwnerPushSubscriptions, deletePushSubscriptionByHash, onPushSubscriptionsChanged } from '../db';
import type { PushSubscriptionRow } from '../db';
import { deriveVapidKeyId } from './vapidKeyId';

const log = createLogger('OwnerPush');

/** What a push notification shows and where tapping it goes. */
export interface OwnerPushAlert {
  /** Notification title. */
  title: string;
  /** Notification body text; truncated if the whole payload would be too large. */
  body: string;
  /** Replaces an earlier notification with the same tag instead of stacking a new one. */
  tag: string;
  /** Same-origin path or URL opened when the notification is tapped. */
  url: string;
  /** Component the alert is about, sent as the push `Topic` so a newer alert for it replaces an undelivered older one. */
  component?: string;
}

/**
 * Per-request socket timeout. The shutdown announcement is cut off after 5 s (`SHUTDOWN_ANNOUNCEMENT_TIMEOUT_MS` in
 * `index.ts`), and the sends run in parallel, so one push service that hangs can't hold it past that.
 */
export const PUSH_REQUEST_TIMEOUT_MS = 4_000;
/** How long a push service keeps an undelivered alert for a browser that is offline: an hour. */
const PUSH_TTL_SECONDS = 3_600;
/** Largest JSON payload sent first; the Web Push limit is about 4 KB, and this leaves headroom for encryption overhead. */
const MAX_PAYLOAD_BYTES = 3_000;
/** Payload size for the one retry after a push service answers 413. */
const RETRY_PAYLOAD_BYTES = 800;
/** Cap on the Topic header: 32 URL-safe base64 characters. */
const MAX_TOPIC_LENGTH = 32;

/** Subscriptions as of the last successful lookup, used when the database can't be read. */
let cachedSubscriptions: PushSubscriptionRow[] = [];
/** Endpoint hashes the push service reported gone, whose rows could not be deleted yet (database down). */
const pendingPrunes = new Set<string>();

/**
 * Reloads the owner's subscriptions from the database into the cache, dropping rows waiting to be pruned.
 * @returns The current owner subscriptions; rejects when the database can't be read.
 */
async function loadSubscriptions(): Promise<PushSubscriptionRow[]> {
  const rows = await listOwnerPushSubscriptions();
  cachedSubscriptions = rows.filter((row) => !pendingPrunes.has(row.endpointHash));
  return cachedSubscriptions;
}

/**
 * Starts keeping the cache fresh: whenever a subscription is added or removed it is reloaded in the background, so a
 * database outage that follows still finds the new rows.
 * @returns A function that stops listening.
 */
export function startOwnerPushSender(): () => void {
  return onPushSubscriptionsChanged(() => {
    loadSubscriptions().catch((err: unknown) => { log.warn('Could not refresh push subscriptions after a change:', err); });
  });
}

/**
 * Deletes the rows a push service reported gone and that an earlier send could not delete (database down), dropping
 * the ones that went.
 * @returns Resolves once every queued delete has been tried; a failure leaves that hash queued.
 */
async function flushPendingPrunes(): Promise<void> {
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
 * Looks up the subscriptions to send to: a fresh read when the database answers, otherwise the last cached list.
 * @returns The owner's subscriptions, empty when the lookup fails and nothing is cached.
 */
async function currentSubscriptions(): Promise<PushSubscriptionRow[]> {
  await flushPendingPrunes();
  try {
    return await loadSubscriptions();
  } catch (err) {
    log.error('Failed to load push subscriptions — falling back to the cached list:', err);
    return cachedSubscriptions.filter((row) => !pendingPrunes.has(row.endpointHash));
  }
}

/**
 * Builds the JSON payload for the service worker. A body too long for `maxBytes` is cut at a code point (never in the
 * middle of a surrogate pair) and ends with an ellipsis; title, tag and url are never cut.
 * @param alert - What the notification shows.
 * @param maxBytes - Largest payload size in bytes.
 * @returns The JSON string to encrypt and send; with an empty body when even that is over `maxBytes`.
 */
function buildPayload(alert: OwnerPushAlert, maxBytes: number): string {
  const make = (body: string): string => JSON.stringify({ title: alert.title, body, tag: alert.tag, url: alert.url });
  const fits = (json: string): boolean => Buffer.byteLength(json, 'utf8') <= maxBytes;
  const whole = make(alert.body);
  if (fits(whole)) return whole;
  const chars = Array.from(alert.body);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(make(`${chars.slice(0, mid).join('')}…`))) low = mid;
    else high = mid - 1;
  }
  return make(low > 0 ? `${chars.slice(0, low).join('')}…` : '');
}

/**
 * Turns a component name into a legal Web Push `Topic` (at most 32 URL-safe base64 characters).
 * @param component - Component the alert is about.
 * @returns The topic, or undefined when nothing usable is left.
 */
function topicFor(component: string | undefined): string | undefined {
  const topic = (component ?? '').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, MAX_TOPIC_LENGTH);
  return topic || undefined;
}

/**
 * Reads the HTTP status off an error `web-push` threw. Checks the property rather than `instanceof` so it works
 * across module realms.
 * @param err - The error a send rejected with.
 * @returns The push service's status code, or null for a network error or timeout.
 */
function statusOf(err: unknown): number | null {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : null;
}

/**
 * Sends one payload to one subscription, once.
 * @param row - The subscription.
 * @param payload - JSON to deliver.
 * @param topic - Push `Topic`, if any.
 * @returns The status the push service answered with; rejects with the library's error otherwise.
 */
async function sendOnce(row: PushSubscriptionRow, payload: string, topic: string | undefined): Promise<number> {
  const result = await webpush.sendNotification(
    { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
    payload,
    { TTL: PUSH_TTL_SECONDS, urgency: 'high', timeout: PUSH_REQUEST_TIMEOUT_MS, ...(topic ? { topic } : {}) },
  );
  return result.statusCode;
}

/**
 * Handles an error status from one subscription: queues a dead one for deletion and logs the rest. The endpoint URL
 * is never logged (it is a capability URL); the row id identifies it.
 * @param row - The subscription that failed.
 * @param status - The push service's status code, or null for a network error or timeout.
 * @param err - The error itself, logged for context.
 * @returns Resolves once the row, if dead, has been deleted or queued for deletion.
 */
async function handleFailure(row: PushSubscriptionRow, status: number | null, err: unknown): Promise<void> {
  if (status === 404 || status === 410) {
    pendingPrunes.add(row.endpointHash);
    cachedSubscriptions = cachedSubscriptions.filter((r) => r.endpointHash !== row.endpointHash);
    log.info(`Push subscription ${row.id} is gone (${status}) — removing it.`);
    await flushPendingPrunes();
  } else if (status === 401 || status === 403) {
    log.error(`Push service refused our VAPID credentials for subscription ${row.id} (${status}) — skipping it.`);
  } else {
    log.warn(`Push to subscription ${row.id} failed (${status ?? 'no response'}):`, err instanceof Error ? err.message : err);
  }
}

/**
 * Delivers an alert to one subscription, retrying once with a smaller payload if the push service says it is too large.
 * @param row - The subscription.
 * @param alert - What the notification shows.
 * @returns True when the push service accepted it.
 */
async function deliver(row: PushSubscriptionRow, alert: OwnerPushAlert): Promise<boolean> {
  const topic = topicFor(alert.component);
  try {
    try {
      await sendOnce(row, buildPayload(alert, MAX_PAYLOAD_BYTES), topic);
    } catch (err) {
      if (statusOf(err) !== 413) throw err;
      await sendOnce(row, buildPayload(alert, RETRY_PAYLOAD_BYTES), topic);
    }
    return true;
  } catch (err) {
    await handleFailure(row, statusOf(err), err);
    return false;
  }
}

/**
 * Picks the subscriptions that can receive under the configured VAPID key. Rows made under another key are skipped
 * (they can't receive until the browser subscribes again), never failed or pruned.
 * @returns The usable subscriptions, possibly none.
 */
async function usableSubscriptions(): Promise<PushSubscriptionRow[]> {
  const keyId = deriveVapidKeyId(VAPID_PUBLIC_KEY);
  const all = await currentSubscriptions();
  const usable = all.filter((row) => row.vapidKeyId === keyId);
  if (usable.length < all.length) log.info(`Skipping ${all.length - usable.length} push subscription(s) made under another VAPID key.`);
  return usable;
}

/**
 * Builds the alert to send, running a deferred builder at this moment and logging when it drops the alert.
 * @param alert - The alert, or a function building it that may return null for "no longer relevant".
 * @returns The alert to send, or null when it was dropped as stale.
 */
function resolveAlert(alert: OwnerPushAlert | (() => OwnerPushAlert | null)): OwnerPushAlert | null {
  const resolved = typeof alert === 'function' ? alert() : alert;
  if (!resolved) log.info('Owner push no longer relevant — skipping.');
  return resolved;
}

/**
 * Sends an owner alert as Web Push to every owner subscription. Never throws. Does nothing when Web Push is off.
 * @param alert - What to show, or a function building it that runs immediately before sending, after the
 *   subscriptions are loaded; returning null drops the alert as no longer relevant (not a failure).
 * @returns True when at least one push service accepted the alert; false when push is off, there are no subscriptions
 *   for the current VAPID key, the alert went stale, or every send failed.
 * @public Called by `sendOwnerAlert` once it is wired to push.
 */
export async function sendOwnerPush(alert: OwnerPushAlert | (() => OwnerPushAlert | null)): Promise<boolean> {
  if (!WEB_PUSH_ENABLED) return false;
  try {
    const usable = await usableSubscriptions();
    const resolved = usable.length > 0 ? resolveAlert(alert) : null;
    if (!resolved) return false;
    const results = await Promise.all(usable.map((row) => deliver(row, resolved)));
    return results.some(Boolean);
  } catch (err) {
    log.error('Failed to send owner push:', err);
    return false;
  }
}

/** Test-only: forgets the cached subscriptions and queued prunes, so each test starts from a clean slate. */
export function __resetOwnerPushForTests(): void {
  cachedSubscriptions = [];
  pendingPrunes.clear();
}
