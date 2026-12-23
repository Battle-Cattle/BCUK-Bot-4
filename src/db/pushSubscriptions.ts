import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { getPool } from './pool';

/** A stored Web Push subscription, as the sender needs it to deliver one push. */
export interface PushSubscriptionRow {
  /** Auto-increment id of the row. */
  id: string;
  /** Discord snowflake of the user the browser subscribed as. */
  discordId: string;
  /** The push service URL the notification is posted to. */
  endpoint: string;
  /** SHA-256 hex of `endpoint`, the subscription's identity. */
  endpointHash: string;
  /** The subscription's public key (base64url). */
  p256dh: string;
  /** The subscription's auth secret (base64url). */
  auth: string;
  /** Id of the VAPID public key the browser subscribed under. */
  vapidKeyId: string;
  /** Short browser label for the opt-in UI, or null. */
  userAgentLabel: string | null;
  /** When the row was first created. */
  createdAt: Date;
  /** When a push last reached the endpoint, or null if none has. */
  lastSuccessAt: Date | null;
}

/** What a browser hands over when it subscribes. */
export interface PushSubscriptionInput {
  /** The push service URL. */
  endpoint: string;
  /** The subscription's public key (base64url). */
  p256dh: string;
  /** The subscription's auth secret (base64url). */
  auth: string;
  /** Id of the VAPID public key the browser subscribed under. */
  vapidKeyId: string;
  /** Short browser label, or null. */
  userAgentLabel: string | null;
}

/**
 * Hashes a push endpoint URL into the value the table is unique on.
 * @param endpoint - The push service URL.
 * @returns The lowercase hex SHA-256 of the URL (64 characters).
 */
export function hashPushEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint, 'utf8').digest('hex');
}

/**
 * Maps a `push_subscription` row to a `PushSubscriptionRow`.
 * @param row - A row selected with every column of the table.
 * @returns The mapped subscription; BIGINT ids stay strings.
 */
function mapRow(row: mysql.RowDataPacket): PushSubscriptionRow {
  return {
    id: String(row.id),
    discordId: String(row.discord_id),
    endpoint: String(row.endpoint),
    endpointHash: String(row.endpoint_hash),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    vapidKeyId: String(row.vapid_key_id),
    userAgentLabel: row.user_agent_label === null ? null : String(row.user_agent_label),
    createdAt: row.created_at as Date,
    lastSuccessAt: (row.last_success_at as Date | null) ?? null,
  };
}

/**
 * Stores a browser's push subscription for a user. The same endpoint subscribing again replaces its
 * keys and label (keeping `created_at`), and if it comes from another user the row moves to that user.
 * `last_success_at` is cleared when the keys, VAPID key or user change.
 * @param discordId - Discord snowflake of the subscribing user.
 * @param input - The subscription the browser produced.
 * @returns Resolves once the row is stored.
 */
export async function upsertPushSubscription(discordId: string, input: PushSubscriptionInput): Promise<void> {
  await getPool().execute(
    `INSERT INTO push_subscription
       (discord_id, endpoint, endpoint_hash, p256dh, auth, vapid_key_id, user_agent_label)
     VALUES (?, ?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       -- First: MySQL assigns left to right, so these comparisons must see the stored values.
       -- The keys are base64url, so case matters: compare bytes, not the column's case-insensitive collation.
       last_success_at  = IF(CAST(push_subscription.p256dh AS BINARY) <=> CAST(new_row.p256dh AS BINARY)
                             AND CAST(push_subscription.auth AS BINARY) <=> CAST(new_row.auth AS BINARY)
                             AND push_subscription.vapid_key_id <=> new_row.vapid_key_id
                             AND push_subscription.discord_id <=> new_row.discord_id,
                             push_subscription.last_success_at, NULL),
       discord_id       = new_row.discord_id,
       endpoint         = new_row.endpoint,
       p256dh           = new_row.p256dh,
       auth             = new_row.auth,
       vapid_key_id     = new_row.vapid_key_id,
       user_agent_label = new_row.user_agent_label`,
    [discordId, input.endpoint, hashPushEndpoint(input.endpoint), input.p256dh, input.auth, input.vapidKeyId, input.userAgentLabel],
  );
}

