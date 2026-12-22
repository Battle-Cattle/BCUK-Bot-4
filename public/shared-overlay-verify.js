/* global emitSyncEvent */
/**
 * Checking and storing a finished shared video download (#1161): the chunks are joined into one
 * buffer, checked against the size and SHA-256 the list gave, and only then written to the cache.
 * Plain functions over the syncer's state (see createSharedSyncer in shared-overlay-sync.js).
 */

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
 * downloads it afresh (a failed cleanup is only logged), tells the page, and throws so the drain schedules the retry.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video that failed.
 * @param {{reason: string, expected: *, actual: *}} problem - What failed.
 * @returns {Promise<never>} Never resolves; always throws.
 * @throws {Error} Always, naming the failed check with the expected and actual values.
 */
async function rejectCorruptVideo(s, entry, problem) {
  const message = 'Shared video failed its ' + problem.reason + ' check: ' + entry.url + ' (expected ' + problem.expected + ', got ' + problem.actual + ')';
  if (s.deps.log) s.deps.log(message);
  emitSyncEvent(s, { type: 'corrupt', url: entry.url, reason: problem.reason });
  // A failed cleanup is logged, not thrown: the corruption is what the retry must report.
  await s.deps.storage.clearChunks(entry.url).catch(function (err) {
    if (s.deps.log) s.deps.log('Shared video chunk cleanup failed: ' + entry.url, err);
  });
  throw new Error(message);
}

/**
 * Rejects a download whose chunk reports a different total size than the chunks before it, which
 * means the file changed under the download. Does nothing for the first chunk (`known` is
 * Infinity) or while the totals agree.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video being downloaded.
 * @param {number} known - The total the earlier chunks reported, or Infinity before the first.
 * @param {number} reported - The total this chunk's response reported.
 * @returns {Promise<void>} Resolves when the totals agree.
 * @throws {Error} When they differ (the chunks are cleared first).
 */
async function rejectChangedTotal(s, entry, known, reported) {
  if (known !== Infinity && reported !== known) await rejectCorruptVideo(s, entry, { reason: 'size', expected: known, actual: reported });
}

/**
 * Joins a finished video's chunks and checks them against the size (and SHA-256) the latest list
 * gave for it, or else the total the server reported in `Content-Range`. The list is read, not the
 * queue entry, because a Manager-pushed entry carries only a URL.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {number} generation - The video's removal count when this download started.
 * @returns {Promise<{bytes: Uint8Array, sha256: string|null, size: number|null}|null>} The checked bytes
 *   with the digest and size they were checked against (null when none was listed), or null when the video left the list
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
  return { bytes: assembled.bytes, sha256: meta.sha256, size: meta.size };
}

/**
 * Writes a checked video to the cache, logging a failed write under its own message.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {{bytes: Uint8Array, sha256: string|null}} checked - The checked bytes and the digest they
 *   were checked against, which is the one stored with them.
 * @returns {Promise<void>} Resolves once stored.
 * @throws {Error} Whatever the cache write threw (the chunks are kept, so the retry only re-checks them).
 */
async function putCheckedVideo(s, entry, checked) {
  try {
    await s.deps.storage.putVideo(entry.url, checked.bytes, { sha256: checked.sha256 });
  } catch (err) {
    if (s.deps.log) s.deps.log('Shared video cache write failed: ' + entry.url, err);
    throw err;
  }
}

/**
 * Whether the list now gives a wanted video a different size or digest than the one its bytes
 * were checked against, so those bytes must not stay cached unchecked.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @param {{sha256: string|null, size: number|null}} checked - The metadata the bytes were checked against.
 * @returns {boolean} True when the video is still wanted but its listed metadata changed.
 */
function listedMetaChanged(s, url, checked) {
  const now = s.listed.get(url) || { size: null, sha256: null };
  return s.wanted.has(url) && (now.size !== checked.size || now.sha256 !== checked.sha256);
}

/**
 * Deletes a cached copy whose check no longer holds (the list changed its size or digest while it
 * was being stored), so the download starts over. A failed delete leaves it marked for the retry.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<void>} Resolves once nothing invalidated is left cached for this video.
 * @throws {Error} Whatever the delete threw (the copy stays marked invalid).
 */
async function dropInvalidatedVideo(s, url) {
  if (!s.invalid.has(url)) return;
  await s.deps.storage.deleteVideo(url);
  s.invalid.delete(url);
  s.legacySizes.delete(url); // the copy is gone: a new one is measured afresh
  s.legacyFailed.delete(url);
}

/**
 * Adds the wanted videos whose invalidated cached copy still has to be deleted to the videos a
 * list update plans to download. Planning counts that copy as stored, so without this a list
 * refresh would drop the queued retry and leave the stale copy playable.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string}>} list - The video list being applied.
 * @param {Array<{url: string}>} download - The videos the plan says to download.
 * @returns {Array<{url: string}>} The planned downloads plus the wanted videos with a pending invalidation.
 */
function withInvalidatedVideos(s, list, download) {
  const planned = new Set(download.map(function (v) { return v.url; }));
  return download.concat(list.filter(function (v) { return s.invalid.has(v.url) && !planned.has(v.url); }));
}

/**
 * Tells the page a video is stored, flagging it as recovered when it had failed before or replaced
 * a cached copy that disagreed with the list.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video that is now stored.
 * @returns {void}
 */
function emitStoredVideo(s, entry) {
  const recovered = (s.failures.get(entry.url) || 0) > 0 || s.replaced.has(entry.url);
  s.replaced.delete(entry.url);
  emitSyncEvent(s, recovered ? { type: 'stored', url: entry.url, recovered: true } : { type: 'stored', url: entry.url });
}

/**
 * Checks a video's finished chunks and stores them as the cached copy, then clears the chunks.
 * Removal is checked again after the check and after the store, because a video taken off the
 * list meanwhile must not stay stored. Nothing reaches the cache unless it passed every check.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video.
 * @param {number} generation - The video's removal count when this download started.
 * @returns {Promise<boolean|null>} True when stored and still wanted; false when removed meanwhile
 *   (anything stored is deleted); null when it left the list during the check, or the list changed its
 *   size or digest meanwhile (anything stored is deleted), so the download starts over.
 * @throws {Error} When the video failed its size or hash check, or the cache write failed.
 */
async function storeCompletedVideo(s, entry, generation) {
  const storage = s.deps.storage;
  if (s.wanted.has(entry.url)) {
    const checked = await readCheckedVideo(s, entry, generation);
    if (checked === null || listedMetaChanged(s, entry.url, checked)) return null;
    await putCheckedVideo(s, entry, checked);
    if (listedMetaChanged(s, entry.url, checked)) {
      // Checked against metadata the list no longer gives: delete it and check again. Until the
      // delete succeeds the copy stays marked, so a retry cannot take it as stored.
      s.invalid.add(entry.url);
      await dropInvalidatedVideo(s, entry.url);
      return null;
    }
    s.invalid.delete(entry.url); // the checked copy just stored replaces any copy marked invalid
  }
  const kept = s.wanted.has(entry.url);
  if (!kept) await storage.deleteVideo(entry.url);
  await storage.clearChunks(entry.url);
  return kept;
}
