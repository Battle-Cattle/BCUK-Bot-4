/* global listedMeta, cachedCopyProblem, invalidateCachedCopy, findStoredCopy */
/**
 * Cached copies stored without a size (#1163): measuring them once per page load and judging them
 * with the size filled in, for the sync plan, a Manager push and the readiness report. Plain
 * functions over the syncer's state (see createSharedSyncer in shared-overlay-sync.js).
 */

/**
 * Fills in the size of cached copies stored without a length header, so they get the same size
 * check as the rest. Each copy's body is measured at most once per page load (the size is
 * remembered), one at a time, and only when the list gives its video a size to compare with.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string, size?: number|null}>} list - The video list being applied.
 * @param {Array<{url: string, sha256: string|null, size: number|null}>} entries - The cached copies.
 * @returns {Promise<Array<{url: string, sha256: string|null, size: number|null}>>} The copies, legacy ones with their size.
 */
async function withLegacySizes(s, list, entries) {
  const listedSizes = new Map(list.map(function (v) { return [v.url, listedMeta(v).size]; }));
  const out = [];
  for (const entry of entries) {
    out.push(entry.size === null && listedSizes.get(entry.url) != null ? { url: entry.url, sha256: entry.sha256, size: await measureLegacyCopy(s, entry.url) } : entry);
  }
  return out;
}

/**
 * Measures a legacy cached copy's body, once; a failed read leaves the size unknown (only that it
 * was logged is remembered, so a later list tries again), so the copy is left alone this time. A measurement already under way (a sync and a
 * Manager push can ask at once) is shared, and the body reads run one at a time.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<number|null>} The copy's size in bytes, or null when it can't be read.
 */
async function measureLegacyCopy(s, url) {
  if (s.legacySizes.has(url)) return s.legacySizes.get(url);
  let pending = s.legacyReads.get(url);
  if (!pending) {
    pending = s.legacyChain.then(function () { return readLegacySize(s, url); });
    s.legacyChain = pending; // readLegacySize never rejects, so the chain carries on after a failed read
    s.legacyReads.set(url, pending);
    void pending.then(function () { s.legacyReads.delete(url); });
  }
  return pending;
}

/** Longest one legacy body read may take: reads run one at a time, so one that never settled would stall the rest. */
const LEGACY_READ_DEADLINE_MS = 30000;

/**
 * Asks storage for a legacy copy's size, giving up after {@link LEGACY_READ_DEADLINE_MS}. The read
 * itself can't be cancelled; a late answer is ignored.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<number|null>} What storage answers.
 * @throws {Error} When the read fails or takes too long.
 */
async function videoSizeWithDeadline(s, url) {
  let timer;
  const deadline = new Promise(function (resolve, reject) {
    timer = setTimeout(function () { reject(new Error('timed out')); }, LEGACY_READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([s.deps.storage.videoSize(url), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads a legacy cached copy's body to get its size, remembering a successful read.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<number|null>} The copy's size in bytes, or null when it can't be read (logged
 *   once per copy).
 */
async function readLegacySize(s, url) {
  try {
    const size = await videoSizeWithDeadline(s, url);
    if (typeof size === 'number') s.legacySizes.set(url, size);
    return typeof size === 'number' ? size : null;
  } catch (err) {
    if (s.deps.log && !s.legacyFailed.has(url)) s.deps.log('Shared video size check failed: ' + url, err);
    s.legacyFailed.add(url);
    return null;
  }
}

/**
 * Whether a stored copy still agrees with the latest list, for a Manager push: a push for a video
 * that is stored but disagrees with the list fetches it again instead of being ignored.
 * @param {object} s - The syncer's state.
 * @param {{url: string, sha256: string|null, size: number|null}} stored - The cached copy.
 * @returns {Promise<boolean>} True when the copy agrees (or nothing can be compared); false when it
 *   was marked invalid, so the caller queues the download.
 */
async function storedCopyAgrees(s, stored) {
  if (s.invalid.has(stored.url)) return false;
  const listed = s.listed.get(stored.url);
  if (!listed) return true;
  const copy = stored.size === null && listed.size !== null ? await measuredCopy(s, stored) : stored;
  if (copy === null) return false; // deleted while it was measured: nothing is stored any more
  const current = s.listed.get(stored.url); // a newer list may have arrived while the copy was measured
  if (!current) return true;
  const problem = cachedCopyProblem(current, copy);
  if (problem) invalidateCachedCopy(s, stored.url, problem);
  return problem === null;
}

/**
 * Measures a legacy copy and returns it as it is stored after the read: a copy replaced meanwhile
 * (by a checked one, which carries its own size) is judged as it is now, never by a measurement of
 * the copy it replaced.
 * @param {object} s - The syncer's state.
 * @param {{url: string, sha256: string|null, size: number|null}} stored - The legacy cached copy.
 * @returns {Promise<{url: string, sha256: string|null, size: number|null}|null>} The copy with its
 *   measured size, the replacement as stored now, or null when the copy was deleted meanwhile.
 */
async function measuredCopy(s, stored) {
  const measured = await measureLegacyCopy(s, stored.url);
  const fresh = await findStoredCopy(s, stored.url);
  if (fresh === undefined) return null;
  return fresh.size === null ? { url: fresh.url, sha256: fresh.sha256, size: measured } : fresh;
}

/**
 * The cached copies readiness may count: those not known to be invalid, with the size measured for
 * a legacy copy filled in so the report compares it with the list like the sync does.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string, sha256: string|null, size: number|null}>} entries - The cached copies.
 * @returns {Array<{url: string, sha256: string|null, size: number|null}>} The copies to report from.
 */
function reportableCopies(s, entries) {
  return entries.filter(function (e) { return !s.invalid.has(e.url); }).map(function (e) {
    return e.size === null && s.legacySizes.has(e.url) ? { url: e.url, sha256: e.sha256, size: s.legacySizes.get(e.url) } : e;
  });
}