/** What tells one stored subscription from a later one on the same endpoint. */
export type PushSubscriptionIdentity = Pick<PushSubscriptionRow, 'id' | 'endpointHash' | 'p256dh' | 'auth' | 'vapidKeyId' | 'discordId'>;

/**
 * Records that a push service has just accepted a push for a subscription. Nothing is written when the row is gone (even if
 * the same subscription was stored again as a new row) or its keys, VAPID key or user have changed since the push was sent.
 * @param sent - The subscription as it was when the push was sent.
 * @returns Resolves once the statement has run.
 */
export async function recordPushSubscriptionSuccess(sent: PushSubscriptionIdentity): Promise<void> {
  await getPool().execute(
    `UPDATE push_subscription SET last_success_at = CURRENT_TIMESTAMP
     WHERE id = ? AND endpoint_hash = ? AND CAST(p256dh AS BINARY) = CAST(? AS BINARY) AND CAST(auth AS BINARY) = CAST(? AS BINARY)
       AND vapid_key_id = ? AND discord_id = ?`,
    [sent.id, sent.endpointHash, sent.p256dh, sent.auth, sent.vapidKeyId, sent.discordId],
  );
}

/**
 * Deletes a subscription by its endpoint hash whoever owns it, for the sender dropping an endpoint the push service reports gone.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns True when a row was deleted.
 */
export async function deletePushSubscriptionByHash(endpointHash: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    'DELETE FROM push_subscription WHERE endpoint_hash = ?',
    [endpointHash],
  );
  return result.affectedRows > 0;
}

/**
 * Deletes one of a user's own subscriptions, for the user turning push off in a browser.
 * @param discordId - Discord snowflake of the user; another user's row is never touched.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns True when a row was deleted.
 */
export async function deleteUserPushSubscription(discordId: string, endpointHash: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    'DELETE FROM push_subscription WHERE discord_id = ? AND endpoint_hash = ?',
    [discordId, endpointHash],
  );
  return result.affectedRows > 0;
}

/**
 * Lists the subscriptions an owner alert goes to: those of users currently flagged as the bot owner.
 * @returns Every owner subscription, oldest first.
 */
export async function listOwnerPushSubscriptions(): Promise<PushSubscriptionRow[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT ps.* FROM push_subscription ps
     JOIN \`user\` u ON u.discord_id = ps.discord_id
     WHERE u.is_owner = 1
     ORDER BY ps.id`,
  );
  return rows.map(mapRow);
}

/**
 * Counts the subscriptions that count against a user's cap when they subscribe `endpointHash` again: their rows under
 * the current VAPID key, not counting that endpoint itself. Re-subscribing an endpoint they already have therefore never
 * pushes them over the cap, and rows left under a rotated-out key (which can't receive anything) never fill it.
 * @param discordId - Discord snowflake of the user.
 * @param vapidKeyId - Id of the VAPID key now configured (see `deriveVapidKeyId`); rows under another key are not counted.
 * @param excludeEndpointHash - SHA-256 hex of the endpoint being subscribed, left out of the count.
 * @returns How many other subscriptions the user has under the current key.
 */
export async function countPushSubscriptionsForUser(discordId: string, vapidKeyId: string, excludeEndpointHash: string): Promise<number> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT COUNT(*) AS n FROM push_subscription WHERE discord_id = ? AND vapid_key_id = ? AND endpoint_hash <> ?',
    [discordId, vapidKeyId, excludeEndpointHash],
  );
  // COUNT(*) comes back as a BIGINT string; a user's subscription count is bounded far below 2^53.
  return Number(rows[0]?.n ?? 0);
}
