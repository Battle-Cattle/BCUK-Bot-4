/**
 * Parses an HTML checkbox form field: present-and-`'on'` means checked, anything else
 * (absent, unchecked, or a repeated field arriving as an array) means unchecked.
 * @param value - Raw checkbox form value (an array when repeated, undefined when unchecked).
 * @returns True only when the value is exactly `'on'`.
 */
export function parseCheckboxField(value: string | string[] | undefined): boolean {
  return !Array.isArray(value) && value === 'on';
}

/** Largest value a MySQL signed `INT` column can hold. */
export const MAX_INT_COLUMN_VALUE = 2_147_483_647;

/**
 * Parses a whole-number form field: plain decimal digits only (no sign, spaces, fraction or
 * `0x`/`e` forms), within `[min, max]`. A repeated field (arriving as an array) is rejected rather
 * than silently taking the first value, so a duplicated/tampered value can't slip past validation.
 * @param value - Raw form or query value, of any type (an array when repeated).
 * @param min - Smallest allowed value, inclusive.
 * @param max - Largest allowed value, inclusive; defaults to `Number.MAX_SAFE_INTEGER`.
 * @returns The parsed integer, or null when missing, not a whole number, repeated, or out of range.
 */
export function parseIntField(
  value: unknown,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number | null {
  if (Array.isArray(value)) return null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

/**
 * {@link parseIntField} from 0, for a value whose text is also capped in length (leading zeros
 * count towards it).
 * @param value - Raw query value, of any type.
 * @param maxDigits - Most characters the value may have.
 * @returns The parsed integer, or null when not plain digits or longer than `maxDigits`.
 */
export function parseDigitsField(value: unknown, maxDigits: number): number | null {
  return typeof value === 'string' && value.length <= maxDigits ? parseIntField(value, 0) : null;
}

/** Lower bound for {@link parseDecimalField}. */
export interface DecimalFieldBound {
  /** The bound itself. */
  min: number;
  /** True when `min` itself is not allowed (e.g. "strictly positive"). */
  exclusive?: boolean;
}

/**
 * Parses a required decimal form field (e.g. a multiplier) with a lower bound. Rejects arrays
 * (repeated fields), empty/whitespace input, non-numeric input and values below the bound.
 * @param value - Raw form value (an array when repeated).
 * @param bound - The lower bound, and whether it is exclusive.
 * @returns The parsed number, or null when invalid.
 */
export function parseDecimalField(value: string | string[] | undefined, bound: DecimalFieldBound): number | null {
  if (Array.isArray(value)) return null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return n > bound.min || (!bound.exclusive && n === bound.min) ? n : null;
}

/**
 * Parse a positive integer id form field. A repeated field (arriving as an array) is
 * rejected rather than silently taking the first value, so a duplicated/tampered id
 * can't slip past validation — mirrors `parsePositiveBigIntId`.
 * @param value - Raw form value (an array when repeated).
 * @returns The ID as a positive safe integer, or null when missing, malformed, repeated, or out of range.
 */
export function parsePositiveIntId(value: string | string[] | undefined): number | null {
  return parseIntField(value, 1);
}

/**
 * Parse a positive integer id from a JSON request body, where a client may send a number (`7`) or a
 * numeric string (`"7"`). A string goes through the strict {@link parsePositiveIntId}, so `"1e3"`,
 * `"0x10"`, `" 7 "` and the like are rejected rather than coerced the way `Number()` would; a number
 * must itself be a positive safe integer. Anything else (a boolean, array, object, null) is rejected.
 * @param value - The raw JSON field value.
 * @returns The ID as a positive safe integer, or null when missing, malformed or out of range.
 */
export function parseJsonIdField(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1 ? value : null;
  return typeof value === 'string' ? parsePositiveIntId(value) : null;
}

/**
 * Parse a positive BIGINT id form field directly to `bigint`, avoiding precision loss above
 * `Number.MAX_SAFE_INTEGER`. A repeated field (arriving as an array) is rejected rather than
 * silently taking the first value, so a duplicated/tampered id can't slip past validation.
 * @param value - Raw form value (an array when repeated).
 * @returns The ID as a positive `bigint`, or null when missing, malformed, or repeated.
 */
export function parsePositiveBigIntId(value: string | string[] | undefined): bigint | null {
  if (Array.isArray(value)) return null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n ? parsed : null;
}

/**
 * Returns `value` trimmed if it is a string, or an empty string otherwise.
 * @param value - Any value from a form or request body.
 * @returns Trimmed string, or `''` for non-string inputs.
 */
export function trimField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Trims `value` and returns it if non-empty, or `null` if blank/missing.
 * @param value - Raw string from a form field.
 * @returns Non-empty trimmed string, or `null`.
 */
export function normalizeRequiredText(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Allowlist regex for valid trigger strings (e.g. `!clap`, `!my-cmd_1`).
 * Requires a command prefix (`!` or `#`, the only ones `extractCommand` recognises; see
 * `shared/commandPrefix.ts`), then one alphanumeric character, followed by zero or more
 * alphanumeric, underscore, or hyphen characters.
 * Rejects HTML-special characters such as `<`, `>`, `&`, and `"`.
 */
const TRIGGER_RE = /^[!#][a-z0-9][a-z0-9_-]*$/;

/**
 * Normalizes a required single-word (no whitespace) text field to lowercase and
 * validates it against the trigger-name allowlist (`TRIGGER_RE`).
 * Returns `null` if the value is blank, contains whitespace, or contains characters
 * outside the safe allowlist (e.g. HTML-special chars like `<`, `>`, `&`, `"`).
 * @param value - Raw string from a form field.
 * @returns Lowercased, allowlist-validated single-token string, or `null`.
 */
export function normalizeSingleTokenRequiredText(value: string | undefined): string | null {
  const normalized = normalizeRequiredText(value);
  if (!normalized || /\s/.test(normalized)) return null;
  const lower = normalized.toLowerCase();
  return TRIGGER_RE.test(lower) ? lower : null;
}

/**
 * Validates and returns a Discord snowflake ID (17–20 digits), or `null` if invalid.
 * @param value - Raw form field value; anything that isn't a string (missing, or a repeated
 *   field arriving as an array) is invalid.
 * @returns The trimmed snowflake string, or `null`.
 */
export function normalizeDiscordId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^\d{17,20}$/.test(trimmed) ? trimmed : null;
}

/**
 * Parses a multi-value form field of Discord IDs (e.g. repeated `discord_ids` checkboxes). A single
 * value arrives as a string and several as an array; absent or empty means none. Entries that
 * aren't valid snowflakes are dropped.
 * @param raw - The raw form field value.
 * @returns The valid, trimmed Discord IDs, in submission order.
 */
export function parseDiscordIdList(raw: unknown): string[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) values = raw;
  else if (raw) values = [raw];
  return values
    .map((id) => normalizeDiscordId(typeof id === 'string' ? id : undefined))
    .filter((id): id is string => id !== null);
}

/**
 * Returns `value` if it is a string present in `allowed`, otherwise `null`.
 * Used to sanitize query parameters against an explicit allowlist.
 * @param value - Raw query parameter value.
 * @param allowed - Set of permitted string values.
 * @returns The matched string, or `null`.
 */
export function filterQueryParam(value: unknown, allowed: ReadonlySet<string>): string | null {
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

/**
 * Returns true if `redirectUri` is a loopback HTTP URL (127.0.0.1 or localhost,
 * any port). Per RFC 8252 §7.3, only loopback redirects are accepted for the
 * companion app's OAuth flow — anything else risks leaking the authorization
 * code to an attacker-controlled host.
 * @param redirectUri - The redirect URI string to validate.
 * @returns Whether the URI is a permitted loopback redirect target.
 */
export function isLoopbackRedirectUri(redirectUri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
}

/**
 * Regex for a Twitch custom reward's UUID (v1–v5, RFC 4122 variant), used to validate
 * `:twitchRewardId` route params and reward-id form fields.
 */
const REWARD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Extracts and validates a Twitch reward UUID.
 * @param value - The `:twitchRewardId` route param or form field value.
 * @returns The validated UUID, or null if malformed or repeated (an array value).
 */
export function parseRewardIdParam(value: string | string[] | undefined): string | null {
  if (value === undefined || Array.isArray(value)) return null;
  return REWARD_ID_RE.test(value) ? value : null;
}

/**
 * Normalizes a form field that may arrive as a single string or an array of strings
 * (Express's behaviour for repeated field names) into a string array.
 * @param value - Raw value from a form field.
 * @returns The value as a string array; empty when `value` is missing/blank.
 */
export function toStringArray(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

/** Default alert display time in ms, used when the duration field is blank or not a number. */
const DEFAULT_ALERT_DURATION_MS = 6000;

/** A plain non-negative decimal: digits with an optional fraction, or a bare fraction such as `.5`. */
const PLAIN_DECIMAL_RE = /^(\d+(\.\d*)?|\.\d+)$/;

/**
 * Parses an alert duration form field given in seconds, clamped to 1-60s in 0.01s steps. A blank
 * value, or anything that isn't a plain decimal (a sign, spaces, `1e3`, `0x10`, a repeated field),
 * means the default, not 1s: `Number('')` is 0, which the clamp would otherwise raise to a 1s alert.
 * @param value - Raw form value (seconds), of any type.
 * @returns The duration in milliseconds.
 */
export function parseAlertDurationMs(value: unknown): number {
  if (typeof value !== 'string' || !PLAIN_DECIMAL_RE.test(value)) return DEFAULT_ALERT_DURATION_MS;
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return DEFAULT_ALERT_DURATION_MS; // hundreds of digits overflow
  return Math.round(Math.min(60, Math.max(1, seconds)) * 1000);
}
