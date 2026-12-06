/** Longest endpoint URL stored: the `push_subscription.endpoint` column is `VARCHAR(2048)`. */
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

/** Printable ASCII with no spaces: what a push endpoint URL looks like once a browser has encoded it. */
const ENDPOINT_CHARS = /^[\x21-\x7e]+$/;
/** A plain lowercase DNS name: letters, digits and hyphens in dot-separated labels (no brackets, braces, semicolons or trailing dot). */
const PLAIN_HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

/**
 * Hosts of the push services browsers use. The server POSTs to a stored endpoint on every alert, so an endpoint on any
 * other host would be a persistent request to a URL the browser (or whoever holds the session) chose. Checking for private
 * addresses when the URL is stored would not stop a DNS name that later resolves to one; a list of the vendors' own hosts does.
 */
const PUSH_SERVICE_HOSTS: ReadonlyArray<{ exact?: string; suffix?: string }> = [
  { exact: 'fcm.googleapis.com' }, // Chrome, Edge, Brave, Opera and other Chromium browsers
  { suffix: '.push.services.mozilla.com' }, // Firefox
  { suffix: '.push.apple.com' }, // Safari and Home Screen web apps
  { suffix: '.notify.windows.com' }, // Windows Push Notification Services
];

/** How an endpoint fared: `ok`, a shape the sender can't safely use (`invalid`), or a well-formed one on another host (`unsupported_host`). */
export type PushEndpointCheck = 'ok' | 'invalid' | 'unsupported_host';

/**
 * Tells whether a host belongs to a known push service.
 * @param hostname - Lowercase hostname of the endpoint URL.
 * @returns True when it is one of {@link PUSH_SERVICE_HOSTS}.
 */
export function isAllowedPushHost(hostname: string): boolean {
  return PUSH_SERVICE_HOSTS.some((h) => hostname === h.exact || (h.suffix !== undefined && hostname.endsWith(h.suffix)));
}

/**
 * Parses an endpoint with the WHATWG URL parser, returning null for anything but a plain `https` URL: no credentials,
 * port or fragment. The address is the one the validator and the sender must agree on, see {@link checkPushEndpoint}.
 * @param endpoint - The candidate endpoint.
 * @returns The parsed URL, or null when it isn't one.
 */
function parsePlainHttps(endpoint: string): URL | null {
  if (endpoint.length === 0 || endpoint.length > MAX_PUSH_ENDPOINT_LENGTH || !ENDPOINT_CHARS.test(endpoint)) return null;
  if (endpoint.includes('\\') || endpoint.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  // `url.port` is '' for the default 443, so any other port is refused.
  return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' ? url : null;
}

/**
 * Checks a push endpoint is a plain https URL on a known push service, in a form every URL parser reads the same way.
 * The sender hands the stored string to `web-push`, which reads it with Node's legacy `url.parse`; the WHATWG parser used
 * here disagrees with it on some hosts (`https://evil.example{.push.apple.com/` is `evil.example` to the legacy parser,
 * and `https:fcm.googleapis.com/x` has no host at all). So the hostname must be a plain lowercase DNS name, and the string
 * must start with exactly `https://<hostname>/`, which also refuses an explicit `:443`, upper-case letters and other
 * spellings of the same address. Never trim or normalise the endpoint: its hash is what a later unsubscribe finds the row by.
 * @param endpoint - The candidate endpoint, exactly as the browser sent it.
 * @returns `ok`, `invalid` for a malformed or unsafe URL, or `unsupported_host` for a clean URL on another host.
 */
export function checkPushEndpoint(endpoint: string): PushEndpointCheck {
  const url = parsePlainHttps(endpoint);
  if (!url || !PLAIN_HOSTNAME.test(url.hostname) || !endpoint.startsWith(`https://${url.hostname}/`)) return 'invalid';
  return isAllowedPushHost(url.hostname) ? 'ok' : 'unsupported_host';
}
