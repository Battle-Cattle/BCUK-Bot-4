import type { Request, Response } from 'express';
import { SSE_MAX_TOTAL_CONNECTIONS } from '../../shared/config';
import { tryReservePoolSlot, releasePoolSlot, type SseConnectionPool } from './sseConnectionPool';
import { ipKey } from '../rateLimits';

const KEEPALIVE_INTERVAL_MS = 25_000;

/**
 * Most bytes one SSE connection may have queued but not yet flushed to its socket
 * (`res.writableLength`). `res.write()` never refuses data, so a client that stops reading but keeps
 * its socket open would otherwise make the process buffer every later event for it without limit.
 * A client over this cap is disconnected; its `EventSource` reconnects on its own and resumes from
 * the current state. Well above any single frame these channels send, so only a stalled client trips it.
 */
export const SSE_MAX_PENDING_BYTES = 256 * 1024;

// Process-wide cap across every SSE endpoint (reward-video overlay, alerts overlay, companion
// app, channel-points prices), on top of each endpoint's own per-key `maxPerChannel` limit. Without
// this, an unauthenticated caller could exhaust sockets/timers/memory by opening connections under
// many distinct regex-valid-but-unregistered keys, each well under its own per-key cap.
let totalConnections = 0;

/**
 * Maps a live SSE `Response` to its idempotent teardown (clears its keepalive interval, releases
 * its `totalConnections` slot, and evicts it from its connections map), registered once by
 * {@link attachSseConnection}. Consulted by {@link broadcastToChannel} so a failed broadcast
 * write releases the same resources a close/error event would, instead of only removing the
 * `Response` from its Set and leaving the interval/global slot to self-heal on the next ping.
 */
const connectionCleanups = new WeakMap<Response, () => void>();

/**
 * Runs one SSE frame write for `res`, and reports whether the connection should be evicted: the
 * write threw, or it left more than {@link SSE_MAX_PENDING_BYTES} queued (the client isn't keeping
 * up). A client already over the cap is not written to at all, so its buffer stops growing. Each
 * call site keeps its own `res.write(…)` inside `write`, so a constant keepalive frame and a
 * broadcast payload never share one write call.
 * @param res - The SSE response being written to.
 * @param write - Performs the actual `res.write(…)` of the frame.
 * @returns true if the frame was written and the client is within the cap; false if it should be evicted.
 */
function writeWithinPendingLimit(res: Response, write: () => void): boolean {
  if (isOverPendingLimit(res)) return false;
  try {
    write();
  } catch {
    return false;
  }
  return !isOverPendingLimit(res);
}

/**
 * Whether `res` has more than {@link SSE_MAX_PENDING_BYTES} written but not yet flushed.
 * @param res - The SSE response to check.
 * @returns true once the pending write buffer is over the cap.
 */
function isOverPendingLimit(res: Response): boolean {
  return res.writableLength > SSE_MAX_PENDING_BYTES;
}

/**
 * Destroys the socket of a client that fell behind, dropping its queued data. Its registered
 * cleanup has already run (or runs again idempotently from the resulting 'close' event).
 * @param res - The SSE response to drop.
 */
function dropBackloggedClient(res: Response): void {
  if (isOverPendingLimit(res)) res.destroy();
}

/** Listeners registered via {@link onConnectionCountChange}, per connections map. */
const countChangeListeners = new WeakMap<Map<unknown, Set<Response>>, Set<(key: unknown) => void>>();

/**
 * Subscribes to client additions/removals on one connections map, so a consumer (e.g. an
 * overlay's status stream) can react the moment a connection opens or closes instead of polling
 * the map. Fires after the map has been updated, so `connections.get(key)?.size` is current.
 * @param connections - The connections map to watch.
 * @param listener - Called with the key whose client count changed.
 * @returns An idempotent unsubscribe function.
 */
export function onConnectionCountChange<K>(
  connections: Map<K, Set<Response>>,
  listener: (key: K) => void,
): () => void {
  const map = connections as Map<unknown, Set<Response>>;
  const listeners = countChangeListeners.get(map) ?? new Set<(key: unknown) => void>();
  countChangeListeners.set(map, listeners);
  const wrapped = listener as (key: unknown) => void;
  listeners.add(wrapped);
  return () => { listeners.delete(wrapped); };
}

/**
 * Number of {@link onConnectionCountChange} listeners currently subscribed to `connections`. Exported for tests.
 * @param connections - The SSE channel map whose listeners are counted.
 * @returns The number of subscribed listeners (0 when none were ever added).
 * @internal
 */
