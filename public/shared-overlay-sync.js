/* global openSyncDownload, resumedChunkChanged, clearLeftoverChunks, finishChunkCleanup, reportableCopies, findStoredCopy, withLegacySizes, replaceDisagreeingVideos, forgetCachedCopy, listedMeta, storeCompletedVideo, dropInvalidatedVideo, withInvalidatedVideos, emitStoredVideo, rejectChangedTotal, pauseAfterSyncChunk, fetchSyncNow, planSharedSync, nextSharedChunkRange, checkedRangeTotal, handleSyncFailure, forgetSyncRetry, takeReadyEntry, msUntilNextRetry */
/**
 * Background sync of shared overlay videos into the overlay's own storage (#917). The queue, diff
 * and resume decisions live here as plain functions over injected storage and fetch layers, so they
 * can be tested outside a browser; shared-overlay-storage.js supplies the real Cache Storage and
 * IndexedDB layers, shared-overlay-retry.js the schedule for retrying a failed download, and
 * shared-overlay-source.js the choice of what to play a video from, and shared-overlay-verify.js
 * the check and store of a finished download.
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
 * @param {{total: number, resumed: boolean}} earlier - The total size the earlier chunks reported
 *   (Infinity before the first), and whether this is the first chunk after a resume.
 * @returns {Promise<number|null>} The video's total size in bytes, as the server reports it, or
 *   null when the chunk was dropped rather than stored beside chunks of a different download: the
 *   video was taken off the list (and maybe put back) while it was in flight, or it is the first
 *   chunk after a resume and comes from a different file than the stored chunks (`discarded`).
 */
async function downloadSyncChunk(s, entry, count, generation, earlier) {
  const range = nextSharedChunkRange(count, s.chunkBytes);
  const part = await s.deps.fetchRange(entry.url, range.start, range.end, s.fast.has(entry.url));
  if ((s.removals.get(entry.url) || 0) !== generation) return null;
  if (resumedChunkChanged(s, entry, earlier, part.total)) return null;
  await rejectChangedTotal(s, entry, earlier.total, part.total);
  await s.deps.storage.putChunk(entry.url, count, part.buffer, part.total);
  return part.total;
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
  await dropInvalidatedVideo(s, entry.url); // a copy checked against stale metadata is not "stored"
  await finishChunkCleanup(s, entry.url);
  if (await findStoredCopy(s, entry.url)) {
    // Stored already; chunks left over from a cleanup that failed after the store (or a page that
    // closed before it) go now, and a failure here is retried like any other. A video that failed
    // after its store (the cleanup) still owes the page its recovery event.
    await s.deps.storage.clearChunks(entry.url);
    if ((s.failures.get(entry.url) || 0) > 0) emitStoredVideo(s, entry);
    return;
  }
  const generation = s.removals.get(entry.url) || 0;
  let { count, total } = await openSyncDownload(s, entry);
  const resumedAt = count;
  while (count * s.chunkBytes < total) {
    await waitWhileSyncPaused(s);
    if (!s.wanted.has(entry.url)) { await cleanUpRemovedDownload(s, entry); return; }
    total = await downloadSyncChunk(s, entry, count, generation, { total: total, resumed: count > 0 && count === resumedAt });
    if (total === null) return restartSyncDownload(s, entry);
    count++;
    emitSyncEvent(s, { type: 'progress', url: entry.url, percent: Math.min(100, Math.round((count * s.chunkBytes / total) * 100)) });
    if (await pauseAfterSyncChunk(s, entry, count * s.chunkBytes < total)) return;
  }
  const stored = await storeCompletedVideo(s, entry, generation);
  if (stored === null) return restartSyncDownload(s, entry);
  if (stored) emitStoredVideo(s, entry);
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
  const stored = await withLegacySizes(s, list, await s.deps.storage.listVideos());
  const plan = planSharedSync(list, stored, await s.deps.storage.listPartial());
  if (seq !== s.syncSeq) return;
  await removeUnlistedVideos(s, plan.remove);
  if (seq !== s.syncSeq) return; // a newer list arrived during the deletes: its plan replaces this one
  await clearLeftoverChunks(s, plan.clear, seq); // leftover chunks of a stored video
  if (seq !== s.syncSeq) return;
  await replaceDisagreeingVideos(s, plan.replace, seq);
  if (seq !== s.syncSeq) return;
  s.queue = rebuildSyncQueue(s, withInvalidatedVideos(s, list, plan.download));
  if (!s.running && s.queue.length > 0) s.running = drainSyncQueue(s);
}

/**
 * Deletes the stored and half-stored videos that left the list, unless one is put back meanwhile.
 * @param {object} s - The syncer's state.
 * @param {string[]} urls - The URLs the plan says to remove.
 * @returns {Promise<void>} Resolves once they are deleted.
 */
