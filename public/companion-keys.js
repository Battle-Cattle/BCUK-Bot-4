/* global confirmSubmit, registerCopyToClipboardHandler, registerBfcacheRefresh */
/**
 * Returns the confirmation message for revoking the current user's companion app token.
 * @returns {string} The text shown in the revoke-token confirm() prompt.
 */
function getRevokeTokenConfirmationMessage() {
  return 'Revoke your companion app token? It will stop working immediately.';
}

/** Confirms revocation before allowing the companion token revoke form to submit. */
document.addEventListener('submit', function (event) {
  confirmSubmit(event, 'js-confirm-revoke-token', getRevokeTokenConfirmationMessage);
});

registerCopyToClipboardHandler('copy-token-btn', 'new-token', 'Copy');

// A back/forward-cache restore would otherwise show the status (or a one-time key) from when the user left.
registerBfcacheRefresh();