export function getConnectionCountListenerCount<K>(connections: Map<K, Set<Response>>): number {
  return countChangeListeners.get(connections as Map<unknown, Set<Response>>)?.size ?? 0;
}

/**
 * Notifies every {@link onConnectionCountChange} listener on `connections` that `key`'s count changed.
 * @param connections - The SSE channel map whose listeners are notified.
 * @param key - Channel key whose client count changed.
 */
function notifyCountChange<K>(connections: Map<K, Set<Response>>, key: K): void {
  const listeners = countChangeListeners.get(connections as Map<unknown, Set<Response>>);
  if (!listeners) return;
  for (const listener of listeners) listener(key);
}

/**
 * Removes `res` from the channel's client Set, deleting the map entry once it's empty.
 * @param connections - The SSE channel map holding the client.
 * @param key - Channel key the client is connected under.
 * @param res - The client's response to remove.
 */
function removeClient<K>(connections: Map<K, Set<Response>>, key: K, res: Response): void {
  const clients = connections.get(key);
  if (!clients?.delete(res)) return;
  if (clients.size === 0) connections.delete(key);
  notifyCountChange(connections, key);
}

/**
 * Serializes `payload` and writes it as an SSE `data:` frame to every client connected under
 * `key`, evicting any client whose write fails or that has more than {@link SSE_MAX_PENDING_BYTES}
 * queued but unflushed (and dropping the map entry if that empties it). A backlogged client's
 * socket is destroyed too, so its buffered data is freed; its `EventSource` reconnects on its own.
 * A failed client is torn down via its registered {@link attachSseConnection} cleanup when one
 * exists (clearing its keepalive interval and releasing its `totalConnections` slot immediately,
 * rather than leaving that to the next keepalive tick); falls back to removing it from the Set
 * directly for a client that was never registered that way. Shared by every SSE endpoint's push
 * function (reward-video overlay, alerts overlay, companion app, channel-points prices) so the
 * broadcast-and-evict logic only needs to be gotten right in one place.
 * @param connections - The channel's connections map.
 * @param key - Which key (channel login, Discord ID, streamer ID, etc) to broadcast to.
 * @param payload - The value to JSON-serialize and send as the event's data.
 * @param isEligible - Optional per-client filter: a client it returns false for is skipped
 *   (left connected, just not sent this frame) — e.g. one still awaiting an access re-check.
 * @returns The number of clients still connected under `key` after eviction, or null if there
 *   were no connections registered under `key` at all (nothing was sent).
 */
export function broadcastToChannel<K>(
  connections: Map<K, Set<Response>>,
  key: K,
  payload: unknown,
  isEligible?: (res: Response) => boolean,
): number | null {
  const clients = connections.get(key);
  if (!clients || clients.size === 0) return null;
  const serialized = JSON.stringify(payload);
  let evictedUnregistered = false;
  for (const res of clients) {
    if (isEligible && !isEligible(res)) continue;
    if (writeWithinPendingLimit(res, () => res.write(`data: ${serialized}\n\n`))) continue;
    const cleanup = connectionCleanups.get(res);
    if (cleanup) cleanup();
    else evictedUnregistered = clients.delete(res) || evictedUnregistered;
    dropBackloggedClient(res);
  }
  if (clients.size === 0) connections.delete(key);
  // A registered client's cleanup already notified via removeClient; only the fallback path needs it here.
  if (evictedUnregistered) notifyCountChange(connections, key);
  return clients.size;
}

/**
 * Writes the SSE handshake headers and the initial `: connected` comment.
 * @param res - Response of the SSE connection being opened.
 */
function sendSseHandshake(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  // no-store (not the weaker no-cache) so no intermediary ever stores or replays a stream —
  // several of these carry per-streamer status that must not be cached or reused across clients.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable Nginx buffering if behind proxy
  res.flushHeaders();
  res.write(': connected\n\n');
}

/**
 * Starts the periodic keepalive ping for one connection. If a ping write fails (e.g. the client
 * disconnected without any close/error event firing first) or the client has more than
 * {@link SSE_MAX_PENDING_BYTES} queued, runs `cleanup` (and drops a backlogged socket) so nothing
 * is left running or buffering for a dead or stalled connection.
 * @param res - The SSE response to ping.
 * @param cleanup - Idempotent teardown (clears this interval and evicts the client), run on a
 *   failed ping write when no extended teardown is registered for `res` (see {@link chainConnectionCleanup}).
 * @returns The interval handle, so the caller can also clear it on a normal close/error event.
 */
