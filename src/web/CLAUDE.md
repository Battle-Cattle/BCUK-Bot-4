# `src/web/` — web panel rules

Loaded when working in `src/web/`. The repo-wide rules are in the root `CLAUDE.md`.

## Web Server (`src/web/server.ts`)

Middleware order: `helmet` (custom CSP) → `GET /healthz` → EJS views → `serviceWorkerRouter` and `streamdeckPluginDownloadRouter` (both ahead of static so a file on disk can't shadow them) → `/vendor/simplewebauthn` static mount → static (`SERVED_PUBLIC_DIRS`) → body parsers → `trust proxy: 1` → `preSessionLimiter` (coarse per-IP cap, so a replayed session cookie can't hit the session store unthrottled) → session (`express-mysql-session`, backed by the `sessions` MySQL table, on its own bounded pool from `getSessionPool`; a full queue answers 503) → `enforceSessionLifetime` (`src/web/sessionLifetime.ts`: a session lasts 24h since its last renewal, which only `Sec-Fetch-Mode: navigate` page loads and non-GET user actions cause (never polling or SSE GETs). A user action renews in `csrfProtection` (`src/web/csrf.ts`) once its token checks out, not in this middleware, which runs first: a request with a missing or wrong token, including a tokenless form POST that sends navigation headers, never renews, and a multipart form's `_csrf` field, parsed after this middleware, still counts. The renew logic is in `src/web/sessionRenewal.ts`, apart from `sessionLifetime.ts` so `csrf.ts` can import it without a cycle. `public/session-renew.js`, loaded by `partials/pwa-register.ejs` on every page, posts `/api/session/renew` when a resumed tab or PWA turns visible), and at most 7 days since login) → rate limiters (general/overlay/session; `streamdeckLimiter` is applied per-route instead. An OBS overlay's own requests (`isOverlayTraffic` in `src/web/overlayTraffic.ts`: event streams, file downloads, the shared overlay's reports) skip the general limiter and get `overlayTrafficLimiter`) → `res.locals.user`/csrfToken → feature routes (`mountRoutes` in `src/web/routes/index.ts`, which keeps their mount order) → 404 and error handlers. The general/session rate limiters run after session middleware deliberately — `sessionLimiter`'s key generator needs `req.session` populated.

**`GET /healthz`** answers once the web panel is listening, which `main()` reaches only after the DB ping, guild registry and bot startup. `deploy.sh` polls it after restarting the service, then checks the bot stays up for 30s; if either fails it rolls back to the previous build (see the README's "Deployment"). Keep it unauthenticated, ahead of the session and rate-limit middleware, and free of any detail beyond "ok".

Auth middleware (`src/web/middleware.ts`), applied in this order:
1. **`requireAuth`** — session check.
2. **`requireGuildContext`** — re-derives the user's access level from the DB for the active guild on every request. **Must run before any `requireAccessLevel` check** — skipping it leaves a stale or absent access level that could bypass a mod/manager/admin gate.
3. **`requireAccessLevel(level)`** factory → `requireMod`/`requireManager`/`requireAdmin`.
4. **`requireOwner`** — separate global super-admin check via `is_owner`, not part of the `AccessLevel` ladder.
5. **API keys** (`src/web/apiKeyAuth.ts`), for API routes that bypass session auth entirely. Every `/api/streamdeck` route spreads `...requireStreamdeckPermission('<permission>')` (authentication, the per-user limit, then the check) and every `/api/companion` route `...requireApiPermission('companion.events')`; `GET /api/key` and `POST /api/companion/token/revoke` (any key that still works may log itself out; an expired one gets `key_expired`) take `authenticateApiKey` alone. A new route goes in `src/web/routes/apiPermissions.test.ts`'s table, which fails without it. Server approval is checked separately, per route, by key id: a key made before the server last revoked its owner stays refused there.

**POST routes redirect to `?error=code`** on failure; GET reads it and passes it to EJS. Never render errors from a POST handler.

## Access Levels

0=User, 1=Mod (+voice), 2=Manager (+user list, streams/commands/counters/SFX), 3=Admin (full). Use `AccessLevel` const from `src/db/users.ts` — not raw numbers. Manager+ = ≥ 2.

**Custom Commands exception:** any user with a linked Twitch account can manage the commands on their own channel. They can add Twitch-only commands, edit/delete commands assigned to them alone, and remove themselves from shared ones. Mod+ manage the whole catalog: Discord/multi-Twitch flags, assignments and server overrides. The rules live in `src/web/routes/commandPermissions.ts`; the Mod+ catalog check, assignee lookup and new-entry assignee rule shared with Timers live in `src/web/routes/selfServiceAccess.ts`.

**Timers exception:** the same self-service model applies to Timers. A user with a linked Twitch account can add timers to their own channel, edit/toggle/delete timers assigned to them alone, and remove themselves from shared ones. Mod+ manage the whole catalog and its assignments. The rules live in `src/web/routes/timerPermissions.ts` (plus the shared `selfServiceAccess.ts`), and streamer writes go through the owner-checked `*OwnTimerCommand*` DB functions.

**Advanced Commands:** per-streamer and self-service only — no catalog, assignments or Mod+ override. Every route resolves the session user's (or the Stream Deck/companion key owner's) streamer record, and every DB function is scoped by `streamer_id`. The DB layer is `src/db/advancedCommand*.ts`, the runtime (gates, effects, companion acknowledgements and refunds) is `src/commands/advancedCommands/`, and the use ledger `advanced_command_usage` makes a refund happen at most once.

## Testing routes that touch files

CodeQL's "Missing rate limiting" rule flags an Express route handler that reads the file system when nothing rate-limits it, **in test files too**, and only CI runs CodeQL (a finding costs a push and a CI round). A test app whose handler reads files (`sendFile`, `createReadStream`, `fs.*`) puts a generous limiter in front of it, with the comment `sharedOverlayPreload.test.ts` has:

```ts
const testLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10_000, standardHeaders: false, legacyHeaders: false });
a.get('/videos/:filename', testLimiter, servePreloadVideo);
```
