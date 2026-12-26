import { createLogger } from '../shared/logger';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import session from 'express-session';
import MySQLStore from 'express-mysql-session';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { createServer } from 'http';
import type { Server } from 'http';
import { WEB_HOST, WEB_PORT, SESSION_SECRET } from '../shared/config';
import { getSessionPool } from '../db';

import serviceWorkerRouter from './routes/serviceWorker';
import streamdeckPluginDownloadRouter from './routes/streamdeckPluginDownload';
import { mountRoutes } from './routes/index';
import { ensureSessionCsrfToken } from './csrf';
import { enforceSessionLifetime, SESSION_IDLE_MS } from './sessionLifetime';
import { wrapStoreDestroy } from './sessionStreams';
import { renderView } from './routes/viewHelpers';
import { trackForGracefulClose, type GracefulClose } from './serverDrain';
import { setSseConnectionsAccepted } from './routes/sseChannel';
import { SERVED_PUBLIC_DIRS } from './publicDirs';
import {
  ipKey,
  generalLimiterSkip,
  overlayTrafficLimiter,
  isSessionStoreBusyError,
  limitReachedHandler,
  markSessionStoreError,
  preSessionLimiterSkip,
  sessionLimiterKey,
  sessionLimiterSkip,
  streamdeckLimiterKey,
} from './rateLimits';

const log = createLogger('Web');

const isProduction = process.env.NODE_ENV === 'production';

const app = express();

app.use(
  helmet({
    hsts: isProduction
      ? { maxAge: 31536000, includeSubDomains: true }
      : false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https://cdn.discordapp.com', 'https://static-cdn.jtvnw.net'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        // blob: is for the shared overlay playing a video it stored in the browser (an object URL).
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: isProduction ? [] : null,
      },
    },
    referrerPolicy: { policy: 'no-referrer' },
  }),
);

// Liveness probe for deploy.sh's post-restart check: answers once the panel is listening, which
// main() only reaches after the DB ping, guild registry load and bot startup. Registered ahead
// of static files, sessions and the rate limiters so polling it never touches the session store
// or uses up a client's request budget, and it reveals nothing beyond "up".
/**
 * GET /healthz — replies 200 `{"status":"ok"}`, uncached.
 * @param _req - Express request (unused).
 * @param res - Express response.
 */
app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ status: 'ok' });
});

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../../views'));

// Served ahead of the static middleware below so its cache-version substitution (see
// serviceWorker.ts) takes effect instead of the raw, unsubstituted file on disk.
app.use(serviceWorkerRouter);
// Ahead of static for the same reason: a stale plugin file left in public/downloads/ must not
// shadow the redirect to the latest release (see streamdeckPluginDownload.ts).
app.use(streamdeckPluginDownloadRouter);

