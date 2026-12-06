import { describe, it, expect } from 'vitest';
import {
  isAllowedPushHost,
  validateEndpoint,
  validateSubscribeBody,
  validateUnsubscribeBody,
  userAgentLabel,
  MAX_PUSH_ENDPOINT_LENGTH,
} from './pushSubscriptionValidation';

/** A 65-byte uncompressed P-256 point (first byte 0x04) as unpadded base64url: 87 characters. */
const P256DH = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
/** A 16-byte auth secret as unpadded base64url: 22 characters. */
const AUTH = Buffer.alloc(16, 9).toString('base64url');
const VAPID_KEY = 'B'.repeat(87);
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc:def-ghi_jkl';

/** A body that passes validation, with optional overrides. */
function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH }, applicationServerKey: VAPID_KEY, ...overrides };
}

describe('key fixtures', () => {
  it('have the lengths the browser produces', () => {
    expect(P256DH).toHaveLength(87);
    expect(AUTH).toHaveLength(22);
  });
});

describe('isAllowedPushHost', () => {
  it.each([
    'fcm.googleapis.com',
    'updates.push.services.mozilla.com',
    'web.push.apple.com',
    'wns2-par02p.notify.windows.com',
  ])('allows %s', (host) => {
    expect(isAllowedPushHost(host)).toBe(true);
  });

  it.each([
    'googleapis.com',
    'evil.example',
    'push.services.mozilla.com.evil.example',
    'notpush.apple.com.example',
    'fcm.googleapis.com.evil.example',
    '127.0.0.1',
    'localhost',
  ])('refuses %s', (host) => {
    expect(isAllowedPushHost(host)).toBe(false);
  });
});

