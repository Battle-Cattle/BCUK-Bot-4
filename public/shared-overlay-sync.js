/* global pauseAfterSyncChunk, fetchSyncNow, planSharedSync, nextSharedChunkRange, checkedRangeTotal, handleSyncFailure, forgetSyncRetry, takeReadyEntry, msUntilNextRetry */
/**
 * Background sync of shared overlay videos into the overlay's own storage (#917). The queue, diff
 * and resume decisions live here as plain functions over injected storage and fetch layers, so they
 * can be tested outside a browser; shared-overlay-storage.js supplies the real Cache Storage and
 * IndexedDB layers, shared-overlay-retry.js the schedule for retrying a failed download, and
 * shared-overlay-source.js the choice of what to play a video from.
 */

/** Bytes requested per range request while storing a video. */
const SHARED_SYNC_CHUNK_BYTES = 2 * 1024 * 1024;
/** Pause between chunks, spreading the load (the server-side speed limit is the hard cap). */
const SHARED_SYNC_CHUNK_PAUSE_MS = 1000;
/** How often to re-check whether a shared video is still playing, while a download is paused. */
const SHARED_SYNC_PAUSE_POLL_MS = 500;

/**
 * Passes an event to the page, if it listens.
 * @param {object} s - The syncer's state.
 * @param {{type: string, url?: string, percent?: number}} event - The event.
 * @returns {void}
 */
function emitSyncEvent(s, event) {
  if (s.deps.onEvent) s.deps.onEvent(event);
}

/**
 * Waits while a shared video is triggered or playing, polling.
 * @param {object} s - The syncer's state (see {@link createSharedSyncer}).
 * @returns {Promise<void>} Resolves once no longer paused.
 */
async function waitWhileSyncPaused(s) {
  while (s.deps.isPaused()) await s.deps.sleep(SHARED_SYNC_PAUSE_POLL_MS);
}

/**
 * Downloads the next chunk of a video and stores it.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video being stored.
 * @param {number} count - Number of chunks stored so far.
 * @param {number} generation - The video's removal count when this download started.
 * @returns {Promise<number|null>} The video's total size in bytes, as the server reports it, or
 *   null when the video was taken off the list (and maybe put back) while the chunk was in flight,
 *   so the chunk was dropped rather than stored beside chunks of a different download.
 */
async function downloadSyncChunk(s, entry, count, generation) {
  const range = nextSharedChunkRange(count, s.chunkBytes);
  const part = await s.deps.fetchRange(entry.url, range.start, range.end, s.fast.has(entry.url));
  if ((s.removals.get(entry.url) || 0) !== generation) return null;
  await s.deps.storage.putChunk(entry.url, count, part.buffer, part.total);
  return part.total;
}

/**
 * Joins a video's chunks into one buffer, reading the chunk records one at a time so the peak
 * is the file plus one chunk, never the chunks and a joined copy together.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @param {number|null} expected - The size the video should have, or null when unknown.
 * @returns {Promise<{bytes: Uint8Array, length: number}>} The joined bytes (cut to what was
 *   written when it is short) and the real number of bytes the chunks held.
 */
async function assembleSyncChunks(s, url, expected) {
  const storage = s.deps.storage;
  const count = await storage.countChunks(url);
  const bytes = new Uint8Array(expected !== null ? expected : count * s.chunkBytes);
  let length = 0;
  for (let i = 0; i < count; i++) {
    const chunk = new Uint8Array(await storage.getChunk(url, i));
    if (length + chunk.byteLength <= bytes.length) bytes.set(chunk, length);
    length += chunk.byteLength;
  }
  return { bytes: length === bytes.length ? bytes : bytes.subarray(0, Math.min(length, bytes.length)), length: length };
}

/**
 * Hashes a buffer with SHA-256.
 * @param {Uint8Array} bytes - The data to hash.
 * @returns {Promise<string>} The digest as 64 lowercase hex characters.
 */
async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

