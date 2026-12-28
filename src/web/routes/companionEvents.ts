import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { requireApiPermission } from '../apiKeyAuth';
import { COMPANION_MAX_SSE_PER_TOKEN, COMPANION_MAX_SSE_PER_USER } from '../../shared/config';
import { recheckCompanionAcks, registerConnectedCompanionKeys } from '../../shared/companionAckRecipients';
import { getStreamerByDiscordId, getRecentStreamerEvents, findDiscordIdByTokenHash } from '../../db';
import { RECENT_EVENTS_LIMIT } from './dashboardEvents';
import { attachSseConnection, broadcastToChannel, onConnectionCountChange } from './sseChannel';
import type {
  CompanionActivityEvent, CompanionActivityEventType, CompanionEvent,
} from '../../twitch/eventsub/twitchEventSubRuntime';

const log = createLogger('CompanionEvents');
const router = Router();

// In-memory map of active SSE connections keyed by Discord ID.
export const connections = new Map<string, Set<import('express').Response>>();

/** The key each open connection authenticated with, so one key's streams can be closed on their own. */
const connectionKeys = new WeakMap<import('express').Response, number>();

export const MAX_SSE_CONNECTIONS_PER_TOKEN = COMPANION_MAX_SSE_PER_TOKEN;
export const MAX_SSE_CONNECTIONS_PER_USER = COMPANION_MAX_SSE_PER_USER;

/**
 * The key of each of a user's open connections.
 * @param discordId - Discord snowflake of the keys' owner.
 * @returns One key id per connection, so a key with two streams appears twice.
 */
function openKeyIds(discordId: string): number[] {
  return Array.from(connections.get(discordId) ?? [], (res) => connectionKeys.get(res)).filter((id) => id !== undefined);
}

/**
 * Every key with an open event stream.
 * @returns Key ids, each once.
 */
export function connectedCompanionKeyIds(): number[] {
  return [...new Set([...connections.keys()].flatMap(openKeyIds))];
}

registerConnectedCompanionKeys((discordId) => new Set(openKeyIds(discordId)));
onConnectionCountChange(connections, recheckCompanionAcks);

/**
 * Push a companion event to all of a Discord user's connected companion app instances.
 * @param discordId - Discord snowflake of the companion app's owner.
 * @param event - Companion event sent as the SSE `data:` frame.
 * @returns Ids of the keys the event was sent to, each once.
 */
export function pushCompanionEvent(discordId: string, event: CompanionEvent): number[] {
  const remaining = broadcastToChannel(connections, discordId, event);
  if (remaining !== null) log.info(`Pushed companion event to ${remaining} client(s) for discord ${discordId}`);
  return [...new Set(openKeyIds(discordId))];
}

/**
 * Whether a Discord user has at least one companion app connected to the event stream. Advanced
 * commands refund straight away when nothing is connected to receive (and acknowledge) them.
 * @param discordId - Discord snowflake to check.
 * @returns True if at least one connection is open.
 */
export function hasCompanionConnection(discordId: string): boolean {
  return (connections.get(discordId)?.size ?? 0) > 0;
}

/**
 * Ends every open companion SSE connection for a Discord user, so a just-revoked token stops
 * receiving events immediately instead of continuing to stream to a connection that was
 * authenticated (via `requireApiPermission`) before the revoke — auth is only checked once, at
 * connect time, so without this an already-open stream would otherwise keep delivering events
 * until the client happens to disconnect on its own. `res.end()` triggers the same `close`-event
 * cleanup path `attachSseConnection` already wires up (clearing the keepalive, releasing the
 * global connection slot, evicting the entry from `connections`), so no separate bookkeeping is
 * needed here. Called when a member is removed; key changes use {@link disconnectCompanionKeys}.
 * @param discordId - Discord snowflake whose companion connections should be torn down.
 */
export function disconnectCompanionConnections(discordId: string): void {
  const clients = connections.get(discordId);
  if (!clients) return;
  for (const res of Array.from(clients)) {
    try {
      res.end();
    } catch (err) {
      log.error(`Failed to close a companion connection for discord ${discordId}:`, err);
    }
  }
}

/**
 * Ends the open companion SSE connections of some of a user's keys, after those keys were revoked,
 * regenerated or lost `companion.events`. The user's other keys stay connected.
 * @param discordId - Discord snowflake of the keys' owner: only their connections are looked at.
 * @param keyIds - Ids of the keys whose connections to close.
 */
export function disconnectCompanionKeys(discordId: string, keyIds: readonly number[]): void {
  for (const res of Array.from(connections.get(discordId) ?? [])) {
    const keyId = connectionKeys.get(res);
    if (keyId === undefined || !keyIds.includes(keyId)) continue;
    try {
      res.end();
    } catch (err) {
      log.error(`Failed to close a companion connection for discord ${discordId}:`, err);
    }
  }
}

