import { createHash } from 'node:crypto';

/**
 * Derives the short id stored in `push_subscription.vapid_key_id` for a VAPID public key. A browser's
 * subscription is only good for the key it subscribed under, so after a key rotation the sender compares ids to skip
 * (not fail on) the rows that belong to the old key.
 * @param publicKey - The VAPID public key (base64url) the browser subscribed under, or the one now configured.
 * @returns The first 16 hex characters of the key's SHA-256, which fits the `CHAR(16)` column.
 */
export function deriveVapidKeyId(publicKey: string): string {
  return createHash('sha256').update(publicKey, 'utf8').digest('hex').slice(0, 16);
}
