// Keeps a resumed tab or installed PWA signed in (#1249). A tab restored from memory or the
// back/forward cache sends no page load, so nothing renews its session; when it becomes visible
// again this posts to a small endpoint, which the server counts as a user action. A reload follows
// a 401, so a session that already ended shows the login page instead of a dead panel.
(function () {
  const RENEW_URL = '/api/session/renew';
  // Matches the server's 5-minute renewal throttle: asking more often renews nothing.
  const MIN_INTERVAL_MS = 5 * 60 * 1000;
  let lastRenewAt = Date.now();

  /**
   * Posts the renewal request when the page is visible and the last one is old enough. Does
   * nothing on a page without a CSRF token (not signed in).
   */
  function renewIfVisible() {
    const token = document.body && document.body.dataset.csrfToken;
    if (!token || document.hidden || Date.now() - lastRenewAt < MIN_INTERVAL_MS) return;
    lastRenewAt = Date.now();
    fetch(RENEW_URL, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': token, Accept: 'application/json' } })
      .then(function (res) {
        if (res.status === 401) window.location.reload();
      })
      .catch(function () {
        // Offline or the server is restarting: the next time the page is shown tries again.
        lastRenewAt = 0;
      });
  }

  document.addEventListener('visibilitychange', renewIfVisible);
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) renewIfVisible();
  });
})();
