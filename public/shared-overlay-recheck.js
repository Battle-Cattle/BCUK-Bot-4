/* global dropInvalidatedVideo, emitSyncEvent, findStoredCopy */
/**
 * Re-checking the cached copies of shared overlay videos against the current list (#1163): which
 * copies disagree with it, and how the syncer drops and refetches them. The server is the source of
 * truth, so a copy that disagrees is disposable. Plain functions over the syncer's state (see
 * createSharedSyncer in shared-overlay-sync.js) and the pure comparison used by the plan, the
 * readiness report and playback.
 */

/**
 * What a list entry says about its video's bytes.
 * @param {{size?: number|null, sha256?: string|null}} video - A video list entry.
 * @returns {{size: number|null, sha256: string|null}} The listed size and digest, null where unknown.
 */
function listedMeta(video) {
  return { size: typeof video.size === 'number' ? video.size : null, sha256: video.sha256 || null };
}

/**
 * Compares a cached copy with what the list says about its video. A size or digest is compared only
 * when both sides know it, so a copy stored before the digest or length were recorded is never
 * thrown away just for lacking them.
 * @param {{size: number|null, sha256: string|null}} listed - What the list says.
 * @param {{size: number|null, sha256: string|null}} cached - What the cached copy carries.
 * @returns {{reason: string, expected: *, actual: *}|null} The first disagreement (`reason` is `size`
 *   or `sha256`), or null when the copy agrees or nothing can be compared.
 */
function cachedCopyProblem(listed, cached) {
  if (listed.size !== null && cached.size !== null && listed.size !== cached.size) {
    return { reason: 'size', expected: listed.size, actual: cached.size };
  }
  if (listed.sha256 && cached.sha256 && listed.sha256.toLowerCase() !== cached.sha256.toLowerCase()) {
    return { reason: 'sha256', expected: listed.sha256, actual: cached.sha256 };
  }
  return null;
}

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
 * Measures a legacy cached copy's body, once; a failed read leaves the size unknown (and is not
 * remembered), so the copy is left alone this time.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<number|null>} The copy's size in bytes, or null when it can't be read.
 */
async function measureLegacyCopy(s, url) {
  if (s.legacySizes.has(url)) return s.legacySizes.get(url);
  try {
    const size = await s.deps.storage.videoSize(url);
    if (typeof size === 'number') s.legacySizes.set(url, size);
    return typeof size === 'number' ? size : null;
  } catch (err) {
    if (s.deps.log) s.deps.log('Shared video size check failed: ' + url, err);
    return null;
  }
}

/**
 * Marks a cached copy as invalid, once per invalidation: it is logged and reported as `corrupt` from the
 * cache, and stays marked (so playback and retries don't take it for stored) until it has been deleted.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @param {{reason: string, expected: *, actual: *}} problem - How the copy disagrees with the list.
 * @returns {boolean} True when this call marked it; false when it was marked already.
 */
function invalidateCachedCopy(s, url, problem) {
  if (s.invalid.has(url)) return false;
  s.invalid.add(url);
  s.replaced.add(url);
  if (s.deps.log) {
    s.deps.log('Shared video cached copy failed its ' + problem.reason + ' check: ' + url + ' (expected ' + problem.expected + ', got ' + problem.actual + ')');
  }
  emitSyncEvent(s, { type: 'corrupt', url: url, reason: problem.reason, source: 'cache' });
  return true;
}

/**
 * Deletes the cached copies that disagree with the list so they download again. The video being
 * downloaded now is only marked (its own download replaces the copy); a copy whose delete fails
 * stays marked and is deleted by its retry, so one failure doesn't stop the rest of the list.
 * @param {object} s - The syncer's state.
 * @param {Array<{url: string, reason: string, expected: *, actual: *}>} replace - The plan's disagreeing copies.
 * @param {number} seq - The sequence number of the list the plan was made from; the loop stops as soon
 *   as a newer list arrives, whose metadata may agree with a copy this plan would still delete.
 * @returns {Promise<void>} Resolves once every copy is deleted or marked for a retry, or the plan is stale.
 */
async function replaceDisagreeingVideos(s, replace, seq) {
  for (const problem of replace) {
    if (seq !== s.syncSeq) return;
    invalidateCachedCopy(s, problem.url, problem);
    if (problem.url === s.current || !s.wanted.has(problem.url)) continue;
    try {
      await dropInvalidatedVideo(s, problem.url);
    } catch (err) {
      if (s.deps.log) s.deps.log('Shared video cached copy delete failed: ' + problem.url, err);
    }
  }
}

/**
 * Forgets what is remembered about a video's cached copy once the copy is gone.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {void}
 */
function forgetCachedCopy(s, url) {
  s.invalid.delete(url);
  s.replaced.delete(url);
  s.legacySizes.delete(url);
  s.staleChunks.delete(url);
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
 * Clears the leftover chunks of the videos a plan names, except the one being downloaded (which
 * clears its own). A clear that fails is logged and remembered, so one video's failure doesn't stop
 * the rest of the list: its download clears the chunks again, and retries like any failure, before
 * it starts. Stops as soon as a newer list arrives.
 * @param {object} s - The syncer's state.
 * @param {string[]} urls - The URLs whose chunks the plan clears.
 * @param {number} seq - The sequence number of the list the plan was made from.
 * @returns {Promise<void>} Resolves once every clear is done or remembered, or the plan is stale.
 */
async function clearLeftoverChunks(s, urls, seq) {
  for (const url of urls) {
    if (seq !== s.syncSeq) return;
    if (url === s.current) continue;
    try {
      await s.deps.storage.clearChunks(url);
    } catch (err) {
      s.staleChunks.add(url);
      if (s.deps.log) s.deps.log('Shared video chunk cleanup failed: ' + url, err);
    }
  }
}

/**
 * Finishes a chunk cleanup a list update could not, before the video's download starts. A failure
 * propagates, so the download is retried later like any other.
 * @param {object} s - The syncer's state.
 * @param {string} url - The video's URL path.
 * @returns {Promise<void>} Resolves once no cleanup is owed.
 */
async function finishChunkCleanup(s, url) {
  if (!s.staleChunks.has(url)) return;
  await s.deps.storage.clearChunks(url);
  s.staleChunks.delete(url);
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
