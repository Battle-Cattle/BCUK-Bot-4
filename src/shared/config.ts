import dotenv from 'dotenv';
import webpush from 'web-push';
import { createLogger } from './logger';
dotenv.config();

/**
 * Reads a required environment variable.
 * @param name - Environment variable name.
 * @returns Its value.
 * @throws If the variable is unset or empty.
 */
function require_env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export const DISCORD_TOKEN = require_env('DISCORD_TOKEN');

export const TWITCH_USERNAME = require_env('TWITCH_USERNAME');

// Twitch stream monitor (stream announcements — separate from chat bot)
// Client credentials for Twitch API / EventSub
export const TWITCH_CLIENT_ID     = require_env('TWITCH_CLIENT_ID');
export const TWITCH_CLIENT_SECRET = require_env('TWITCH_CLIENT_SECRET');

export const DB_HOST = process.env.DB_HOST ?? 'localhost';
/**
 * Reads an optional whole-number env var that must fall within `[min, max]`. Unlike
 * {@link parsePositiveIntEnv}, a malformed value is a startup error rather than a silent
 * fallback: these settings (ports, the command cooldown) have no safe default to fall back to
 * once someone has tried to set them. Uses Number (not parseInt) so values like `3000abc` or
 * `30.5` are rejected instead of being truncated to a valid-looking number.
 * @param name - Environment variable name.
 * @param fallback - Value to use when the variable is unset or blank.
 * @param min - Smallest accepted value.
 * @param max - Largest accepted value.
 * @returns The parsed value, or `fallback`.
 * @throws If the variable is set to anything other than a whole number within `[min, max]`.
 */
