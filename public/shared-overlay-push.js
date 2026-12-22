/* global forgetSyncRetry, drainSyncQueue, storedCopyAgrees */
/**
 * Manager pushes for the shared overlay video sync (#917): fetching a pushed video at full speed,
 * and the background download giving way to it. Plain functions over the syncer's state (see
 * createSharedSyncer in shared-overlay-sync.js).
 */

/**
 * A pushed video waiting at the front of the queue takes over from a background download: the
 * background one goes back in the queue behind all the pushed ones (its chunks are kept) and
 * resumes afterwards.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The video being downloaded.
 * @returns {boolean} True if `entry` was put back and its download should stop for now.
 */
function syncYieldsToPush(s, entry) {
  if (s.fast.has(entry.url) || s.queue.length === 0 || !s.fast.has(s.queue[0].url)) return false;
  // After every pushed video waiting (not just the first), so none of them waits for another
  // chunk of the background download.
  let at = 0;
  while (at < s.queue.length && s.fast.has(s.queue[at].url)) at++;
  s.queue.splice(at, 0, entry);
  return true;
}

/**
 * Reads a video's cached copy from storage.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<{url: string, sha256: string|null, size: number|null}|undefined>} The copy, or undefined when none is stored.
 */
async function findStoredCopy(s, url) {
  return (await s.deps.storage.listVideos()).find(function (e) { return e.url === url; });
}

/**
 * The queue without a video.
 * @param {Array<{url: string}>} queue - The download queue.
 * @param {string} url - The video's URL path.
 * @returns {Array<{url: string}>} The queue's other entries, in order.
 */
function queueWithout(queue, url) {
  return queue.filter(function (e) { return e.url !== url; });
}

/**
 * Deletes a legacy cached copy whose size was needed to check it against the list but couldn't be
 * read, so a push downloads it afresh rather than taking it on trust.
 * @param {object} s - The syncer's state.
 * @param {{url: string, size: number|null}} stored - The cached copy as first read.
 * @returns {Promise<boolean>} True when the copy was deleted.
 */
async function dropUnmeasuredCopy(s, stored) {
  const url = stored.url;
  const listed = s.listed.get(url);
  if (stored.size !== null || !listed || listed.size === null || s.legacySizes.has(url)) return false;
  const copy = await findStoredCopy(s, url); // it may have been replaced by a checked copy meanwhile
  if (!copy || copy.size !== null) return false;
  await s.deps.storage.deleteVideo(url);
  return true;
}

/**
 * Handles a Manager push: makes sure a video is stored, at full speed, without playing it.
 * @param {object} s - The syncer's state.
 * @param {{url: string}} entry - The pushed video.
 * @returns {Promise<string>} `ignored` if already stored and agreeing with the list (or its video left the list meanwhile), `finishing` if its background download
 *   is under way (now sped up, keeping its chunks), or `fetching` if it was missing (the
 *   background queue pauses behind it and resumes afterwards).
 */
async function fetchSyncNow(s, entry) {
  const removedBefore = s.removals.get(entry.url) || 0;
  const stored = await findStoredCopy(s, entry.url);
  if (stored && await storedCopyAgrees(s, stored) && !(await dropUnmeasuredCopy(s, stored))) return 'ignored';
  // The video left the list while the storage was being read: the push is stale, and adding the
  // video back would keep (and download) something the latest list removed.
  if ((s.removals.get(entry.url) || 0) !== removedBefore) return 'ignored';
  s.wanted.add(entry.url);
  s.fast.add(entry.url);
  forgetSyncRetry(s, entry.url); // a push is tried at once, whatever wait a failed background download was under
  if (s.current === entry.url) return 'finishing';
  s.queue = queueWithout(s.queue, entry.url);
  s.queue.unshift(entry);
  if (!s.running) s.running = drainSyncQueue(s);
  return 'fetching';
}
