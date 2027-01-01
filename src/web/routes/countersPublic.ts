import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { getPublicCounters } from '../../db';
import type { PublicCounter } from '../../db';
import { getRegisteredGuild } from '../../discord/guildRegistry';
import { normalizeDiscordId } from './validation';
import { renderError, renderView } from './viewHelpers';

const log = createLogger('Web');
const router = Router();

const CACHE_TTL_MS = 30_000;
// One list for every guild, so the ids an anonymous visitor asks for can't grow the cache.
let cache: { data: PublicCounter[]; expiresAt: number } | null = null;
let inFlight: Promise<PublicCounter[]> | null = null;

/**
 * Returns every guild's public counters from a 30-second in-memory cache. Concurrent calls while
 * it is cold share one DB load, and a failed load isn't cached.
 * @returns The public counters.
 */
async function getCachedCounters(): Promise<PublicCounter[]> {
  if (cache && Date.now() < cache.expiresAt) return cache.data;
  if (inFlight) return inFlight;
  // Timed from before the read, so a load that raced an un-publish still expires 30s after it.
  const startedAt = Date.now();
  inFlight = getPublicCounters()
    .then((data) => {
      cache = { data, expiresAt: startedAt + CACHE_TTL_MS };
      return data;
    })
    .finally(() => { inFlight = null; });
  return inFlight;
}

/**
 * GET /counters-list/:guildId — renders one guild's public counters, their current values and
 * yearly history, to anyone. A malformed id, an unserved guild and a guild with no public
 * counters get the same 404.
 * @param req - Express request; reads the `guildId` route param, and `req.session.user` if present.
 * @param res - Express response; renders the `counters-public` view, or a 404 or 500 error page.
 */
router.get('/counters-list/:guildId', async (req, res) => {
  const guildId = normalizeDiscordId(req.params.guildId);
  const guild = guildId === null ? undefined : getRegisteredGuild(guildId);
  if (!guild) {
    return renderError(res, 404, 'Page not found.', req.session.user);
  }

  try {
    const counters = (await getCachedCounters()).filter((counter) => counter.guildId === guild.guild_id);
    if (counters.length === 0) {
      return renderError(res, 404, 'Page not found.', req.session.user);
    }
    const years = [...new Set(counters.flatMap((counter) => counter.history.map((entry) => entry.year)))]
      .sort((a, b) => b - a);
    renderView(res, 'counters-public', { guildName: guild.name, counters, years });
  } catch (err) {
    log.error('Public counters page error:', err);
    renderError(res, 500, 'Failed to load counters.', req.session.user);
  }
});

export default router;
