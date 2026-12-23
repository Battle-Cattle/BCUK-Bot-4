import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { log, listOwner, deleteByHash, recordSuccess, sendNotification, config, listeners } = vi.hoisted(() => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  listOwner: vi.fn(),
  deleteByHash: vi.fn(),
  recordSuccess: vi.fn(),
  sendNotification: vi.fn(),
  config: { WEB_PUSH_ENABLED: true, VAPID_PUBLIC_KEY: 'pub-key' },
  listeners: [] as Array<() => void>,
}));

vi.mock('../shared/logger', () => ({ createLogger: () => log }));
vi.mock('../shared/config', () => config);
vi.mock('web-push', () => ({ default: { sendNotification } }));
vi.mock('../db', () => ({
  listOwnerPushSubscriptions: listOwner,
  deletePushSubscriptionByHash: deleteByHash,
  recordPushSubscriptionSuccess: recordSuccess,
  onPushSubscriptionsChanged: (l: () => void) => { listeners.push(l); return () => { listeners.splice(listeners.indexOf(l), 1); }; },
}));

import {
  sendOwnerPush, primeOwnerPushSender, ownerPushEnabled, __resetOwnerPushForTests, stopOwnerPushDatabaseUse, PUSH_DELIVERY_BUDGET_MS,
} from './ownerPushSender';
import { startSubscriptionCache as startOwnerPushSender, SUBSCRIPTION_LOOKUP_TIMEOUT_MS, SUCCESS_WRITE_INTERVAL_MS } from './pushSubscriptionCache';
import { deriveVapidKeyId } from './vapidKeyId';
import { waitFor } from '../test-utils/waitFor';

const KEY_ID = deriveVapidKeyId('pub-key');
const ALERT = { title: 'T', body: 'B', tag: 'twitch', url: '/dashboard', component: 'twitch' };

/** Builds a stored subscription row. */
function row(n: number, over: Record<string, unknown> = {}) {
  return {
    id: String(n), discordId: '1', endpoint: `https://fcm.googleapis.com/send/${n}`, endpointHash: `hash${n}`, p256dh: 'p', auth: 'a',
    vapidKeyId: KEY_ID, userAgentLabel: null, createdAt: new Date(), lastSuccessAt: null, ...over,
  };
}

/** Builds the error `web-push` rejects with for an HTTP status. */
function pushError(statusCode: number) {
  return Object.assign(new Error(`status ${statusCode}`), { statusCode });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetOwnerPushForTests();
  config.WEB_PUSH_ENABLED = true;
  listeners.length = 0;
  listOwner.mockResolvedValue([row(1)]);
  deleteByHash.mockResolvedValue(true);
  recordSuccess.mockResolvedValue(undefined);
  sendNotification.mockResolvedValue({ statusCode: 201 });
});