function parseIntEnvInRange(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: must be a whole number from ${min} to ${max}, got '${raw}'`);
  }
  return parsed;
}

const MAX_PORT = 65535;

export const DB_PORT = parseIntEnvInRange('DB_PORT', 3306, 1, MAX_PORT);
export const DB_USER = require_env('DB_USER');
export const DB_PASSWORD = require_env('DB_PASSWORD');
export const DB_NAME = require_env('DB_NAME');

/**
 * Parses an env var as a positive integer. Uses Number (not parseInt) so malformed values like
 * `1024MB` or `1.5` fall back to the safe default instead of being silently truncated to a
 * valid-looking cap.
 * @param envVar - Raw environment variable value.
 * @param fallback - Value to use when `envVar` is missing or not a positive integer.
 * @returns The parsed value, or `fallback`.
 */
function parsePositiveIntEnv(envVar: string | undefined, fallback: number): number {
  const parsed = Number(envVar);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Upload folders. A blank setting means the default, the same way scripts/install-systemd-service.sh
// reads them when it grants the sandboxed service write access to each one.
export const SFX_FOLDER = process.env.SFX_FOLDER?.trim() || './sfx';
/**
 * Where chunked uploads of SFX sounds and alert images/sounds are assembled before they're
 * checked and stored. Overlay videos use `OVERLAY_FOLDER/.incoming/chunked` instead, so finishing
 * one is a rename on the same disk.
 */
export const UPLOAD_INCOMING_FOLDER = process.env.UPLOAD_INCOMING_FOLDER?.trim() || './upload-incoming';
export const SFX_MAX_FILE_MB = parsePositiveIntEnv(process.env.SFX_MAX_FILE_MB, 10);
export const OVERLAY_FOLDER = process.env.OVERLAY_FOLDER?.trim() || './overlay-videos';
/**
 * Largest `OVERLAY_MAX_FILE_MB` that still fits the `size_bytes` column (`INT UNSIGNED`, at most
 * 4294967295 bytes): 4096 MB is one byte too many. A bigger limit is clamped to this at startup, so a
 * file the column can't hold is refused when the upload starts, not after it has been transcoded and hashed.
 * A transcode can still make a stored WebM larger than the upload, so a file just under the cap may
 * be refused at the end; that is the same clean failure as before.
 */
export const OVERLAY_MAX_FILE_MB_CEILING = 4095;
const overlayMaxFileMbSetting = parsePositiveIntEnv(process.env.OVERLAY_MAX_FILE_MB, 500);
if (overlayMaxFileMbSetting > OVERLAY_MAX_FILE_MB_CEILING) {
  createLogger('Config').warn(
    `OVERLAY_MAX_FILE_MB=${overlayMaxFileMbSetting} is above ${OVERLAY_MAX_FILE_MB_CEILING}, the most the stored size column can hold; using ${OVERLAY_MAX_FILE_MB_CEILING}`,
  );
}
export const OVERLAY_MAX_FILE_MB = Math.min(overlayMaxFileMbSetting, OVERLAY_MAX_FILE_MB_CEILING);
/**
 * Most megabytes of overlay video one streamer may store: their uploads (as stored, so after a
 * MOV's conversion) plus the videos they imported from the public library, each counted in full.
 */
export const OVERLAY_MAX_TOTAL_MB_PER_STREAMER = parsePositiveIntEnv(process.env.OVERLAY_MAX_TOTAL_MB_PER_STREAMER, 1024);
/** Most megabytes the public overlay video library's own files may add up to. */
export const OVERLAY_LIBRARY_MAX_TOTAL_MB = parsePositiveIntEnv(process.env.OVERLAY_LIBRARY_MAX_TOTAL_MB, 10240);
// A per-file limit above a total cap lets a file through that the quota check then refuses.
for (const [cap, limit, effect] of [
  ['OVERLAY_MAX_TOTAL_MB_PER_STREAMER', OVERLAY_MAX_TOTAL_MB_PER_STREAMER, "can't be stored for a streamer"],
  ['OVERLAY_LIBRARY_MAX_TOTAL_MB', OVERLAY_LIBRARY_MAX_TOTAL_MB, "can't be published to the shared library"],
] as const) {
  if (OVERLAY_MAX_FILE_MB > limit) {
    createLogger('Config').warn(
      `OVERLAY_MAX_FILE_MB=${OVERLAY_MAX_FILE_MB} is above ${cap}=${limit}: a file that size passes the per-file limit but ${effect}`,
    );
  }
}
/**
 * Free space (MB) on the volume holding OVERLAY_FOLDER below which the owner gets a `disk` alert DM
 * (see `diskSpaceMonitor.ts`). 1024 leaves room for a few uploads in progress at the default
 * OVERLAY_MAX_FILE_MB plus their MOV conversions, with time to act before writes start failing.
 */
export const DISK_FREE_ALERT_MB = parsePositiveIntEnv(process.env.DISK_FREE_ALERT_MB, 1024);
/**
 * Longest one MOV → WebM overlay conversion may run before ffmpeg is killed. Encoding transparent
 * VP9 from a few hundred MB of ProRes 4444 can take well over five minutes on a small server.
 */
export const OVERLAY_TRANSCODE_TIMEOUT_MINUTES = parsePositiveIntEnv(process.env.OVERLAY_TRANSCODE_TIMEOUT_MINUTES, 30);
export const COMPANION_MAX_SSE_PER_TOKEN = parsePositiveIntEnv(process.env.COMPANION_MAX_SSE_PER_TOKEN, 3);
export const COMPANION_MAX_SSE_PER_USER = parsePositiveIntEnv(process.env.COMPANION_MAX_SSE_PER_USER, 10);
export const OVERLAY_MAX_SSE_PER_CHANNEL = parsePositiveIntEnv(process.env.OVERLAY_MAX_SSE_PER_CHANNEL, 10);
/** Longest a shared overlay video may start late before it is skipped, in seconds (#917). */
export const SHARED_OVERLAY_MAX_LATE_SECONDS = parsePositiveIntEnv(process.env.SHARED_OVERLAY_MAX_LATE_SECONDS, 3);
/** Milliseconds between a shared video trigger and its start, so every overlay can load it first (#917). */
export const SHARED_OVERLAY_LEAD_MS = parsePositiveIntEnv(process.env.SHARED_OVERLAY_LEAD_MS, 4000);
/** Milliseconds after a shared video trigger during which further triggers are ignored. */
export const SHARED_OVERLAY_TRIGGER_COOLDOWN_MS = parsePositiveIntEnv(process.env.SHARED_OVERLAY_TRIGGER_COOLDOWN_MS, 3000);
/** Milliseconds before the same shared video may be pushed to the overlays again (#917). */
export const SHARED_OVERLAY_PUSH_COOLDOWN_MS = parsePositiveIntEnv(process.env.SHARED_OVERLAY_PUSH_COOLDOWN_MS, 60000);
/** Kilobytes per second all background shared-video preloads may use together, across every overlay (#917). */
export const SHARED_OVERLAY_PRELOAD_KB_PER_SECOND = parsePositiveIntEnv(process.env.SHARED_OVERLAY_PRELOAD_KB_PER_SECOND, 2048);
export const ALERT_ASSETS_FOLDER = process.env.ALERT_ASSETS_FOLDER?.trim() || './alert-assets';
export const ALERT_MAX_IMAGE_MB = parsePositiveIntEnv(process.env.ALERT_MAX_IMAGE_MB, 10);
export const ALERT_MAX_SOUND_MB = parsePositiveIntEnv(process.env.ALERT_MAX_SOUND_MB, 5);
export const ALERT_MAX_SSE_PER_CHANNEL = parsePositiveIntEnv(process.env.ALERT_MAX_SSE_PER_CHANNEL, 10);
export const CHANNEL_POINTS_MAX_SSE_PER_STREAMER = parsePositiveIntEnv(process.env.CHANNEL_POINTS_MAX_SSE_PER_STREAMER, 5);
export const DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER = parsePositiveIntEnv(process.env.DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER, 5);
export const DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER = parsePositiveIntEnv(process.env.DASHBOARD_STREAM_STATS_MAX_SSE_PER_USER, 5);
export const DASHBOARD_STATUS_MAX_SSE_PER_GUILD = parsePositiveIntEnv(process.env.DASHBOARD_STATUS_MAX_SSE_PER_GUILD, 10);
export const OVERLAY_STATUS_MAX_SSE_PER_STREAMER = parsePositiveIntEnv(process.env.OVERLAY_STATUS_MAX_SSE_PER_STREAMER, 3);
export const ALERT_STATUS_MAX_SSE_PER_STREAMER = parsePositiveIntEnv(process.env.ALERT_STATUS_MAX_SSE_PER_STREAMER, 3);
export const SSE_MAX_TOTAL_CONNECTIONS = parsePositiveIntEnv(process.env.SSE_MAX_TOTAL_CONNECTIONS, 500);
export const GLOBAL_COOLDOWN_MS = parseIntEnvInRange('GLOBAL_COOLDOWN_MS', 3000, 0, Number.MAX_SAFE_INTEGER);

// Web panel
export const WEB_PORT = parseIntEnvInRange('WEB_PORT', 3000, 1, MAX_PORT);
// Interface the panel binds to. Loopback by default: the app trusts exactly one X-Forwarded-For
// hop (`trust proxy: 1`, set for Caddy), so a client able to reach the port directly could spoof
// its IP and dodge the IP-keyed rate limiters. Set it to a private interface only when the
// reverse proxy runs on another host or in a container.
export const WEB_HOST = process.env.WEB_HOST?.trim() || '127.0.0.1';
export const SESSION_SECRET = require_env('SESSION_SECRET');
if (SESSION_SECRET === '__REQUIRED_GENERATE_LONG_RANDOM_SECRET__') {
  throw new Error('SESSION_SECRET has not been set — replace the placeholder in .env with a long random string');
}
if (SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters long');
}
export const DISCORD_CLIENT_ID = require_env('DISCORD_CLIENT_ID');
export const DISCORD_CLIENT_SECRET = require_env('DISCORD_CLIENT_SECRET');
export const DISCORD_CALLBACK_URL = require_env('DISCORD_CALLBACK_URL');
export const PUBLIC_URL = new URL(DISCORD_CALLBACK_URL).origin;

const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;

/**
 * Parses a comma-separated list of Discord snowflakes. Blank entries are ignored; anything
 * that isn't a snowflake is a startup error, so a typo can't silently leave a guild off a
 * security allowlist.
 * @param name - Environment variable name.
 * @returns The set of snowflakes (empty when the variable is unset or blank).
 * @throws If any entry isn't a 17–20 digit Discord snowflake.
 */
function parseSnowflakeListEnv(name: string): ReadonlySet<string> {
  const ids = (process.env[name] ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const invalid = ids.find((id) => !DISCORD_SNOWFLAKE_RE.test(id));
  if (invalid !== undefined) {
    throw new Error(`Invalid ${name}: '${invalid}' is not a Discord server ID`);
  }
  return new Set(ids);
}

// Discord servers whose owner is made a panel Admin automatically the first time the bot joins
// them. Any other server the bot is added to is recorded but stays inert (no member, not served)
// until the bot owner adds its first member on the panel's Users page. Empty by default, so
// adding the bot to a server never grants anyone panel access on its own.
export const DISCORD_AUTO_PROVISION_GUILD_IDS = parseSnowflakeListEnv('DISCORD_AUTO_PROVISION_GUILD_IDS');

// Twitch EventSub OAuth callback URL — required when any channel enables follow/sub notifications.
// Must be registered in the Twitch developer console for the same app as TWITCH_CLIENT_ID.
export const TWITCH_EVENTSUB_REDIRECT_URI = process.env.TWITCH_EVENTSUB_REDIRECT_URI ?? '';

// Twitch chat bot OAuth callback URL — required to connect the bot's own chat account via
// /admin/bot-auth (see issue #550). Must be registered in the Twitch developer console for the
// same app as TWITCH_CLIENT_ID, in addition to (not instead of) TWITCH_EVENTSUB_REDIRECT_URI.
export const TWITCH_BOT_OAUTH_REDIRECT_URI = process.env.TWITCH_BOT_OAUTH_REDIRECT_URI ?? '';

// AES-256-GCM key for encrypting broadcaster OAuth tokens at rest.
// Must be exactly 64 hex characters (32 bytes). Generate with: openssl rand -hex 32
// Required to use the Twitch OAuth connect flow for follow/sub notifications.
export const EVENTSUB_TOKEN_SECRET = process.env.EVENTSUB_TOKEN_SECRET ?? '';
// Validated eagerly (like SESSION_SECRET above) instead of leaving it to the first
// encryptToken/decryptToken call — otherwise a malformed value boots cleanly and only
// surfaces as a generic error the first time a streamer connects EventSub.
if (EVENTSUB_TOKEN_SECRET !== '' && !/^[0-9a-fA-F]{64}$/.test(EVENTSUB_TOKEN_SECRET)) {
  throw new Error('EVENTSUB_TOKEN_SECRET must be exactly 64 hex characters (32 bytes)');
}
// The key EVENTSUB_TOKEN_SECRET replaced, kept only during a rotation: tokens written under it still
// decrypt, and startup re-encrypts them under the active key (see the README's "Rotating
// EVENTSUB_TOKEN_SECRET"). Never used to encrypt. Remove it once startup reports nothing left.
export const EVENTSUB_TOKEN_SECRET_PREVIOUS = process.env.EVENTSUB_TOKEN_SECRET_PREVIOUS ?? '';
if (EVENTSUB_TOKEN_SECRET_PREVIOUS !== '') {
  if (!/^[0-9a-fA-F]{64}$/.test(EVENTSUB_TOKEN_SECRET_PREVIOUS)) {
    throw new Error('EVENTSUB_TOKEN_SECRET_PREVIOUS must be exactly 64 hex characters (32 bytes)');
  }
  if (EVENTSUB_TOKEN_SECRET === '') {
    throw new Error('EVENTSUB_TOKEN_SECRET_PREVIOUS is set but EVENTSUB_TOKEN_SECRET is not — set the new key as EVENTSUB_TOKEN_SECRET');
  }
}

/** Validated VAPID settings for Web Push. */
export interface VapidConfig {
  /** Application server public key, URL-safe base64 of a 65-byte uncompressed P-256 point. */
  publicKey: string;
  /** Application server private key, URL-safe base64 of 32 bytes. */
  privateKey: string;
  /** Contact for the push service: a `mailto:` or `https:` URL. */
  subject: string;
}

const VAPID_PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{87}$/;
const VAPID_PRIVATE_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Checks a VAPID subject is a `mailto:` address or an `https:` URL, as push services require.
 * @param subject - Trimmed value of VAPID_SUBJECT.
 * @returns True when the subject is acceptable.
 */
function isValidVapidSubject(subject: string): boolean {
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) return true;
  try {
    return new URL(subject).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Reads VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT. Push is on only when all three are
 * set and valid; anything else yields `config: null`, plus a `warning` unless all three are unset.
 * Never throws: a bad push setting must not stop the bot booting. Warnings name the settings, never their values.
 * @param env - Environment to read, normally `process.env`.
 * @returns The validated config (or `null` when push is off) and the warning to log, if any.
 */
export function parseVapidConfig(env: NodeJS.ProcessEnv): { config: VapidConfig | null; warning: string | null } {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? '';
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? '';
  const subject = env.VAPID_SUBJECT?.trim() ?? '';
  const missing = [
    ['VAPID_PUBLIC_KEY', publicKey],
    ['VAPID_PRIVATE_KEY', privateKey],
    ['VAPID_SUBJECT', subject],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length === 3) return { config: null, warning: null };
  if (missing.length > 0) {
    return { config: null, warning: `Web Push is off: ${missing.join(', ')} not set (all three VAPID settings are required)` };
  }
  const invalid = [
    ['VAPID_PUBLIC_KEY', VAPID_PUBLIC_KEY_RE.test(publicKey)],
    ['VAPID_PRIVATE_KEY', VAPID_PRIVATE_KEY_RE.test(privateKey)],
    ['VAPID_SUBJECT', isValidVapidSubject(subject)],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  if (invalid.length > 0) {
    return { config: null, warning: `Web Push is off: ${invalid.join(', ')} invalid (keys come from \`npx web-push generate-vapid-keys\`; the subject is a mailto: or https: URL)` };
  }
  return { config: { publicKey, privateKey, subject }, warning: null };
}

