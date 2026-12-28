import { getStatus, type ChannelStatus } from '../shared/statusStore';
import { getGuildById, getGuildMemberUsers, onGuildInfoChanged, type DbGuild, type DbUser } from '../db';
import { normalizeTwitchChannelName } from '../twitch/twitchChannelName';
import { createLogger } from '../shared/logger';

const log = createLogger('Web');

/** Bot status scoped to a single guild — safe to send to that guild's dashboard viewers. */
export interface GuildScopedStatus {
  discord: { ready: boolean; tag: string | null; guildName: string | null };
  voice: ReturnType<typeof getStatus>['voice'];
  twitch: Record<string, ChannelStatus>;
}

/** How long a guild's name + member list is cached before being re-fetched. */
const GUILD_INFO_CACHE_TTL_MS = 20_000;

interface CachedGuildInfo {
  guild: DbGuild | null;
  members: DbUser[];
  fetchedAt: number;
}

/**
 * `getGuildScopedStatus` is called on every dashboard status poll (every few seconds) and again
 * on every `pushStatusUpdate` broadcast, but the guild's name and Twitch-enabled member list
 * only change on an admin edit — so this caches that lookup per guild rather than re-querying
 * `guild`/`guild_member` on every call. The writes that change it (`src/db`'s `guildMemberWrites`,
 * `guildWrites` and `userWrites` wrappers) tell `invalidateGuildInfo` via `onGuildInfoChanged`, which drops
 * the entry (and any load still in flight) so the next call sees the new rows. The short TTL stays as a
 * backstop for edits made outside those wrappers (direct SQL, e.g. flipping `is_owner`).
 */
const guildInfoCache = new Map<string, CachedGuildInfo>();

/**
 * Guilds with a fetch already in flight — coalesces concurrent cache misses (e.g. a status
 * poll and a `pushStatusUpdate` broadcast landing for the same guild before the first fetch
 * resolves) onto a single pair of `getGuildById`/`getGuildMemberUsers` calls, instead of each
 * caller firing its own.
 */
const guildInfoInFlight = new Map<string, Promise<CachedGuildInfo>>();

/** Listeners told, right after the guild-info cache was dropped, which guild's snapshot may now differ. */
const invalidationListeners = new Set<(guildId: string | null) => void>();

/**
 * Registers a listener called each time cached guild info is dropped because a write changed it. By then the cache
 * entry (and any load still in flight) is gone, so a snapshot built from inside the listener reads the new rows: this
 * is the point to push a fresh snapshot to open dashboards, rather than subscribing to the db event directly (a
 * listener of that could run before the cache was dropped).
 * @param listener - Called with the changed guild's ID, or null when any guild may have changed. Must not throw.
 * @returns A function that removes the listener again.
 */
export function onGuildStatusInvalidated(listener: (guildId: string | null) => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

/**
 * Drops cached guild info after a write changed it, including a load still in flight: that load read the rows before
 * the write, so it must neither be joined by a later call nor be cached when it finishes. Then tells the
 * {@link onGuildStatusInvalidated} listeners, so a push that follows always builds on fresh rows. A listener that
 * throws is logged and never stops the others or fails the write that triggered this.
 * @param guildId - The changed guild, or null when any guild may have changed (a user-level change).
 */
function invalidateGuildInfo(guildId: string | null): void {
  if (guildId === null) {
    guildInfoCache.clear();
    guildInfoInFlight.clear();
  } else {
    guildInfoCache.delete(guildId);
    guildInfoInFlight.delete(guildId);
  }
  for (const listener of Array.from(invalidationListeners)) {
    try {
      listener(guildId);
    } catch (err) {
      log.error('A guild-status invalidation listener threw:', err);
    }
  }
}

onGuildInfoChanged(invalidateGuildInfo);

/**
 * Test-only: clears the guild-info cache so DB mocks aren't shadowed across test cases.
 * @internal
 */
export function clearGuildScopedStatusCache(): void {
  guildInfoCache.clear();
  guildInfoInFlight.clear();
}

/**
 * Reads a guild's name and member list from the database and caches them, unless an invalidation dropped this load
 * while it was in flight (the rows it read may predate the write that caused it). Its own callers still get the rows.
 * @param guildId - Guild to look up.
 * @param isCurrent - True while this load is still the guild's registered in-flight load.
 * @returns The rows read, with the time they were fetched.
 */
async function fetchGuildInfo(guildId: string, isCurrent: () => boolean): Promise<CachedGuildInfo> {
  // Yield first: the caller registers this load only once it returns, and `isCurrent` reads that registration, so
  // nothing here (a lookup that throws at once, then `finally`) may run before then.
  await Promise.resolve();
  try {
    const [guild, members] = await Promise.all([
      getGuildById(guildId),
      getGuildMemberUsers(guildId),
    ]);
    const info: CachedGuildInfo = { guild, members, fetchedAt: Date.now() };
    if (isCurrent()) guildInfoCache.set(guildId, info);
    return info;
  } finally {
    if (isCurrent()) guildInfoInFlight.delete(guildId);
  }
}

/**
 * Returns `guildId`'s cached name + member list, refreshing it (via `getGuildById`/
 * `getGuildMemberUsers`) when missing or past `GUILD_INFO_CACHE_TTL_MS`. Concurrent calls for
 * the same stale/missing guild share one in-flight fetch instead of each firing their own.
 * @param guildId - Guild to look up.
 * @returns The guild's cached (or freshly fetched) name and member list.
 */
async function getCachedGuildInfo(guildId: string): Promise<CachedGuildInfo> {
  const cached = guildInfoCache.get(guildId);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < GUILD_INFO_CACHE_TTL_MS) {
    return cached;
  }

  const inFlight = guildInfoInFlight.get(guildId);
  if (inFlight) return inFlight;

  const load: Promise<CachedGuildInfo> = fetchGuildInfo(guildId, () => guildInfoInFlight.get(guildId) === load);
  guildInfoInFlight.set(guildId, load);
  return load;
}

/**
 * Returns the bot status for `guildId`'s dashboard: the guild's own name (never another
 * guild's), voice status for the guild (already scoped by `statusStore.getStatus`), and
 * Twitch channels filtered to just this guild's members.
 *
 * @param guildId - Guild to scope the snapshot to, or null if no guild is selected (e.g. an
 *   anonymous dashboard visitor) — returns a snapshot with no guild name and no Twitch
 *   channels, without any DB lookup.
 * @returns The guild-scoped Discord, voice and Twitch status snapshot.
 */
export async function getGuildScopedStatus(guildId: string | null): Promise<GuildScopedStatus> {
  const status = getStatus(guildId);

  if (!guildId) {
    return {
      discord: { ...status.discord, guildName: null },
      voice: status.voice,
      twitch: {},
    };
  }

  const { guild, members } = await getCachedGuildInfo(guildId);

  const allowedTwitchChannels = new Set(
    members
      .filter((m) => m.is_twitch_bot_enabled && m.twitch_name)
      .map((m) => normalizeTwitchChannelName(m.twitch_name as string))
      .filter((v): v is string => v !== null),
  );

  return {
    discord: { ...status.discord, guildName: guild?.name ?? null },
    voice: status.voice,
    twitch: Object.fromEntries(
      Object.entries(status.twitch).filter(([channel]) => allowedTwitchChannels.has(channel)),
    ),
  };
}
