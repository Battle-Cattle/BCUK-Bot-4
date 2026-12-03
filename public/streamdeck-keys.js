/* global confirmSubmit, registerCopyToClipboardHandler, registerBfcacheRefresh */
/**
 * Returns the confirmation message for revoking the current user's Streamdeck API key.
 * @returns {string} The text shown in the revoke-key confirm() prompt.
 */
function getRevokeKeyConfirmationMessage() {
  return 'Revoke your API key? It will stop working immediately.';
}

/**
 * Returns the confirmation message for rotating (generating a new) Streamdeck API key.
 * @returns {string} The text shown in the rotate-key confirm() prompt.
 */
function getRotateKeyConfirmationMessage() {
  return 'Generate a new API key? Your current key will stop working immediately, everywhere it was set up.';
}

/** Confirms revocation/rotation before allowing the Streamdeck key forms to submit. */
document.addEventListener('submit', function (event) {
  if (confirmSubmit(event, 'js-confirm-revoke-key', getRevokeKeyConfirmationMessage)) return;
  confirmSubmit(event, 'js-confirm-rotate-key', getRotateKeyConfirmationMessage);
});

registerCopyToClipboardHandler('copy-key-btn', 'new-key', 'Copy');

// The plugin talks to the same address the panel is served from.
const serverUrlCell = document.getElementById('sd-server-url-cell');
if (serverUrlCell) serverUrlCell.textContent = window.location.origin;

// A back/forward-cache restore would otherwise show the status (or a one-time key) from when the user left.
registerBfcacheRefresh();
