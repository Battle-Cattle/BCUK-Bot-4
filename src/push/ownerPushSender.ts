// Sends an owner alert as Web Push to every browser the owner has subscribed (#1251), alongside the Discord DM, so an
// alert still reaches the owner while Discord is down. `sendOwnerAlert` calls it through `ownerAlertPush.ts`.
//
// Single instance only: the subscription cache and the queue of rows waiting to be pruned (`pushSubscriptionCache.ts`)
// live in this process, like the rest of the bot's in-memory state (see CLAUDE.md).
import webpush from 'web-push';
import { createLogger } from '../shared/logger';
import { withTimeout } from '../shared/withTimeout';
import { VAPID_PUBLIC_KEY, WEB_PUSH_ENABLED } from '../shared/config';
import { currentSubscriptions, markSubscriptionGone, noteDeliverySuccess, closeSubscriptionDatabase, primeSubscriptionCache, __resetSubscriptionCacheForTests } from './pushSubscriptionCache';
import type { PushSubscriptionRow } from '../db';
import { deriveVapidKeyId } from './vapidKeyId';
import { checkPushEndpoint } from './pushEndpoint';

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
 * Time one subscription's delivery may take in total, a 413 retry included: the retry gets only what is left of it. The
 * shutdown announcement is cut off after 5 s (`SHUTDOWN_ANNOUNCEMENT_TIMEOUT_MS` in `index.ts`) and the sends run in
 * parallel, so with the subscription lookup's deadline a push service that hangs can't hold it past that.
 */
export const PUSH_DELIVERY_BUDGET_MS = 2_500;
/** How long a push service keeps an undelivered alert for a browser that is offline: an hour. */
const PUSH_TTL_SECONDS = 3_600;
/** Largest JSON payload sent first; the Web Push limit is about 4 KB, and this leaves headroom for encryption overhead. */
const MAX_PAYLOAD_BYTES = 3_000;
/** Payload size for the one retry after a push service answers 413. */
const RETRY_PAYLOAD_BYTES = 800;
/** Cap on the Topic header: 32 URL-safe base64 characters. */
const MAX_TOPIC_LENGTH = 32;
/** Longest title, in characters, sent in a payload. */
const MAX_TITLE_CHARS = 120;
/** Longest tag, in characters, sent in a payload. */
const MAX_TAG_CHARS = 64;
/** Longest url, in characters, sent in a payload; a longer one is replaced by the site root rather than cut into a broken path. */
const MAX_URL_CHARS = 512;
/** Title kept by the last-resort payload. */
const FALLBACK_TITLE_CHARS = 40;

/**
 * Whether owner alerts can also go out as Web Push (all three VAPID settings are set and valid).
 * @returns True when {@link sendOwnerPush} can send.
 */
export function ownerPushEnabled(): boolean {
  return WEB_PUSH_ENABLED;
}

/**
 * Cuts text to at most `max` code points, never in the middle of a surrogate pair.
 * @param text - Text to shorten.
 * @param max - Most code points to keep.
 * @returns The text, or its first `max` code points.
 */
function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/**
 * Builds the JSON payload for the service worker. Title, tag and url are bounded first (a url too long is replaced by
 * `/`, never cut into a broken path). A body too long for `maxBytes` is then cut at a code point and ends with an
 * ellipsis. If the metadata alone is still over `maxBytes`, a minimal payload with a short title and `/` is sent instead.
 * @param alert - What the notification shows.
 * @param maxBytes - Largest payload size in bytes.
 * @returns The JSON string to encrypt and send; at most `maxBytes` long.
 */
