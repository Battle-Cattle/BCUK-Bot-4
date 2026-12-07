/* global expandedLiveRows:writable, getLiveRowKey, getLiveTableColumns, createDetailRow, clearChildren, makeCell, createMessagePreview */

let liveItemsByKey = Object.create(null);

/**
 * Returns the expandable detail `<tr>` for a live row key, or null if it isn't rendered.
 * @param liveKey - The row key from getLiveRowKey.
 * @returns The matching detail row element, or null.
 */
function findLiveDetailRow(liveKey) {
  return document.querySelector('tr.live-detail-row[data-live-key="' + CSS.escape(liveKey) + '"]');
}

/**
 * Syncs a live row's ▶/▼ toggle button label and aria-expanded to its expanded state.
 * @param button - The row's expand/collapse toggle button.
 * @param expanded - Whether the row's details are now shown.
 */
function setLiveToggleState(button, expanded) {
  button.textContent = expanded ? '▼' : '▶';
  button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

/**
 * Renders a live row's Discord message previews the first time its details are shown.
 * @param liveKey - The row key from getLiveRowKey; unknown keys and already-hydrated rows are ignored.
 */
function hydrateLivePreviewGrid(liveKey) {
  const detailRow = findLiveDetailRow(liveKey);
  if (!(detailRow instanceof HTMLElement)) return;

  const grid = detailRow.querySelector('.live-preview-grid');
  if (!(grid instanceof HTMLElement)) return;
  if (grid.dataset.hydrated === 'true') return;

  const item = liveItemsByKey[liveKey];
  if (!item) return;

  clearChildren(grid);
  grid.appendChild(createMessagePreview('Live Announcement Preview', item.liveMessagePreview));
  grid.appendChild(createMessagePreview('Game Change Preview', item.gameChangePreview));
  grid.dataset.hydrated = 'true';
}

/**
 * Replaces the live table body with a single full-width message row.
 * @param text - The message to show, e.g. a loading or error notice.
 */
function setLiveTableMessage(text) {
  const tbody = document.getElementById('live-tbody');
  if (!tbody) return;
  clearChildren(tbody);
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = getLiveTableColumns();
  td.className = 'empty-msg';
  td.textContent = text;
  tr.appendChild(td);
  tbody.appendChild(tr);
}

/**
 * Re-renders the live table from a fresh stream list, keeping rows that were expanded open.
 * @param {Array<object>} streams - Streams from GET /admin/streams/live.
 * @returns {void}
 */
function renderLiveRows(streams) {
  const tbody = document.getElementById('live-tbody');
  if (!tbody) return;
  clearChildren(tbody);
  liveItemsByKey = Object.create(null);
  const nextExpandedLiveRows = Object.create(null);

  for (let i = 0; i < streams.length; i++) {
    const item = streams[i];
    const key = getLiveRowKey(item);
    liveItemsByKey[key] = item;
    if (expandedLiveRows[key]) {
      nextExpandedLiveRows[key] = true;
    }
    const tr = document.createElement('tr');
    tr.className = 'sfx-row';
    tr.dataset.liveKey = key;

    const toggleTd = document.createElement('td');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn btn-sm btn-ghost btn-toggle-live-details';
    toggleBtn.dataset.liveKey = key;
    setLiveToggleState(toggleBtn, !!expandedLiveRows[key]);
    toggleBtn.setAttribute('aria-label', 'Toggle stream details for ' + String(item.login || 'stream'));
    toggleBtn.title = 'Toggle stream details';
    toggleTd.appendChild(toggleBtn);
    tr.appendChild(toggleTd);

    tr.appendChild(makeCell(String(item.login || ''), 'mono'));
    tr.appendChild(makeCell(String(item.groupName || '')));
    tr.appendChild(makeCell(String(item.currentGame || '—')));
    tr.appendChild(makeCell(String(item.title || '—')));

    const postTd = document.createElement('td');
    if (item.messageId) {
      const postedBadge = document.createElement('span');
      postedBadge.className = 'badge badge-active';
      postedBadge.textContent = '✓ posted';
      postTd.appendChild(postedBadge);
    } else {
      const noneSpan = document.createElement('span');
      noneSpan.className = 'muted';
      noneSpan.textContent = '— none';
      postTd.appendChild(noneSpan);
    }
    tr.appendChild(postTd);
    tbody.appendChild(tr);
    tbody.appendChild(createDetailRow(item));

    if (nextExpandedLiveRows[key]) {
      hydrateLivePreviewGrid(key);
    }
  }

  expandedLiveRows = nextExpandedLiveRows;
}
