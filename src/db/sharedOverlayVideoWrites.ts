// Cache-invalidating wrappers for the shared video removal and digest fill, re-exported by the db.ts facade. The raw
// module has no cache knowledge, so forgetting a file's remembered digest lives here.
import {
  removeSharedVideo as removeSharedVideoRecord,
  setSharedVideoDigestIfMissing as setSharedVideoDigestIfMissingRecord,
} from './sharedOverlayVideos';
import type { SharedVideoContent } from './sharedOverlayVideos';
import { evictSharedVideoDigest } from './sharedVideoDigestCache';

/**
 * Removes a shared video and forgets its remembered digest.
 * @param id - Primary key of the row.
 * @returns The removed row's filename (for disk cleanup), or null if it didn't exist.
 */
export async function removeSharedVideo(id: number): Promise<string | null> {
  const filename = await removeSharedVideoRecord(id);
  if (filename !== null) evictSharedVideoDigest(filename);
  return filename;
}

/**
 * Fills in a shared video's digest and size when the row has none, and forgets any digest
 * remembered for the file: an operator who replaced a file and reset its row to NULL (the
 * documented remedy) must not keep being answered with the old digest's ETag.
 * @param id - Primary key of the row.
 * @param content - Digest and size of the stored file.
 * @param filename - Stored file name of the row, whose remembered digest to forget.
 * @returns True when the row was filled (it was still unhashed); false when it already had a digest.
 */
export async function setSharedVideoDigestIfMissing(id: number, content: SharedVideoContent, filename: string): Promise<boolean> {
  const filled = await setSharedVideoDigestIfMissingRecord(id, content);
  if (filled) evictSharedVideoDigest(filename);
  return filled;
}