/**
 * Checks a joined video against what the server said it is: its length against the expected
 * size, then (when the list gave one) its SHA-256.
 * @param {{sha256: string|null}} entry - The listed digest of the video.
 * @param {number|null} expected - The expected size in bytes, or null when unknown.
 * @param {{bytes: Uint8Array, length: number}} assembled - The joined video.
 * @returns {Promise<{reason: string, expected: *, actual: *}|null>} What failed (`size` or
 *   `sha256`, with the expected and actual values), or null when every known check passed.
 */
async function findVideoProblem(entry, expected, assembled) {
  if (expected !== null && assembled.length !== expected) return { reason: 'size', expected: expected, actual: assembled.length };
  if (!entry.sha256) return null;
  const actual = await sha256Hex(assembled.bytes);
  const wanted = entry.sha256.toLowerCase();
  return actual === wanted ? null : { reason: 'sha256', expected: wanted, actual: actual };
}

/**
 * Throws away a video that failed its check: logs what differed, clears its chunks so the retry
 * downloads it afresh, tells the page, and throws so the drain schedules the retry.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video that failed.
 * @param {{reason: string, expected: *, actual: *}} problem - What failed.
 * @returns {Promise<never>} Never resolves; always throws.
 * @throws {Error} Always, naming the failed check with the expected and actual values.
 */
async function rejectCorruptVideo(s, entry, problem) {
  const message = 'Shared video failed its ' + problem.reason + ' check: ' + entry.url + ' (expected ' + problem.expected + ', got ' + problem.actual + ')';
  if (s.deps.log) s.deps.log(message);
  await s.deps.storage.clearChunks(entry.url);
  emitSyncEvent(s, { type: 'corrupt', url: entry.url, reason: problem.reason });
  throw new Error(message);
}

/**
 * Joins a finished video's chunks and checks them against the size (and SHA-256) the latest list
 * gave for it, or else the total the server reported in `Content-Range`. The list is read, not the
 * queue entry, because a Manager-pushed entry carries only a URL.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {number} generation - The video's removal count when this download started.
 * @returns {Promise<Uint8Array|null>} The checked bytes, or null when the video left the list
 *   meanwhile (its chunks may have been cleared, so nothing is judged).
 * @throws {Error} When the size or hash differs (the chunks are cleared first).
 */
async function readCheckedVideo(s, entry, generation) {
  const meta = s.listed.get(entry.url) || { size: null, sha256: null };
  const reported = await s.deps.storage.chunkTotal(entry.url);
  // The listed size wins, but a server reporting a different total means the file changed under the download.
  const mismatch = meta.size !== null && reported !== null && reported !== meta.size;
  const expected = meta.size !== null ? meta.size : reported;
  const assembled = await assembleSyncChunks(s, entry.url, mismatch ? reported : expected);
  const problem = mismatch ? { reason: 'size', expected: meta.size, actual: reported } : await findVideoProblem(meta, expected, assembled);
  // A removal clears the chunks under the join, which would look like a size error: judge only a live download.
  if (!s.wanted.has(entry.url) || (s.removals.get(entry.url) || 0) !== generation) return null;
  if (problem) await rejectCorruptVideo(s, entry, problem);
  return assembled.bytes;
}

/**
 * Writes a checked video to the cache, logging a failed write under its own message.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {Uint8Array} bytes - The checked bytes.
 * @returns {Promise<void>} Resolves once stored.
 * @throws {Error} Whatever the cache write threw (the chunks are kept, so the retry only re-checks them).
 */
async function putCheckedVideo(s, entry, bytes) {
  try {
    await s.deps.storage.putVideo(entry.url, bytes, { sha256: (s.listed.get(entry.url) || {}).sha256 || null });
  } catch (err) {
    if (s.deps.log) s.deps.log('Shared video cache write failed: ' + entry.url, err);
    throw err;
  }
}

