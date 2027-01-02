// The permissions an API key can hold, as stored in `api_key_permission.permission`.

/** Every permission a key can hold. One added later is never given to existing keys automatically. */
export const API_PERMISSIONS = [
  'sfx.play',
  'voice.control',
  'commands.trigger',
  'commands.manage',
  'raffle.start',
  'videos.play',
  'companion.events',
  'clips.create',
] as const;

/** One permission an API key can hold. */
export type ApiPermission = (typeof API_PERMISSIONS)[number];

/** What each permission lets an app do, as the web panel words it. */
export const API_PERMISSION_LABELS: Readonly<Record<ApiPermission, string>> = {
  'sfx.play': 'List and play sound effects',
  'voice.control': 'List voice channels, join and leave',
  'commands.trigger': 'List and trigger advanced commands',
  'commands.manage': 'List, enable and disable advanced commands',
  'raffle.start': 'Start a raffle',
  'videos.play': 'List and play shared videos',
  'companion.events': 'Receive companion events and report back on them',
  'clips.create': 'Make a Twitch clip of your stream',
};

/** The permission for the companion routes. */
export const COMPANION_PERMISSION: ApiPermission = 'companion.events';

/**
 * What a Stream Deck key can do: what one could do before permissions existed. Listed out, so a
 * permission added later isn't required of, or given to, these keys.
 */
export const STREAMDECK_PERMISSIONS: readonly ApiPermission[] = [
  'sfx.play', 'voice.control', 'commands.trigger', 'commands.manage', 'raffle.start', 'videos.play',
];

/**
 * Whether a stored string is a permission this build knows.
 * @param value A permission string read from the database.
 * @returns True for a known permission.
 */
export function isApiPermission(value: string): value is ApiPermission {
  return (API_PERMISSIONS as readonly string[]).includes(value);
}
