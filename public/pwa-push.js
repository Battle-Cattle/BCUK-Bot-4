/* ── Owner push opt-in (health page, #1257) ───────────────────────────── */
// Shows whether this browser gets owner alerts as push notifications and lets the owner turn that on or off.
// Notification permission is only ever asked from the "Turn on" click. On every load the subscription is re-synced
// with the server, and renewed when the server's VAPID key changed (the service worker can't do that: it has no
// CSRF token). The routes are in src/web/routes/pushSubscriptions.ts.

(function () {
  const CARD_ID = 'push-card';
  const READY_TIMEOUT_MS = 10000;
  const TEST_TIMEOUT_MS = 15000;
  let pushBusy = false;
  const ERROR_TEXT = {
    subscription_limit: 'This account already has the most browsers allowed. Turn off push on one of them first.',
    unsupported_push_service: "This browser's push service isn't supported.",
    key_mismatch: 'The push key changed. Reload the page and try again.',
    push_disabled: "Web Push isn't set up on the server.",
    invalid_subscription: "The browser's subscription was refused. Try again.",
  };

  /**
   * Finds the card, or null on a page without one.
   * @returns {HTMLElement|null} The `#push-card` element.
   */
  function pushCard() {
    return document.getElementById(CARD_ID);
  }

  /**
   * Shows one panel of the card and hides the rest.
   * @param {string} state - The `data-push-panel` value to show.
   */
  function pushShow(state) {
    const card = pushCard();
    if (!card) return;
    card.dataset.pushState = state;
    card.querySelectorAll('[data-push-panel]').forEach(function (panel) {
      panel.hidden = panel.dataset.pushPanel !== state;
    });
  }

  /**
   * Sets the note under the panels, or hides it for an empty text.
   * @param {string} text - What to say, or '' to clear the note.
   */
  function pushSay(text) {
    const note = pushCard() && pushCard().querySelector('[data-push-key="message"]');
    if (!note) return;
    note.textContent = text;
    note.hidden = text === '';
  }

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
   * @returns {Promise<ServiceWorkerRegistration>} The active registration; rejects after READY_TIMEOUT_MS.
   */
  function pushReady() {
    return pushDeadline(navigator.serviceWorker.ready, READY_TIMEOUT_MS, 'The service worker is not ready');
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
   * Works out whether this browser can't use push at all, and why.
   * @returns {'ios-install'|'unsupported'|null} `ios-install` on an iPhone or iPad where the panel isn't on the Home
   *   Screen yet, `unsupported` when the browser lacks service workers, push or notifications, or null when it can.
   */
  function pushEnvironmentProblem() {
    const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const installed = navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    if (isIos && !installed) return 'ios-install';
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
    return null;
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

  /**
   * Names the panel for a browser that could subscribe, re-syncing an existing subscription on the way.
   * @param {string} publicKey - The VAPID public key now configured on the server.
   * @returns {Promise<string>} `unsubscribed`, `subscribed`, or `unavailable` when the server refused the re-sync.
   */
  async function pushSubscriptionState(publicKey) {
    const registration = await pushReady();
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return 'unsubscribed';
    const failure = await pushResync(registration, subscription, publicKey);
    if (failure) pushSay(ERROR_TEXT[failure] || "Couldn't update this browser's subscription.");
    return failure ? 'unavailable' : 'subscribed';
  }

  /**
   * Names the panel for what the server and the browser's permission say.
   * @returns {Promise<string>} The `data-push-panel` value to show.
   */
  async function pushServerState() {
    const config = await pushConfig();
    if (config.status !== 200 || !config.data.ok) return 'unavailable';
    if (!config.data.enabled) return 'disabled';
    if (Notification.permission === 'denied') return 'denied';
    return pushSubscriptionState(config.data.publicKey);
  }

  /**
   * On a panel that can't subscribe, offers "Turn off" when this browser still has a subscription to delete.
   * @param {string} state - The panel about to show.
   * @returns {Promise<void>} Resolves once the button is shown or hidden.
   */
  async function pushOfferRemoval(state) {
    const card = pushCard();
    const button = card && card.querySelector('[data-push-panel="' + state + '"] [data-push-action="disable"]');
    if (!button || (state !== 'disabled' && state !== 'denied')) return;
    button.hidden = true;
    try {
      const registration = await pushReady();
      button.hidden = !(await registration.pushManager.getSubscription());
    } catch (error) {
      console.warn('[Push] Could not look for a subscription to remove:', error);
    }
  }

  /**
   * Picks the panel for what this browser and the server say, and shows it.
   * @returns {Promise<void>} Resolves once a panel is showing.
   */
  async function pushSync() {
    pushSay('');
    const state = pushEnvironmentProblem() || (await pushServerState());
    pushShow(state);
    await pushOfferRemoval(state);
  }

  /**
   * Runs {@link pushSync}, and shows the unavailable panel if anything in it throws.
   * @returns {Promise<void>} Resolves once a panel is showing.
   */
  async function pushRefresh() {
    try {
      await pushSync();
    } catch (error) {
      console.warn('[Push] Could not read the push state:', error);
      pushShow('unavailable');
    }
  }

  /**
   * "Turn on notifications": asks for permission (this is the click), subscribes and stores the subscription.
   * @returns {Promise<void>} Resolves once the card shows the result.
   */
  async function pushEnable() {
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return pushRefresh();
      const config = await pushConfig();
      if (!config.data.ok || !config.data.enabled) return pushRefresh();
      const registration = await pushReady();
      const failure = await pushSubscribe(registration, config.data.publicKey);
      if (failure) pushSay(ERROR_TEXT[failure] || "Couldn't store this browser's subscription.");
      else pushSay('');
      return pushShow(failure ? 'unsubscribed' : 'subscribed');
    } catch (error) {
      console.warn('[Push] Could not turn on push:', error);
      pushSay("Couldn't turn on notifications in this browser.");
      return pushShow('unsubscribed');
    }
  }

  /**
   * "Turn off": removes the subscription from the server, then from the browser.
   * @returns {Promise<void>} Resolves once the card shows the result.
   */
  async function pushDisable() {
    try {
      const registration = await pushReady();
      const subscription = await registration.pushManager.getSubscription();
      const failure = subscription ? await pushRemoveFromServer(subscription.endpoint) : '';
      if (failure) return pushSay("Couldn't turn off notifications on the server. Try again.");
      if (subscription) await subscription.unsubscribe();
      pushSay('');
      // From a panel that can't subscribe, read the state again instead of offering to turn push back on.
      if (pushCard().dataset.pushState !== 'subscribed') return pushRefresh();
      return pushShow('unsubscribed');
    } catch (error) {
      console.warn('[Push] Could not turn off push:', error);
      return pushSay("Couldn't turn off notifications. Try again.");
    }
  }

  /**
   * "Send a test": asks the server to push a test notification to the owner's browsers, and reports what happened.
   * @returns {Promise<void>} Resolves once the note shows the result.
   */
  async function pushTest() {
    try {
      // Only the test is bounded: a subscription change must stay serialized until its store can no longer complete.
      const result = await pushDeadline(pushPost('/api/push/test'), TEST_TIMEOUT_MS, 'The test request timed out');
      if (result.status === 429) return pushSay('Wait ' + result.data.retryAfterSeconds + ' seconds before sending another test.');
      if (!result.data.ok) return pushSay(ERROR_TEXT[result.data.error] || "Couldn't send the test.");
      return pushSay(result.data.delivered ? 'Test sent. It should arrive in a moment.' : 'No push service accepted the test. Try turning push off and on again.');
    } catch (error) {
      console.warn('[Push] Could not send the test:', error);
      return pushSay("Couldn't send the test.");
    }
  }

  const ACTIONS = { enable: pushEnable, disable: pushDisable, test: pushTest, retry: pushRefresh };

  /**
   * Runs one action at a time: a click while another action is still working is ignored, so a second "Turn on" can't
   * store again after "Turn off" has removed the subscription. The buttons are disabled meanwhile.
   * @param {function(): Promise<void>} action - The action to run.
   * @returns {Promise<void>} Resolves once the action is done, or at once when another is running.
   */
  async function pushExclusive(action) {
    if (pushBusy) return;
    pushBusy = true;
    pushCard().querySelectorAll('[data-push-action]').forEach(function (button) {
      button.disabled = true;
    });
    try {
      await action();
    } finally {
      pushBusy = false;
      pushCard().querySelectorAll('[data-push-action]').forEach(function (button) {
        button.disabled = false;
      });
    }
  }

  /** Wires the card's buttons and shows the first state. */
  function pushInit() {
    const card = pushCard();
    if (!card) return;
    card.querySelectorAll('[data-push-action]').forEach(function (button) {
      button.addEventListener('click', function () {
        const action = ACTIONS[button.dataset.pushAction];
        if (action) void pushExclusive(action);
      });
    });
    void pushExclusive(pushRefresh);
  }

  pushInit();
})();