/**
 * Checks a video's finished chunks and stores them as the cached copy, then clears the chunks.
 * Removal is checked again after the check and after the store, because a video taken off the
 * list meanwhile must not stay stored. Nothing reaches the cache unless it passed every check.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {number} generation - The video's removal count when this download started.
 * @returns {Promise<boolean|null>} True when stored and still wanted; false when removed meanwhile
 *   (anything stored is deleted); null when it left the list during the check, so its chunks are
 *   stale.
 * @throws {Error} When the video failed its size or hash check, or the cache write failed.
 */
async function storeCompletedVideo(s, entry, generation) {
  const storage = s.deps.storage;
  if (s.wanted.has(entry.url)) {
    const bytes = await readCheckedVideo(s, entry, generation);
    if (bytes === null) return null;
    await putCheckedVideo(s, entry, bytes);
  }
  const kept = s.wanted.has(entry.url);
  if (!kept) await storage.deleteVideo(entry.url);
  await storage.clearChunks(entry.url);
  return kept;
}

/**
 * Downloads one video chunk by chunk, resuming after stored chunks, then joins and stores it.
 * Stops early (clearing its chunks) if the video leaves the list meanwhile, and does nothing if
 * it is already stored: a plan made from an older storage read can queue a video that has
 * finished since.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video to store.
 * @returns {Promise<void>} Resolves once stored, abandoned or found already stored.
 */
async function downloadSyncVideo(s, entry) {
  if ((await s.deps.storage.listVideos()).indexOf(entry.url) !== -1) {
    // Stored already; chunks left over from a cleanup that failed after the store (or a page that
    // closed before it) go now, and a failure here is retried like any other.
    await s.deps.storage.clearChunks(entry.url);
    return;
  }
  const generation = s.removals.get(entry.url) || 0;
  let count = await s.deps.storage.countChunks(entry.url);
  // The total size is stored with the chunks, so chunks that already cover the file (the page was
  // closed before the video was joined) are finished without another request past the end.
  let total = count > 0 ? await s.deps.storage.chunkTotal(entry.url) : null;
  if (total === null) total = Infinity;
  while (count * s.chunkBytes < total) {
    await waitWhileSyncPaused(s);
    if (!s.wanted.has(entry.url)) { await cleanUpRemovedDownload(s, entry); return; }
    total = await downloadSyncChunk(s, entry, count, generation);
    if (total === null) return restartSyncDownload(s, entry);
    count++;
    emitSyncEvent(s, { type: 'progress', url: entry.url, percent: Math.min(100, Math.round((count * s.chunkBytes / total) * 100)) });
    if (await pauseAfterSyncChunk(s, entry, count * s.chunkBytes < total)) return;
  }
  const recovered = (s.failures.get(entry.url) || 0) > 0;
  const stored = await storeCompletedVideo(s, entry, generation);
  if (stored === null) return restartSyncDownload(s, entry);
  if (stored) emitSyncEvent(s, recovered ? { type: 'stored', url: entry.url, recovered: true } : { type: 'stored', url: entry.url });
}

/**
 * Drops the chunks of a download that was invalidated (its video left the list while a chunk was
 * in flight) and, if the video is back on the list, starts it again from the beginning.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video whose download was invalidated.
 * @returns {Promise<void>} Resolves once the chunks are cleared and any fresh download is done.
 */
async function restartSyncDownload(s, entry) {
  await s.deps.storage.clearChunks(entry.url);
  if (s.wanted.has(entry.url)) await downloadSyncVideo(s, entry);
}

/**
 * After a download ended because its video left the list (it failed, or was abandoned): clears the
 * half-downloaded chunks, and if the video is put back on the list while they are being cleared
 * (the list update skipped it, as it was still the active download) queues it again.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video whose download ended.
 * @returns {Promise<void>} Resolves once any cleanup and re-queueing is done.
 */
async function cleanUpRemovedDownload(s, entry) {
  if (s.wanted.has(entry.url)) return;
  await s.deps.storage.clearChunks(entry.url).catch(function () {});
  if (s.wanted.has(entry.url) && !s.queue.some(function (q) { return q.url === entry.url; })) s.queue.push(entry);
}

