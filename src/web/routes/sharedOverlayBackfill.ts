import { createLogger } from '../../shared/logger';
import { getSharedVideo, listSharedVideosWithoutDigest, setSharedVideoDigestIfMissing } from '../../db';
import type { SharedVideoWithoutDigest } from '../../db';
import { digestFile } from './overlayFileDigest';
import { resolveSharedVideoPath } from './sharedOverlayVideoFiles';

// Fills in the hash and size of shared overlay videos uploaded before they were recorded at
// upload time (#1158, part 2/6 of #1157). Run by the orphan sweep (`overlayOrphanSweep.ts`) after
// it has finished. It only reads files that have a row, so it never touches what the sweep removes.
//
// A stored hash that no longer matches its file (changed on disk outside the app) is NOT touched:
// the supported remedy is a new upload, or setting the row's `content_sha256` back to NULL so the
// next run records it again.

const log = createLogger('SharedOverlayBackfill');

/** Largest size the `size_bytes` column (`INT UNSIGNED`) holds; a bigger file is skipped. */
const MAX_RECORDED_SIZE = 0xffffffff;

/**
 * Logs the inconsistencies the NULL-only filter would otherwise hide: a size already recorded for
 * the row that differs from the file's, and a hash stored meanwhile that differs from the one
 * just computed.
 * @param row - The unhashed row as it was read.
 * @param content - The hash and size just computed from its file.
 * @param filled - Whether the guarded update filled the row.
 * @returns Resolves once any inconsistency has been logged.
 */
async function logInconsistencies(
  row: SharedVideoWithoutDigest,
  content: { sha256: string; size: number },
  filled: boolean,
): Promise<void> {
  if (row.size_bytes !== null && row.size_bytes !== content.size) {
    log.warn(`Shared video ${row.id} (${row.filename}): recorded size ${row.size_bytes} differs from the file's ${content.size} bytes`);
  }
  if (filled) return;
  const now = await getSharedVideo(row.id);
  if (now?.content_sha256 && now.content_sha256 !== content.sha256) {
    log.warn(`Shared video ${row.id} (${row.filename}): a different hash was stored meanwhile (${now.content_sha256}, computed ${content.sha256}); left as stored`);
  }
}

/**
 * Hashes one unhashed video's file and records the result, if the row is still unhashed.
 * @param row - The unhashed row.
 * @returns True if the row was filled; false if its file is missing, too large, or the row was
 *   filled or removed meanwhile.
 * @throws A read or DB error, which {@link backfillSharedVideoDigests} logs before moving on.
 */
async function backfillOne(row: SharedVideoWithoutDigest): Promise<boolean> {
  const filePath = resolveSharedVideoPath(row.filename);
  if (!filePath) {
    log.warn(`Shared video ${row.id}: unsafe filename ${row.filename}; skipped`);
    return false;
  }
  let content;
  try {
    content = await digestFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      log.warn(`Shared video ${row.id} (${row.filename}): file is missing; skipped`);
      return false;
    }
    throw err;
  }
  if (content.size > MAX_RECORDED_SIZE) {
    log.warn(`Shared video ${row.id} (${row.filename}): ${content.size} bytes is too large to record; skipped`);
    return false;
  }
  const filled = await setSharedVideoDigestIfMissing(row.id, content, row.filename);
  await logInconsistencies(row, content, filled);
  return filled;
}

/**
 * Records the SHA-256 and size of every shared video that has none, one file at a time through a
 * stream. A row's failure (read or DB error) is logged and the next row still runs. Safe to
 * rerun: only rows with no hash are read, and the update only fills a row that is still unhashed.
 * @returns How many rows were filled.
 * @throws The DB error listing the unhashed rows; {@link runSweep} in the orphan sweep catches it.
 */
export async function backfillSharedVideoDigests(): Promise<number> {
  const rows = await listSharedVideosWithoutDigest();
  let filled = 0;
  for (const row of rows) {
    try {
      if (await backfillOne(row)) filled++;
    } catch (err) {
      log.error(`Shared video ${row.id} (${row.filename}): back-fill failed; continuing with the next video:`, err);
    }
  }
  return filled;
}
