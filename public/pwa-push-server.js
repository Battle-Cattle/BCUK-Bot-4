/* ── Owner push: the server and the browser's subscription (#1257) ────── */
// The calls pwa-push.js makes: the /api/push routes and this browser's push subscription. Nothing here touches the card.
// Loaded before pwa-push.js on the health page.

/** Longest wait for an active service worker, in milliseconds. */
const PUSH_READY_TIMEOUT_MS = 10000;

/**
 * Sends a same-origin POST with the CSRF token, and reads the JSON answer if there is one.
 * @param {string} path - The `/api/push/...` path.
 * @param {object} [body] - The JSON body to send.
 * @returns {Promise<{status: number, data: object}>} The HTTP status and the parsed body (`{}` when it isn't JSON).
 */
async function pushPost(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.body.dataset.csrfToken || '' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(function () {
    return {};
  });
  return { status: res.status, data: data };
}

/**
 * Reads whether Web Push is on, and the key to subscribe with.
 * @returns {Promise<{status: number, data: object}>} The HTTP status and `{ ok, enabled, publicKey }`.
 */
async function pushConfig() {
  const res = await fetch('/api/push/config', { credentials: 'same-origin' });
  const data = await res.json().catch(function () {
    return {};
  });
  return { status: res.status, data: data };
}

/**
 * Turns an unpadded base64url string into the bytes `pushManager.subscribe` wants.
 * @param {string} value - The VAPID public key as served by `/api/push/config`.
 * @returns {Uint8Array} The decoded key.
 */
function pushDecodeKey(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(raw, function (char) {
    return char.charCodeAt(0);
  });
}

/**
 * Races a promise against a deadline, so a stalled request can't hold the card's buttons forever.
 * @param {Promise<*>} work - The pending work.
 * @param {number} ms - Milliseconds to wait before giving up.
 * @param {string} message - The error message when the deadline passes first.
 * @returns {Promise<*>} What the work resolves with; rejects with an Error when the deadline passes first.
 */
function pushDeadline(work, ms, message) {
  let timer;
  const timeout = new Promise(function (resolve, reject) {
    timer = setTimeout(function () {
      reject(new Error(message));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(function () {
    clearTimeout(timer);
  });
}

/**
 * Waits for the page's service worker, but not forever: without an active worker `ready` never settles.
 * @returns {Promise<ServiceWorkerRegistration>} The active registration; rejects after PUSH_READY_TIMEOUT_MS.
 */
function pushReady() {
  return pushDeadline(navigator.serviceWorker.ready, PUSH_READY_TIMEOUT_MS, 'The service worker is not ready');
}

/**
 * Asks the server to forget a subscription. A row that is already gone counts as success.
 * @param {string} endpoint - The subscription's push service URL.
 * @returns {Promise<string>} Empty when the server no longer holds it, or the error code it answered with.
 */
async function pushRemoveFromServer(endpoint) {
  const result = await pushPost('/api/push/unsubscribe', { endpoint: endpoint });
  return result.data.ok ? '' : result.data.error || 'server_error';
}

/**
 * Checks the key an existing subscription was made with is the server's current key.
 * @param {PushSubscription} subscription - The browser's current subscription.
 * @param {string} publicKey - The VAPID public key now configured on the server.
 * @returns {boolean} True when they are the same key.
 */
function pushKeyMatches(subscription, publicKey) {
  const current = subscription.options && subscription.options.applicationServerKey;
  if (!current) return false;
  const have = new Uint8Array(current);
  const want = pushDecodeKey(publicKey);
  return have.length === want.length && have.every(function (byte, i) {
    return byte === want[i];
  });
}

/**
 * Subscribes the browser under the server's key and tells the server.
 * @param {ServiceWorkerRegistration} registration - The page's service worker registration.
 * @param {string} publicKey - The VAPID public key now configured on the server.
 * @returns {Promise<string>} Empty when stored, or the error code the server answered with.
 */
async function pushSubscribe(registration, publicKey) {
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: pushDecodeKey(publicKey),
  });
  const body = Object.assign({}, subscription.toJSON(), { applicationServerKey: publicKey });
  const result = await pushPost('/api/push/subscribe', body);
  return result.data.ok ? '' : result.data.error || 'server_error';
}

/**
 * Replaces a subscription made under an old key: the server forgets it, then the browser drops it and subscribes again.
 * Nothing is dropped from the browser unless the server confirmed it forgot the old one.
 * @param {ServiceWorkerRegistration} registration - The page's service worker registration.
 * @param {PushSubscription} subscription - The subscription made under the old key.
 * @param {string} publicKey - The VAPID public key now configured on the server.
 * @returns {Promise<string>} Empty when renewed, or the error code the server answered with.
 */
async function pushRenew(registration, subscription, publicKey) {
  const failure = await pushRemoveFromServer(subscription.endpoint);
  if (failure) return failure;
  await subscription.unsubscribe();
  return pushSubscribe(registration, publicKey);
}

/**
 * Brings an existing subscription up to date with the server: renewed when the key changed, otherwise stored again.
 * @param {ServiceWorkerRegistration} registration - The page's service worker registration.
 * @param {PushSubscription} subscription - The browser's current subscription.
 * @param {string} publicKey - The VAPID public key now configured on the server.
 * @returns {Promise<string>} Empty when in sync, or the error code the server answered with.
 */
async function pushResync(registration, subscription, publicKey) {
  if (!pushKeyMatches(subscription, publicKey)) return pushRenew(registration, subscription, publicKey);
  const body = Object.assign({}, subscription.toJSON(), { applicationServerKey: publicKey });
  const result = await pushPost('/api/push/subscribe', body);
  return result.data.ok ? '' : result.data.error || 'server_error';
}