async function removeUnlistedVideos(s, urls) {
  for (const url of urls) {
    if (s.wanted.has(url)) continue;
    await s.deps.storage.deleteVideo(url);
    // Put back on the list during the delete: a download of it may have started over by now, and
    // clearing would wipe the chunks it has written since.
    if (s.wanted.has(url)) continue;
    await s.deps.storage.clearChunks(url);
    forgetCachedCopy(s, url);
    emitSyncEvent(s, { type: 'removed', url: url });
    forgetSyncRetry(s, url);
  }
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
    return [v.url, listedMeta(v)];
  }));
  Array.from(s.failures.keys()).forEach(function (url) { if (!s.wanted.has(url)) forgetSyncRetry(s, url); });
  const applied = s.syncChain.then(function () { return applyVideoList(s, list, seq); });
  s.syncChain = applied.catch(function () {});
  return applied;
}

/**
 * Creates the background syncer.
 * @param {object} deps - Injected layers.
 * @param {object} deps.storage - `listVideos()`, `listPartial()`, `countChunks(url)`, `chunkTotal(url, index = 0)`
 *   (the file size stored with a chunk, or null), `getChunk(url, index)`
 *   (one chunk's ArrayBuffer), `putChunk(url, index, buffer, total)`, `putVideo(url, bytes, {sha256})`
 *   (the checked buffer, and the list's digest or null), `deleteVideo(url)`, `clearChunks(url)`.
 * @param {function(string, number, number, boolean): Promise<{buffer: ArrayBuffer, total: number}>} deps.fetchRange -
 *   Fetches an inclusive byte range, reporting the file's total size. The last argument is true for
 *   a Manager-pushed video, which downloads at full speed instead of through the preload limit.
 * @param {function(): boolean} deps.isPaused - True while a shared video is triggered or playing.
 * @param {function(number): Promise<void>} deps.sleep - Resolves after the given milliseconds.
 * @param {function(string, *): void} [deps.log] - Reports a failed download.
 * @param {function({type: string, url?: string, percent?: number, reason?: string, source?: string, recovered?: boolean}): void} [deps.onEvent] - Told when a
 *   chunk arrives (`progress`, with the percentage), a video is stored (`stored`, with `recovered: true`
 *   when earlier attempts had failed), deleted (`removed`), failed its size or hash check (`corrupt`,
 *   with `reason` `size` or `sha256`), or found by a re-check to disagree with the list (`corrupt` with `source: 'cache'`, and the copy is
 *   deleted and downloaded again), dropped as unusable resumed chunks (`discarded`, from part 5/6), and when the queue drains (`idle`), so the page can report readiness.
 * @param {function(): number} [deps.now] - Current time in milliseconds (defaults to `Date.now`); schedules retries.
 * @param {number} [deps.chunkBytes] - Bytes per chunk (defaults to the constant above).
 * @param {number|function(): number} [deps.chunkPauseMs] - Pause between chunks, or a function giving
 *   it each time (defaults to the live-streamer constant above).
 * @returns {{sync: function(Array<{url: string}>): Promise<void>, fetchNow: function({url: string}): Promise<string>, idle: function(): Promise<void>, reportable: function(Array<object>): Array<object>}}
 *   `sync` takes a new list (queueing downloads and deleting removed videos); `fetchNow` handles a
 *   Manager push; `idle` resolves once the queue has drained; `reportable` filters cached copies down to those
 *   readiness may count (not known invalid, legacy size filled in).
 */
function createSharedSyncer(deps) {
  const s = {
    deps: deps,
    chunkBytes: deps.chunkBytes || SHARED_SYNC_CHUNK_BYTES,
    chunkPauseMs: deps.chunkPauseMs === undefined ? SHARED_SYNC_CHUNK_PAUSE_MS : deps.chunkPauseMs,
    wanted: new Set(),
    invalid: new Set(), // URLs whose cached copy disagrees with the list (or was checked against stale metadata) and must be deleted
    replaced: new Set(), // URLs whose invalid cached copy is being downloaded again, so the next store is a recovery
    staleChunks: new Set(), // URLs whose leftover chunks a list update failed to clear, before they are downloaded again
    legacySizes: new Map(), // URL -> size measured from a copy stored without a length header (once per page load)
    legacyReads: new Map(), // URL -> the measurement of its legacy copy that is under way, shared by whoever asks meanwhile
    legacyChain: Promise.resolve(), // the last body read, so legacy copies are measured one at a time
    legacyFailed: new Set(), // URLs whose legacy size read has failed and been logged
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
    reportable: function (entries) { return reportableCopies(s, entries); },
  };
}