/**
 * GET /api/companion/events — SSE endpoint, bearer-token authenticated via
 * `requireApiPermission`. Streams companion events for the authenticated Discord
 * user until the client disconnects, sending a keepalive ping every 25s and
 * capping concurrent connections at `MAX_SSE_CONNECTIONS_PER_TOKEN` per key and
 * `MAX_SSE_CONNECTIONS_PER_USER` per user.
 *
 * `requireApiPermission`'s token check and this handler's connection admission aren't atomic —
 * a revoke landing in that gap (e.g. a revoke on the API Keys page, which only closes connections
 * already registered at the moment it runs) would otherwise leave a newly-admitted connection
 * open indefinitely, since nothing re-checks the token afterward. Closes that race by
 * re-verifying immediately after attaching that the *exact* presented token (`req.apiKey!.hash`,
 * not just "some active token for this Discord ID") is still active, and ending the connection if
 * not — binding to the specific credential, rather than the Discord ID alone, also covers the
 * revoke-then-reissue case: a connection authenticated by an old, now-dead token must not be
 * allowed to keep streaming just because the same user has since issued a new one. Fails closed
 * (ends the connection) if the re-check itself errors, since an unconfirmed credential shouldn't
 * default to trusted for a security check.
 * @param req - Express request; `req.apiKey` is set by
 *   `requireApiPermission`.
 * @param res - Express response; upgraded to a `text/event-stream` connection by
 *   `attachSseConnection`, kept alive with periodic pings and torn down on client disconnect.
 */
router.get('/events', ...requireApiPermission('companion.events'), async (req, res) => {
  const discordId = req.apiKey!.discordId;
  const tokenHash = req.apiKey!.hash;
  const keyId = req.apiKey!.id;
  if (openKeyIds(discordId).filter((id) => id === keyId).length >= MAX_SSE_CONNECTIONS_PER_TOKEN) {
    res.status(429).json({ ok: false, error: 'Too many connections' });
    return;
  }
  const attached = attachSseConnection(req, res, { connections, key: discordId, maxPerChannel: MAX_SSE_CONNECTIONS_PER_USER });
  if (!attached) return;
  // In the same tick as the attach, so no key change can see the connection without its key.
  connectionKeys.set(res, keyId);

  try {
    const stillActive = await findDiscordIdByTokenHash(tokenHash);
    if (stillActive === null) res.end();
  } catch (err) {
    log.error(`Failed to re-verify companion token for discord ${discordId} after connecting:`, err);
    res.end();
  }
});

/**
 * GET /api/companion/events/recent — JSON fallback used after an SSE reconnect to resync any
 * activity events missed while disconnected (the SSE handshake itself sends no state, only a
 * live push on the next new event). Bearer-token authenticated via `requireApiPermission`.
 * Redemptions are excluded: `streamer_event_log` only retains a plain display name/detail for
 * them, not the richer fields (`rewardId`, `userInput`, etc.) the live
 * `channel_points_redemption` push carries, so replaying them would require a third, degraded
 * shape distinct from the live one.
 * Always sends `Cache-Control: no-store`, since the response is identity-scoped activity data.
 * @param req - Express request; `req.apiKey` is set by `requireApiPermission`.
 * @param res - Express response; JSON `{ ok: true, events }` (empty if the Discord user has no
 *   linked streamer) on success, or 500 (logged) if the streamer or recent-events lookup fails.
 */
router.get('/events/recent', ...requireApiPermission('companion.events'), async (req, res) => {
  // Identity-scoped activity data — never let a shared/browser cache reuse one user's response
  // for another (or for the same user after they revoke/reissue their companion token).
  res.set('Cache-Control', 'no-store');

  const discordId = req.apiKey!.discordId;
  let streamer;
  try {
    streamer = await getStreamerByDiscordId(discordId);
  } catch (err) {
    log.error('Failed to resolve streamer for companion recent events:', err);
    res.status(500).json({ ok: false });
    return;
  }
  if (!streamer) {
    res.json({ ok: true, events: [] });
    return;
  }

  try {
    const events = await getRecentStreamerEvents(streamer.id, RECENT_EVENTS_LIMIT);
    const companionEvents: CompanionActivityEvent[] = events
      .filter((e) => e.eventType !== 'redemption' && e.eventType !== 'raffle_payout_failed')
      .map((e) => ({
        type: e.eventType as CompanionActivityEventType, id: e.id, displayName: e.displayName, detail: e.detail, occurredAt: e.occurredAt.toISOString(),
      }));
    res.json({ ok: true, events: companionEvents });
  } catch (err) {
    log.error('Failed to load recent companion events:', err);
    res.status(500).json({ ok: false });
  }
});

export default router;
