import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const scriptPath = path.join(__dirname, '../../public/service-worker.js');
const ORIGIN = 'https://panel.example.com';

type Handler = (event: Record<string, unknown>) => void;

/** A fake push payload: `json()` and `text()` behave like the real PushMessageData. */
function pushData(raw: string): { json: () => unknown; text: () => string } {
  return { json: () => JSON.parse(raw) as unknown, text: () => raw };
}

/** A fake client (open window) with a URL and a focus spy. */
function fakeClient(url: string): { url: string; focus: ReturnType<typeof vi.fn> } {
  return { url, focus: vi.fn(() => Promise.resolve()) };
}

/** Loads the real service-worker.js into a vm context with a stubbed worker scope. */
function loadWorker(openWindows: Array<{ url: string; focus: ReturnType<typeof vi.fn> }> = []) {
  const handlers: Record<string, Handler> = {};
  const showNotification = vi.fn((_title: string, _options?: unknown) => Promise.resolve());
  const openWindow = vi.fn((_path: string) => Promise.resolve());
  const matchAll = vi.fn(() => Promise.resolve(openWindows));
  const unregister = vi.fn();
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
    registration: { showNotification, unregister },
    clients: { matchAll, openWindow, claim: vi.fn(() => Promise.resolve()) },
    skipWaiting: vi.fn(),
  };
  const context = vm.createContext({ self, URL, caches: { keys: () => Promise.resolve([]) }, console });
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), context, { filename: scriptPath });
  return { handlers, showNotification, openWindow, matchAll, unregister, self };
}

/** Fires the push handler, waits for the promise it handed to `waitUntil`, and says whether it handed one over. */
async function firePush(worker: ReturnType<typeof loadWorker>, data: unknown): Promise<boolean> {
  let waited: Promise<unknown> | undefined;
  worker.handlers.push!({ data, waitUntil: (p: Promise<unknown>) => { waited = p; } });
  await waited;
  return waited !== undefined;
}

/** Fires notificationclick with the given notification data; resolves once `waitUntil`'s promise settles. */
async function fireClick(worker: ReturnType<typeof loadWorker>, notificationData: unknown) {
  const close = vi.fn();
  let waited: Promise<unknown> | undefined;
  worker.handlers.notificationclick!({
    notification: { close, data: notificationData },
    waitUntil: (p: Promise<unknown>) => { waited = p; },
  });
  await waited;
  return { close };
}

describe('service worker push handler', () => {
  it('shows the notification built from a JSON payload inside waitUntil', async () => {
    const worker = loadWorker();
    const usedWaitUntil = await firePush(worker, pushData(JSON.stringify({ title: 'Twitch is down', body: 'No data for 5 minutes', url: '/admin/health', tag: 'twitch' })));
    expect(usedWaitUntil).toBe(true);
    expect(worker.showNotification).toHaveBeenCalledTimes(1);
    expect(worker.showNotification).toHaveBeenCalledWith('Twitch is down', {
      body: 'No data for 5 minutes',
      icon: '/icons/BCUK-192.png',
      data: { url: '/admin/health' },
      tag: 'twitch',
    });
  });

  it('omits the tag option when the payload has none', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: 'T', body: 'B' })));
    expect(worker.showNotification.mock.calls[0]![1]).not.toHaveProperty('tag');
  });

  it.each([
    ['no payload at all', null],
    ['an empty JSON object', pushData('{}')],
    ['a JSON array', pushData('[1,2]')],
    ['JSON null', pushData('null')],
    ['wrong field types', pushData(JSON.stringify({ title: 5, body: { x: 1 }, url: 7 }))],
    ['blank strings', pushData(JSON.stringify({ title: '   ', body: '' }))],
  ])('still shows a default notification for %s', async (_label, data) => {
    const worker = loadWorker();
    await firePush(worker, data);
    expect(worker.showNotification).toHaveBeenCalledWith('BCUK Bot', {
      body: 'Open the panel for details.',
      icon: '/icons/BCUK-192.png',
      data: { url: '/' },
    });
  });

  it('shows plain text as the body when the payload is not JSON', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData('disk is nearly full'));
    expect(worker.showNotification).toHaveBeenCalledWith('BCUK Bot', expect.objectContaining({ body: 'disk is nearly full' }));
  });

  it('still shows a notification when reading the payload throws', async () => {
    const worker = loadWorker();
    const unreadable = { json: () => { throw new Error('bad'); }, text: () => { throw new Error('bad'); } };
    await firePush(worker, unreadable);
    expect(worker.showNotification).toHaveBeenCalledWith('BCUK Bot', expect.objectContaining({ body: 'Open the panel for details.' }));
  });

  it('caps long titles and bodies so they fit a lock screen', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: 't'.repeat(500), body: 'b'.repeat(500) })));
    const [title, options] = worker.showNotification.mock.calls[0] as [string, { body: string }];
    expect(title).toHaveLength(100);
    expect(options.body).toHaveLength(200);
  });

  it('does not end a capped title or body on half an emoji', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: `${'a'.repeat(99)}😀`, body: `${'b'.repeat(199)}😀` })));
    const [title, options] = worker.showNotification.mock.calls[0] as [string, { body: string }];
    expect(title).toBe('a'.repeat(99));
    expect(options.body).toBe('b'.repeat(199));
  });

  it('keeps an emoji that fits whole inside the cap', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: `${'a'.repeat(98)}😀`, body: 'B' })));
    expect(worker.showNotification.mock.calls[0]![0]).toBe(`${'a'.repeat(98)}😀`);
  });

  it('caps a long tag', async () => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: 'T', body: 'B', tag: 'x'.repeat(500) })));
    expect(worker.showNotification.mock.calls[0]![1]).toMatchObject({ tag: 'x'.repeat(100) });
  });

  it.each([
    ['//evil.example.com/x', '/'],
    ['/\\evil.example.com', '/'],
    ['/\t/evil.example.com', '/'],
    ['https://evil.example.com/', '/'],
    ['javascript:alert(1)', '/'],
    ['admin/health', '/'],
    ['/admin/health?tab=2#top', '/admin/health?tab=2#top'],
    ['/a/..//admin/health', '/'],
    ['/a/../admin/health', '/admin/health'],
  ])('maps the payload url %j to %j', async (url, expected) => {
    const worker = loadWorker();
    await firePush(worker, pushData(JSON.stringify({ title: 'T', body: 'B', url })));
    expect(worker.showNotification.mock.calls[0]![1]).toMatchObject({ data: { url: expected } });
  });
});

