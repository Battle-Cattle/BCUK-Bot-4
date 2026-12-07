/**
 * Names the sessionStorage key that remembers this modal was dismissed. The token notice keeps the original key;
 * the clip notice has its own, so dismissing the minor one never hides the more serious one.
 * @param modal - The reconnect modal element.
 * @returns The sessionStorage key for the modal's kind.
 */
function reconnectDismissKey(modal) {
  return modal.dataset.reconnectKind === 'clip' ? 'twitch_clip_reconnect_dismissed' : 'twitch_reconnect_dismissed';
}

/** Hides the Twitch reconnect modal, if it's on the page. */
function hideReconnectModal() {
  const modal = document.getElementById('reconnect-modal');
  if (modal) modal.style.display = 'none';
}

const reconnectModal = document.getElementById('reconnect-modal');

// Keep it hidden on load if the user already dismissed it earlier this session.
if (reconnectModal && sessionStorage.getItem(reconnectDismissKey(reconnectModal))) hideReconnectModal();

const dismissReconnectBtn = document.getElementById('dismiss-reconnect-modal');
if (dismissReconnectBtn && reconnectModal) {
  /** Persists the reconnect-modal dismissal for this session and hides the modal. */
  dismissReconnectBtn.addEventListener('click', function () {
    sessionStorage.setItem(reconnectDismissKey(reconnectModal), '1');
    hideReconnectModal();
  });
}
