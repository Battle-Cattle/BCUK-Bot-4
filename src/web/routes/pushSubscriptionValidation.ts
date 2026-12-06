import { MAX_PUSH_ENDPOINT_LENGTH, checkPushEndpoint } from '../../push/pushEndpoint';

/** Longest browser label stored: the `push_subscription.user_agent_label` column is `VARCHAR(100)`. */
const MAX_USER_AGENT_LABEL_LENGTH = 100;

/** An uncompressed P-256 public key (65 bytes) as unpadded base64url. */
const P256DH_RE = /^[A-Za-z0-9_-]{87}$/;
/** A 16-byte push auth secret as unpadded base64url. */
const AUTH_RE = /^[A-Za-z0-9_-]{22}$/;

/** First byte of an uncompressed elliptic-curve point. */
const UNCOMPRESSED_POINT_PREFIX = 0x04;
/** Byte length of an uncompressed P-256 public key. */
const P256DH_BYTES = 65;
/** Byte length of a push auth secret. */
const AUTH_BYTES = 16;

/** A push subscription body that passed validation, ready to store. */
export interface ValidSubscription {
  /** The push service URL, exactly as the browser sent it. */
  endpoint: string;
  /** The subscription's public key (base64url). */
  p256dh: string;
  /** The subscription's auth secret (base64url). */
  auth: string;
}

/** Why a request body was refused, and the HTTP status to answer with. */
interface Rejection {
  /** HTTP status to answer with. */
  status: number;
  /** Stable machine-readable error code for the client. */
  error: string;
}

/** What a validator returns: the checked value, or the reason to refuse. */
export type Validated<T> = { ok: true; value: T } | { ok: false; rejection: Rejection };

/**
 * Builds a refusal.
 * @param status - HTTP status to answer with.
 * @param error - Stable machine-readable error code.
 * @returns A failed {@link Validated}.
 */
function refuse(status: number, error: string): { ok: false; rejection: Rejection } {
  return { ok: false, rejection: { status, error } };
}

/**
 * Narrows a request body to a plain object.
 * @param value - Anything `req.body` can hold.
 * @returns The object, or null for a missing, array or non-object body.
 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Checks a string is base64url of the expected shape and decodes to the expected length.
 * @param value - The candidate string.
 * @param pattern - The character-and-length pattern it must match.
 * @param bytes - How many bytes it must decode to.
 * @returns The decoded bytes, or null when it doesn't fit.
 */
function decodeKey(value: unknown, pattern: RegExp, bytes: number): Buffer | null {
  if (typeof value !== 'string' || !pattern.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes ? decoded : null;
}

/**
 * Checks a push endpoint is a plain https URL on a known push service (see {@link checkPushEndpoint}, which the sender
 * re-checks before every send).
 * @param endpoint - The candidate endpoint.
 * @returns The endpoint unchanged, or the reason to refuse it.
 */
export function validateEndpoint(endpoint: unknown): Validated<string> {
  if (typeof endpoint !== 'string') return refuse(400, 'invalid_subscription');
  const check = checkPushEndpoint(endpoint);
  if (check === 'ok') return { ok: true, value: endpoint };
  return refuse(400, check === 'unsupported_host' ? 'unsupported_push_service' : 'invalid_subscription');
}

/**
 * Checks the `keys` a browser's `PushSubscription.toJSON()` carries.
 * @param keys - The candidate `keys` object.
 * @returns The two keys, or null when either is missing or malformed.
 */
function validateKeys(keys: unknown): { p256dh: string; auth: string } | null {
  const record = asRecord(keys);
  if (!record) return null;
  const point = decodeKey(record.p256dh, P256DH_RE, P256DH_BYTES);
  if (point?.[0] !== UNCOMPRESSED_POINT_PREFIX || decodeKey(record.auth, AUTH_RE, AUTH_BYTES) === null) return null;
  return { p256dh: record.p256dh as string, auth: record.auth as string };
}

/**
 * Checks the VAPID key a browser says it subscribed with is the one now configured.
 * @param applicationServerKey - The `applicationServerKey` field from the body.
 * @param vapidPublicKey - The VAPID public key now configured.
 * @returns The refusal, or null when the key matches.
 */
function keyRejection(applicationServerKey: unknown, vapidPublicKey: string): Rejection | null {
  if (typeof applicationServerKey !== 'string') return { status: 400, error: 'invalid_subscription' };
  return applicationServerKey === vapidPublicKey ? null : { status: 409, error: 'key_mismatch' };
}

/**
 * Validates the body of `POST /api/push/subscribe`: the browser's `PushSubscription.toJSON()` (`endpoint` and `keys`) plus
 * `applicationServerKey`, the VAPID public key it subscribed with. Fields the browser adds beyond these are ignored and
 * never stored.
 * @param body - The parsed request body (anything, since it comes from the network).
 * @param vapidPublicKey - The VAPID public key now configured, which `applicationServerKey` must equal.
 * @returns The subscription to store, or the refusal: 400 `invalid_subscription` / `unsupported_push_service`, or 409
 *   `key_mismatch` when the browser subscribed under another key (a tab opened before a key rotation).
 */
export function validateSubscribeBody(body: unknown, vapidPublicKey: string): Validated<ValidSubscription> {
  const record = asRecord(body);
  const endpoint = validateEndpoint(record?.endpoint); // a missing body fails here as 400 invalid_subscription
  if (!endpoint.ok) return endpoint;
  const keys = validateKeys(record?.keys);
  if (!keys) return refuse(400, 'invalid_subscription');
  const rejection = keyRejection(record?.applicationServerKey, vapidPublicKey);
  if (rejection) return { ok: false, rejection };
  return { ok: true, value: { endpoint: endpoint.value, ...keys } };
}

/**
 * Validates the body of `POST /api/push/unsubscribe`. Unlike subscribing, any https-shaped string is accepted, so a row
 * can still be removed after the allow-list changes.
 * @param body - The parsed request body.
 * @returns The endpoint exactly as sent, or a 400 `invalid_subscription` refusal.
 */
export function validateUnsubscribeBody(body: unknown): Validated<string> {
  const endpoint = asRecord(body)?.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
    return refuse(400, 'invalid_subscription');
  }
  return { ok: true, value: endpoint };
}

/** Browser names and the pattern that spots them, most specific first (Edge, Opera and Samsung also say "Chrome"). */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

/** Operating systems and the pattern that spots them, most specific first (iPadOS and Android also say "Mac" or "Linux"). */
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/**
 * Finds the first label whose pattern matches.
 * @param table - Patterns and the labels they give, in the order to try them.
 * @param ua - The `User-Agent` header.
 * @returns The label, or null when none matches.
 */
function firstMatch(table: ReadonlyArray<readonly [RegExp, string]>, ua: string): string | null {
  return table.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
}

/**
 * Turns a `User-Agent` header into a short label for the opt-in UI ("Chrome on Windows"). The label comes from a fixed
 * vocabulary, so nothing the client sent is stored; the raw header is never kept or logged.
 * @param userAgent - The `User-Agent` header, if any.
 * @returns The label, or null when the browser isn't recognised.
 */
export function userAgentLabel(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const browser = firstMatch(BROWSERS, userAgent);
  if (!browser) return null;
  const system = firstMatch(SYSTEMS, userAgent);
  return (system ? `${browser} on ${system}` : browser).slice(0, MAX_USER_AGENT_LABEL_LENGTH);
}
