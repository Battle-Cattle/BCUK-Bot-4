/* global listedMeta, cachedCopyProblem */
/**
 * Pure helpers for the shared overlay video sync (#917): what a video list needs, which byte
 * range comes next, and whether a range answer can be trusted. They take and return plain data,
 * so they are tested without a browser; shared-overlay-sync.js drives them.
 */

/**
 * Works out what a new video list needs: the videos to download (in the list's order, which is
 * newest first, as those are the most likely to be triggered soon) and the stored or half-stored
 * videos that are no longer on the list, the chunks left behind by a video that is stored in
 * full (the page closed between storing it and clearing them), and the stored copies that
 * disagree with the list (they are downloaded again, and their chunks cleared).
 * @param {Array<{url: string}>} list - The current enabled video list.
 * @param {Array<{url: string, sha256: string|null, size: number|null}>} storedEntries - The videos
 *   already stored in full, with the digest and size their copies carry.
 * @param {string[]} partialUrls - URLs that have downloaded chunks.
 * @returns {{download: Array<{url: string}>, remove: string[], clear: string[], replace: Array<{url: string, reason: string, expected: *, actual: *}>}}
 *   Videos to fetch, URLs to delete, wanted stored URLs whose leftover chunks should be cleared, and
 *   the stored copies that disagree with the list (also in `download`).
 */
function planSharedSync(list, storedEntries, partialUrls) {
  const wanted = urlSet(list);
  const storedBy = indexByUrl(storedEntries);
  const replace = findDisagreeingCopies(list, storedBy);
  const replaced = urlSet(replace);
  return {
    download: list.filter(function (v) { return !storedBy.has(v.url) || replaced.has(v.url); }),
    remove: unlistedUrls(Array.from(storedBy.keys()).concat(partialUrls), wanted),
    clear: partialUrls.filter(function (url) { return wanted.has(url) && storedBy.has(url); }),
    replace: replace,
  };
}

/**
 * The set of URLs of some entries.
 * @param {Array<{url: string}>} items - Entries with a `url`.
 * @returns {Set<string>} Their URLs.
 */
function urlSet(items) {
  return new Set(items.map(function (e) { return e.url; }));
}

/**
 * Indexes entries by their URL.
 * @param {Array<{url: string}>} items - Entries with a `url`.
 * @returns {Map<string, object>} Each entry under its URL.
 */
function indexByUrl(items) {
  return new Map(items.map(function (e) { return [e.url, e]; }));
}

/**
 * The URLs that are not wanted, each once, in first-seen order.
 * @param {string[]} urls - Stored and half-stored URLs (may repeat).
 * @param {Set<string>} wanted - The URLs on the current list.
 * @returns {string[]} The URLs to delete.
 */
function unlistedUrls(urls, wanted) {
  return Array.from(new Set(urls)).filter(function (url) { return !wanted.has(url); });
}

/**
 * Finds the stored copies that disagree with what the list says about their videos.
 * @param {Array<{url: string}>} list - The current enabled video list.
 * @param {Map<string, {url: string, sha256: string|null, size: number|null}>} storedBy - The stored copies by URL.
 * @returns {Array<{url: string, reason: string, expected: *, actual: *}>} The disagreeing copies, in list order.
 */
function findDisagreeingCopies(list, storedBy) {
  const found = [];
  list.forEach(function (v) {
    const problem = storedBy.has(v.url) ? cachedCopyProblem(listedMeta(v), storedBy.get(v.url)) : null;
    if (problem) found.push({ url: v.url, reason: problem.reason, expected: problem.expected, actual: problem.actual });
  });
  return found;
}

/**
 * Byte range of the chunk to request next, resuming after the chunks already stored.
 * @param {number} chunkCount - Number of consecutive chunks (from 0) already stored.
 * @param {number} chunkBytes - Size of each chunk in bytes.
 * @returns {{start: number, end: number}} Inclusive byte range of the next chunk.
 */
function nextSharedChunkRange(chunkCount, chunkBytes) {
  return { start: chunkCount * chunkBytes, end: (chunkCount + 1) * chunkBytes - 1 };
}