describe('sendOwnerPush', () => {
  it('does nothing when Web Push is off', async () => {
    config.WEB_PUSH_ENABLED = false;
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(listOwner).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('sends the payload with TTL, high urgency, topic and a timeout under the 5 s shutdown cap, and reports success', async () => {
    expect(await sendOwnerPush(ALERT)).toBe(true);
    const [sub, payload, options] = sendNotification.mock.calls[0]!;
    expect(sub).toEqual({ endpoint: 'https://fcm.googleapis.com/send/1', keys: { p256dh: 'p', auth: 'a' } });
    expect(JSON.parse(payload)).toEqual({ title: 'T', body: 'B', tag: 'twitch', url: '/dashboard' });
    expect(options).toMatchObject({ TTL: expect.any(Number), urgency: 'high', topic: 'twitch', timeout: PUSH_DELIVERY_BUDGET_MS });
    expect(PUSH_DELIVERY_BUDGET_MS).toBeLessThan(5_000);
  });

  it('sanitises and shortens the topic, and leaves it out when nothing usable is left', async () => {
    await sendOwnerPush({ ...ALERT, component: 'Twitch chat!'.repeat(5) });
    const topic = sendNotification.mock.calls[0]![2].topic as string;
    expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    sendNotification.mockClear();
    await sendOwnerPush({ ...ALERT, component: undefined });
    expect(sendNotification.mock.calls[0]![2]).not.toHaveProperty('topic');
  });

  it('keeps going through the other subscriptions and reports true when at least one is accepted', async () => {
    listOwner.mockResolvedValue([row(1), row(2)]);
    sendNotification.mockRejectedValueOnce(pushError(500)).mockResolvedValueOnce({ statusCode: 201 });
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(deleteByHash).not.toHaveBeenCalled();
  });

  it('reports false when every send fails', async () => {
    sendNotification.mockRejectedValue(pushError(503));
    expect(await sendOwnerPush(ALERT)).toBe(false);
  });

  it('reports the result without waiting for a slow prune', async () => {
    listOwner.mockResolvedValue([row(1), row(2)]);
    sendNotification.mockRejectedValueOnce(pushError(410)).mockResolvedValueOnce({ statusCode: 201 });
    deleteByHash.mockReturnValue(new Promise(() => { /* never settles: a stalled delete */ }));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(deleteByHash).toHaveBeenCalledWith('hash1');
  });

  it.each([404, 410])('prunes a subscription the push service answers %i for', async (status) => {
    sendNotification.mockRejectedValue(pushError(status));
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(deleteByHash).toHaveBeenCalledWith('hash1');
  });

  it('keeps a dead subscription queued while the database is down, stops sending to it, and prunes it later', async () => {
    sendNotification.mockRejectedValue(pushError(410));
    deleteByHash.mockRejectedValue(new Error('db down'));
    await sendOwnerPush(ALERT);
    sendNotification.mockClear();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(sendNotification).not.toHaveBeenCalled();

    deleteByHash.mockResolvedValue(true);
    listOwner.mockResolvedValue([]);
    await sendOwnerPush(ALERT);
    expect(deleteByHash).toHaveBeenLastCalledWith('hash1');
    deleteByHash.mockClear();
    await sendOwnerPush(ALERT);
    expect(deleteByHash).not.toHaveBeenCalled();
  });

  it.each([401, 403])('logs and skips (no prune) on %i', async (status) => {
    sendNotification.mockRejectedValue(pushError(status));
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(deleteByHash).not.toHaveBeenCalled();
  });

  it('retries once with a shorter payload on 413', async () => {
    sendNotification.mockRejectedValueOnce(pushError(413)).mockResolvedValueOnce({ statusCode: 201 });
    const long = { ...ALERT, body: 'x'.repeat(2_500) };
    expect(await sendOwnerPush(long)).toBe(true);
    expect(sendNotification).toHaveBeenCalledTimes(2);
    const first = Buffer.byteLength(sendNotification.mock.calls[0]![1], 'utf8');
    const second = Buffer.byteLength(sendNotification.mock.calls[1]![1], 'utf8');
    expect(second).toBeLessThanOrEqual(800);
    expect(second).toBeLessThan(first);
  });

  it('skips the 413 retry when the alert went stale while the first send was in flight', async () => {
    sendNotification.mockRejectedValue(pushError(413));
    let calls = 0;
    // Relevant when the subscriptions are loaded, stale by the time the 413 comes back.
    const build = (): typeof ALERT | null => (++calls === 1 ? ALERT : null);
    expect(await sendOwnerPush(build)).toBe(false);
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  it('gives up after the 413 retry also fails', async () => {
    sendNotification.mockRejectedValue(pushError(413));
    expect(await sendOwnerPush({ ...ALERT, body: 'x'.repeat(2_500) })).toBe(false);
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });

  it('cuts a long body to fit, ends it with an ellipsis and never splits a surrogate pair', async () => {
    await sendOwnerPush({ ...ALERT, body: '😀'.repeat(5_000) });
    const payload = sendNotification.mock.calls[0]![1] as string;
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(3_000);
    const body = JSON.parse(payload).body as string;
    expect(body.endsWith('…')).toBe(true);
    expect(Array.from(body.slice(0, -1)).every((c) => c === '😀')).toBe(true);
  });

  it('bounds the title, tag and url so metadata alone cannot blow the budget, on the first send and the 413 retry', async () => {
    const huge = { ...ALERT, title: 't'.repeat(5_000), tag: 'g'.repeat(5_000), url: `/${'u'.repeat(5_000)}`, body: 'abc' };
    sendNotification.mockRejectedValueOnce(pushError(413)).mockResolvedValueOnce({ statusCode: 201 });
    expect(await sendOwnerPush(huge)).toBe(true);
    const [first, retry] = sendNotification.mock.calls.map((c) => c[1] as string);
    expect(Buffer.byteLength(first!, 'utf8')).toBeLessThanOrEqual(3_000);
    expect(Buffer.byteLength(retry!, 'utf8')).toBeLessThanOrEqual(800);
    expect(JSON.parse(first!).url).toBe('/');
    expect(JSON.parse(first!).title).toHaveLength(120);
  });

  it('keeps a reasonable url intact', async () => {
    await sendOwnerPush({ ...ALERT, url: '/dashboard?tab=alerts' });
    expect(JSON.parse(sendNotification.mock.calls[0]![1]).url).toBe('/dashboard?tab=alerts');
  });

  it('falls back to a minimal payload when the metadata still exceeds the budget', async () => {
    // Control characters are escaped to six bytes each, so a clipped title and tag can still be over 800 bytes.
    const nasty = { ...ALERT, title: '\u0001'.repeat(120), tag: '\u0001'.repeat(64), url: `/${'\u0001'.repeat(500)}`, body: 'abc' };
    sendNotification.mockRejectedValueOnce(pushError(413)).mockResolvedValueOnce({ statusCode: 201 });
    await sendOwnerPush(nasty);
    const retry = sendNotification.mock.calls[1]![1] as string;
    expect(Buffer.byteLength(retry, 'utf8')).toBeLessThanOrEqual(800);
    expect(JSON.parse(retry)).toMatchObject({ body: '', tag: 'owner-alert', url: '/' });
  });

  it('skips subscriptions made under another VAPID key without failing or pruning them', async () => {
    listOwner.mockResolvedValue([row(1, { vapidKeyId: 'ffffffffffffffff' }), row(2)]);
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification.mock.calls[0]![0].endpoint).toBe('https://fcm.googleapis.com/send/2');
    expect(deleteByHash).not.toHaveBeenCalled();
  });

  it.each([
    'https://evil.example/x',
    'https://evil.example{.push.apple.com/x', // WHATWG reads one host, web-push's legacy parser another
    'https://169.254.169.254;.push.apple.com/x',
    'https:fcm.googleapis.com/x',
    'http://fcm.googleapis.com/x',
  ])('never sends to a stored endpoint that is not on a known push service: %s', async (endpoint) => {
    listOwner.mockResolvedValue([row(1, { endpoint }), row(2)]);
    expect(await sendOwnerPush(ALERT)).toBe(true); // the other, valid row still delivers
    expect(sendNotification).toHaveBeenCalledOnce();
    expect(sendNotification.mock.calls[0]![0].endpoint).toBe('https://fcm.googleapis.com/send/2');
    expect(deleteByHash).not.toHaveBeenCalled(); // skipped, not pruned
  });

  it('returns false with nothing to send to', async () => {
    listOwner.mockResolvedValue([]);
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('falls back to the cached subscriptions when the database cannot be read', async () => {
    await sendOwnerPush(ALERT);
    sendNotification.mockClear();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the database is down and nothing is cached', async () => {
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('an older lookup that finishes after a newer one does not replace the newer result', async () => {
    let finishOlder!: (rows: unknown[]) => void;
    listOwner.mockImplementationOnce(() => new Promise((resolve) => { finishOlder = resolve; }));
    const older = sendOwnerPush(ALERT); // starts lookup 1 and waits on it
    listOwner.mockResolvedValueOnce([row(9)]);
    await sendOwnerPush(ALERT); // lookup 2 finishes first and fills the cache with subscription 9
    finishOlder([]); // the older lookup now finishes late, with an empty list
    await older;
    sendNotification.mockClear();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(sendNotification.mock.calls[0]![0].endpoint).toBe('https://fcm.googleapis.com/send/9');
  });

  it('a successful lookup replaces the cache, so a removed subscription is not resurrected', async () => {
    await sendOwnerPush(ALERT);
    listOwner.mockResolvedValue([]);
    await sendOwnerPush(ALERT);
    listOwner.mockRejectedValue(new Error('db down'));
    sendNotification.mockClear();
    expect(await sendOwnerPush(ALERT)).toBe(false);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  describe('deferred alert', () => {
    it('builds the alert after the subscriptions are loaded, immediately before sending', async () => {
      const order: string[] = [];
      listOwner.mockImplementation(() => { order.push('list'); return Promise.resolve([row(1)]); });
      sendNotification.mockImplementation(() => { order.push('send'); return Promise.resolve({ statusCode: 201 }); });
      const build = vi.fn(() => { order.push('build'); return ALERT; });
      expect(await sendOwnerPush(build)).toBe(true);
      expect(order).toEqual(['list', 'build', 'send']);
      expect(build).toHaveBeenCalledTimes(1);
    });

    it('drops the alert as stale when the function returns null, without treating it as a failure', async () => {
      expect(await sendOwnerPush(() => null)).toBe(false);
      expect(sendNotification).not.toHaveBeenCalled();
      expect(deleteByHash).not.toHaveBeenCalled();
    });

    it('does not build the alert when there is nobody to send to', async () => {
      listOwner.mockResolvedValue([]);
      const build = vi.fn(() => ALERT);
      await sendOwnerPush(build);
      expect(build).not.toHaveBeenCalled();
    });
  });

  it('never throws: a failing alert builder resolves false', async () => {
    expect(await sendOwnerPush(() => { throw new Error('boom'); })).toBe(false);
  });
});

describe('startOwnerPushSender', () => {
  it('reloads the cache when subscriptions change, so a later database outage still has them', async () => {
    const stop = startOwnerPushSender();
    listOwner.mockResolvedValue([row(7)]);
    listeners[0]!();
    await waitFor(() => expect(listOwner).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(sendNotification.mock.calls[0]![0].endpoint).toBe('https://fcm.googleapis.com/send/7');
    stop();
    expect(listeners).toHaveLength(0);
  });

  it('survives a failed reload', async () => {
    const stop = startOwnerPushSender();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(() => listeners[0]!()).not.toThrow();
    await waitFor(() => expect(listOwner).toHaveBeenCalled());
    stop();
  });
});

describe('subscription lookup deadline', () => {
  it('falls back to the cached subscriptions when the lookup hangs, instead of holding the alert', async () => {
    await sendOwnerPush(ALERT); // fills the cache with subscription 1
    vi.useFakeTimers();
    try {
      listOwner.mockReturnValue(new Promise(() => { /* a wedged connection: never answers */ }));
      sendNotification.mockClear();
      const result = sendOwnerPush(ALERT);
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_LOOKUP_TIMEOUT_MS + 1);
      expect(await result).toBe(true);
      expect(sendNotification).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the lookup deadline under the 5 s shutdown announcement cap', () => {
    // Worst case is a slow lookup followed by a delivery that uses its whole budget (a 413 retry included), and
    // shutdown() stops waiting after 5 s (SHUTDOWN_ANNOUNCEMENT_TIMEOUT_MS in index.ts: change them together).
    // Leaves a margin for scheduling.
    expect(SUBSCRIPTION_LOOKUP_TIMEOUT_MS + PUSH_DELIVERY_BUDGET_MS).toBeLessThanOrEqual(4_500);
  });

  it('gives a 413 retry only what is left of the delivery budget, so both attempts fit it', async () => {
    vi.useFakeTimers();
    try {
      sendNotification.mockClear();
      sendNotification.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error('too large'), { statusCode: 413 })), 2_000);
      }));
      const result = sendOwnerPush(ALERT);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toBe(true);
      expect(sendNotification).toHaveBeenCalledTimes(2);
      expect(sendNotification.mock.calls[1]?.[2]).toMatchObject({ timeout: PUSH_DELIVERY_BUDGET_MS - 2_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a send that never settles once the delivery budget is spent', async () => {
    vi.useFakeTimers();
    try {
      sendNotification.mockClear();
      sendNotification.mockReturnValue(new Promise(() => { /* a response that trickles in forever */ }));
      const result = sendOwnerPush(ALERT);
      await vi.advanceTimersByTimeAsync(PUSH_DELIVERY_BUDGET_MS + 1);
      expect(await result).toBe(false);
      expect(sendNotification).toHaveBeenCalledTimes(1); // no retry: only a 413 is retried
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a 413 that arrives after the whole delivery budget is spent', async () => {
    vi.useFakeTimers();
    try {
      sendNotification.mockClear();
      sendNotification.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error('too large'), { statusCode: 413 })), PUSH_DELIVERY_BUDGET_MS);
      }));
      const result = sendOwnerPush(ALERT);
      await vi.advanceTimersByTimeAsync(PUSH_DELIVERY_BUDGET_MS);
      expect(await result).toBe(false);
      expect(sendNotification).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('issues one delete for a dead subscription however many sends happen while it is stalled', async () => {
    sendNotification.mockRejectedValueOnce(pushError(410));
    deleteByHash.mockReturnValue(new Promise(() => { /* a stalled delete */ }));
    await sendOwnerPush(ALERT); // queues hash1; its delete never settles
    listOwner.mockResolvedValue([row(2)]);
    await sendOwnerPush(ALERT);
    await sendOwnerPush(ALERT);
    expect(deleteByHash).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a stalled prune before looking up the subscriptions', async () => {
    sendNotification.mockRejectedValueOnce(pushError(410));
    deleteByHash.mockReturnValue(new Promise(() => { /* a stalled delete */ }));
    await sendOwnerPush(ALERT); // queues hash1 for pruning; its delete never settles
    listOwner.mockResolvedValue([row(2)]);
    expect(await sendOwnerPush(ALERT)).toBe(true);
  });
});

describe('primeOwnerPushSender', () => {
  it('loads the cache and starts the change listener, so a first alert during a database outage still has recipients', async () => {
    await primeOwnerPushSender();
    expect(listeners).toHaveLength(1);
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
  });

  it('adds only one listener however often it is called', async () => {
    await primeOwnerPushSender();
    await primeOwnerPushSender();
    expect(listeners).toHaveLength(1);
  });

  it('never rejects when the database fails, and leaves the cache empty', async () => {
    listOwner.mockRejectedValue(new Error('db down'));
    await expect(primeOwnerPushSender()).resolves.toBeUndefined();
    expect(await sendOwnerPush(ALERT)).toBe(false);
  });

  it('stops waiting for a lookup that never answers, so startup is not held up', async () => {
    vi.useFakeTimers();
    try {
      listOwner.mockReturnValue(new Promise(() => { /* a wedged connection: never answers */ }));
      const primed = primeOwnerPushSender();
      await vi.advanceTimersByTimeAsync(SUBSCRIPTION_LOOKUP_TIMEOUT_MS + 1);
      await expect(primed).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when Web Push is off', async () => {
    config.WEB_PUSH_ENABLED = false;
    await primeOwnerPushSender();
    expect(listOwner).not.toHaveBeenCalled();
    expect(listeners).toHaveLength(0);
  });
});

describe('ownerPushEnabled', () => {
  it('reports whether Web Push is configured', () => {
    expect(ownerPushEnabled()).toBe(true);
    config.WEB_PUSH_ENABLED = false;
    expect(ownerPushEnabled()).toBe(false);
  });
});

describe('recording a subscription\'s last success', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('writes it once for a burst of accepted pushes, and again after the interval', async () => {
    vi.useFakeTimers();
    await sendOwnerPush(ALERT);
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ endpointHash: 'hash1' }));
    vi.advanceTimersByTime(SUCCESS_WRITE_INTERVAL_MS);
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledTimes(2);
  });

  it('writes nothing for a refused push', async () => {
    sendNotification.mockRejectedValue(pushError(503));
    await sendOwnerPush(ALERT);
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it('keeps the delivery result when the write fails, and tries again on the next push', async () => {
    recordSuccess.mockRejectedValueOnce(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledTimes(2);
  });

  it('makes no write while the subscription lookup is failing', async () => {
    await sendOwnerPush({ ...ALERT });
    recordSuccess.mockClear();
    __resetOwnerPushForTests();
    await primeOwnerPushSender();
    listOwner.mockRejectedValue(new Error('db down'));
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it('writes again after a subscription change, before the reload has answered', async () => {
    await primeOwnerPushSender();
    await sendOwnerPush(ALERT);
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledOnce();
    listOwner.mockReturnValueOnce(new Promise(() => { /* the reload the change starts never answers */ }));
    listeners.forEach((listener) => listener()); // e.g. keys replaced, then put back
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledTimes(2);
  });

  it('makes no write once the reload after a change has failed, until a lookup works again', async () => {
    await primeOwnerPushSender();
    let accept: (value: { statusCode: number }) => void = () => {};
    sendNotification.mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    const sent = sendOwnerPush(ALERT);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    listOwner.mockRejectedValueOnce(new Error('db down'));
    listeners.forEach((listener) => listener());
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    accept({ statusCode: 201 });
    expect(await sent).toBe(true);
    expect(recordSuccess).not.toHaveBeenCalled();
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledOnce();
  });

  it('ignores an older reload that fails after a newer lookup has read the database', async () => {
    await primeOwnerPushSender();
    let failOld: (err: Error) => void = () => {};
    listOwner.mockReturnValueOnce(new Promise((_resolve, reject) => { failOld = reject; }));
    listeners.forEach((listener) => listener());
    let accept: (value: { statusCode: number }) => void = () => {};
    sendNotification.mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    const sent = sendOwnerPush(ALERT);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    failOld(new Error('socket died'));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    accept({ statusCode: 201 });
    expect(await sent).toBe(true);
    expect(recordSuccess).toHaveBeenCalledOnce();
  });

  it('keeps the newer attempt\'s throttle when an older write fails late', async () => {
    vi.useFakeTimers();
    let failFirst: (err: Error) => void = () => {};
    recordSuccess.mockReturnValueOnce(new Promise((_resolve, reject) => { failFirst = reject; }));
    await sendOwnerPush(ALERT);
    vi.advanceTimersByTime(SUCCESS_WRITE_INTERVAL_MS);
    await sendOwnerPush(ALERT);
    failFirst(new Error('socket died'));
    await vi.advanceTimersByTimeAsync(0);
    await sendOwnerPush(ALERT);
    expect(recordSuccess).toHaveBeenCalledTimes(2);
  });

  it('does not wait for the write', async () => {
    recordSuccess.mockReturnValue(new Promise(() => { /* never settles: a stalled write */ }));
    expect(await sendOwnerPush(ALERT)).toBe(true);
  });

  it('records a push that is only accepted after the delivery budget, and logs it as late rather than failed', async () => {
    vi.useFakeTimers();
    let accept: (value: { statusCode: number }) => void = () => {};
    sendNotification.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
    const sent = sendOwnerPush(ALERT);
    await vi.advanceTimersByTimeAsync(PUSH_DELIVERY_BUDGET_MS);
    expect(await sent).toBe(false);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('has had no answer within'));
    accept({ statusCode: 201 });
    await vi.advanceTimersByTimeAsync(0);
    expect(recordSuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ endpointHash: 'hash1' }));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('succeeded late'));
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('after shutdown stops database use', () => {
  it('still pushes to the cached subscriptions, without looking up, pruning or recording', async () => {
    listOwner.mockResolvedValue([row(1), row(2)]);
    await primeOwnerPushSender();
    stopOwnerPushDatabaseUse();
    listOwner.mockClear();
    sendNotification.mockRejectedValueOnce(pushError(410)).mockResolvedValueOnce({ statusCode: 201 });
    listeners.forEach((listener) => listener());
    expect(await sendOwnerPush(ALERT)).toBe(true);
    expect(listOwner).not.toHaveBeenCalled();
    expect(deleteByHash).not.toHaveBeenCalled();
    expect(recordSuccess).not.toHaveBeenCalled();
  });
});

describe('shutdown during a prune run', () => {
  /** Lets the background prune run get on with its work. */
  const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  it('starts no further delete', async () => {
    listOwner.mockResolvedValue([row(1), row(2)]);
    sendNotification.mockRejectedValue(pushError(410));
    deleteByHash.mockRejectedValue(new Error('db busy'));
    await sendOwnerPush(ALERT); // both stay queued
    await tick();
    let finishDelete: (deleted: boolean) => void = () => {};
    deleteByHash.mockReset().mockReturnValueOnce(new Promise((resolve) => { finishDelete = resolve; })).mockResolvedValue(true);
    listOwner.mockResolvedValue([]);
    await sendOwnerPush(ALERT); // one run now holds both hashes
    stopOwnerPushDatabaseUse();
    finishDelete(true);
    await tick();
    expect(deleteByHash).toHaveBeenCalledOnce();
  });
});

describe('a lookup that started before a prune', () => {
  it('does not bring the deleted subscription back when it finishes late', async () => {
    await primeOwnerPushSender();
    let finishStale: (rows: unknown[]) => void = () => {};
    listOwner.mockReturnValueOnce(new Promise((resolve) => { finishStale = resolve; }));
    listeners.forEach((listener) => listener());
    listOwner.mockRejectedValue(new Error('db down'));
    sendNotification.mockRejectedValueOnce(pushError(410));
    await sendOwnerPush(ALERT);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(deleteByHash).toHaveBeenCalledWith('hash1');
    finishStale([row(1)]);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    sendNotification.mockClear();
    await sendOwnerPush(ALERT);
    expect(sendNotification).not.toHaveBeenCalled();
  });
});
