import { Client, GatewayCloseCodes, GatewayIntentBits, Partials, WebSocketShardEvents } from 'discord.js';
import { DISCORD_TOKEN } from '../shared/config';
import { setDiscordReady } from '../shared/statusStore';
import { recordDiscordConnected } from '../shared/healthStore';
import { disconnectAllRemembering, connect as connectVoice } from '../audio/audioPlayer';
import { registerMessageCreateHandler } from './discordMessageDispatch';
import { registerGuildCreateHandler, registerGuildDeleteHandler } from './discordGuildEvents';
import { createLogger } from '../shared/logger';
import { getDiscordClient, setDiscordClient } from './discordClientStore';
import { logShardError } from './discordShardErrorLog';
import {
  recordShardActivity, setGatewayConnected, clearWatchdogRecovery, startGatewayWatchdog, stopGatewayWatchdog,
  type GatewayWatchdogHooks,
} from './discordGatewayWatchdog';

const log = createLogger('Discord');

let bootingClient: Client | null = null;

/** Voice channels to rejoin once the replacement client is ready (keyed by guild). */
const pendingVoiceRejoins = new Map<string, string>();

/** Tears down every guild's voice and remembers the channels so `clientReady` can rejoin them. */
function disconnectAllVoice(): void {
  for (const { guildId, channelId } of disconnectAllRemembering()) pendingVoiceRejoins.set(guildId, channelId);
}

/**
 * Rejoins the voice channels remembered by {@link disconnectAllVoice} on the new client. A failed
 * join is retried by audioPlayer's own per-guild backoff.
 * @param client - The newly ready Discord client.
 */
function rejoinRememberedVoice(client: Client): void {
  const targets = [...pendingVoiceRejoins];
  pendingVoiceRejoins.clear();
  for (const [guildId, channelId] of targets) {
    connectVoice(client, guildId, channelId).catch((err: unknown) => {
      log.error(`Voice rejoin after client replacement failed for guild ${guildId}:`, err);
    });
  }
}

// ─── Reconnect backoff ──────────────────────────────────────────────────────
//
// startDiscordBot()'s login() call can itself fail (a transient Discord outage exactly
// overlapping an unrecoverable-close self-heal, a revoked token, network unreachability at that
// instant) — without a retry loop here, that single failed attempt would leave the process
// alive-but-permanently-disconnected from Discord for the rest of its life, since nothing else
// ever calls startDiscordBot() again. Mirrors audioPlayer.ts's per-guild voice reconnect backoff.

const RECONNECT_BASE_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60_000;
let reconnectAttempts = 0;
let reconnectTimer: NodeJS.Timeout | null = null;

/** Cancels and nulls any pending Discord reconnect timer. */
function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

/**
 * Schedules an exponential-backoff retry of {@link startDiscordBot}, skipping if one is already pending.
 * @param reason - Why the reconnect is needed, included in the warning log.
 */
function scheduleReconnect(reason: string): void {
  if (reconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempts, RECONNECT_MAX_DELAY_MS);
  reconnectAttempts += 1;
  log.warn(`Scheduling Discord reconnect in ${delay}ms (${reason}).`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startDiscordBot();
  }, delay).unref();
}

/** Bot callbacks for the gateway stall watchdog (see `discordGatewayWatchdog.ts`). */
const watchdogHooks: GatewayWatchdogHooks = {
  isReconnectPending: () => reconnectTimer !== null,
  stop: () => {
    disconnectAllVoice();
    stopDiscordBot();
  },
  start: () => startDiscordBot(),
};

/** Resolve callbacks awaiting the next `clientReady` — see {@link waitForDiscordReady}. */
let readyWaiters: Array<() => void> = [];

/**
 * Resolves once the Discord client has fired `clientReady` (immediately, if it already has), so a
 * caller that needs the client to actually be usable — e.g. an owner-alert DM raised during
 * startup — can wait for it without `startDiscordBot()` itself becoming blocking. Rejects if that
 * doesn't happen within `timeoutMs`, and on that timeout removes its own entry from the
 * ready-waiter list, so repeated callers during a prolonged Discord outage can't pile up waiters
 * that only a later successful connect would ever drain.
 * @param timeoutMs - How long to wait for the client to become ready.
 * @returns Resolves once the client is ready; rejects with a timeout error otherwise.
 */
