import { createApiKey, findActiveKeyByHash, listApiKeys } from '../db';
import { STREAMDECK_PERMISSIONS, type ApiPermission } from '../shared/apiPermissions';

// For the real-MySQL tests only (npm run test:db).

/**
 * Gives a user another key, as the panel's create form does.
 * @param discordId Discord snowflake of the key owner.
 * @param permissions What the key may do; the Stream Deck permissions by default.
 * @returns The new key's id, secret and version marker.
 */
export async function makeKey(discordId: string, permissions: readonly ApiPermission[] = STREAMDECK_PERMISSIONS) {
  const { createMarker } = await listApiKeys(discordId, '0');
  return createApiKey(discordId, { name: 'Test key', permissions, inactivityDays: 90 }, createMarker);
}

/**
 * The usable key with this hash, as authentication reads it.
 * @param hash Hex SHA-256 of the secret.
 * @returns The key, or null when there is none or it has expired.
 */
export async function findUsableKey(hash: string) {
  const key = await findActiveKeyByHash(hash);
  return key && !key.expired ? key : null;
}