/**
 * Drains the queue one video at a time. A failed video waits for its retry time at the back of
 * the queue while the others carry on; when only waiting videos remain, it sleeps until one is due.
 * @param {object} s - The syncer's state.
 * @returns {Promise<void>} Resolves once the queue is empty.
 */
async function drainSyncQueue(s) {
  while (s.queue.length > 0) {
    const entry = takeReadyEntry(s);
    if (!entry) { await s.deps.sleep(msUntilNextRetry(s)); continue; }
    s.current = entry.url;
    try {
      await downloadSyncVideo(s, entry);
      forgetSyncRetry(s, entry.url);
    } catch (err) {
      handleSyncFailure(s, entry, err);
      await cleanUpRemovedDownload(s, entry);
    }
    s.fast.delete(entry.url);
    s.current = null;
  }
  s.running = null;
  emitSyncEvent(s, { type: 'idle' });
}

/**
 * Rebuilds the download queue from a plan. Videos already waiting keep their places (so a pushed
 * video stays ahead of the background ones); newly planned ones follow in list order. The video
 * being downloaded is left out: it is not stored yet, so it is in the plan, and queueing it again
 * would fetch it twice.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string}>} planned - The videos the plan says to download, in list order.
 * @returns {Array<{url: string}>} The new queue.
 */
function rebuildSyncQueue(s, planned) {
  const byUrl = new Map(planned.map(function (e) { return [e.url, e]; }));
  const kept = s.queue
    .filter(function (e) { return byUrl.has(e.url) && e.url !== s.current; })
    .map(function (e) { return byUrl.get(e.url); });
  const keptUrls = new Set(kept.map(function (e) { return e.url; }));
  return kept.concat(planned.filter(function (e) { return e.url !== s.current && !keptUrls.has(e.url); }));
}

/**
 * Applies one video list: deletes stored and half-stored videos that left it and queues the missing
 * ones. Does nothing when a newer list has arrived (before or during the storage reads), as that
 * list's own plan is the one to apply and this one is stale.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string}>} list - The video list to apply.
 * @param {number} seq - This list's sequence number.
 * @returns {Promise<void>} Resolves once the queue is updated and draining.
 */
async function applyVideoList(s, list, seq) {
  if (seq !== s.syncSeq) return;
  const plan = planSharedSync(list, await s.deps.storage.listVideos(), await s.deps.storage.listPartial());
  if (seq !== s.syncSeq) return;
  for (const url of plan.remove) {
    if (s.wanted.has(url)) continue;
    await s.deps.storage.deleteVideo(url);
    // Put back on the list during the delete: a download of it may have started over by now, and
    // clearing would wipe the chunks it has written since.
    if (s.wanted.has(url)) continue;
    await s.deps.storage.clearChunks(url);
    emitSyncEvent(s, { type: 'removed', url: url });
    forgetSyncRetry(s, url);
  }
  for (const url of plan.clear) {
    // Leftover chunks of a stored video; the one being stored right now clears its own.
    if (url !== s.current) await s.deps.storage.clearChunks(url);
  }
  s.queue = rebuildSyncQueue(s, plan.download);
  if (!s.running && s.queue.length > 0) s.running = drainSyncQueue(s);
}

/**
 * Takes a new video list. The wanted set switches at once (so a download in flight for a removed
 * video stops, and a removed video's retry wait is forgotten, so adding it back later starts
 * fresh), while applying the lists is serialised, so two lists can't act on each other's
 * half-read storage state.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string}>} list - The current enabled video list.
 * @returns {Promise<void>} Resolves once this list has been applied or superseded.
 */