function buildPayload(alert: OwnerPushAlert, maxBytes: number): string {
  const title = clip(alert.title, MAX_TITLE_CHARS);
  const tag = clip(alert.tag, MAX_TAG_CHARS);
  const url = Array.from(alert.url).length > MAX_URL_CHARS ? '/' : alert.url;
  const make = (body: string): string => JSON.stringify({ title, body, tag, url });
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
  if (low > 0) return make(`${chars.slice(0, low).join('')}…`);
  const empty = make('');
  if (fits(empty)) return empty;
  return JSON.stringify({ title: clip(alert.title, FALLBACK_TITLE_CHARS), body: '', tag: 'owner-alert', url: '/' });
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
 * @param timeoutMs - Socket timeout for this request, in milliseconds.
 * @returns The status the push service answered with; rejects with the library's error otherwise.
 */
async function sendOnce(row: PushSubscriptionRow, payload: string, topic: string | undefined, timeoutMs: number): Promise<number> {
  const result = await webpush.sendNotification(
    { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
    payload,
    { TTL: PUSH_TTL_SECONDS, urgency: 'high', timeout: timeoutMs, ...(topic ? { topic } : {}) },
  );
  return result.statusCode;
}

/**
 * Handles an error status from one subscription: queues a dead one for deletion (the delete runs in the background) and logs the rest. The endpoint URL
 * is never logged (it is a capability URL); the row id identifies it.
 * @param row - The subscription that failed.
 * @param status - The push service's status code, or null for a network error or timeout.
 * @param err - The error itself, logged for context.
 */
function handleFailure(row: PushSubscriptionRow, status: number | null, err: unknown): void {
  if (status === 404 || status === 410) {
    log.info(`Push subscription ${row.id} is gone (${status}) — removing it.`);
    markSubscriptionGone(row.endpointHash);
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
 * @param stillRelevant - Checked again before the retry: false means the alert went stale while the first send was in flight.
 * @returns True when the push service accepted it; false after a failure, which is logged and handled here.
 */
async function attemptDelivery(row: PushSubscriptionRow, alert: OwnerPushAlert, stillRelevant: () => boolean): Promise<boolean> {
  const topic = topicFor(alert.component);
  const startedAt = Date.now();
  try {
    try {
      await sendOnce(row, buildPayload(alert, MAX_PAYLOAD_BYTES), topic, PUSH_DELIVERY_BUDGET_MS);
    } catch (err) {
      // The retry only gets what is left of the delivery budget, and is skipped when none is.
      const remaining = PUSH_DELIVERY_BUDGET_MS - (Date.now() - startedAt);
      if (statusOf(err) !== 413 || remaining <= 0) throw err;
      // A retry of a stale alert would replace the newer notification that shares its tag and topic.
      if (!stillRelevant()) {
        log.info('Owner push went stale before its 413 retry — skipping the retry.');
        return false;
      }
      await sendOnce(row, buildPayload(alert, RETRY_PAYLOAD_BYTES), topic, remaining);
    }
    if (Date.now() - startedAt >= PUSH_DELIVERY_BUDGET_MS) log.info(`Push to subscription ${row.id} succeeded late.`);
    noteDeliverySuccess(row);
    return true;
  } catch (err) {
    handleFailure(row, statusOf(err), err);
    return false;
  }
}

/**
 * Delivers an alert to one subscription within {@link PUSH_DELIVERY_BUDGET_MS} in total. The library's `timeout` is a
 * socket inactivity timeout, so a response that keeps trickling in could outlast it; this deadline does not depend on it.
 * The abandoned request is left to finish or fail on its own.
 * @param row - The subscription.
 * @param alert - What the notification shows.
 * @param stillRelevant - Whether the alert is still current, checked again before a 413 retry.
 * @returns True when the push service accepted it in time; false when it failed, or the row's endpoint is not on a known push service.
 */
async function deliver(row: PushSubscriptionRow, alert: OwnerPushAlert, stillRelevant: () => boolean): Promise<boolean> {
  // The subscribe route only stores endpoints that pass this check; repeating it here keeps a row that got in some other
  // way (a manual insert, an older allow-list) from making the bot send to an arbitrary host. `web-push` parses the URL
  // with Node's legacy parser, so the check also guards against the two parsers disagreeing about the host.
  if (checkPushEndpoint(row.endpoint) !== 'ok') {
    log.warn(`Push subscription ${row.id} has an endpoint on no known push service — skipping it.`);
    return false;
  }
  try {
    return await withTimeout(attemptDelivery(row, alert, stillRelevant), PUSH_DELIVERY_BUDGET_MS, 'Push delivery');
  } catch {
    // Only the deadline can reject: attemptDelivery handles, and logs, its own failures and late successes.
    log.info(`Push to subscription ${row.id} has had no answer within ${PUSH_DELIVERY_BUDGET_MS} ms; not waiting for it.`);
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
 * Asks again whether an alert is still current, for a retry after the first send. A fixed alert always is; a builder is
 * run again and counts as current while it still returns an alert, so it must be cheap and safe to repeat.
 * @param alert - The alert, or the function building it.
 * @returns False when the builder now drops the alert as no longer relevant.
 */
function stillRelevant(alert: OwnerPushAlert | (() => OwnerPushAlert | null)): boolean {
  return typeof alert !== 'function' || alert() !== null;
}

/**
 * Sends an owner alert as Web Push to every owner subscription. Never throws. Does nothing when Web Push is off.
 * @param alert - What to show, or a function building it that runs immediately before sending, after the
 *   subscriptions are loaded and again before a 413 retry (so it must be cheap and safe to repeat); returning null
 *   drops the alert as no longer relevant (not a failure).
 * @returns True when at least one push service accepted the alert; false when push is off, there are no subscriptions
 *   for the current VAPID key, the alert went stale, or every send failed.
 */
export async function sendOwnerPush(alert: OwnerPushAlert | (() => OwnerPushAlert | null)): Promise<boolean> {
  if (!WEB_PUSH_ENABLED) return false;
  try {
    const usable = await usableSubscriptions();
    const resolved = usable.length > 0 ? resolveAlert(alert) : null;
    if (!resolved) return false;
    const results = await Promise.all(usable.map((row) => deliver(row, resolved, () => stillRelevant(alert))));
    return results.some(Boolean);
  } catch (err) {
    log.error('Failed to send owner push:', err);
    return false;
  }
}

/**
 * Gets the sender ready at startup by loading the owner's subscriptions and listening for changes. Does nothing when
 * Web Push is off, and never rejects.
 * @returns Resolves once the first load has finished or failed.
 */
export async function primeOwnerPushSender(): Promise<void> {
  if (WEB_PUSH_ENABLED) await primeSubscriptionCache();
}

/** Stops the sender using the database, just before shutdown closes the pool (see {@link closeSubscriptionDatabase}). */
export function stopOwnerPushDatabaseUse(): void {
  closeSubscriptionDatabase();
}

/**
 * Test-only: forgets the cached subscriptions and queued prunes, so each test starts from a clean slate.
 * @internal
 */
export function __resetOwnerPushForTests(): void {
  __resetSubscriptionCacheForTests();
}
