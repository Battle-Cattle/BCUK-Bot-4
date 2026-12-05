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