function startKeepalive(res: Response, cleanup: () => void): NodeJS.Timeout {
  return setInterval(() => {
    if (writeWithinPendingLimit(res, () => res.write(': ping\n\n'))) return;
    // The registered cleanup, not the local one: chainConnectionCleanup may have extended it, and a failed ping can
    // fire no close/error event for those extras to ride on. It is gone once cleanup has run, hence the fallback.
    (connectionCleanups.get(res) ?? cleanup)();
    dropBackloggedClient(res);
  }, KEEPALIVE_INTERVAL_MS);
}

/**
 * Client IP key (see `ipKey`) of each connection attached with a `maxPerChannelPerIp` limit, so
 * {@link countClientsFromIp} can count one IP's connections under a key. Connections attached
 * without that limit have no entry.
 */
const clientIps = new WeakMap<Response, string>();

/**
 * Counts the clients in `clients` that were attached from client IP key `ip`.
 * @param clients - One key's connected clients.
 * @param ip - Client IP key (see `ipKey`) to count.
 * @returns How many of `clients` were recorded under `ip`.
 */
function countClientsFromIp(clients: ReadonlySet<Response>, ip: string): number {
  let count = 0;
  for (const client of clients) if (clientIps.get(client) === ip) count++;
  return count;
}

/** Per-key limits checked by {@link addClientWithinLimit}. */
interface ClientLimits {
  /** Maximum concurrent connections for the key. */
  maxPerChannel: number;
  /** When set, the client's IP key and the most connections that IP may hold under the key. */
  perIp?: { ip: string; max: number };
}

/**
 * Adds `res` to `key`'s client Set unless that would exceed the key's limit, or its per-IP limit
 * when one is given.
 * @param connections - The endpoint's connections map.
 * @param key - The connection key.
 * @param res - The response to register.
 * @param limits - The key's total limit and optional per-IP limit.
 * @returns true if added; false (and nothing changed) if `key` or the client's IP was already at its limit.
 */
function addClientWithinLimit<K>(
  connections: Map<K, Set<Response>>, key: K, res: Response, limits: ClientLimits,
): boolean {
  const clients = connections.get(key) ?? new Set<Response>();
  if (clients.size >= limits.maxPerChannel) return false;
  const { perIp } = limits;
  if (perIp && countClientsFromIp(clients, perIp.ip) >= perIp.max) return false;
  if (perIp) clientIps.set(res, perIp.ip);
  clients.add(res);
  connections.set(key, clients);
  notifyCountChange(connections, key);
  return true;
}

/**
 * Reserves a slot under the process-wide cap and, when given, the unauthenticated `pool`, then
 * runs `addClient` for the per-key limit. All-or-nothing: if any limit is already reached, every
 * slot reserved so far is released again.
 * @param req - Express request; its client IP keys the pool's per-IP limit.
 * @param pool - Optional unauthenticated sub-pool (see `SseConnectionPool`).
 * @param addClient - Registers the client under its key; returns false if the per-key limit is reached.
 * @returns A function that releases the pool slot (a no-op without a pool), or null if a limit
 *   was reached and nothing was reserved.
 */
function reserveConnectionSlots(
  req: Request, pool: SseConnectionPool | undefined, addClient: () => boolean,
): (() => void) | null {
  if (totalConnections >= SSE_MAX_TOTAL_CONNECTIONS) return null;
  const poolIp = pool ? tryReservePoolSlot(pool, req) : '';
  if (poolIp === null) return null;
  const releasePool = (): void => { if (pool) releasePoolSlot(pool, poolIp); };
  if (!addClient()) {
    releasePool();
    return null;
  }
  totalConnections++;
  return releasePool;
}

/** Options for {@link attachSseConnection}. */
export interface AttachSseConnectionOptions<K> {
  /** In-memory map of active SSE connections keyed by `K` (a channel login, Discord ID, streamer ID, etc). */
  connections: Map<K, Set<Response>>;
  /** The already-resolved connection key for this request. */
  key: K;
  /** Maximum concurrent SSE connections permitted for this key. */
  maxPerChannel: number;
  /**
   * Optional limit on how many of this key's connections one client IP (see `ipKey`) may hold, so
   * a single machine can't fill every slot of a public stream and lock its real clients out.
   * Omit for authenticated streams.
   */
  maxPerChannelPerIp?: number;
  /**
   * Optional sub-pool (see {@link SseConnectionPool}) whose total and per-IP limits also apply,
   * for endpoints reachable without authentication. Omit for authenticated streams.
   */
  pool?: SseConnectionPool;
}

/** False while the web panel shuts down; see {@link setSseConnectionsAccepted}. */
let acceptingConnections = true;

