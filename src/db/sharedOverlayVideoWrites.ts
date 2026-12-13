// Cache-invalidating wrapper for the shared video removal, re-exported by the db.ts facade. The raw
// module has no cache knowledge, so forgetting the removed file's digest lives here.
import { removeSharedVideo as removeSharedVideoRecord } from './sharedOverlayVideos';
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
