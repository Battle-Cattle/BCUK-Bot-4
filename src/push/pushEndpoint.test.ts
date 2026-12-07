import { describe, it, expect } from 'vitest';
import url from 'node:url';
import { checkPushEndpoint, isAllowedPushHost, MAX_PUSH_ENDPOINT_LENGTH } from './pushEndpoint';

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

describe('checkPushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:def-ghi_jkl',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QAbC',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (endpoint) => {
    expect(checkPushEndpoint(endpoint)).toBe('ok');
  });

  it('accepts an endpoint of exactly the length cap', () => {
    const prefix = 'https://fcm.googleapis.com/';
    expect(checkPushEndpoint(prefix + 'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH - prefix.length))).toBe('ok');
  });

  it.each([
    ['empty', ''],
    ['not a URL', 'fcm.googleapis.com/x'],
    ['plain http', 'http://fcm.googleapis.com/x'],
    ['credentials', 'https://user:pw@fcm.googleapis.com/x'],
    ['a username only', 'https://user@fcm.googleapis.com/x'],
    ['a port', 'https://fcm.googleapis.com:8443/x'],
    ['the explicit default port', 'https://fcm.googleapis.com:443/x'],
    ['a fragment', 'https://fcm.googleapis.com/x#frag'],
    ['an empty fragment', 'https://fcm.googleapis.com/x#'],
    ['a backslash', 'https://fcm.googleapis.com\\@evil.example/x'],
    ['a space', 'https://fcm.googleapis.com/a b'],
    ['non-ASCII', 'https://fcm.googleapis.com/é'],
    ['upper-case letters in the host', 'https://FCM.googleapis.com/x'],
    ['a trailing dot on the host', 'https://fcm.googleapis.com./x'],
    ['no path', 'https://fcm.googleapis.com'],
    ['a missing slashes form', 'https:fcm.googleapis.com/x'],
    ['one slash only', 'https:/fcm.googleapis.com/x'],
    ['over the length cap', `https://fcm.googleapis.com/${'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH)}`],
  ])('treats %s as invalid', (_name, endpoint) => {
    expect(checkPushEndpoint(endpoint)).toBe('invalid');
  });

  // The parsers disagree on these: the WHATWG parser reads the allow-listed suffix as the host, but web-push's legacy
  // url.parse reads the part before the stray character, which is the attacker's.
  it.each([
    'https://evil.example{.push.apple.com/x',
    'https://10.0.0.5{.push.apple.com/a',
    'https://169.254.169.254;.push.apple.com/',
    'https://localhost{.push.apple.com/',
    'https://evil.example`.push.apple.com/',
    'https://evil.example".push.apple.com/',
    "https://evil.example'.push.apple.com/",
    'https://evil.example}.push.apple.com/',
  ])('treats a host the two URL parsers read differently as invalid: %s', (endpoint) => {
    expect(checkPushEndpoint(endpoint)).toBe('invalid');
  });

  it('never accepts an endpoint where the legacy parser used by web-push names another host', () => {
    const samples = [
      'https://fcm.googleapis.com/x',
      'https://evil.example{.push.apple.com/x',
      'https://a.push.apple.com;.fcm.googleapis.com/',
      'https:fcm.googleapis.com/x',
      'https://FCM.googleapis.com/x',
    ];
    for (const endpoint of samples) {
      if (checkPushEndpoint(endpoint) !== 'ok') continue;
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- web-push parses endpoints with the legacy parser; this checks both agree
      expect(url.parse(endpoint).hostname).toBe(new URL(endpoint).hostname);
    }
  });

  it('treats an IPv6 literal as invalid and a dotted-quad address as outside the allow-list', () => {
    expect(checkPushEndpoint('https://[::1]/x')).toBe('invalid');
    expect(checkPushEndpoint('https://127.0.0.1/x')).toBe('unsupported_host');
  });

  it('reports a plain DNS name outside the allow-list as unsupported_host', () => {
    expect(checkPushEndpoint('https://evil.example/x')).toBe('unsupported_host');
    expect(checkPushEndpoint('https://push.apple.com.evil.example/x')).toBe('unsupported_host');
    expect(checkPushEndpoint('https://localhost/x')).toBe('unsupported_host');
  });

  it('does not trim or change what it accepts', () => {
    expect(checkPushEndpoint('https://fcm.googleapis.com/Fcm/Send/AbC')).toBe('ok');
  });
});
