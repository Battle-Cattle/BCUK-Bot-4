/**
 * Names the sessionStorage key that remembers this modal was dismissed. The token notice keeps the original key;
 * the missing-scope notice has its own, so dismissing the minor one never hides the more serious one.
 * @param modal - The reconnect modal element.
 * @returns The sessionStorage key for the modal's kind.
 */
function reconnectDismissKey(modal) {
  return modal.dataset.reconnectKind === 'scope' ? 'twitch_scope_reconnect_dismissed' : 'twitch_reconnect_dismissed';
}

/** Hides the Twitch reconnect modal, if it's on the page. */
function hideReconnectModal() {
  const modal = document.getElementById('reconnect-modal');
  if (modal) modal.style.display = 'none';
}

/**
 * Reads whether this modal was dismissed earlier in the session; blocked or full storage counts as not dismissed.
 * @param modal - The reconnect modal element.
 * @returns True when a dismissal was remembered.
 */
function wasReconnectDismissed(modal) {
  try {
    return !!sessionStorage.getItem(reconnectDismissKey(modal));
  } catch {
    return false;
  }
}

/**
 * Remembers the dismissal for this session; blocked or full storage only means it is forgotten on reload.
 * @param modal - The reconnect modal element.
 */
function rememberReconnectDismissed(modal) {
  try {
    sessionStorage.setItem(reconnectDismissKey(modal), '1');
  } catch {
    // Storage unavailable: the modal still hides for this page view.
  }
}

const reconnectModal = document.getElementById('reconnect-modal');

// Keep it hidden on load if the user already dismissed it earlier this session.
if (reconnectModal && wasReconnectDismissed(reconnectModal)) hideReconnectModal();

const dismissReconnectBtn = document.getElementById('dismiss-reconnect-modal');
if (dismissReconnectBtn && reconnectModal) {
  /** Persists the reconnect-modal dismissal for this session and hides the modal. */
  dismissReconnectBtn.addEventListener('click', function () {
    rememberReconnectDismissed(reconnectModal);
    hideReconnectModal();
  });
}
