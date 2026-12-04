/**
 * Removes every child node of an element.
 * @param el - The element to empty.
 */
function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/**
 * Creates a `<td>` with the given text and optional class.
 * @param text - The cell's text content.
 * @param className - Class to give the cell, or falsy for none.
 * @returns The new `<td>` element.
 */
function makeCell(text, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

/**
 * Stringifies a value for display, using `fallback` (default '—') for null/undefined/empty.
 * @param value - The value to show.
 * @param fallback - Text for a null/undefined/empty value; null or undefined means '—'.
 * @returns The display string.
 */
function formatValue(value, fallback) {
  if (value === null || value === undefined || value === '') {
    return fallback === undefined || fallback === null
      ? '—'
      : String(fallback);
  }
  return String(value);
}

/**
 * Builds a label/value pair for a live detail metadata grid.
 * @param label - The item's label text.
 * @param value - The value, formatted with formatValue ('—' when empty).
 * @param extraClass - Extra class for the value span (e.g. 'mono'), or falsy for none.
 * @returns The `.live-meta-item` element.
 */
function createMetadataItem(label, value, extraClass) {
  const item = document.createElement('div');
  item.className = 'live-meta-item';
  const labelSpan = document.createElement('span');
  labelSpan.className = 'live-meta-label';
  labelSpan.textContent = label;
  const valueSpan = document.createElement('span');
  valueSpan.className = 'live-meta-value' + (extraClass ? ' ' + extraClass : '');
  valueSpan.textContent = formatValue(value);
  item.appendChild(labelSpan);
  item.appendChild(valueSpan);
  return item;
}

/**
 * Normalises a URL and returns it only if it is http(s) (https only with `requireHttps`).
 * @param {unknown} url - The candidate URL; protocol-relative URLs are treated as https.
 * @param {{ requireHttps?: boolean }} [options] - Restrict to https.
 * @returns {string|null} The safe absolute URL, or null.
 */
function sanitizeUrl(url, options) {
  let raw = url ? String(url).trim() : '';
  if (!raw) return null;

  // Twitch/CDN URLs may occasionally arrive protocol-relative (//host/path).
  if (raw.indexOf('//') === 0) {
    raw = 'https:' + raw;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_err) {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  const requireHttps = !!(options && options.requireHttps);
  const allowed = requireHttps
    ? protocol === 'https:'
    : protocol === 'https:' || protocol === 'http:';
  return allowed ? parsed.href : null;
}

/**
 * Builds a new-tab link for a safe URL, or a muted '—' placeholder when the URL is unsafe/missing.
 * @param url - The candidate URL, checked with sanitizeUrl.
 * @param label - The link text, or falsy to show the URL itself.
 * @returns The `<a>` element, or a muted `<span>` placeholder.
 */
function createLink(url, label) {
  const safeUrl = sanitizeUrl(url);
  if (!safeUrl) {
    const muted = document.createElement('span');
    muted.className = 'muted';
    muted.textContent = '—';
    return muted;
  }
  const a = document.createElement('a');
  a.href = safeUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = label || safeUrl;
  return a;
}