// Browser half of the passkey (WebAuthn) flow, served straight from the installed package so
// it always matches the server library's version. Must be same-origin: CSP is script-src 'self'.
app.use(
  '/vendor/simplewebauthn',
  express.static(path.join(__dirname, '../../node_modules/@simplewebauthn/browser/dist/bundle'), {
    /**
     * Forces revalidation on every response, matching the public/ static assets below.
     * @param res - The response for the vendored SimpleWebAuthn file being served.
     */
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);

// Static assets. `Cache-Control: no-cache` forces revalidation (via the ETag express.static
// already sends) on every request rather than letting browsers serve a stale copy from
// heuristic HTTP caching — without it, a deploy's new CSS/JS can be masked both for plain
// page loads and for the service worker's own cache-busting fetches in install (see
// serviceWorker.ts), since those fetches would otherwise also read from the stale HTTP cache.
// One static mount per served directory, in priority order (see publicDirs.ts): a built,
// comment-stripped copy wins, and the repository's public/ answers everything it lacks.
for (const publicDir of SERVED_PUBLIC_DIRS) {
  app.use(
    express.static(publicDir, {
      /**
       * Forces revalidation on every static asset response instead of allowing heuristic HTTP caching.
       * @param res - The response for the public/ static file being served.
       */
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );
}

// Rate limiting — applied after static assets so file downloads aren't counted
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: ipKey,
  skip: generalLimiterSkip,
  handler: limitReachedHandler('general'),
});
// Generous limit for the Streamdeck API — keyed by Bearer token so each API key gets
// its own bucket regardless of which IP the request originates from.
const streamdeckLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: streamdeckLimiterKey,
  message: 'Too many requests, please try again shortly.',
  handler: limitReachedHandler('streamdeck'),
});
// Per-account limit for session-authenticated panel users. Dashboard polling alone
// can reach a few hundred req/15 min (status + streams-live), so 600 gives headroom
// while still capping a compromised or runaway session. Skips unauthenticated
// requests (covered by generalLimiter) and the Streamdeck API (its own limiter).
const sessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 600,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: sessionLimiterKey,
  skip: sessionLimiterSkip,
  handler: limitReachedHandler('session'),
});
// Coarse per-IP cap that runs ahead of the session middleware. The limiters above run after it
// (sessionLimiter's key needs req.session), so without this, a replayed validly signed cookie
// (an unauthenticated visitor can get one from /auth/*) would cost a session-store SELECT on every
// request with nothing limiting how often. Set well above what any legitimate client sends: the
// session limiter caps one account at 600 per 15 min, so three accounts behind one NAT can each
// poll up to that cap and still leave headroom (server.test.ts holds this in place). A fourth
// account at full cap would share the IP's 2000; normal dashboard polling is a few hundred.
const preSessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 2000,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: ipKey,
  skip: preSessionLimiterSkip,
  handler: limitReachedHandler('pre-session'),
});
// Body parsers
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Session
// Always trust exactly one proxy hop (Caddy). Without this, req.ip resolves to
// Caddy's loopback address and all users share a single rate-limit bucket.
app.set('trust proxy', 1);
app.use(preSessionLimiter);
// Runs on its own pool (getSessionPool), kept apart from the bot's: session lookups happen on every
// cookie-carrying request ahead of the general/session limiters (only preSessionLimiter is in front),
// and must not be able to queue out bot queries. That pool's wait queue is bounded; a full queue
// reaches the error handler below as a 503.
// The store takes mysql2's callback API, so it gets the callback pool the promise pool wraps
// (`.pool`). Handed a pool, the store leaves it open on close(); closePool() ends it at shutdown.
// The table comes from migrations/0007_sessions_table.sql, which startup applies before the panel
// listens. The store's own expired-session timer is off (clearExpired: false): see startSessionCleanup.
const sessionStore = new (MySQLStore(session))(
  {
    expiration: SESSION_IDLE_MS,
    createDatabaseTable: false,
    clearExpired: false,
    schema: { tableName: 'sessions' },
  },
  getSessionPool().pool,
);
// Closes a destroyed (or regenerated) session's open dashboard streams before the row is deleted (#1112).
wrapStoreDestroy(sessionStore);
const sessionMiddleware = session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: sessionStore,
  cookie: { secure: isProduction, httpOnly: true, sameSite: 'lax', maxAge: SESSION_IDLE_MS },
});
/**
 * Runs the session middleware, marking any error it passes on as a session-store failure so the
 * error handler can answer a full session-pool queue with a 503 (and only that queue).
 * @param req - Express request.
 * @param res - Express response.
 * @param next - Continues the chain, with the marked error if the session lookup failed.
 */
app.use((req, res, next) => {
  sessionMiddleware(req, res, (err?: unknown) => {
    if (err) next(markSessionStoreError(err));
    else next();
  });
});
// Ends a session past 7 days since login or 24h since its last page load, and renews one on a page
// load (not on background requests, so an abandoned tab still logs out). See sessionLifetime.ts.
app.use(enforceSessionLifetime);

// Rate limiters — placed after session middleware so req.session is populated
app.use(generalLimiter);
app.use(overlayTrafficLimiter);
app.use(sessionLimiter);

app.use((req, res, next) => {
  res.locals.user = req.session.user ?? null;
  res.locals.csrfToken = req.session.user ? ensureSessionCsrfToken(req) : '';
  next();
});

// Feature routes, in their mount order (see routes/index.ts).
mountRoutes(app, { streamdeckLimiter });

/**
 * Renders the `error` view with the given status and message, including a real CSRF
 * token when a session user is present (needed for the logout form in `partials/nav`).
 * Shared by the 404, CSRF-failure, and catch-all error handlers below. Unlike
 * `routes/viewHelpers.ts`'s `renderError`, which route handlers call, it can't rely on
 * `res.locals.csrfToken`: an error from middleware ahead of the session reaches these first.
 * @param req - Express request; reads `req.session.user` if present. `req.session` itself is
 *   absent when the error came from middleware ahead of the session (e.g. the body parsers).
 * @param res - Express response; renders the `error` view with `status`.
 * @param status - HTTP status code to set.
 * @param message - Human-readable error message shown to the user.
 */
function renderErrorPage(req: express.Request, res: express.Response, status: number, message: string): void {
  // Typed as always present, but body-parser errors reach the handlers before session middleware runs.
  const user = (req.session as express.Request['session'] | undefined)?.user ?? null;
  res.status(status);
  renderView(res, 'error', {
    message,
    user,
    csrfToken: user ? ensureSessionCsrfToken(req) : '',
  });
}