/**
 * Turns new SSE connections on or off. The web panel turns them off when it starts shutting down:
 * its drain ends the streams already open, and a stream whose handshake was still waiting on a
 * lookup (a dashboard stream resolving its streamer, say) would otherwise open afterwards and hold
 * the drain open until its time limit. Turned back on when the panel starts.
 * @param accepted - True to accept new connections, false to drop them.
 */
export function setSseConnectionsAccepted(accepted: boolean): void {
  acceptingConnections = accepted;
}

/**
 * Registers `res` as an SSE connection for `key`: enforces the per-key connection limit, sends
 * the SSE handshake, and wires up the keepalive ping plus cleanup on disconnect or a failed
 * write. This is the lower-level building block behind `createSseEventsHandler` (sseEventsHandlers.ts) — call it
 * directly when the connection key needs custom resolution (an authenticated Discord ID, a
 * streamer ID resolved via an async DB lookup, etc.) instead of a validated `:login` route param.
 * Shared by every SSE endpoint in the app (reward-video overlay, alerts overlay, companion app
 * events, channel-points price updates) so the connection lifecycle only needs to be
 * gotten right in one place.
 * @param req - Express request; listened to for the 'close' event (the normal disconnect path).
 * @param res - Express response to register and stream to; also listened to for 'close'/'error'
 *   (an abrupt socket failure can fire these without `req` ever emitting 'close').
 * @param options - See {@link AttachSseConnectionOptions}.
 * Nothing is reserved if the client has already gone away — callers often await a lookup before
 * attaching, and a connection registered after its socket closed would never see the
 * 'close'/'error' events that release its slots.
 * @returns false if the client already disconnected (nothing is sent or reserved), if the web panel
 *   is shutting down (see {@link setSseConnectionsAccepted}; the socket is dropped), or if the
 *   process-wide cap (`SSE_MAX_TOTAL_CONNECTIONS`), the `pool`'s total or per-IP limit, the
 *   key's `maxPerChannel`, or the client IP's `maxPerChannelPerIp` was already reached (a 429 has already been sent to `res`); either way
 *   the caller should stop handling the request. True once the connection is attached.
 */
export function attachSseConnection<K>(
  req: Request,
  res: Response,
  options: AttachSseConnectionOptions<K>,
): boolean {
  if (res.closed || req.destroyed) return false;
  if (!acceptingConnections) {
    // Shutting down: drop the socket rather than answer with an error status, so the client's
    // EventSource treats it as a network error and reconnects (to the next process).
    res.destroy();
    return false;
  }
  const { connections, key, maxPerChannel, maxPerChannelPerIp, pool } = options;
  const limits: ClientLimits = {
    maxPerChannel,
    perIp: maxPerChannelPerIp === undefined ? undefined : { ip: ipKey(req), max: maxPerChannelPerIp },
  };
  const releasePool = reserveConnectionSlots(req, pool, () => addClientWithinLimit(connections, key, res, limits));
  if (!releasePool) {
    res.status(429).end();
    return false;
  }

  let cleaned = false;
  let keepalive: NodeJS.Timeout | null = null;
  // Idempotent: 'close' and 'error' can both fire for the same dead connection, a failed
  // keepalive ping routes here too, and a failed broadcastToChannel write now also routes here —
  // must only clear/evict (and release the global slot) once. Registered (and wired up to
  // req/res events) BEFORE the handshake below so a throw from sendSseHandshake itself still
  // releases this connection's slot instead of leaking it forever — with nothing registered yet,
  // no close/error event would ever fire for it otherwise.
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    connectionCleanups.delete(res);
    totalConnections--;
    releasePool();
    if (keepalive) clearInterval(keepalive);
    removeClient(connections, key, res);
  };
  connectionCleanups.set(res, cleanup);

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  try {
    sendSseHandshake(res);
  } catch (err) {
    cleanup();
    throw err;
  }

  keepalive = startKeepalive(res, cleanup);
  return true;
}

/**
 * Extends the teardown {@link attachSseConnection} registered for `res` so it also runs `extra`,
 * covering every path that ends the connection, including a failed {@link broadcastToChannel}
 * write that emits no close/error event.
 * @param res - A response previously attached with {@link attachSseConnection}.
 * @param extra - Additional teardown to run once the connection's own cleanup has run.
 * @returns false if `res` has no registered cleanup (its connection was already torn down), in
 *   which case nothing was chained and the caller should tear down `extra`'s resources itself.
 */
export function chainConnectionCleanup(res: Response, extra: () => void): boolean {
  const cleanup = connectionCleanups.get(res);
  if (!cleanup) return false;
  connectionCleanups.set(res, () => {
    cleanup();
    extra();
  });
  return true;
}
