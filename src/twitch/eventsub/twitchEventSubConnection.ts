import { createLogger } from '../../shared/logger';
import { recordEventSubConnected, recordEventSubReconnectAttempt, removeEventSubHealth } from '../../shared/healthStore';
import { type StreamerEventSubData } from './twitchEventSubSubscriptions';
import { removeStreamerFromMap } from './twitchEventSubDispatch';
import { SubscribePassRunner } from './twitchEventSubSubscribePass';
import { buildReconnectUrl, rejectionReason, routeEventSubMessage, type EventSubMessage } from './twitchEventSubMessages';
import { backoffDelayMs } from '../../shared/backoff';

const log = createLogger('EventSub');

/** Default Twitch EventSub WebSocket URL. */
const EVENTSUB_WS_URL = 'wss://eventsub.wss.twitch.tv/ws';
const RECONNECT_BACKOFF_MAX_MS = 30_000;
/** Upper bound on how long a WebSocket may sit in CONNECTING before this connection gives up on
 *  it and force-reconnects — see {@link StreamerConnection.connect}. Without this, a socket whose
 *  underlying TCP handshake hangs (e.g. a connection silently dropped by a firewall/NAT) would
 *  never fire 'open', 'error', or 'close', leaving this connection stuck with no live
 *  subscription and nothing in the logs to explain why — unlike every other failure path here
 *  (keepalive timeout, socket error, socket close), which already force-reconnects. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Grace period before closing the old WebSocket during a session migration (Twitch-specified window). */
const SESSION_MIGRATION_CLOSE_DELAY_MS = 5_000;
export class StreamerConnection {
  readonly uid: string;
  private readonly name: string;
  private currentData: StreamerEventSubData;
  private onSelfStop: ((uid: string) => void) | null = null;

  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private keepaliveTimeoutSecs = 10;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private migrationCloseTimer: ReturnType<typeof setTimeout> | null = null;
  // The socket handleSessionReconnect's pending migrationCloseTimer will close once it fires.
  // Tracked alongside the timer (rather than only in its setTimeout closure) so a second
  // session_reconnect arriving before the first's delay elapses can close this immediately and
  // replace both, instead of leaving a still-running native timer that migrationCloseTimer no
  // longer references — see handleSessionReconnect.
  private pendingMigrationOldSocket: WebSocket | null = null;
  private reconnectAttempts = 0;
  // Subscribe-pass queue, ownership checks, outcome handling and transient-failure retry — see
  // twitchEventSubSubscribePass.ts. Built in the constructor, which wires it to this connection.
  private readonly passes: SubscribePassRunner;
  private isReconnecting = false;
  // Set when reload() runs while isReconnecting is true — at that point this.sessionId is
  // still the OLD session's id (the new session's welcome hasn't arrived yet), so subscribing
  // now would hit a doomed session. Consumed once onSessionWelcome() lands the new session id.
  private reloadPendingAfterMigration = false;
  // Bumped whenever the session is replaced other than by a migration (stop, force-reconnect, a
  // fresh welcome). A subscribe pass overtaken while this is unchanged was overtaken only by
  // migrations, so nothing else will re-subscribe for it — see carryPassOverMigration.
  private freshSessionGeneration = 0;
  private stopped = false;

  /**
   * Reads `stopped` through a call so a check after an `await` isn't treated as still narrowed
   * to `false` by the check before it — `stop()` can run while that `await` is pending.
   * @returns Whether `stop()` has been called since the last `start()`.
   */
  private isStopped(): boolean {
    return this.stopped;
  }
  constructor(data: StreamerEventSubData) {
    this.uid = data.uid;
    this.name = data.name;
    this.currentData = data;
    this.passes = new SubscribePassRunner({
      name: this.name,
      sessionId: () => this.sessionId,
      isStopped: () => this.isStopped(),
      isMigrating: () => this.isReconnecting,
      freshSessionGeneration: () => this.freshSessionGeneration,
      deferToMigrationWelcome: () => { this.reloadPendingAfterMigration = true; },
      getData: () => this.currentData,
      setData: (next) => { this.currentData = next; },
      onSubscribeSucceeded: () => { this.reconnectAttempts = 0; },
      selfStop: () => {
        this.stop();
        this.onSelfStop?.(this.uid);
      },
    });
  }

