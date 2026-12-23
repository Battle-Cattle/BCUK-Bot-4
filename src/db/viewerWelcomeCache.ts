// Which viewers have a welcome message, per streamer with welcomes on. Checked on Twitch chat messages, so a
// channel with the feature off and a viewer with no message both cost no query.
import {
  createManagedLookupCache,
  type RefreshingLookupCache,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_REFRESH_FAILURE_BACKOFF_MS,
  DEFAULT_REFRESH_FAILURE_MAX_BACKOFF_MS,
} from './lookupCache';
import { listEnabledViewerWelcomeKeys } from './viewerWelcome';

interface ViewerWelcomeLookupCache extends RefreshingLookupCache {
  viewersByStreamerId: Map<number, Set<string>>;
}

/**
 * Creates the empty, already-stale cache used before the first successful load.
 * @returns A cache with no viewers and `loadedAt` set to 0.
 */
function createEmptyViewerWelcomeCache(): ViewerWelcomeLookupCache {
  return { loadedAt: 0, viewersByStreamerId: new Map() };
}

/**
 * Loads the viewers with a message, grouped by streamer.
 * @returns The populated cache.
 */
async function buildViewerWelcomeCache(): Promise<ViewerWelcomeLookupCache> {
  const viewersByStreamerId = new Map<number, Set<string>>();
  for (const { streamerId, twitchUserId } of await listEnabledViewerWelcomeKeys()) {
    const viewers = viewersByStreamerId.get(streamerId) ?? new Set<string>();
    viewers.add(twitchUserId);
    viewersByStreamerId.set(streamerId, viewers);
  }
  return { loadedAt: Date.now(), viewersByStreamerId };
}

const viewerWelcomeCache = createManagedLookupCache<ViewerWelcomeLookupCache>({
  cacheName: 'viewer welcome cache',
  ttlMs: DEFAULT_CACHE_TTL_MS,
  refreshFailureBackoffMs: DEFAULT_REFRESH_FAILURE_BACKOFF_MS,
  refreshFailureMaxBackoffMs: DEFAULT_REFRESH_FAILURE_MAX_BACKOFF_MS,
  createEmptyCache: createEmptyViewerWelcomeCache,
  loadCache: buildViewerWelcomeCache,
});

/** Marks the cache as stale so the next read reloads it. */
export function invalidateViewerWelcomeCache(): void {
  viewerWelcomeCache.invalidate();
}

/**
 * Says, via the cache, whether a viewer has a welcome to be posted in a streamer's channel.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @returns True when welcomes are on for the streamer and the viewer has a message.
 */
export async function hasViewerWelcome(streamerId: number, twitchUserId: string): Promise<boolean> {
  const cache = await viewerWelcomeCache.getCache();
  return cache.viewersByStreamerId.get(streamerId)?.has(twitchUserId) ?? false;
}
