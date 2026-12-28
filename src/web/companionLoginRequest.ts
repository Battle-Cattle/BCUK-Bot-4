// What an app asks for at `/companion/login`: the name it calls itself, its device and the permissions.
import { COMPANION_PERMISSION, isApiPermission, type ApiPermission } from '../shared/apiPermissions';

const DEFAULT_APP_NAME = 'Companion app';
const APP_NAME_MAX = 50;
const DEVICE_NAME_MAX = 40;

/** The app's own description of itself and what it wants. */
export interface AppLoginRequest {
  /** Only what the app calls itself: never trusted. */
  appName: string;
  /** The device it says it runs on; empty when it didn't say. */
  deviceName: string;
  permissions: ApiPermission[];
}

/**
 * Makes an app-supplied name safe to show and store: control, format and unassigned characters are
 * removed, whitespace collapsed and the length capped.
 * @param value - The query value.
 * @param max - Most UTF-16 units to keep, the measure the API Keys page limits a name by.
 * @returns The cleaned name, empty when nothing usable was sent.
 */
function cleanName(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const spaced = value.replace(/\s+/g, ' ').replace(/\p{C}/gu, '').trim();
  // Built up by code point, so a surrogate pair is never split.
  let cut = '';
  for (const char of spaced) {
    if (cut.length + char.length > max) break;
    cut += char;
  }
  return cut.trim();
}

/**
 * The permissions asked for. An app that names none, as current companion versions do, asks for
 * companion events only. Unknown names are ignored.
 * @param value - The `permissions` query value: names separated by spaces or commas.
 * @returns The known permissions, or null when some were named and none is known.
 */
function parsePermissions(value: unknown): ApiPermission[] | null {
  if (value === undefined || value === '') return [COMPANION_PERMISSION];
  if (typeof value !== 'string') return null;
  const known = [...new Set(value.split(/[\s,]+/).filter(isApiPermission))];
  return known.length > 0 ? known : null;
}

/**
 * Reads the app's name, device and permissions from the login query.
 * @param query - The request query.
 * @returns The request, or null when the permissions it names are all unknown.
 */
export function parseAppLoginRequest(query: Record<string, unknown>): AppLoginRequest | null {
  const permissions = parsePermissions(query.permissions);
  if (!permissions) return null;
  return {
    appName: cleanName(query.app_name, APP_NAME_MAX) || DEFAULT_APP_NAME,
    deviceName: cleanName(query.device_name, DEVICE_NAME_MAX),
    permissions,
  };
}

/**
 * The name the app's key is given.
 * @param request - The app's name and device.
 * @returns "App (Device)", or the app name alone.
 */
export function appKeyName({ appName, deviceName }: Pick<AppLoginRequest, 'appName' | 'deviceName'>): string {
  return deviceName ? `${appName} (${deviceName})` : appName;
}
