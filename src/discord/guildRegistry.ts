import { createLogger } from '../shared/logger';
import { getProvisionedGuilds, type DbGuild } from '../db';

const log = createLogger('GuildRegistry');

// ─── In-memory registry ─────────────────────────────────────────────────────
//
// The bot decides whether to process a guild's messages by consulting this
// in-memory map rather than hitting the DB on every message. It holds only the
// guilds the bot should serve — those with at least one guild_member row (see
// getProvisionedGuilds). A bare `guild` row is not enough.
//
// The member-presence gate is what makes registration durable against reconnects:
// `guildCreate` fires on every reconnect, not just first join, and re-inserts the
// guild row — but an un-provisioned guild never enters the registry, so a guild
// whose members were removed cannot be silently re-enabled.
//
// It is loaded once at startup via reloadGuildRegistry() and must be refreshed
// whenever the served set changes: the `guildCreate` handler, and (in PR3) when
// the Owner provisions/removes a guild's members through the web panel. Without a
// refresh, newly-provisioned guilds are dropped until a restart (Pitfall #9).

let registry = new Map<string, DbGuild>();

// Bumped by every reloadGuildRegistry() call so a slower, earlier-started reload
// can't overwrite the result of a newer one that finished first.
let reloadGeneration = 0;

/**
 * Reloads the in-memory guild registry from the database. Call once at startup
 * and after any change to the served set (members provisioned/removed). Loads
 * only provisioned guilds (≥1 member). On failure the previous registry is left
 * intact so a transient DB error cannot blank the whitelist. When reloads overlap,
 * only the most recently started one's result is applied; a superseded reload's
 * (possibly stale) read is discarded.
 */
export async function reloadGuildRegistry(): Promise<void> {
  const generation = ++reloadGeneration;
  const guilds = await getProvisionedGuilds();
  if (generation !== reloadGeneration) {
    log.debug('Discarding superseded guild registry reload.');
    return;
  }
  const next = new Map<string, DbGuild>();
  for (const guild of guilds) {
    next.set(guild.guild_id, guild);
  }
  registry = next;
  log.info(`Loaded ${registry.size} guild(s) into the registry.`);
}

/**
 * Returns true if the given guild ID is registered and the bot should serve it.
 * @param guildId - Discord snowflake of the guild.
 * @returns True if the guild is in the loaded registry.
 */
export function isRegisteredGuild(guildId: string): boolean {
  return registry.has(guildId);
}

/**
 * Returns the cached guild config for an ID, or undefined if it is not registered.
 * @param guildId - Discord snowflake of the guild.
 * @returns The guild's cached DB row, or undefined if it isn't registered.
 */
export function getRegisteredGuild(guildId: string): DbGuild | undefined {
  return registry.get(guildId);
}

/**
 * Returns the IDs of every registered guild.
 * @returns Discord snowflakes of all registered guilds, as a new array.
 */
export function getRegisteredGuildIds(): string[] {
  return [...registry.keys()];
}

/**
 * Returns every registered guild's config.
 * @returns All registered guilds' DB rows, as a new array.
 */
export function getRegisteredGuilds(): DbGuild[] {
  return [...registry.values()];
}

/**
 * Test-only: clears the in-memory registry so each test starts from a clean slate.
 * @internal
 */
export function __resetGuildRegistryForTests(): void {
  registry = new Map<string, DbGuild>();
}