// Tiltify application credentials for charity donations (#1758). Without both, the feature is off.
export const TILTIFY_CLIENT_ID = process.env.TILTIFY_CLIENT_ID?.trim() ?? '';
export const TILTIFY_CLIENT_SECRET = process.env.TILTIFY_CLIENT_SECRET?.trim() ?? '';
/** True when both Tiltify credentials are set, so the donation poll may run. */
export const TILTIFY_ENABLED = TILTIFY_CLIENT_ID !== '' && TILTIFY_CLIENT_SECRET !== '';
if (!TILTIFY_ENABLED && (TILTIFY_CLIENT_ID || TILTIFY_CLIENT_SECRET)) {
  createLogger('Config').warn('Tiltify is off: TILTIFY_CLIENT_ID and TILTIFY_CLIENT_SECRET must both be set');
}

// OpenAI API key, used only for the owner-only "Suggest description" SFX feature.
// Leave unset to keep that feature disabled — everything else works without it.
export const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';

// Web Push (VAPID) for owner alerts (#1251). Push stays off unless all three settings are set and
// valid; a half-set or malformed config logs one warning at startup and leaves it off.
const vapid = parseVapidConfig(process.env);
let vapidConfig = vapid.config;
if (vapid.warning) createLogger('Config').warn(vapid.warning);
if (vapidConfig) {
  // Registers the details with web-push for every later send, and lets the library reject keys the
  // format checks above can't (it decodes them and checks their byte lengths).
  try {
    webpush.setVapidDetails(vapidConfig.subject, vapidConfig.publicKey, vapidConfig.privateKey);
  } catch (err) {
    createLogger('Config').warn(`Web Push is off: web-push rejected the VAPID settings (${err instanceof Error ? err.message : 'unknown error'})`);
    vapidConfig = null;
  }
}
export const VAPID_PUBLIC_KEY = vapidConfig?.publicKey ?? '';
export const VAPID_PRIVATE_KEY = vapidConfig?.privateKey ?? '';
export const VAPID_SUBJECT = vapidConfig?.subject ?? '';
/** True when all three VAPID settings are set and valid, so owner alerts may also go out as Web Push. */
export const WEB_PUSH_ENABLED = vapidConfig !== null;
