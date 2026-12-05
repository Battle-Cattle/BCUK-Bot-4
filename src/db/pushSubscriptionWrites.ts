// Change-notifying wrappers for pushSubscriptions.ts writes, re-exported by the db.ts facade. The raw module has no
// listener knowledge, so the notification lives here.
import {
  upsertPushSubscription as upsertPushSubscriptionRecord,
  deletePushSubscriptionByHash as deletePushSubscriptionByHashRecord,
  deleteUserPushSubscription as deleteUserPushSubscriptionRecord,
} from './pushSubscriptions';
import type { PushSubscriptionInput } from './pushSubscriptions';
import { notifyPushSubscriptionsChanged } from './pushSubscriptionEvents';
import { withInvalidation } from './withInvalidation';

/**
 * Stores a browser's push subscription for a user and notifies change listeners.
 * @param discordId - Discord snowflake of the subscribing user.
 * @param input - The subscription the browser produced.
 * @returns Resolves once the row is stored and listeners were notified.
 */
export async function upsertPushSubscription(discordId: string, input: PushSubscriptionInput): Promise<void> {
  await withInvalidation(() => upsertPushSubscriptionRecord(discordId, input), notifyPushSubscriptionsChanged);
}

/**
 * Deletes a subscription by endpoint hash whoever owns it, and notifies change listeners.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns True when a row was deleted.
 */
export async function deletePushSubscriptionByHash(endpointHash: string): Promise<boolean> {
  return withInvalidation(() => deletePushSubscriptionByHashRecord(endpointHash), notifyPushSubscriptionsChanged);
}

/**
 * Deletes one of a user's own subscriptions and notifies change listeners.
 * @param discordId - Discord snowflake of the user; another user's row is never touched.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns True when a row was deleted.
 */
export async function deleteUserPushSubscription(discordId: string, endpointHash: string): Promise<boolean> {
  return withInvalidation(() => deleteUserPushSubscriptionRecord(discordId, endpointHash), notifyPushSubscriptionsChanged);
}
