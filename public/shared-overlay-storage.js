/**
 * Browser storage layers for the shared overlay's video sync (#917): finished videos in Cache
 * Storage (it needs an HTTPS or localhost page, and unlike the HTTP cache it holds big files and
 * isn't cleared to make room) and half-downloaded chunks in IndexedDB, so an OBS restart resumes.
 */

const SHARED_CACHE_NAME = 'shared-overlay-videos';
const SHARED_DB_NAME = 'shared-overlay-chunks';
const SHARED_CHUNK_STORE = 'chunks';

/**
 * Whether the browser can store shared videos (Cache Storage, IndexedDB and `crypto.subtle` for the
 * integrity check, all HTTPS or localhost only).
 * @returns {boolean} True when the storage layers are available.
 */
function sharedStorageAvailable() {
  return typeof caches !== 'undefined' && typeof indexedDB !== 'undefined'
    && typeof crypto !== 'undefined' && typeof crypto.subtle !== 'undefined';
}

/**
 * Wraps an IndexedDB request in a promise.
 * @param {IDBRequest} request - The request to wait for.
 * @returns {Promise<*>} Resolves with the request's result.
 */
function idbResult(request) {
  return new Promise(function (resolve, reject) {
    request.onsuccess = function () { resolve(request.result); };
    request.onerror = function () { reject(request.error); };
  });
}

/**
 * Waits for an IndexedDB transaction to commit. A request succeeding only means the write was
 * queued: the transaction can still abort while committing, so writes must wait for this.
 * @param {IDBTransaction} tx - The transaction to wait for.
 * @returns {Promise<void>} Resolves when the transaction commits; rejects if it errors or aborts.
 */
function idbTransactionDone(tx) {
  return new Promise(function (resolve, reject) {
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
    tx.onabort = function () { reject(tx.error || new Error('IndexedDB transaction aborted')); };
  });
}

/**
 * Opens the chunk database, creating its store on first use.
 * @returns {Promise<IDBDatabase>} The open database.
 */
function openChunkDb() {
  const open = indexedDB.open(SHARED_DB_NAME, 1);
  open.onupgradeneeded = function () {
    const store = open.result.createObjectStore(SHARED_CHUNK_STORE, { keyPath: ['url', 'index'] });
    store.createIndex('url', 'url');
  };
  return idbResult(open);
}

/**
 * Reads what a cached video's response headers say about its copy.
 * @param {string} url - The video's URL path.
 * @param {Headers} headers - The cached response's headers.
 * @returns {{url: string, sha256: string|null, size: number|null}} The digest and length written with the
 *   copy (null for a copy stored before they were written).
 */
function cachedVideoInfo(url, headers) {
  const length = headers.get('Content-Length');
  const size = length !== null && /^\d+$/.test(length) ? Number(length) : null;
  return { url: url, sha256: headers.get('X-Shared-Sha256') || null, size: size };
}

/**
 * Creates the storage layer the syncer uses.
 * @returns {object} `listVideos`, `videoSize`, `listPartial`, `countChunks`, `chunkTotal`, `getChunk`,
 *   `putChunk`, `putVideo`, `deleteVideo`, `clearChunks` and `getVideo`, all promise-returning.
 * @throws {Error} When IndexedDB can't be opened (it can throw at once, e.g. a SecurityError).
 */