function syncVideoList(s, list) {
  const seq = ++s.syncSeq;
  const next = new Set(list.map(function (v) { return v.url; }));
  // A video that leaves the list ends the download in flight for it, even if it comes back.
  s.wanted.forEach(function (url) { if (!next.has(url)) s.removals.set(url, (s.removals.get(url) || 0) + 1); });
  s.wanted = next;
  s.listed = new Map(list.map(function (v) {
    return [v.url, { size: typeof v.size === 'number' ? v.size : null, sha256: v.sha256 || null }];
  }));
  Array.from(s.failures.keys()).forEach(function (url) { if (!s.wanted.has(url)) forgetSyncRetry(s, url); });
  const applied = s.syncChain.then(function () { return applyVideoList(s, list, seq); });
  s.syncChain = applied.catch(function () {});
  return applied;
}

/**
 * Creates the background syncer.
 * @param {object} deps - Injected layers.
 * @param {object} deps.storage - `listVideos()`, `listPartial()`, `countChunks(url)`, `chunkTotal(url)`
 *   (the file size stored with the chunks, or null), `getChunk(url, index)`
 *   (one chunk's ArrayBuffer), `putChunk(url, index, buffer, total)`, `putVideo(url, bytes, {sha256})`
 *   (the checked buffer, and the list's digest or null), `deleteVideo(url)`, `clearChunks(url)`.
 * @param {function(string, number, number, boolean): Promise<{buffer: ArrayBuffer, total: number}>} deps.fetchRange -
 *   Fetches an inclusive byte range, reporting the file's total size. The last argument is true for
 *   a Manager-pushed video, which downloads at full speed instead of through the preload limit.
 * @param {function(): boolean} deps.isPaused - True while a shared video is triggered or playing.
 * @param {function(number): Promise<void>} deps.sleep - Resolves after the given milliseconds.
 * @param {function(string, *): void} [deps.log] - Reports a failed download.
 * @param {function({type: string, url?: string, percent?: number, reason?: string, recovered?: boolean}): void} [deps.onEvent] - Told when a
 *   chunk arrives (`progress`, with the percentage), a video is stored (`stored`, with `recovered: true`
 *   when earlier attempts had failed), deleted (`removed`), failed its size or hash check (`corrupt`,
 *   with `reason` `size` or `sha256`), or found damaged in the cache and dropped (`discarded`), and when the queue drains (`idle`), so the page can report readiness.
 * @param {function(): number} [deps.now] - Current time in milliseconds (defaults to `Date.now`); schedules retries.
 * @param {number} [deps.chunkBytes] - Bytes per chunk (defaults to the constant above).
 * @param {number|function(): number} [deps.chunkPauseMs] - Pause between chunks, or a function giving
 *   it each time (defaults to the live-streamer constant above).
 * @returns {{sync: function(Array<{url: string}>): Promise<void>, fetchNow: function({url: string}): Promise<string>, idle: function(): Promise<void>}}
 *   `sync` takes a new list (queueing downloads and deleting removed videos); `fetchNow` handles a
 *   Manager push; `idle` resolves once the queue has drained.
 */
function createSharedSyncer(deps) {
  const s = {
    deps: deps,
    chunkBytes: deps.chunkBytes || SHARED_SYNC_CHUNK_BYTES,
    chunkPauseMs: deps.chunkPauseMs === undefined ? SHARED_SYNC_CHUNK_PAUSE_MS : deps.chunkPauseMs,
    wanted: new Set(),
    listed: new Map(), // URL -> the size and SHA-256 the latest list gave (null when unknown)
    removals: new Map(), // URL -> times it left the list, so a download can tell it was invalidated
    queue: [],
    running: null,
    current: null, // url being downloaded now
    fast: new Set(), // urls to download at full speed (Manager push)
    failures: new Map(), // URL -> failed attempts so far
    retryAt: new Map(), // URL -> time a failed video may be tried again
    now: deps.now || function () { return Date.now(); },
    syncSeq: 0,
    syncChain: Promise.resolve(),
  };
  return {
    sync: function (list) { return syncVideoList(s, list); },
    fetchNow: function (entry) { return fetchSyncNow(s, entry); },
    idle: function () { return s.running || Promise.resolve(); },
  };
}