describe('service worker notificationclick handler', () => {
  it('closes the notification and focuses the open window already on that page', async () => {
    const other = fakeClient(`${ORIGIN}/dashboard`);
    const match = fakeClient(`${ORIGIN}/admin/health`);
    const worker = loadWorker([other, match]);
    const { close } = await fireClick(worker, { url: '/admin/health' });
    expect(close).toHaveBeenCalledTimes(1);
    expect(match.focus).toHaveBeenCalledTimes(1);
    expect(other.focus).not.toHaveBeenCalled();
    expect(worker.openWindow).not.toHaveBeenCalled();
    expect(worker.matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
  });

  it('opens a new window when no open window shows that page', async () => {
    const worker = loadWorker([fakeClient(`${ORIGIN}/dashboard`)]);
    await fireClick(worker, { url: '/admin/health' });
    expect(worker.openWindow).toHaveBeenCalledWith('/admin/health');
  });

  it.each([
    ['no data', undefined],
    ['a non-object', 'x'],
    ['a protocol-relative url', { url: '//evil.example.com' }],
    ['another origin', { url: 'https://evil.example.com/' }],
    ['a non-string url', { url: 42 }],
  ])('opens "/" for %s', async (_label, data) => {
    const worker = loadWorker();
    await fireClick(worker, data);
    expect(worker.openWindow).toHaveBeenCalledWith('/');
  });
});

describe('service worker lifecycle', () => {
  it('precaches only the offline page: push needs no offline files (#1299)', () => {
    const source = fs.readFileSync(scriptPath, 'utf8');
    expect(source).toMatch(/const STATIC_ASSETS = \['\/offline\.html'\];/);
    expect(source).not.toMatch(/pwa-push/);
  });

  it('never unregisters its own registration, since push subscriptions belong to it', () => {
    const source = fs.readFileSync(scriptPath, 'utf8');
    expect(source).not.toMatch(/\.unregister\s*\(/);
    const worker = loadWorker();
    expect(worker.unregister).not.toHaveBeenCalled();
  });
});

describe('service worker push icon (#1476)', () => {
  const ICON = '/icons/BCUK-192.png';
  const bytes = new Uint8Array([137, 80, 78, 71]);

  /** Loads the worker with a stubbed Cache Storage holding (or not) the icon. */
  function loadIconWorker(cached: unknown, add = vi.fn(() => Promise.resolve()), wait = setTimeout) {
    const handlers: Record<string, Handler> = {};
    const showNotification = vi.fn((_title: string, _options?: unknown) => Promise.resolve());
    const cache = { addAll: vi.fn(() => Promise.resolve()), add };
    const caches = { open: vi.fn(() => Promise.resolve(cache)), match: vi.fn(() => Promise.resolve(cached)) };
    const self = {
      location: { origin: ORIGIN },
      addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
      registration: { showNotification },
    };
    vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), vm.createContext({ self, URL, caches, btoa, Uint8Array, console, setTimeout: wait }));
    return { handlers, showNotification, cache };
  }

  /** Fires one event and waits for what it handed to `waitUntil`. */
  async function fire(handler: Handler, event: Record<string, unknown> = {}): Promise<void> {
    let waited: Promise<unknown> | undefined;
    handler({ ...event, waitUntil: (p: Promise<unknown>) => { waited = p; } });
    await waited;
  }

  it('caches the icon on install, and still installs when it cannot be fetched', async () => {
    const worker = loadIconWorker(undefined, vi.fn(() => Promise.reject(new Error('404'))));
    await expect(fire(worker.handlers.install!)).resolves.toBeUndefined();
    expect(worker.cache.add).toHaveBeenCalledWith(ICON);
  });

  it('does not let a stalled icon fetch hold up install', async () => {
    const now = ((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout;
    const worker = loadIconWorker(undefined, vi.fn(() => new Promise<void>(() => {})), now);
    await expect(fire(worker.handlers.install!)).resolves.toBeUndefined();
  });

  it('shows the cached icon inline, so it needs no request to a bot that may be shutting down', async () => {
    const worker = loadIconWorker({ arrayBuffer: () => Promise.resolve(bytes.buffer) });
    await fire(worker.handlers.push!, { data: null });
    expect(worker.showNotification.mock.calls[0]![1]).toHaveProperty('icon', `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
  });

  it('falls back to the icon path when nothing is cached', async () => {
    const worker = loadIconWorker(undefined);
    await fire(worker.handlers.push!, { data: null });
    expect(worker.showNotification.mock.calls[0]![1]).toHaveProperty('icon', ICON);
  });
});

/** A fake response: `ok` plus a `clone()` that returns a distinct copy, as the real Response has. */
function fakeResponse(ok = true): { ok: boolean; clone: () => { ok: boolean } } {
  return { ok, clone: () => ({ ok }) };
}

/** Loads the worker with a stubbed Cache Storage and network, for the fetch handler (#1427). */
function loadFetchWorker(options: { cached?: unknown; network?: () => Promise<unknown>; offline?: unknown } = {}) {
  const handlers: Record<string, Handler> = {};
  const put = vi.fn((_request: unknown, _response: unknown) => Promise.resolve());
  const match = vi.fn((_request: unknown) => Promise.resolve(options.cached));
  const cache = { match, put, addAll: vi.fn(() => Promise.resolve()) };
  const caches = {
    keys: () => Promise.resolve([]),
    open: vi.fn(() => Promise.resolve(cache)),
    match: vi.fn(() => Promise.resolve(options.offline)),
  };
  const networkError = { networkError: true };
  const fetchSpy = vi.fn((_request: unknown) => (options.network ?? (() => Promise.resolve(fakeResponse())))());
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
    registration: {},
    clients: {},
  };
  const context = vm.createContext({
    self, URL, caches, console, fetch: fetchSpy, Response: { error: () => networkError },
  });
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), context, { filename: scriptPath });
  return { handlers, put, match, fetchSpy, caches, networkError };
}

/**
 * Fires the fetch handler; resolves with what it handed to respondWith (undefined when it left the request alone).
 * By default it also waits for the background work handed to waitUntil; pass `awaitBackground: false` to get the
 * response first and the background promise separately.
 */
async function fireFetch(
  worker: ReturnType<typeof loadFetchWorker>,
  request: { url: string; method?: string; mode?: string },
  { awaitBackground = true }: { awaitBackground?: boolean } = {},
): Promise<{ responded: boolean; response: unknown; background: Promise<unknown> | undefined; sent: Record<string, unknown> }> {
  let responded: Promise<unknown> | undefined;
  let background: Promise<unknown> | undefined;
  const sent = { method: 'GET', mode: 'no-cors', ...request };
  worker.handlers.fetch!({
    request: sent,
    respondWith: (p: Promise<unknown>) => { responded = p; },
    waitUntil: (p: Promise<unknown>) => { background = p; },
  });
  const response = await responded;
  if (awaitBackground) await background;
  return { responded: responded !== undefined, response, background, sent };
}

describe('service worker fetch handler (#1427)', () => {
  it.each([
    ['an API json file', '/api/x.json'],
    ['an admin script', '/admin/a.js'],
    ['a live event stream', '/dashboard/events'],
    ['the per-user home page', '/'],
    ['a channel-points path', '/channel-points/x.js'],
    ['the worker script itself', '/service-worker.js'],
    ['a path with no static extension', '/some/page'],
  ])('leaves %s to the network and never caches it', async (_label, pathname) => {
    const worker = loadFetchWorker();
    const { responded } = await fireFetch(worker, { url: `${ORIGIN}${pathname}` });
    expect(responded).toBe(false);
    expect(worker.put).not.toHaveBeenCalled();
    expect(worker.fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['a POST to an icon', { url: `${ORIGIN}/icons/a.png`, method: 'POST' }],
    ['a cross-origin asset', { url: 'https://cdn.example.net/app.js' }],
  ])('ignores %s', async (_label, request) => {
    const worker = loadFetchWorker();
    const { responded } = await fireFetch(worker, request);
    expect(responded).toBe(false);
    expect(worker.put).not.toHaveBeenCalled();
  });

  it('serves a navigation from the network and never caches it', async () => {
    const page = fakeResponse();
    const worker = loadFetchWorker({ network: () => Promise.resolve(page) });
    const { response } = await fireFetch(worker, { url: `${ORIGIN}/dashboard`, mode: 'navigate' });
    expect(response).toBe(page);
    expect(worker.put).not.toHaveBeenCalled();
  });

  it('falls back to the cached offline page when a navigation fails, else a network error', async () => {
    const offline = fakeResponse();
    const failing = (): Promise<unknown> => Promise.reject(new Error('offline'));
    const withPage = loadFetchWorker({ network: failing, offline });
    expect((await fireFetch(withPage, { url: `${ORIGIN}/x`, mode: 'navigate' })).response).toBe(offline);
    expect(withPage.caches.match).toHaveBeenCalledWith('/offline.html');
    const without = loadFetchWorker({ network: failing });
    expect((await fireFetch(without, { url: `${ORIGIN}/x`, mode: 'navigate' })).response).toBe(without.networkError);
  });

  it.each(['/style.css', '/dashboard-events.js', '/manifest.json', '/icons/BCUK-192.png', '/logo.svg', '/f.woff2'])(
    'serves the cached copy of %s at once and refreshes that same asset from the network',
    async (pathname) => {
      const cached = fakeResponse();
      const worker = loadFetchWorker({ cached });
      const { response, sent } = await fireFetch(worker, { url: `${ORIGIN}${pathname}` });
      expect(response).toBe(cached);
      expect(worker.match).toHaveBeenCalledWith(sent); // read under the requested asset, not a fixed key
      expect(worker.fetchSpy).toHaveBeenCalledWith(sent);
      expect(worker.put).toHaveBeenCalledTimes(1);
      expect(worker.put.mock.calls[0]?.[0]).toBe(sent); // and written back under it
    },
  );

  it('hands over the cached copy before the network refresh finishes', async () => {
    const cached = fakeResponse();
    let release: (response: unknown) => void = () => {};
    const network = new Promise<unknown>((resolve) => { release = resolve; });
    const worker = loadFetchWorker({ cached, network: () => network });
    const { response, background } = await fireFetch(worker, { url: `${ORIGIN}/style.css` }, { awaitBackground: false });
    expect(response).toBe(cached); // resolved while the network is still pending
    expect(worker.put).not.toHaveBeenCalled();
    release(fakeResponse());
    await background;
    expect(worker.put).toHaveBeenCalledTimes(1);
  });

  it('waits for the network on a first visit and stores the response', async () => {
    const fresh = fakeResponse();
    const worker = loadFetchWorker({ network: () => Promise.resolve(fresh) });
    const { response } = await fireFetch(worker, { url: `${ORIGIN}/style.css` });
    expect(response).toBe(fresh);
    expect(worker.put).toHaveBeenCalledTimes(1);
  });

  it('does not store a failed response, and returns a network error when offline with nothing cached', async () => {
    const bad = loadFetchWorker({ network: () => Promise.resolve(fakeResponse(false)) });
    await fireFetch(bad, { url: `${ORIGIN}/style.css` });
    expect(bad.put).not.toHaveBeenCalled();
    const offline = loadFetchWorker({ network: () => Promise.reject(new Error('offline')) });
    const { response } = await fireFetch(offline, { url: `${ORIGIN}/style.css` });
    expect(response).toBe(offline.networkError);
    expect(offline.put).not.toHaveBeenCalled();
  });
});