function createSharedStorage() {
  const dbPromise = openChunkDb();
  // Failures surface through the operations that await it; this stops an unhandled-rejection warning.
  dbPromise.catch(function () {});

  /**
   * Runs one request against the chunk store.
   * @param {string} mode - `readonly` or `readwrite`.
   * @param {function(IDBObjectStore): IDBRequest} make - Builds the request from the store.
   * @returns {Promise<*>} The request's result.
   */
  async function chunkRequest(mode, make) {
    const db = await dbPromise;
    return idbResult(make(db.transaction(SHARED_CHUNK_STORE, mode).objectStore(SHARED_CHUNK_STORE)));
  }

  return {
    listVideos: async function () {
      // Headers only: a stored video's body is never read here. `match` per key, as `matchAll`
      // responses built from a Blob have no url to map back to their key.
      const cache = await caches.open(SHARED_CACHE_NAME);
      const keys = await cache.keys();
      const out = [];
      for (const key of keys) {
        const hit = await cache.match(key);
        if (hit) out.push(cachedVideoInfo(new URL(key.url).pathname, hit.headers));
      }
      return out;
    },
    videoSize: async function (url) {
      // The one body read, for a copy stored without a Content-Length header (before the checked store).
      const cache = await caches.open(SHARED_CACHE_NAME);
      const hit = await cache.match(url);
      return hit ? (await hit.blob()).size : null;
    },
    listPartial: async function () {
      // An index's getAllKeys returns the records' primary keys ([url, index]); one url has many.
      const keys = await chunkRequest('readonly', function (s) { return s.index('url').getAllKeys(); });
      return Array.from(new Set(keys.map(function (k) { return k[0]; })));
    },
    countChunks: async function (url) {
      // Only an unbroken run from 0 counts, so a gap left by a crash is refetched. Keys are read,
      // not records, so resuming a big download doesn't load its stored bytes.
      const keys = await chunkRequest('readonly', function (s) { return s.index('url').getAllKeys(url); });
      const indexes = keys.map(function (k) { return k[1]; }).sort(function (a, b) { return a - b; });
      let n = 0;
      while (n < indexes.length && indexes[n] === n) n++;
      return n;
    },
    chunkTotal: async function (url, index) {
      // Every chunk records the file's total size; one chunk is read alone (chunk 0 by default) as the chunks are big.
      const record = await chunkRequest('readonly', function (s) { return s.get([url, index || 0]); });
      return record && typeof record.total === 'number' ? record.total : null;
    },
    getChunk: async function (url, index) {
      const record = await chunkRequest('readonly', function (s) { return s.get([url, index]); });
      return record ? record.buffer : null;
    },
    putChunk: async function (url, index, buffer, total) {
      const db = await dbPromise;
      const tx = db.transaction(SHARED_CHUNK_STORE, 'readwrite');
      tx.objectStore(SHARED_CHUNK_STORE).put({ url: url, index: index, buffer: buffer, total: total });
      await idbTransactionDone(tx);
    },
    putVideo: async function (url, bytes, meta) {
      // The headers keep the checked length and digest with the copy, for a later re-check.
      const headers = { 'Content-Type': 'video/webm', 'Content-Length': String(bytes.byteLength) };
      if (meta && meta.sha256) headers['X-Shared-Sha256'] = meta.sha256;
      const cache = await caches.open(SHARED_CACHE_NAME);
      await cache.put(url, new Response(new Blob([bytes], { type: 'video/webm' }), { headers: headers }));
    },
    deleteVideo: async function (url) {
      const cache = await caches.open(SHARED_CACHE_NAME);
      await cache.delete(url);
    },
    clearChunks: async function (url) {
      // getAllKeys on an index returns the records' primary keys ([url, index]), which delete() takes.
      const keys = await chunkRequest('readonly', function (s) { return s.index('url').getAllKeys(IDBKeyRange.only(url)); });
      const db = await dbPromise;
      const tx = db.transaction(SHARED_CHUNK_STORE, 'readwrite');
      const store = tx.objectStore(SHARED_CHUNK_STORE);
      keys.forEach(function (k) { store.delete(k); });
      await idbTransactionDone(tx);
    },
    getVideo: async function (url) {
      const cache = await caches.open(SHARED_CACHE_NAME);
      const hit = await cache.match(url);
      if (!hit) return null;
      const info = cachedVideoInfo(url, hit.headers);
      const blob = await hit.blob();
      return { blob: blob, sha256: info.sha256, size: info.size === null ? blob.size : info.size };
    },
  };
}