export function waitForDiscordReady(timeoutMs: number): Promise<void> {
  if (getDiscordClient()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    /** Resolves this wait once `clientReady` fires, cancelling its timeout. */
    const waiter = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      readyWaiters = readyWaiters.filter((w) => w !== waiter);
      reject(new Error(`Discord ready timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    readyWaiters.push(waiter);
  });
}

/**
 * Test-only: how many {@link waitForDiscordReady} callers are still waiting on `clientReady`.
 * @returns The number of pending ready waiters.
 */
export function __getReadyWaiterCountForTests(): number {
  return readyWaiters.length;
}

/**
 * Registers the one-shot `clientReady` handler that promotes `client` from `bootingClient` to
 * the module-level ready client, unless {@link stopDiscordBot} discarded it mid-boot.
 * @param client - The booting Discord client to register the handler on.
 */
function registerClientReadyHandler(client: Client): void {
  client.once('clientReady', async (c) => {
    if (bootingClient !== client) {
      // stopDiscordBot() ran during boot — discard this ready client
      await c.destroy().catch(() => { /* ignore */ });
      return;
    }
    bootingClient = null;
    clearReconnectTimer();
    reconnectAttempts = 0;
    recordShardActivity();
    setDiscordClient(c);
    log.info(`Logged in as ${c.user.tag}`);
    setDiscordReady(c.user.tag);
    recordDiscordConnected(true);
    setGatewayConnected(true);
    clearWatchdogRecovery();
    rejoinRememberedVoice(c);
    const waiters = readyWaiters;
    readyWaiters = [];
    waiters.forEach((resolve) => { resolve(); });
  });
}

/**
 * Gateway close codes after which `@discordjs/ws` destroys the shard without reconnecting
 * (see `WebSocketShard#onClose`): every other code is resumed or re-identified on its own.
 */
const UNRECOVERABLE_CLOSE_CODES: ReadonlySet<number> = new Set([
  GatewayCloseCodes.AuthenticationFailed,
  GatewayCloseCodes.InvalidShard,
  GatewayCloseCodes.ShardingRequired,
  GatewayCloseCodes.InvalidAPIVersion,
  GatewayCloseCodes.InvalidIntents,
  GatewayCloseCodes.DisallowedIntents,
]);

/**
 * Marks the gateway as down and logs a recoverable shard close, which `@discordjs/ws`
 * resumes or re-identifies on its own.
 * @param code - The gateway close code.
 * @param shardId - The shard that closed.
 */
function onShardReconnecting(code: number, shardId: number): void {
  recordShardActivity();
  // This bot runs a single (unsharded) client, so a shard reconnecting means the gateway is
  // not currently connected — without this, checkGatewayStall()'s gatewayConnected guard would
  // stay true from the prior clientReady and never let the watchdog catch a reconnect loop that
  // never progresses past this event.
  recordDiscordConnected(false);
  setGatewayConnected(false);
  log.warn(`Shard ${shardId} lost its connection (code ${code}) and is reconnecting...`);
}

/**
 * Replaces the client after an unrecoverable shard close, which `@discordjs/ws` will not retry.
 * @param code - The gateway close code.
 * @param shardId - The shard that closed.
 */
function onShardDisconnectedPermanently(code: number, shardId: number): void {
  recordShardActivity();
  log.error(`Shard ${shardId} disconnected permanently (code ${code}) — reconnecting client.`);
  recordDiscordConnected(false);
  setGatewayConnected(false);
  disconnectAllVoice();
  stopDiscordBot();
  startDiscordBot();
}

/**
 * Marks the gateway as down and logs (throttled) a shard connection error.
 * @param err - The gateway connection error.
 * @param shardId - The shard that reported it.
 */
function onShardError(err: Error, shardId: number): void {
  recordShardActivity();
  recordDiscordConnected(false);
  setGatewayConnected(false);
  logShardError(shardId, err);
}

/** Marks the gateway as connected again once a shard is ready or has resumed. */
function onShardConnected(): void {
  recordShardActivity();
  recordDiscordConnected(true);
  setGatewayConnected(true);
}

/**
 * Marks the gateway as connected again after a resume, and logs it so a reconnect cycle has a
 * visible end in the log.
 * @param shardId - The shard that resumed its gateway session.
 */
function onShardResumed(shardId: number): void {
  onShardConnected();
  log.info(`Shard ${shardId} resumed its gateway session.`);
}

/**
 * Registers gateway-connection visibility/self-healing handlers.
 *
 * Since discord.js v15 the Client no longer re-emits shard lifecycle events
 * ('shardReconnecting'/'shardError'/'shardReady'/'shardResume'/'shardDisconnect'); they come
 * from `client.ws`, the `@discordjs/ws` WebSocketManager, as {@link WebSocketShardEvents}.
 *
 * The manager already retries every recoverable gateway disconnect on its own (each one
 * reported as `Closed`), so most of these are purely visibility logging — without them, a
 * reconnect cycle produces zero log output, making post-incident diagnosis impossible.
 * `SocketError` is a connection-level error on the gateway socket itself and `Error` a fatal
 * shard error (distinct from the client's generic 'error' handler); both are logged at error
 * level, throttled (see {@link logShardError}) so a burst of retries during an outage doesn't
 * flood it. The owner hears about an outage from the health watcher instead (via
 * `recordDiscordConnected`), which skips blips shorter than its grace period and pairs a "down"
 * DM with a "recovered" one.
 *
 * A `Closed` with one of {@link UNRECOVERABLE_CLOSE_CODES} is the one case where the manager
 * gives up and will *not* reconnect that shard on its own. With this bot running a single
 * (unsharded) client, that means every guild silently stops receiving events. Force a fresh
 * login so the process self-heals instead of sitting alive-but-dead until someone notices and
 * restarts it manually.
 *
 * Errors also flip the health store's `discordConnected` flag to `false` — without this, a
 * shard stuck in a reconnect-retry loop (e.g. a sustained run of
 * `Unexpected server response: 503` on every attempt) never closes unrecoverably and never
 * re-fires `clientReady` (that only fires once per client lifetime), so nothing else would ever
 * mark the bot as down — the `!health` command goes unanswered (expected, the gateway is down)
 * while the web panel's health dashboard kept reading the last-known `true` forever.
 * `Ready`/`Resumed` flip it back to `true` once the shard actually recovers, since a full client
 * replacement (via `clientReady`) isn't guaranteed to happen for every recovery path.
 * `Resumed` also logs the resume, so a reconnect cycle has a visible end in the log.
 *
 * `stopDiscordBot()`/`startDiscordBot()` destroy the old `Client` and construct a brand-new one —
 * `audioPlayer.ts`'s custom (non-`voiceAdapterCreator`) voice adapter isn't registered with
 * discord.js's own voice manager, so `Client.destroy()` doesn't tear down any active
 * `VoiceConnection`s for us. Left alone, a guild connected to voice when the shard drops would be
 * orphaned: its `GuildVoiceState.client` and adapter dispatcher entry still reference the
 * destroyed client, so it can never receive gateway voice updates again and
 * `scheduleReconnect` would retry forever against a dead client. `disconnectAllVoice()` (no
 * `guildId` — every guild, since every one of them loses its client here) tears every guild's
 * voice connection down first, and remembers each guild's target channel, which
 * {@link rejoinRememberedVoice} rejoins once `startDiscordBot()`'s new client is ready (guilds the
 * user had already disconnected stay out).
 * @param client - The Discord client to register the handlers on.
 */
function registerConnectionHandlers(client: Client): void {
  client.on('error', (err) => {
    log.error('Client error:', err);
  });
  /**
   * Whether `client` is still the current (ready or booting) client. `Client.destroy()` closes its
   * shards asynchronously and emits `Closed` (code 1000) as it does, so a client replaced by
   * `stopDiscordBot()`/`startDiscordBot()` can report a close after its successor exists; that
   * must not mark the successor's gateway as down.
   * @returns True while `client` is the live client.
   */
  const isCurrent = (): boolean => client === bootingClient || client === getDiscordClient();
  client.ws.on(WebSocketShardEvents.Closed, (code, shardId) => {
    if (!isCurrent()) return;
    if (UNRECOVERABLE_CLOSE_CODES.has(code)) onShardDisconnectedPermanently(code, shardId);
    else onShardReconnecting(code, shardId);
  });
  client.ws.on(WebSocketShardEvents.SocketError, (err, shardId) => { if (isCurrent()) onShardError(err, shardId); });
  client.ws.on(WebSocketShardEvents.Error, (err, shardId) => { if (isCurrent()) onShardError(err, shardId); });
  client.ws.on(WebSocketShardEvents.Ready, () => { if (isCurrent()) onShardConnected(); });
  client.ws.on(WebSocketShardEvents.Resumed, (shardId) => { if (isCurrent()) onShardResumed(shardId); });
}

/**
 * Create and connect a Discord client. No-op if a client is already running or
 * booting — call {@link stopDiscordBot} first to replace it.
 *
 * The module-level client (returned by {@link getDiscordClient}) is set only
 * once `clientReady` fires, so callers cannot observe a partially-initialised
 * client. If {@link stopDiscordBot} is called before the connection completes,
 * the in-flight client is destroyed and the `clientReady` handler is discarded.
 * If login fails, `bootingClient` is cleared and a backoff retry of this function is scheduled
 * automatically (see {@link scheduleReconnect}) — a caller never needs to retry manually.
 *
 * The guild registry must be loaded (see `reloadGuildRegistry` in `guildRegistry.ts`) before the
 * client connects, so the `messageCreate` gate can recognise registered guilds.
 *
 * Also (re)starts the gateway stall watchdog (see the "Gateway stall watchdog" section above)
 * and resets its activity clock, so a fresh boot always gets a full {@link GATEWAY_STALL_THRESHOLD_MS}
 * before it could be judged stuck.
 */
export function startDiscordBot(): void {
  if (getDiscordClient() || bootingClient) return;
  recordShardActivity();
  startGatewayWatchdog(watchdogHooks);
  const localClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });
  bootingClient = localClient;

  registerMessageCreateHandler(localClient);
  registerGuildCreateHandler(localClient);
  registerGuildDeleteHandler(localClient);
  registerClientReadyHandler(localClient);
  registerConnectionHandlers(localClient);

  localClient.login(DISCORD_TOKEN).catch((err: unknown) => {
    log.error('Login failed:', err);
    // A stopDiscordBot() (or a newer startDiscordBot()) may have already moved bootingClient
    // past this login attempt by the time it rejects — e.g. the bot was told to stop while this
    // login was still pending. In that case this rejection is stale: touching bootingClient or
    // scheduling a reconnect here would either restart a bot that was told to stop, or clobber
    // tracking for a genuinely newer boot attempt already in progress.
    if (bootingClient !== localClient) return;
    bootingClient = null; // clear so a retry can call startDiscordBot() again
    clearWatchdogRecovery();
    scheduleReconnect('login failed');
  });
}

/**
 * Disconnect and destroy the Discord client, including any client that is
 * still connecting. Idempotent — safe to call before {@link startDiscordBot}.
 * `destroy()` rejections are caught and logged rather than left unhandled.
 * Records the Discord connection as down in `healthStore` before tearing down.
 * Also stops the gateway stall watchdog — restarted fresh by the next {@link startDiscordBot}.
 *
 * Unconditionally clears the watchdog recovery guard (see `clearWatchdogRecovery`): any stop — intentional shutdown,
 * the unrecoverable-close self-heal, or the watchdog's own recovery — cancels whatever login was in
 * flight, so the guard must not survive it. `checkGatewayStall()` re-sets it itself immediately
 * after calling this, synchronously and with nothing async in between, so its own recovery's guard
 * is never lost to this clear.
 */
export function stopDiscordBot(): void {
  const existingReady = getDiscordClient();
  const existingBooting = bootingClient;
  setDiscordClient(null);
  bootingClient = null;
  clearReconnectTimer();
  stopGatewayWatchdog();
  recordDiscordConnected(false);
  setGatewayConnected(false);
  clearWatchdogRecovery();
  existingReady?.destroy().catch((err: unknown) => log.error('Error destroying client:', err));
  existingBooting?.destroy().catch((err: unknown) => log.error('Error destroying booting client:', err));
  log.info('Client destroyed.');
}