/**
 * Reads the 4xx status an `http-errors`-style error (e.g. body-parser's malformed-body,
 * bad-encoding or too-large errors) carries, so the catch-all handler can answer the client
 * with it instead of treating the client's mistake as a server failure.
 * @param err - The error handed to the error handler.
 * @returns The error's 4xx `status`/`statusCode`, or `undefined` when it has none (a real 500).
 */
function clientErrorStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { status, statusCode } = err as { status?: unknown; statusCode?: unknown };
  const code = status ?? statusCode;
  return typeof code === 'number' && code >= 400 && code < 500 ? code : undefined;
}

/**
 * 404 handler — catches any request that fell through every mounted router.
 * @param req - Express request; reads `req.session.user` if present.
 * @param res - Express response; renders the `error` view with a 404 status.
 */
app.use((req, res) => {
  renderErrorPage(req, res, 404, 'Page not found.');
});

/**
 * Catches CSRF token validation failures raised by `csrfProtection` middleware.
 * Responds with JSON for `/api` requests, or renders the `error` view otherwise.
 * Delegates to `next(err)` for any other error type.
 * @param err - The error thrown by the request pipeline.
 * @param req - Express request; reads `req.originalUrl` and `req.session.user`.
 * @param res - Express response; renders/responds with a 403 on a CSRF failure.
 * @param next - Called with the original error when it isn't a CSRF failure.
 */
const csrfErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if ((err as { code?: string } | undefined)?.code !== 'EBADCSRFTOKEN') {
    next(err);
    return;
  }

  // A warning, not an error: a form left open past its session's expiry lands here routinely.
  // req.path, not originalUrl, so query values stay out of the log.
  log.warn(`Rejected invalid CSRF token on ${req.method} ${req.path}`);

  if (req.originalUrl === '/api' || req.originalUrl.startsWith('/api/')) {
    res.status(403).json({
      ok: false,
      error: 'Your form session expired or the request could not be verified. Please reload the page and try again.',
    });
    return;
  }

  renderErrorPage(req, res, 403, 'Your form session expired or the request could not be verified. Please reload the page and try again.');
};

app.use(csrfErrorHandler);

/**
 * Centralised error handler — catches anything unhandled by earlier middleware/routes.
 * A full session-store queue gets a 503 and a warning. Client errors (a 4xx `status`, e.g. a
 * corrupt or unsupported-encoding request body from body-parser) get that status and a one-line
 * warning; anything else is logged as an error and answered with a 500. An error that arrives once
 * the response has gone (express-session saves the session as the response ends, and reports a
 * failed save here) can't get an error page: rendering one would throw. It is logged and passed to
 * Express's default handler, which closes the connection.
 * @param err - The unhandled error.
 * @param req - Express request; reads `req.session.user` if present.
 * @param res - Express response; renders the `error` view with a 503, the client-error status or 500.
 * @param next - Express's default error handler, for an error that arrives after the response was sent.
 */
app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    // Called as methods: a detached winston level method logs through the root logger, losing the label.
    const message = `Error after ${req.method} ${req.path} was already answered:`;
    if (isSessionStoreBusyError(err)) log.warn(message, err);
    else log.error(message, err);
    next(err);
    return;
  }
  if (isSessionStoreBusyError(err)) {
    log.warn(`Session store busy; answered ${req.method} ${req.path} with 503:`, err);
    renderErrorPage(req, res, 503, 'The panel is busy right now. Please try again in a moment.');
    return;
  }
  const status = clientErrorStatus(err);
  if (status !== undefined) {
    // `status` is only set on objects, so `err` is one here.
    const { message } = err as { message?: unknown };
    log.warn(`Rejected bad request ${req.method} ${req.originalUrl} (${status}): ${String(message)}`);
    renderErrorPage(req, res, status, 'The request could not be processed.');
    return;
  }
  log.error('Unhandled error:', err);
  renderErrorPage(req, res, 500, 'An unexpected error occurred.');
});

// Exported so server.test.ts can drive the real route/middleware wiring with supertest
// without spinning up a listening socket.
export { app };

// Exported so server.test.ts can exercise these exact instances directly — confirming both
// that each got paired with the correct keyGenerator/skip function and that hitting the
// threshold actually enforces a 429 — without looping enough real requests through the
// entire app to reach the 100/600 thresholds via every other mounted route.
export { generalLimiter, preSessionLimiter, sessionLimiter };