describe('validateEndpoint', () => {
  it('returns the endpoint exactly as sent', () => {
    expect(validateEndpoint(ENDPOINT)).toEqual({ ok: true, value: ENDPOINT });
  });

  it.each([
    ['not a string', 42],
    ['empty', ''],
    ['not a URL', 'fcm.googleapis.com/x'],
    ['plain http', 'http://fcm.googleapis.com/x'],
    ['credentials', 'https://user:pw@fcm.googleapis.com/x'],
    ['a username only', 'https://user@fcm.googleapis.com/x'],
    ['a port', 'https://fcm.googleapis.com:8443/x'],
    ['a fragment', 'https://fcm.googleapis.com/x#frag'],
    ['a space', 'https://fcm.googleapis.com/a b'],
    ['non-ASCII', 'https://fcm.googleapis.com/é'],
    ['over the length cap', `https://fcm.googleapis.com/${'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH)}`],
  ])('refuses %s with 400 invalid_subscription', (_name, endpoint) => {
    expect(validateEndpoint(endpoint)).toEqual({ ok: false, rejection: { status: 400, error: 'invalid_subscription' } });
  });

  it('accepts the explicit default port, since a URL drops it', () => {
    expect(validateEndpoint('https://fcm.googleapis.com:443/x').ok).toBe(true);
  });

  it('accepts an endpoint of exactly the length cap', () => {
    const prefix = 'https://fcm.googleapis.com/';
    expect(validateEndpoint(prefix + 'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH - prefix.length)).ok).toBe(true);
  });

  it.each(['https://evil.example/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x'])(
    'refuses %s with 400 unsupported_push_service',
    (endpoint) => {
      expect(validateEndpoint(endpoint)).toEqual({ ok: false, rejection: { status: 400, error: 'unsupported_push_service' } });
    },
  );

  it('does not trim or normalise what it accepts', () => {
    const upper = 'https://FCM.googleapis.com/Fcm/Send/AbC';
    expect(validateEndpoint(upper)).toEqual({ ok: true, value: upper });
  });
});

describe('validateSubscribeBody', () => {
  it('accepts a browser subscription and keeps only the endpoint and the two keys', () => {
    const result = validateSubscribeBody(body({ expirationTime: null, extra: 'x' }), VAPID_KEY);
    expect(result).toEqual({ ok: true, value: { endpoint: ENDPOINT, p256dh: P256DH, auth: AUTH } });
  });

  it.each([
    ['no body', undefined],
    ['a string body', 'x'],
    ['an array body', []],
    ['null', null],
    ['no keys', body({ keys: undefined })],
    ['keys that are a string', body({ keys: 'x' })],
    ['a missing p256dh', body({ keys: { auth: AUTH } })],
    ['a p256dh of 86 characters', body({ keys: { p256dh: P256DH.slice(0, 86), auth: AUTH } })],
    ['a p256dh of 88 characters', body({ keys: { p256dh: `${P256DH}A`, auth: AUTH } })],
    ['a p256dh with the wrong first byte', body({ keys: { p256dh: Buffer.concat([Buffer.from([0x02]), Buffer.alloc(64)]).toString('base64url'), auth: AUTH } })],
    ['a p256dh with characters outside base64url', body({ keys: { p256dh: `${P256DH.slice(0, 86)}+`, auth: AUTH } })],
    ['an auth of 21 characters', body({ keys: { p256dh: P256DH, auth: AUTH.slice(0, 21) } })],
    ['an auth of 23 characters', body({ keys: { p256dh: P256DH, auth: `${AUTH}A` } })],
    ['a missing auth', body({ keys: { p256dh: P256DH } })],
    ['no applicationServerKey', body({ applicationServerKey: undefined })],
    ['an applicationServerKey that is not a string', body({ applicationServerKey: 5 })],
  ])('refuses %s with 400 invalid_subscription', (_name, input) => {
    expect(validateSubscribeBody(input, VAPID_KEY)).toEqual({ ok: false, rejection: { status: 400, error: 'invalid_subscription' } });
  });

  it('refuses a bad endpoint with the endpoint\'s own error', () => {
    expect(validateSubscribeBody(body({ endpoint: 'https://evil.example/x' }), VAPID_KEY)).toEqual({
      ok: false,
      rejection: { status: 400, error: 'unsupported_push_service' },
    });
  });

  it('refuses a subscription made under another VAPID key with 409 key_mismatch', () => {
    expect(validateSubscribeBody(body({ applicationServerKey: 'C'.repeat(87) }), VAPID_KEY)).toEqual({
      ok: false,
      rejection: { status: 409, error: 'key_mismatch' },
    });
  });
});

describe('validateUnsubscribeBody', () => {
  it('returns the endpoint unchanged', () => {
    expect(validateUnsubscribeBody({ endpoint: ENDPOINT })).toEqual({ ok: true, value: ENDPOINT });
  });

  it('does not apply the host allow-list, so a row can still be removed after the list changes', () => {
    expect(validateUnsubscribeBody({ endpoint: 'https://old-push.example/x' }).ok).toBe(true);
  });

  it.each([undefined, null, 'x', [], {}, { endpoint: 1 }, { endpoint: '' }, { endpoint: 'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH + 1) }])(
    'refuses %j with 400 invalid_subscription',
    (input) => {
      expect(validateUnsubscribeBody(input)).toEqual({ ok: false, rejection: { status: 400, error: 'invalid_subscription' } });
    },
  );
});

describe('userAgentLabel', () => {
  it.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'Chrome on Windows'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 OPR/112.0.0.0', 'Opera on Windows'],
    ['Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', 'Samsung Internet on Android'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox on macOS'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', 'Safari on macOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', 'Safari on iOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.0.0 Mobile/15E148 Safari/604.1', 'Chrome on iOS'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0', 'Firefox on Linux'],
  ])('labels %s as %s', (ua, label) => {
    expect(userAgentLabel(ua)).toBe(label);
  });

  it('gives the browser alone when the system is not recognised', () => {
    expect(userAgentLabel('Mozilla/5.0 (Plan9) Firefox/127.0')).toBe('Firefox');
  });

  it.each([undefined, '', 'curl/8.0', 'SomeBot/1.0'])('gives null for %j', (ua) => {
    expect(userAgentLabel(ua)).toBeNull();
  });

  it('never carries any of the raw header into the label', () => {
    expect(userAgentLabel('Mozilla/5.0 (Windows) Chrome/1 tracking-id-12345')).toBe('Chrome on Windows');
  });
});