/**
 * Checks a 206 answer covers the bytes asked for and returns the file's total size. A proxy or
 * server that answered a different range, or cut the body short, must not have its bytes stored
 * as if they were the requested chunk.
 * @param {string|null} contentRange - The response's Content-Range header.
 * @param {number} bodyBytes - Length of the response body.
 * @param {number} start - First byte asked for.
 * @param {number} end - Last byte asked for (inclusive; the answer ends at the file's last byte if that comes first).
 * @returns {number} The file's total size in bytes.
 */
function checkedRangeTotal(contentRange, bodyBytes, start, end) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange || '');
  if (!match) throw new Error('No usable Content-Range: ' + contentRange);
  const first = Number(match[1]);
  const last = Number(match[2]);
  const total = Number(match[3]);
  if (first !== start || last !== Math.min(end, total - 1)) {
    throw new Error('Range answered ' + contentRange + ' for bytes ' + start + '-' + end);
  }
  if (bodyBytes !== last - first + 1) throw new Error('Range body was ' + bodyBytes + ' bytes, expected ' + (last - first + 1));
  return total;
}

/**
 * Builds the readiness report sent to the server: the ids of the listed videos stored in full whose
 * copy agrees with the list, and the id and percentage of the video being downloaded, if any.
 * @param {Array<{id: number, url: string}>} list - The current enabled video list.
 * @param {Array<{url: string, sha256: string|null, size: number|null}>} storedEntries - The videos stored in full.
 * @param {{url: string, percent: number}|null} downloading - The current download, or null.
 * @returns {{stored: number[], downloading: ({id: number, percent: number}|null)}} The report body.
 */
function buildReadinessReport(list, storedEntries, downloading) {
  const storedBy = new Map(storedEntries.map(function (e) { return [e.url, e]; }));
  const current = downloading ? list.find(function (v) { return v.url === downloading.url; }) : undefined;
  return {
    stored: list.filter(function (v) {
      const cached = storedBy.get(v.url);
      return cached !== undefined && cachedCopyProblem(listedMeta(v), cached) === null;
    }).map(function (v) { return v.id; }),
    downloading: current ? { id: current.id, percent: downloading.percent } : null,
  };
}

/**
 * Fetches one inclusive byte range of a video, giving up if the headers and body together take
 * longer than a deadline (a stalled body would otherwise hold the single download worker for good),
 * and checks the answer covers the bytes asked for.
 * @param {function(string, object): Promise<Response>} fetchFn - The fetch to use.
 * @param {string} url - The video's URL path.
 * @param {number} start - First byte, inclusive.
 * @param {number} end - Last byte, inclusive.
 * @param {number} deadlineMs - Longest the whole request may take, in milliseconds.
 * @returns {Promise<{buffer: ArrayBuffer, total: number}>} The bytes and the file's total size.
 */
async function fetchSharedRange(fetchFn, url, start, end, deadlineMs) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, deadlineMs);
  try {
    const res = await fetchFn(url, { headers: { Range: 'bytes=' + start + '-' + end }, signal: controller.signal });
    if (res.status !== 206) throw new Error('Range request answered ' + res.status);
    const buffer = await res.arrayBuffer();
    return { buffer: buffer, total: checkedRangeTotal(res.headers.get('Content-Range'), buffer.byteLength, start, end) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lets only one overlay page at a time run the background sync. Pages of the same browser share
 * one set of stored videos and chunks, so two syncing at once could clear each other's chunks or
 * store an incomplete video over a finished one. The page holding the lock syncs; the others wait
 * and take over if it closes. Without the Web Locks API, or if the lock can't be requested, the
 * page does not sync at all (videos then stream when triggered) rather than risk two pages
 * clobbering each other's stored data.
 * @param {{request: function(string, function(): Promise<void>): Promise<*>}|undefined} locks - `navigator.locks`, if any.
 * @param {string} name - The lock's name.
 * @param {function(): void} start - Starts this page's syncing; called once it owns the lock.
 * @param {function(*): void} onUnavailable - Called, with the error if there is one, when the lock can't be had.
 * @returns {void}
 */
function holdSyncOwnership(locks, name, start, onUnavailable) {
  if (!locks || typeof locks.request !== 'function') { onUnavailable(undefined); return; }
  // The returned promise never settles, so the lock is held until the page goes away.
  Promise.resolve(locks.request(name, function () { start(); return new Promise(function () {}); }))
    .catch(onUnavailable);
}