/**
 * How long {@link stopWebPanel} waits for in-flight requests (an upload's last step, a video
 * conversion, an admin change) to finish before dropping them. Well inside the systemd unit's
 * `TimeoutStopSec=30` (deploy/bcuk-bot.service), which also has to cover the rest of shutdown.
 */
const WEB_DRAIN_TIMEOUT_MS = 10_000;

/**
 * The panel's listening server and its graceful close, kept so {@link stopWebPanel} can close it
 * on shutdown.
 */
let webServer: { server: Server; closeGracefully: GracefulClose } | null = null;

/** How often expired rows are deleted from the `sessions` table (the store's own default). */
const SESSION_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
/** The expired-session cleanup timer, running while the panel is up. */
let sessionCleanupTimer: NodeJS.Timeout | null = null;

/**
 * Deletes expired sessions, logging a failure instead of letting it escape. The store's own timer
 * ignores the promise its cleanup returns, so a failed DELETE (a database restart, say) would
 * reach the process-level unhandledRejection handler and take the bot down.
 * @returns Resolves once the cleanup has run or its failure has been logged; never rejects.
 */
async function clearExpiredSessionsSafely(): Promise<void> {
  try {
    await sessionStore.clearExpiredSessions();
  } catch (err) {
    log.warn('Failed to clear expired sessions; will retry on the next interval:', err);
  }
}

/**
 * Starts the expired-session cleanup timer. Run from {@link startWebPanel}, which main() reaches
 * only after migrations, so the timer can't query `sessions` before migration 0007 creates it.
 */
function startSessionCleanup(): void {
  stopSessionCleanup();
  sessionCleanupTimer = setInterval(() => void clearExpiredSessionsSafely(), SESSION_CLEANUP_INTERVAL_MS);
}

/** Stops the expired-session cleanup timer, if it is running. */
function stopSessionCleanup(): void {
  if (sessionCleanupTimer) clearInterval(sessionCleanupTimer);
  sessionCleanupTimer = null;
}

/**
 * Starts the Express app listening on {@link WEB_HOST}:{@link WEB_PORT}, with Node's default request
 * timeouts: large uploads arrive as many short chunked-upload requests, so none needs longer. The
 * host defaults to loopback so the panel is only reachable through the reverse proxy it trusts one
 * hop of.
 * @param port - Port to listen on; defaults to {@link WEB_PORT} (tests pass 0 for a free port).
 * @param host - Interface to bind; defaults to {@link WEB_HOST}.
 * @returns Resolves with the listening server. Rejects with the listen error (e.g. `EADDRINUSE`)
 *   instead, which Node emits as the server's `error` event, not through a listen callback. A failed
 *   start leaves nothing running: the panel isn't recorded as up and the session cleanup isn't started.
 */
export function startWebPanel(port: number = WEB_PORT, host: string = WEB_HOST): Promise<Server> {
  const server = createServer(app);
  const closeGracefully = trackForGracefulClose(server);
  return new Promise((resolve, reject) => {
    /**
     * Rejects with a listen failure, dropping the now-pointless `listening` handler.
     * @param err - The bind error, e.g. `EADDRINUSE` or `EACCES`.
     */
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    /** Records the panel as up, starts the session cleanup and resolves; the startup error handler goes. */
    const onListening = (): void => {
      server.off('error', onError);
      webServer = { server, closeGracefully };
      setSseConnectionsAccepted(true);
      startSessionCleanup();
      log.info(`Panel listening on ${host}:${port}`);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Stops the web panel: stops the expired-session cleanup timer, stops accepting connections, ends
 * the long-lived SSE streams (and refuses new ones, via `setSseConnectionsAccepted`), and lets requests still in progress finish — for up to `drainTimeoutMs`,
 * after which they're dropped (see {@link trackForGracefulClose}) — then closes the session store.
 * Shutdown stops the transcodes and closes the DB pool only after this resolves, so a request that
 * finishes in time never sees a killed ffmpeg or a closed pool. The store leaves its DB pool open;
 * shutdown's closePool() ends it last. No-op if the panel isn't running.
 * @param drainTimeoutMs - How long to wait for in-flight requests; defaults to {@link WEB_DRAIN_TIMEOUT_MS}.
 * @returns Resolves once the server and the session store have closed.
 */
export async function stopWebPanel(drainTimeoutMs: number = WEB_DRAIN_TIMEOUT_MS): Promise<void> {
  const panel = webServer;
  if (!panel) return;
  webServer = null;
  stopSessionCleanup();
  setSseConnectionsAccepted(false);
  if (await panel.closeGracefully(drainTimeoutMs)) {
    log.warn(`Dropped the web connections still running ${drainTimeoutMs}ms after shutdown began.`);
  }
  await sessionStore.close();
}
