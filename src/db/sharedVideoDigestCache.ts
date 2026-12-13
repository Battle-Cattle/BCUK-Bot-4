import { getSharedVideoDigestByFilename } from './sharedOverlayVideos';

// A shared video's file name is a never-reused `<uuid>.webm` and its recorded digest never changes
// once set, so the unauthenticated video route (one request per 2 MiB range) can remember it.
// The bot runs as a single instance, so an in-process map is enough. Only non-null digests are
// kept: a NULL one (a legacy row not yet back-filled) is looked up again until it is filled in.

const digests = new Map<string, string>();
/** Bumped on every eviction, so a lookup that was in flight across one doesn't re-cache a stale digest. */
let evictions = 0;

/**
 * Returns a shared video's recorded digest by file name, from memory when seen before.
 * @param filename - Stored file name of the shared video.
 * @returns Lowercase hex SHA-256, or null when there is no such row or no digest recorded yet.
 */
export async function getSharedVideoDigest(filename: string): Promise<string | null> {
  const cached = digests.get(filename);
  if (cached !== undefined) return cached;
  const seen = evictions;
  const digest = await getSharedVideoDigestByFilename(filename);
  if (digest !== null && seen === evictions) digests.set(filename, digest);
  return digest;
}

/**
 * Forgets a file name's remembered digest (its video was removed).
 * @param filename - Stored file name of the removed shared video.
 */
export function evictSharedVideoDigest(filename: string): void {
  evictions += 1;
  digests.delete(filename);
}