  /**
   * Register a callback invoked when this connection stops itself due to zero subscriptions.
   * @param cb - Called with this streamer's Twitch user ID after the self-stop; replaces any earlier callback.
   */
  setSelfStopCallback(cb: (uid: string) => void): void {
    this.onSelfStop = cb;
  }

  /** Opens the WebSocket connection for this streamer. */
  start(): void {
    this.stopped = false;
    this.connect();
  }

  /**
   * Closes the connection and removes this streamer from the subscription map: cancels every
   * pending timer (keepalive, connect, reconnect, subscribe retry, and any in-flight migration close — the socket
   * that timer was waiting to close is closed immediately instead, with a `'shutdown'` reason),
   * then closes the live socket, if any.
   * @returns void.
   */
  stop(): void {
    this.stopped = true;
    this.isReconnecting = false;
    this.reloadPendingAfterMigration = false;
    this.sessionId = null;
    this.freshSessionGeneration++;
    this.clearKeepaliveTimer();
    this.clearConnectTimer();
    this.passes.retry.reset();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.migrationCloseTimer) {
      clearTimeout(this.migrationCloseTimer);
      this.migrationCloseTimer = null;
      this.pendingMigrationOldSocket?.close(1000, 'shutdown');
      this.pendingMigrationOldSocket = null;
    }
    this.ws?.close(1000, 'shutdown');
    this.ws = null;
    removeEventSubHealth(this.name);
    removeStreamerFromMap(this.uid);
  }

  /** Updates streamer data and re-subscribes on the live session (serialised on the subscribe-pass chain).
   *  Cancels any pending transient-failure subscribe retry, since this reload subscribes afresh.
   *  @param newData - The streamer's latest EventSub data (token, enabled features, IDs) to subscribe with. */
  reload(newData: StreamerEventSubData): void {
    this.currentData = newData;
    this.passes.retry.reset();
    this.passes.enqueue(() => this.doReload(), 'EventSub reload error');
  }

  /**
   * Re-subscribes on the live session using the latest streamer data. If a session migration
   * is in flight, this.sessionId still refers to the old, soon-to-be-invalidated session —
   * subscribing now would silently fail against Twitch, so the reload is deferred and picked
   * up by onSessionWelcome() once the new session's id is known.
   *
   * Likewise, if `this.ws` is already set but `this.sessionId` is still null, a connect() is
   * already in flight — its `session_welcome` just hasn't arrived yet. Calling connect() again
   * here would open a *second* live WebSocket alongside the first (connect() never closes the
   * socket it replaces), and both would end up subscribing independently, each treating the
   * other's fresh subscription as "stale" and deleting it — observed in production as every
   * subscription type being deleted and recreated within seconds of startup, with a real gap
   * where nothing was subscribed. Reload only needs to fall through and do nothing: the pending
   * connect's own onSessionWelcome() will subscribe once it lands, using this.currentData —
   * already updated by reload() above — so nothing is lost by waiting for it instead of racing
   * a second connection. A reconnect is only actually needed when there's no socket at all.
   */
  private async doReload(): Promise<void> {
    if (this.isReconnecting) {
      this.reloadPendingAfterMigration = true;
      return;
    }
    if (!this.ws) {
      if (!this.stopped && !this.reconnectTimer) { this.connect(); }
      return;
    }
    if (!this.sessionId) {
      return;
    }
    await this.passes.run({
      sessionId: this.sessionId,
      emptyLogMessage: 'No subscriptions after reload — disconnecting',
      refreshToken: false,
      generation: this.freshSessionGeneration,
    });
  }

  /**
   * Opens a new WebSocket to the given URL (defaults to the standard EventSub URL). Bounded by
   * {@link CONNECT_TIMEOUT_MS} — see its doc for why a socket stuck in CONNECTING would otherwise
   * never trigger a reconnect on its own.
   * @param url - WebSocket URL to connect to, e.g. a `session_reconnect` URL during migration.
   */
  connect(url: string = EVENTSUB_WS_URL): void {
    if (this.stopped) return;
    const socket = new WebSocket(url);
    socket.addEventListener('open', () => this.onOpen(socket));
    socket.addEventListener('message', (ev: MessageEvent) => this.onMessage(ev));
    socket.addEventListener('close', (ev: CloseEvent) => this.onClose(ev, socket));
    socket.addEventListener('error', () => this.onError(socket));
    this.ws = socket;
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      log.warn(`[${this.name}] Connect timeout — reconnecting`);
      this.forceReconnect(socket);
    }, CONNECT_TIMEOUT_MS);
  }

  /** Clears the pending connect-timeout timer (see {@link CONNECT_TIMEOUT_MS}), if one is armed. */
  private clearConnectTimer(): void {
    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
  }

  /**
   * Handles the socket's `'open'` event: ignores it if `socket` is no longer this connection's
   * active socket (a stale, late-arriving event from a socket already superseded by a
   * force-reconnect — the same staleness this file already guards against in {@link onClose},
   * {@link onError}, and {@link forceReconnect} itself). Without this guard, a delayed `open`
   * from an old socket would incorrectly clear the *current* socket's connect timer and reset
   * the keepalive timer for a connection that may not have opened yet. Deliberately does *not*
   * reset {@link reconnectAttempts}: a socket that opens but ends up with no live subscriptions
   * (e.g. a transient Twitch outage failing every create) is closed by Twitch ~10s later, and
   * resetting here would turn that into a tight reconnect/resubscribe loop. The backoff is reset
   * once the session is known-good instead — a migration welcome, or a subscribe pass with
   * something live (see {@link handleSubscribeOutcome}).
   * @param socket - The socket that emitted the event.
   */
  private onOpen(socket: WebSocket): void {
    if (this.ws !== socket) return;
    log.info(`[${this.name}] WebSocket connected`);
    this.clearConnectTimer();
    this.resetKeepaliveTimer();
    recordEventSubConnected(this.name, true);
  }

  /**
   * WebSocket `message` handler: parses the frame and dispatches it, logging (not throwing) on
   * malformed JSON or handler errors.
   * @param ev - The WebSocket message event.
   */
  private onMessage(ev: MessageEvent): void {
    try {
      const msg = JSON.parse(ev.data as string) as EventSubMessage;
      this.handleMessage(msg);
    } catch (err) {
      log.error(`[${this.name}] Message parse error:`, err);
    }
  }

  /**
   * Handles the socket's `'close'` event: ignores it if `socket` is no longer this connection's
   * active socket (a stale event from a socket already superseded by a force-reconnect or
   * session migration), otherwise tears it down and schedules a reconnect via {@link forceReconnect}.
   * @param ev - The close event, used only for logging the code/reason.
   * @param socket - The socket that emitted the event.
   */
  private onClose(ev: CloseEvent, socket: WebSocket): void {
    if (this.ws !== socket) return; // old socket closed during session migration, or already force-reconnected — ignore
    log.warn(`[${this.name}] WebSocket closed: ${ev.code} ${ev.reason}`);
    recordEventSubConnected(this.name, false, `Closed: ${ev.code} ${ev.reason}`);
    this.forceReconnect(socket);
  }

  /**
   * Handles the socket's `'error'` event: logs it and immediately force-reconnects, without
   * waiting for a `'close'` event that a dead-but-not-yet-torn-down socket may never actually
   * emit (observed in production: an `error` with no following `close`, leaving the connection
   * silently stuck until the keepalive-timeout backstop eventually caught it minutes later).
   * @param socket - The socket that emitted the event.
   * @returns Nothing.
   */
  private onError(socket: WebSocket): void {
    if (this.ws !== socket) return;
    log.warn(`[${this.name}] WebSocket error`);
    recordEventSubConnected(this.name, false, 'WebSocket error');
    this.forceReconnect(socket);
  }

  /**
   * Tears down `socket` as this connection's active WebSocket and schedules a reconnect,
   * without depending on the socket ever emitting its own `'close'` event. Shared by
   * {@link onClose} (a real close event did arrive), {@link onError} (a socket error arrived
   * but its `'close'` may never follow), the keepalive-timeout path in
   * {@link resetKeepaliveTimer} (a close was requested but might never actually fire — a
   * half-dead TCP connection, e.g. after a silent NAT/load-balancer drop, can leave `close()`
   * pending forever with no `'close'` event ever following it, which would otherwise strand
   * this connection permanently until the whole process restarts), and the connect-timeout path
   * in {@link connect} (the socket never left CONNECTING at all, so none of 'open'/'error'/
   * 'close' ever fired to begin with). No-ops if `socket` isn't
   * this connection's current socket any more (e.g. a session migration or an earlier
   * force-reconnect already superseded it) — including the case where `socket`'s real
   * `'close'` event does eventually land after this already ran.
   * Always records this connection as disconnected in `healthStore` before doing any of the
   * above — most callers here (`onClose`/`onError`) already record it themselves first, but a
   * watchdog-triggered call (the connect-timeout and keepalive-timeout paths) does not, and
   * without this, `healthStore` would keep reporting `connected: true` while the connection is
   * actually being torn down and retried. A second `recordEventSubConnected(false)` call from
   * an already-recording caller is harmless.
   * @param socket - The socket to tear down, or `null` (always a no-op in that case).
   * @returns Nothing.
   */
  private forceReconnect(socket: WebSocket | null): void {
    // A null socket means there's nothing live to tear down (e.g. a late message from an already
    // torn-down socket while a reconnect is pending), so it must not reschedule that reconnect.
    if (!socket || this.ws !== socket) return;
    recordEventSubConnected(this.name, false);
    // Best-effort: request a close (harmless if already closing/closed) so Twitch has a
    // better chance of revoking this session's EventSub subscriptions promptly, rather than
    // leaving them "enabled" until Twitch's own delayed dead-connection detection catches up.
    // We don't wait on it — the next connect() proceeds immediately regardless.
    socket.close();
    this.clearKeepaliveTimer();
    this.clearConnectTimer();
    // The next session's welcome subscribes afresh, so a pending retry for this one is moot.
    this.passes.retry.cancel();
    this.ws = null;
    this.sessionId = null;
    this.freshSessionGeneration++;
    if (!this.stopped) {
      // If this socket died mid-migration before its welcome landed, drop any reload that
      // was deferred for it — the eventual reconnect's own session_welcome will subscribe
      // with the latest currentData anyway (see onSessionWelcome's non-reconnecting branch).
      this.isReconnecting = false;
      this.reloadPendingAfterMigration = false;
      this.scheduleReconnect();
    }
  }

  /**
   * Dispatches a parsed EventSub message by `message_type` after dropping stale or duplicate
   * messages and resetting the keepalive watchdog.
   * @param msg - The parsed EventSub message.
   */
  private handleMessage(msg: EventSubMessage): void {
    const { message_type, message_id, message_timestamp } = msg.metadata;
    const rejection = rejectionReason(message_id, message_timestamp);
    if (rejection) { log.warn(`[${this.name}] ${rejection} message (${message_type}) — ignoring`); return; }
    this.resetKeepaliveTimer(); // also covers session_keepalive, which needs nothing else
    routeEventSubMessage(msg, {
      onWelcome: (welcome) => { this.onSessionWelcome(welcome); },
      onReconnect: (reconnectUrl) => { this.handleSessionReconnect(reconnectUrl); },
    });
  }

  /**
   * Handles the session_welcome message: records the new session id and, on first connect,
   * subscribes for the current streamer data. On a reconnect (session migration), existing
   * subscriptions carry over automatically — but if a reload() was deferred because it ran
   * while the old session id was still stale, it's applied now against the new session id.
   * A fresh (non-migration) session re-resolves the token first, since it may have expired, and
   * resets the subscribe retry (this welcome's own subscribe pass supersedes any pending retry, and
   * the new session gets its own retry budget — otherwise a budget exhausted on an earlier session
   * would leave a partially-subscribed replacement, kept open by its live subscriptions, with no
   * retries at all). Repeated failing fresh sessions stay bounded by the reconnect backoff, which
   * only resets once a pass gets something live.
   * A migration welcome resets the reconnect backoff (see {@link onOpen}) and leaves a pending
   * retry in place to run against the new session.
   * @param msg - The parsed `session_welcome` message; its `payload.session` carries the session id and keepalive timeout.
   */
  private onSessionWelcome(msg: EventSubMessage): void {
    const session = msg.payload.session!;
    this.sessionId = session.id;
    this.keepaliveTimeoutSecs = session.keepalive_timeout_seconds;
    this.resetKeepaliveTimer();
    if (this.isReconnecting) {
      this.isReconnecting = false;
      // Subscriptions carry over on a migration, so the session is known-good.
      this.reconnectAttempts = 0;
      log.info(`[${this.name}] Reconnected — session ${this.sessionId}`);
      if (this.reloadPendingAfterMigration) {
        this.reloadPendingAfterMigration = false;
        log.info(`[${this.name}] Applying reload deferred during session migration`);
        this.passes.queue(session.id, 'No subscriptions after reload — disconnecting', 'Deferred reload error');
      }
      return;
    }
    log.info(`[${this.name}] Session established: ${this.sessionId}`);
    this.freshSessionGeneration++;
    this.passes.retry.reset();
    this.passes.queue(session.id, 'No subscriptions — disconnecting', 'Subscribe error');
  }

  /**
   * Handles a Twitch-initiated session migration: connects to the new session at `reconnectUrl`
   * while leaving the old socket open, then closes that old socket after
   * {@link SESSION_MIGRATION_CLOSE_DELAY_MS} (Twitch's specified grace window) rather than
   * immediately — see {@link pendingMigrationOldSocket} for how a second migration arriving
   * before that delay elapses is handled.
   * @param reconnectUrl - The `reconnect_url` Twitch supplied in the `session_reconnect` message,
   *   validated by {@link buildReconnectUrl} before use.
   * @returns void.
   */
  private handleSessionReconnect(reconnectUrl: string): void {
    const safeUrl = buildReconnectUrl(reconnectUrl);
    if (!safeUrl) {
      log.error(`[${this.name}] Invalid reconnect URL — reconnecting`);
      // Tear down the current socket like every other reconnect path, rather than leaving it open
      // (and leaked) alongside the replacement until Twitch eventually closes it.
      this.forceReconnect(this.ws);
      return;
    }
    const oldSocket = this.ws;
    this.isReconnecting = true;
    log.info(`[${this.name}] Session reconnect — connecting to new session`);
    this.connect(safeUrl);
    // A second session_reconnect arriving before the first's delay elapses would otherwise
    // overwrite migrationCloseTimer without clearing the still-running native timer underneath
    // it — that orphaned timer would still fire later, nulling migrationCloseTimer out from under
    // the second timer (still pending) and letting it survive a stop() that should have cancelled
    // it. Close any already-pending old socket immediately and replace it instead, so there's only
    // ever one migration close in flight for stop() to cancel.
    if (this.migrationCloseTimer) {
      clearTimeout(this.migrationCloseTimer);
      this.pendingMigrationOldSocket?.close(1000, 'reconnect');
    }
    this.pendingMigrationOldSocket = oldSocket;
    this.migrationCloseTimer = setTimeout(() => {
      this.migrationCloseTimer = null;
      this.pendingMigrationOldSocket?.close(1000, 'reconnect');
      this.pendingMigrationOldSocket = null;
    }, SESSION_MIGRATION_CLOSE_DELAY_MS);
  }

  /**
   * Schedules a reconnect attempt after an exponential backoff delay (capped at
   * {@link RECONNECT_BACKOFF_MAX_MS}), replacing any already-pending attempt. Records the
   * attempt in `healthStore` before scheduling.
   */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); }
    const delay = backoffDelayMs(this.reconnectAttempts, 1_000, RECONNECT_BACKOFF_MAX_MS);
    this.reconnectAttempts++;
    log.info(`[${this.name}] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    recordEventSubReconnectAttempt(this.name);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  /** Cancels the keepalive watchdog, if armed. */
  private clearKeepaliveTimer(): void {
    if (this.keepaliveTimer) { clearTimeout(this.keepaliveTimer); this.keepaliveTimer = null; }
  }

  /**
   * (Re)starts the keepalive watchdog: clears any existing timer and arms a new one that, if no
   * message (including `session_keepalive`) arrives before it fires, force-reconnects immediately
   * rather than waiting on the socket's own `'close'` event — see {@link forceReconnect}.
   */
  private resetKeepaliveTimer(): void {
    this.clearKeepaliveTimer();
    this.keepaliveTimer = setTimeout(() => {
      log.warn(`[${this.name}] Keepalive timeout — reconnecting`);
      const socket = this.ws;
      // Best-effort: ask the socket to close, but don't wait on its 'close' event — see
      // forceReconnect's doc comment for why that event can never arrive.
      socket?.close(4000, 'keepalive timeout');
      this.forceReconnect(socket);
    }, (this.keepaliveTimeoutSecs + 10) * 1_000);
  }
}
