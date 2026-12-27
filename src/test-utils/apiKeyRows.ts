import { createApiKey, listApiKeys } from '../db';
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
