import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

// The page loads both, in this order.
const SCRIPT = ['pwa-push-server.js', 'pwa-push.js'].map((file) => fs.readFileSync(path.join(__dirname, '../../public', file), 'utf8')).join('\n');

const PANELS = ['loading', 'unsupported', 'ios-install', 'disabled', 'denied', 'unsubscribed', 'subscribed', 'unavailable'];
const KEY = Buffer.alloc(65, 4).toString('base64url');
const OTHER_KEY = Buffer.alloc(65, 5).toString('base64url');
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';

/** A fake push subscription, made under `key`. */
function makeSubscription(key: string, endpoint = ENDPOINT) {
  return {
    endpoint,
    options: { applicationServerKey: Uint8Array.from(Buffer.from(key, 'base64url')).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => true),
  };
}

/** What a stubbed `fetch` answers: an HTTP status and a JSON body. */
interface Reply {
  status?: number;
  body?: unknown;
}

interface Options {
  userAgent?: string;
  hasPush?: boolean;
  standalone?: boolean;
  permission?: string;
  requestResult?: string;
  hasCard?: boolean;
  config?: Reply;
  replies?: Record<string, Reply>;
  existing?: ReturnType<typeof makeSubscription> | null;
  subscribeError?: Error;
  fetchFails?: boolean;
  laterConfig?: Reply;
  readyNever?: boolean;
  holdPermission?: boolean;
  holdTest?: boolean;
}

/** Runs public/pwa-push.js in a fresh context with a fake card, browser and server, and lets its first sync finish. */
async function load(options: Options = {}) {
  const {
    userAgent = 'Mozilla/5.0 (Windows NT 10.0) Chrome/120',
    hasPush = true,
    standalone = false,
    permission = 'default',
    requestResult = 'granted',
    hasCard = true,
    config = { body: { ok: true, enabled: true, publicKey: KEY } },
    replies = {},
    existing = null,
    subscribeError,
    fetchFails = false,
    laterConfig,
    readyNever = false,
    holdPermission = false,
    holdTest = false,
  } = options;
  let configReads = 0;
  let releasePermission: () => void = () => {};
  const timers: Array<() => void> = [];

  const panels = PANELS.map((name) => ({ dataset: { pushPanel: name }, hidden: name !== 'loading' }));
  const note = { textContent: '', hidden: true };
  const handlers: Record<string, () => void> = {};
  const buttons = ['enable', 'disable', 'test', 'retry'].map((action) => ({
    dataset: { pushAction: action },
    disabled: false,
    addEventListener: (_type: string, handler: () => void) => {
      handlers[action] = handler;
    },
  }));
  const removeButtons: Record<string, { hidden: boolean }> = { disabled: { hidden: true }, denied: { hidden: true } };
  const card = {
    dataset: { pushState: 'loading' } as Record<string, string>,
    querySelectorAll: (selector: string) => (selector === '[data-push-panel]' ? panels : buttons),
    querySelector: (selector: string) => {
      if (selector === '[data-push-key="message"]') return note;
      const panel = /^\[data-push-panel="(\w+)"\] \[data-push-action="disable"\]$/.exec(selector)?.[1];
      return panel ? (removeButtons[panel] ?? null) : null;
    },
  };

  let current = existing;
  const subscribed = makeSubscription(KEY, 'https://fcm.googleapis.com/fcm/send/new');
  const registration = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: vi.fn(async () => {
        if (subscribeError) throw subscribeError;
        current = subscribed;
        return subscribed;
      }),
    },
  };
  const calls: Array<{ path: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const fetchStub = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    if (fetchFails) throw new Error('network down');
    if (holdTest && url === '/api/push/test') await new Promise<void>(() => {});
    calls.push({ path: url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    if (url === '/api/push/config') configReads++;
    const configReply = configReads > 1 && laterConfig ? laterConfig : config;
    const reply = url === '/api/push/config' ? configReply : (replies[url] ?? { body: { ok: true } });
    return { status: reply.status ?? 200, json: async () => reply.body ?? {} };
  });
  const notification = {
    permission,
    requestPermission: vi.fn(async () => {
      if (holdPermission) await new Promise<void>((resolve) => { releasePermission = resolve; });
      notification.permission = requestResult;
      return requestResult;
    }),
  };
  const warn = vi.fn();
  const win: Record<string, unknown> = {
    Notification: notification,
    matchMedia: () => ({ matches: standalone }),
  };
  if (hasPush) win.PushManager = {};
  const nav: Record<string, unknown> = { userAgent, platform: 'Win32', maxTouchPoints: 0 };
  if (hasPush) nav.serviceWorker = { ready: readyNever ? new Promise(() => {}) : Promise.resolve(registration) };
  const context: Record<string, unknown> = {
    window: win,
    navigator: nav,
    Notification: notification,
    document: { getElementById: (id: string) => (hasCard && id === 'push-card' ? card : null), body: { dataset: { csrfToken: 'tok' } } },
    fetch: fetchStub,
    atob,
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: () => {},
    console: { warn },
  };
  vm.runInNewContext(SCRIPT, context);
  await settle();
  return {
    card,
    removeButtons,
    note,
    calls,
    registration,
    notification,
    warn,
    subscribed,
    buttons,
    release: async () => {
      releasePermission();
      await settle();
    },
    expireTimers: async () => {
      timers.forEach((fn) => fn());
      await settle();
    },
    shown: () => panels.filter((p) => !p.hidden).map((p) => p.dataset.pushPanel),
    click: async (action: string) => {
      handlers[action]!();
      await settle();
    },
  };
}

