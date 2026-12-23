const APP_CACHE_PREFIX = 'bcuk-panel-';
// Substituted server-side (see src/web/routes/serviceWorker.ts) with a hash of every file
// under public/, so any static-asset change automatically busts old caches — no manual
// version bump to remember. If this file is ever served as-is (bypassing that route), the
// literal placeholder below is still a valid, if non-rotating, cache name.
const CACHE_VERSION = 'bcuk-panel-__CACHE_VERSION__';
const STATIC_CACHE = `${CACHE_VERSION}-static`;

const STATIC_EXTENSIONS = ['.css', '.js', '.json', '.png', '.svg', '.woff2'];
// Non-navigation requests under these prefixes always go straight to the network, never the
// static-asset cache: '/api', '/auth' and '/admin' are per-user/state-changing, and '/dashboard'
// and '/channel-points' carry live SSE endpoints. '/' renders the per-user dashboard (CSRF token,
// recent-activity feed), so a script fetch('/') must not be cached past logout either.
const BYPASS_PATH_PREFIXES = ['/api', '/auth', '/admin', '/dashboard', '/channel-points', '/'];

// Intended offline experience: the offline page ONLY. Navigations are network-first and fall
// back to this page; it is self-contained (inline <style>, no <script>, <link> or <img>), so it
// is the only thing install must have. Everything else (dashboard scripts, style.css, icons)
// is cached at runtime by stale-while-revalidate after first use, so it is deliberately NOT
// precached: cache.addAll is all-or-nothing, so each extra entry is an install-failure risk and
// a download on every cache-version bump. If offline.html ever references a sub-resource, add it
// here; serviceWorker.test.ts fails until the list equals offline.html plus what it references.
const STATIC_ASSETS = ['/offline.html'];

const PUSH_ICON = '/icons/BCUK-192.png';
/** Longest install waits for the icon, in milliseconds. */
const ICON_INSTALL_WAIT_MS = 5000;

/** Precaches the static assets on install. */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then(async (cache) => {
      await cache.addAll(STATIC_ASSETS);
      // Kept apart from addAll: a missing or stalled icon must not stop the worker installing.
      const icon = cache.add(PUSH_ICON).catch(() => {});
      await Promise.race([icon, new Promise((resolve) => setTimeout(resolve, ICON_INSTALL_WAIT_MS))]);
    })
  );
});

/** Deletes this app's caches from older versions, then takes control of open pages. */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter(
              (cacheName) =>
                cacheName.startsWith(APP_CACHE_PREFIX) && cacheName !== STATIC_CACHE
            )
            .map((cacheName) => caches.delete(cacheName))
        )
      )
      .then(() => self.clients.claim())
  );
});

/** Activates a waiting worker immediately when the page asks it to (see pwa-register.js). */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/**
 * Routes same-origin GETs: navigations go network-first with an offline fallback, static
 * assets are stale-while-revalidate, and everything else is left to the browser.
 */
self.addEventListener('fetch', (event) => {
  const request = event.request;

  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigationRequest(request));
    return;
  }

  // Anything not served from the static cache below is left to the browser's own network fetch.
  if (isBypassPath(url.pathname) || url.pathname === '/service-worker.js') {
    return;
  }

  if (isStaticAsset(url.pathname)) {
    const swr = staleWhileRevalidate(request);
    event.respondWith(swr.responsePromise);
    event.waitUntil(swr.updatePromise);
  }
});

/**
 * Fetches a navigation from the network, falling back to the cached offline page.
 * @param {Request} request - The navigation request.
 * @returns {Promise<Response>} The network response, else the cached /offline.html, else a network error response.
 */
async function handleNavigationRequest(request) {
  try {
    return await fetch(request);
  } catch (_error) {
    const cachedOffline = await caches.match('/offline.html');
    return cachedOffline || Response.error();
  }
}

/**
 * Serves a static asset from cache when present while refreshing the cached copy in the background.
 * @param {Request} request - The asset request.
 * @returns {{ responsePromise: Promise<Response>, updatePromise: Promise<void> }} The response to
 *   serve, and the background refresh to keep the worker alive for.
 */
function staleWhileRevalidate(request) {
  const cachePromise = caches.open(STATIC_CACHE);
  const cachedPromise = cachePromise.then((cache) => cache.match(request));

  const networkPromise = cachePromise.then(async (cache) => {
    try {
      const response = await fetch(request);
      if (response && response.ok) {
        await cache.put(request, response.clone());
      }
      return response;
    } catch (_error) {
      return null;
    }
  });

  const responsePromise = cachedPromise.then(async (cached) => {
    if (cached) {
      return cached;
    }

    const networkResponse = await networkPromise;
    return networkResponse || Response.error();
  });

  const updatePromise = networkPromise.then(() => undefined);

  return { responsePromise, updatePromise };
}

/**
 * True for icons and files with a static-asset extension.
 * @param {string} pathname - The request URL's path.
 * @returns {boolean} True when the path should be served stale-while-revalidate.
 */
function isStaticAsset(pathname) {
  return (
    pathname.startsWith('/icons/') ||
    STATIC_EXTENSIONS.some((ext) => pathname.endsWith(ext))
  );
}

