/* global confirmSubmit, registerCopyToClipboardHandler, registerBfcacheRefresh */
/**
 * The confirmation message for revoking one key.
 * @returns {string} The text shown in the confirm() prompt.
 */
function getRevokeKeyConfirmationMessage() {
  return 'Revoke this key? It will stop working immediately.';
}

/**
 * The confirmation message for revoking every key.
 * @returns {string} The text shown in the confirm() prompt.
 */
function getRevokeAllConfirmationMessage() {
  return 'Revoke all your keys? Everything using one will stop working immediately.';
}

/**
 * The confirmation message for regenerating a key's secret.
 * @returns {string} The text shown in the confirm() prompt.
 */
function getRegenerateKeyConfirmationMessage() {
  return 'Generate a new secret for this key? Whatever uses the current one will stop working immediately.';
}

/**
 * The confirmation message for giving up access to a server.
 * @returns {string} The text shown in the confirm() prompt.
 */
function getGiveUpAccessConfirmationMessage() {
  return 'Give up access to this server? Your existing keys will need regenerating before they work here again.';
}

/** Confirms the forms that stop something working, before they submit. */
document.addEventListener('submit', function (event) {
  if (confirmSubmit(event, 'js-confirm-revoke-key', getRevokeKeyConfirmationMessage)) return;
  if (confirmSubmit(event, 'js-confirm-revoke-all', getRevokeAllConfirmationMessage)) return;
  if (confirmSubmit(event, 'js-confirm-regenerate-key', getRegenerateKeyConfirmationMessage)) return;
  confirmSubmit(event, 'js-confirm-give-up-access', getGiveUpAccessConfirmationMessage);
});

registerCopyToClipboardHandler('copy-key-btn', 'new-key', 'Copy');

// Apps talk to the same address the panel is served from.
const serverUrl = document.getElementById('sd-server-url');
if (serverUrl) serverUrl.textContent = window.location.origin;

// A back/forward-cache restore would otherwise show the keys (or a one-time secret) from when the user left.
registerBfcacheRefresh();