/** Lets every pending promise in the script's chain run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

describe('public/pwa-push.js first load', () => {
  it('does nothing on a page without the card', async () => {
    const page = await load({ hasCard: false });
    expect(page.calls).toEqual([]);
  });

  it('shows "unsupported" in a browser without service workers or push, without asking the server', async () => {
    const page = await load({ hasPush: false });
    expect(page.shown()).toEqual(['unsupported']);
    expect(page.card.dataset.pushState).toBe('unsupported');
    expect(page.calls).toEqual([]);
  });

  it('shows "ios-install" on an iPhone where the panel is not on the Home Screen', async () => {
    const page = await load({ hasPush: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604' });
    expect(page.shown()).toEqual(['ios-install']);
  });

  it('carries on past iOS once the panel is installed', async () => {
    const page = await load({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604', standalone: true });
    expect(page.shown()).toEqual(['unsubscribed']);
  });

  it('shows "disabled" when the server has no VAPID keys', async () => {
    const page = await load({ config: { body: { ok: true, enabled: false, publicKey: null } } });
    expect(page.shown()).toEqual(['disabled']);
  });

  it.each([401, 500])('shows "unavailable" when /api/push/config answers %i', async (status) => {
    const page = await load({ config: { status, body: { ok: false, error: 'x' } } });
    expect(page.shown()).toEqual(['unavailable']);
  });

  it('shows "denied" when the browser blocks notifications', async () => {
    const page = await load({ permission: 'denied' });
    expect(page.shown()).toEqual(['denied']);
  });

  it('shows "unsubscribed" without asking for permission or subscribing', async () => {
    const page = await load();
    expect(page.shown()).toEqual(['unsubscribed']);
    expect(page.notification.requestPermission).not.toHaveBeenCalled();
    expect(page.registration.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('shows "unavailable" when reading the state throws (the network is down)', async () => {
    const page = await load({ fetchFails: true });
    expect(page.shown()).toEqual(['unavailable']);
    expect(page.warn).toHaveBeenCalled();
  });
});

describe('public/pwa-push.js re-sync on load', () => {
  it('stores an existing subscription again, with the key it was made under, and shows "subscribed"', async () => {
    const page = await load({ existing: makeSubscription(KEY) });
    const post = page.calls.find((c) => c.path === '/api/push/subscribe')!;
    expect(post.method).toBe('POST');
    expect(post.headers['X-CSRF-Token']).toBe('tok');
    expect(post.body).toEqual({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' }, applicationServerKey: KEY });
    expect(page.shown()).toEqual(['subscribed']);
  });

  it('replaces a subscription made under an old key: server forgets it, browser drops it, a new one is stored', async () => {
    const old = makeSubscription(OTHER_KEY);
    const page = await load({ existing: old });
    expect(page.calls.map((c) => c.path)).toEqual(['/api/push/config', '/api/push/unsubscribe', '/api/push/subscribe']);
    expect(page.calls[1]!.body).toEqual({ endpoint: ENDPOINT });
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(page.registration.pushManager.subscribe).toHaveBeenCalledOnce();
    expect(page.calls[2]!.body).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/new', applicationServerKey: KEY });
    expect(page.shown()).toEqual(['subscribed']);
  });

  it('shows "unavailable" with the reason when the server refuses the subscription', async () => {
    const page = await load({
      existing: makeSubscription(KEY),
      replies: { '/api/push/subscribe': { status: 409, body: { ok: false, error: 'subscription_limit' } } },
    });
    expect(page.shown()).toEqual(['unavailable']);
    expect(page.note.textContent).toContain('most browsers allowed');
    expect(page.note.hidden).toBe(false);
  });
});

describe('public/pwa-push.js buttons', () => {
  it('"Turn on" asks for permission, subscribes under the server key and stores it', async () => {
    const page = await load();
    await page.click('enable');
    expect(page.notification.requestPermission).toHaveBeenCalledOnce();
    expect(page.calls.at(-1)!.path).toBe('/api/push/subscribe');
    expect(page.calls.at(-1)!.body).toMatchObject({ applicationServerKey: KEY });
    expect(page.shown()).toEqual(['subscribed']);
  });

  it('"Turn on" shows "denied" when the person declines the prompt, and subscribes nothing', async () => {
    const page = await load({ requestResult: 'denied' });
    await page.click('enable');
    expect(page.shown()).toEqual(['denied']);
    expect(page.registration.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('"Turn on" stays on "unsubscribed" and says why when the server refuses it', async () => {
    const page = await load({ replies: { '/api/push/subscribe': { status: 409, body: { ok: false, error: 'unsupported_push_service' } } } });
    await page.click('enable');
    expect(page.shown()).toEqual(['unsubscribed']);
    expect(page.note.textContent).toContain("push service isn't supported");
  });

  it('"Turn on" stays on "unsubscribed" when the browser refuses to subscribe', async () => {
    const page = await load({ subscribeError: new Error('blocked') });
    await page.click('enable');
    expect(page.shown()).toEqual(['unsubscribed']);
    expect(page.note.textContent).toContain("Couldn't turn on");
    expect(page.warn).toHaveBeenCalled();
  });

  it('"Turn on" shows the fresh state when push was switched off since the page loaded', async () => {
    const page = await load({ laterConfig: { body: { ok: true, enabled: false, publicKey: null } } });
    expect(page.shown()).toEqual(['unsubscribed']);
    await page.click('enable');
    expect(page.shown()).toEqual(['disabled']);
    expect(page.registration.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('"Turn off" tells the server, drops the browser subscription and shows "unsubscribed"', async () => {
    const existing = makeSubscription(KEY);
    const page = await load({ existing });
    page.calls.length = 0;
    await page.click('disable');
    // The CSRF header is part of the match: a state-changing POST without the token would be refused.
    expect(page.calls).toEqual([expect.objectContaining({ path: '/api/push/unsubscribe', method: 'POST', body: { endpoint: ENDPOINT }, headers: expect.objectContaining({ 'X-CSRF-Token': 'tok' }) })]);
    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(page.shown()).toEqual(['unsubscribed']);
  });

  it('"Turn off" says so when something goes wrong, and leaves the card where it was', async () => {
    const existing = makeSubscription(KEY);
    existing.unsubscribe = vi.fn(async () => {
      throw new Error('nope');
    });
    const page = await load({ existing });
    await page.click('disable');
    expect(page.shown()).toEqual(['subscribed']);
    expect(page.note.textContent).toContain("Couldn't turn off");
  });

  it('"Send a test" reports a delivered test', async () => {
    const page = await load({ existing: makeSubscription(KEY), replies: { '/api/push/test': { body: { ok: true, delivered: true } } } });
    page.calls.length = 0;
    await page.click('test');
    expect(page.note.textContent).toContain('Test sent');
    expect(page.calls).toEqual([expect.objectContaining({ path: '/api/push/test', method: 'POST', headers: expect.objectContaining({ 'X-CSRF-Token': 'tok' }) })]);
  });

  it('"Send a test" says when no push service accepted it', async () => {
    const page = await load({ existing: makeSubscription(KEY), replies: { '/api/push/test': { body: { ok: true, delivered: false } } } });
    await page.click('test');
    expect(page.note.textContent).toContain('No push service accepted');
  });

  it('"Send a test" tells how long to wait during the cooldown', async () => {
    const page = await load({
      existing: makeSubscription(KEY),
      replies: { '/api/push/test': { status: 429, body: { ok: false, error: 'cooldown', retryAfterSeconds: 17 } } },
    });
    await page.click('test');
    expect(page.note.textContent).toBe('Wait 17 seconds before sending another test.');
  });

  it('"Send a test" shows a generic message for any other refusal', async () => {
    const page = await load({
      existing: makeSubscription(KEY),
      replies: { '/api/push/test': { status: 503, body: { ok: false, error: 'push_disabled' } } },
    });
    await page.click('test');
    expect(page.note.textContent).toContain("isn't set up on the server");
  });

  it('"Turn off" keeps the browser subscription when the server could not remove its row', async () => {
    const existing = makeSubscription(KEY);
    const page = await load({ existing, replies: { '/api/push/unsubscribe': { status: 500, body: { ok: false, error: 'server_error' } } } });
    await page.click('disable');
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(page.shown()).toEqual(['subscribed']);
    expect(page.note.textContent).toContain("Couldn't turn off notifications on the server");
  });

  it('"Turn off" still drops the browser subscription when the server had no such row (removed: false)', async () => {
    const existing = makeSubscription(KEY);
    const page = await load({ existing, replies: { '/api/push/unsubscribe': { body: { ok: true, removed: false } } } });
    await page.click('disable');
    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(page.shown()).toEqual(['unsubscribed']);
  });

  it('a key renewal keeps the old browser subscription, and subscribes nothing, when the server could not remove its row', async () => {
    const old = makeSubscription(OTHER_KEY);
    const page = await load({ existing: old, replies: { '/api/push/unsubscribe': { status: 500, body: { ok: false, error: 'server_error' } } } });
    expect(old.unsubscribe).not.toHaveBeenCalled();
    expect(page.registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(page.shown()).toEqual(['unavailable']);
  });

  it('shows "unavailable" with Try again when no service worker ever becomes ready', async () => {
    const page = await load({ existing: makeSubscription(KEY), readyNever: true });
    expect(page.shown()).toEqual(['loading']);
    await page.expireTimers();
    expect(page.shown()).toEqual(['unavailable']);
    expect(page.warn).toHaveBeenCalled();
  });

  it('ignores a second click while "Turn on" is still working, and disables the buttons meanwhile', async () => {
    const page = await load({ holdPermission: true });
    page.buttons.forEach((button) => expect(button.disabled).toBe(false));
    await page.click('enable');
    await page.click('enable');
    await page.click('disable');
    expect(page.notification.requestPermission).toHaveBeenCalledOnce();
    expect(page.calls.filter((c) => c.path === '/api/push/unsubscribe')).toEqual([]);
    page.buttons.forEach((button) => expect(button.disabled).toBe(true));
    await page.release();
    expect(page.calls.filter((c) => c.path === '/api/push/subscribe')).toHaveLength(1);
    expect(page.shown()).toEqual(['subscribed']);
    page.buttons.forEach((button) => expect(button.disabled).toBe(false));
  });

  it('gives up on a stalled test request and frees the buttons, so "Turn off" works again', async () => {
    const page = await load({ existing: makeSubscription(KEY), holdTest: true });
    await page.click('test');
    page.buttons.forEach((button) => expect(button.disabled).toBe(true));
    await page.expireTimers();
    expect(page.note.textContent).toBe("Couldn't send the test.");
    page.buttons.forEach((button) => expect(button.disabled).toBe(false));
  });

  it('"Try again" reads the state again', async () => {
    const page = await load({ config: { status: 500, body: {} } });
    expect(page.shown()).toEqual(['unavailable']);
    const before = page.calls.length;
    await page.click('retry');
    expect(page.calls.length).toBe(before + 1);
  });
});

describe('public/pwa-push.js "Turn off" where push can\'t be turned on', () => {
  const states = [
    ['disabled', { config: { body: { ok: true, enabled: false, publicKey: null } } }],
    ['denied', { permission: 'denied' }],
  ] as const;

  it.each(states)('offers it on the "%s" panel only while this browser has a subscription', async (panel, options) => {
    expect((await load(options)).removeButtons[panel]!.hidden).toBe(true);
    const page = await load({ ...options, existing: makeSubscription(KEY) });
    expect(page.removeButtons[panel]!.hidden).toBe(false);
  });

  it.each(states)('removes the subscription and stays on the "%s" panel', async (panel, options) => {
    const existing = makeSubscription(KEY);
    const page = await load({ ...options, existing });
    await page.click('disable');
    expect(page.calls.some((call) => call.path === '/api/push/unsubscribe')).toBe(true);
    expect(existing.unsubscribe).toHaveBeenCalledOnce();
    expect(page.shown()).toEqual([panel]);
  });
});
