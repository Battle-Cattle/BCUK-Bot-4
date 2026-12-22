/* global emitSyncEvent */
/**
 * Resuming a half-stored shared video (#1162): chunks saved by an earlier attempt are only kept
 * when they still belong to the file the server serves. Plain functions over the syncer's state
 * (see createSharedSyncer in shared-overlay-sync.js). Chunks are not hashed, so a resume from a
 * different file of the same size is caught by the check of the assembled video, not here.
 */

/**
 * Why the chunks stored for a video can't be resumed, from the totals stored with them. Looks at
 * the size the latest list gives, and at the first and last stored chunk's total (they differ when
 * a partial download was saved by a build that let the file change under it). Chunks with no
 * stored total can't be judged and are kept.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @param {number} count - Number of chunks stored.
 * @returns {Promise<string|null>} `size-changed` when the stored total differs from the listed
 *   size, `total-changed` when the stored chunks disagree on the total, or null to resume.
 */
async function resumeProblem(s, url, count) {
  if (count === 0) return null;
  const first = await s.deps.storage.chunkTotal(url, 0);
  if (first === null) return null;
  const listed = s.listed.get(url);
  if (listed && listed.size !== null && listed.size !== first) return 'size-changed';
  // Only the first and last chunk are compared, on purpose (#1431): reading a chunk loads its whole
  // buffer, so checking each one would read the entire partial back on every resume. The check of the
  // joined video catches a wrong size when an expected size is known, and wrong content when the list
  // gives a SHA-256; a middle chunk's total itself is never checked.
  const last = count > 1 ? await s.deps.storage.chunkTotal(url, count - 1) : first;
  return last !== null && last !== first ? 'total-changed' : null;
}

/**
 * Logs and reports that resumed chunks are being dropped. The caller clears them.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video whose stored chunks belong to a different file.
 * @param {string} reason - `size-changed` or `total-changed`.
 * @returns {void}
 */
function reportDiscardedChunks(s, entry, reason) {
  if (s.deps.log) s.deps.log('Shared video resumed chunks discarded (' + reason + '): ' + entry.url);
  emitSyncEvent(s, { type: 'discarded', url: entry.url, reason: reason });
}

/**
 * Reads where a download starts: the stored chunks and their total, after dropping chunks that
 * can't be resumed (they are cleared, and the download starts from 0).
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video to download.
 * @returns {Promise<{count: number, total: number}>} Chunks to keep, and the total they report
 *   (Infinity when none is stored).
 * @throws {Error} When the stored chunks can't be cleared (the download is retried).
 */
async function openSyncDownload(s, entry) {
  let count = await s.deps.storage.countChunks(entry.url);
  const problem = await resumeProblem(s, entry.url, count);
  if (problem) {
    reportDiscardedChunks(s, entry, problem);
    await s.deps.storage.clearChunks(entry.url);
    count = 0;
  }
  // The total is stored with the chunks, so chunks that already cover the file (the page was
  // closed before the video was joined) are finished without another request past the end.
  const stored = count > 0 ? await s.deps.storage.chunkTotal(entry.url, 0) : null;
  return { count: count, total: stored === null ? Infinity : stored };
}

/**
 * Whether the first chunk fetched after a resume is from a different file than the stored chunks:
 * its response reports another total. It is not stored; the caller restarts from 0.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video being downloaded.
 * @param {{total: number, resumed: boolean}} earlier - The stored total (Infinity when none) and
 *   whether this is the first chunk after a resume.
 * @param {number} reported - The total this chunk's response reported.
 * @returns {boolean} True when the chunk is from a different file (the discard is reported).
 */
function resumedChunkChanged(s, entry, earlier, reported) {
  if (!earlier.resumed || earlier.total === Infinity || reported === earlier.total) return false;
  reportDiscardedChunks(s, entry, 'total-changed');
  return true;
}