/**
 * True when a path is, or is under, one of BYPASS_PATH_PREFIXES.
 * @param {string} pathname - The request URL's path.
 * @returns {boolean} True when the worker must leave the request to the network untouched.
 */
function isBypassPath(pathname) {
  return BYPASS_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + '/')
  );
}

// Web Push for owner alerts (#1251). The server's push sender delivers JSON like
// `{ "title": "...", "body": "...", "url": "/admin/health", "tag": "..." }`.
// Safari revokes a subscription whose push shows no notification, so the push handler ALWAYS shows
// one, whatever the payload holds. Never unregister this worker in `activate`: subscriptions belong
// to its registration. Keep titles and bodies short, since they show on the lock screen.
const PUSH_DEFAULT_TITLE = 'BCUK Bot';
const PUSH_DEFAULT_BODY = 'Open the panel for details.';
const PUSH_TITLE_MAX_LENGTH = 100;
const PUSH_BODY_MAX_LENGTH = 200;

/**
 * Trims a value to a non-empty string capped at `maxLength` UTF-16 units, without leaving half of
 * an emoji (a lone high surrogate) at the cut.
 * @param {unknown} value - A payload field of unknown type.
 * @param {number} maxLength - Most UTF-16 code units to keep.
 * @returns {string} The trimmed, capped text, or '' when `value` isn't a non-blank string.
 */
function cleanPushText(value, maxLength) {
  if (typeof value !== 'string') {
    return '';
  }
  const capped = value.trim().slice(0, maxLength);
  return capped.replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/**
 * Turns a payload URL into a same-origin path that is safe to open. Anything that isn't one
 * (another origin, `//host`, `/\host`, a scheme, a non-string) becomes '/'. The check resolves the
 * value the way the browser would, so a tab or newline hidden inside `/ /host` can't smuggle in
 * another origin.
 * @param {unknown} value - The `url` field of a push payload or notification.
 * @returns {string} A path starting with a single '/', with its query and hash, or '/'. Passing the
 *   result back in returns it unchanged.
 */
function safeNotificationUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return '/';
  }
  try {
    const resolved = new URL(value, self.location.origin);
    if (resolved.origin !== self.location.origin) {
      return '/';
    }
    // Dot segments can normalise a path to `//host/...`, which would read as another origin when
    // the click handler resolves it again, so it must not be returned as a path.
    if (resolved.pathname.startsWith('//')) {
      return '/';
    }
    return resolved.pathname + resolved.search + resolved.hash;
  } catch (_error) {
    return '/';
  }
}

/**
 * Reads a push event's payload without ever throwing. JSON is expected; plain text becomes the body.
 * @param {PushEvent} event - The push event.
 * @returns {{ title: string, body: string, url: string, tag: string }} Fields with defaults filled in;
 *   `tag` is '' when the payload carries none.
 */
function readPushPayload(event) {
  let fields = {};
  try {
    if (event.data) {
      try {
        const parsed = event.data.json();
        fields = parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_notJson) {
        fields = { body: event.data.text() };
      }
    }
  } catch (_unreadable) {
    fields = {};
  }
  return {
    title: cleanPushText(fields.title, PUSH_TITLE_MAX_LENGTH) || PUSH_DEFAULT_TITLE,
    body: cleanPushText(fields.body, PUSH_BODY_MAX_LENGTH) || PUSH_DEFAULT_BODY,
    url: safeNotificationUrl(fields.url),
    tag: cleanPushText(fields.tag, PUSH_TITLE_MAX_LENGTH),
  };
}

/** Shows a notification for every push, falling back to a generic one for a malformed payload. */
self.addEventListener('push', (event) => {
  const payload = readPushPayload(event);
  const options = { body: payload.body, data: { url: payload.url } };
  if (payload.tag) {
    options.tag = payload.tag;
  }
  event.waitUntil(
    notificationIcon().then((icon) => self.registration.showNotification(payload.title, { ...options, icon }))
  );
});

/**
 * The icon for a notification, inlined from the cache: the bot may be shutting down when its push arrives, and a URL
 * would then fail to load and leave the notification with no BCUK icon.
 * @returns {Promise<string>} A `data:` URL of the cached icon, or its path when it isn't cached.
 */
async function notificationIcon() {
  try {
    const cached = await caches.match(PUSH_ICON);
    if (!cached) return PUSH_ICON;
    let binary = '';
    for (const byte of new Uint8Array(await cached.arrayBuffer())) binary += String.fromCharCode(byte);
    return `data:image/png;base64,${btoa(binary)}`;
  } catch (_error) {
    return PUSH_ICON;
  }
}

/**
 * Focuses the open window already showing `path`, or opens a new one there.
 * @param {string} path - A same-origin path from {@link safeNotificationUrl}.
 * @returns {Promise<unknown>} Settles once the window is focused or opened.
 */
async function focusOrOpenWindow(path) {
  const targetHref = new URL(path, self.location.origin).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find((client) => client.url === targetHref);
  return existing ? existing.focus() : self.clients.openWindow(path);
}

/** Closes the tapped notification and brings its page to the front. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  event.waitUntil(focusOrOpenWindow(safeNotificationUrl(data && data.url)));
});
