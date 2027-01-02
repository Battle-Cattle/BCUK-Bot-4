// Every API key route and the permission it takes. A route added without one, or with another,
// fails here: the table below must list it.
import { describe, it, expect, vi } from 'vitest';
import express, { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { mockLogger } from '../../test-utils/loggerMock';

// The real routes are mounted, so the config they import needs its required settings.
vi.hoisted(() => {
  for (const name of ['DISCORD_TOKEN', 'TWITCH_USERNAME', 'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'DB_USER', 'DB_PASSWORD',
    'DB_NAME', 'SESSION_SECRET', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET']) process.env[name] ??= 'test-value-long-enough-for-a-session-secret';
  process.env.DISCORD_CALLBACK_URL = 'http://localhost/auth/discord/callback';
});
vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  findActiveKeyByHash: vi.fn(async () => ({ expired: false, stale: false, expiresInSeconds: 3600, id: 1, discordId: '42', permissions: [] })),
  getApiKeyDetails: vi.fn(async () => ({ name: 'Stream Deck', ownerName: null, expiresAt: new Date() })),
  getApiKeyServers: vi.fn(async () => []),
  touchApiKeys: vi.fn(async () => {}),
  createApiKey: vi.fn(),
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => mockLogger() }));
vi.mock('../../shared/rateLimitLog', () => ({ recordRateLimitedPath: vi.fn() }));

import { mountRoutes } from './index';
import { createApiKey } from '../../db';
import { ACCEPTED_PERMISSIONS, type PermissionCheck } from '../apiKeyAuth';
import { streamdeckUserLimiter } from '../rateLimits';

/**
 * The routes with no permission check: the code exchange is how an app gets a key, and any
 * active key may log itself out (authenticated in companionAuth.test.ts).
 */
const NO_KEY = ['POST /api/companion/oauth/token', 'POST /api/companion/token/revoke'];

const EXPECTED: Record<string, string[]> = {
  'GET /api/streamdeck/sfx': ['sfx.play'],
  'POST /api/streamdeck/sfx': ['sfx.play'],
  'GET /api/streamdeck/voice/channels': ['voice.control'],
  'POST /api/streamdeck/voice/join': ['voice.control'],
  'POST /api/streamdeck/voice/leave': ['voice.control'],
  'GET /api/streamdeck/advanced-commands': ['commands.trigger', 'commands.manage'],
  'POST /api/streamdeck/advanced-commands/trigger': ['commands.trigger'],
  'POST /api/streamdeck/advanced-commands/enabled': ['commands.manage'],
  'POST /api/streamdeck/raffle': ['raffle.start'],
  'POST /api/streamdeck/clip': ['clips.create'],
  'GET /api/streamdeck/shared-videos': ['videos.play'],
  'POST /api/streamdeck/shared-videos/trigger': ['videos.play'],
  'GET /api/companion/events': ['companion.events'],
  'GET /api/companion/events/recent': ['companion.events'],
  'GET /api/companion/rewards': ['companion.events'],
  'POST /api/companion/rewards/ack': ['companion.events'],
  'POST /api/companion/rewards/progress': ['companion.events'],
  'GET /api/companion/commands': ['companion.events'],
  'POST /api/companion/commands/ack': ['companion.events'],
  'POST /api/companion/commands/progress': ['companion.events'],
};

interface FoundRoute { route: string; handlers: unknown[] }

/** Every route on a router and the routers nested in it, with the path it is mounted at. */
function routesOf(prefix: string, handler: any): FoundRoute[] {
  return (handler.stack ?? []).flatMap((layer: any) => {
    if (layer.route) {
      const path = `${prefix}${layer.route.path}`.replace('//', '/');
      return Object.keys(layer.route.methods).map((method) => ({
        route: `${method.toUpperCase()} ${path}`,
        handlers: layer.route.stack.map((l: any) => l.handle),
      }));
    }
    // Express keeps no mount path on a nested layer, so a nested router mounted on a path couldn't be listed.
    if (layer.handle.stack && !layer.slash) throw new Error(`Cannot list a router nested on a path under ${prefix}`);
    return routesOf(prefix, layer.handle);
  });
}

/** Every route `mountRoutes` adds under the API key prefixes. */
function apiKeyRoutes(): FoundRoute[] {
  const found: FoundRoute[] = [];
  const passThrough: RequestHandler = (_req, _res, next) => next();
  mountRoutes({
    use: (path: string, ...handlers: unknown[]) => {
      for (const handler of handlers) found.push(...routesOf(path, handler));
    },
  } as any, { streamdeckLimiter: passThrough });
  return found.filter(({ route }) => / \/api\/(streamdeck|companion)(\/|$)/.test(route));
}

const checkOf = (handlers: unknown[]) => handlers.findIndex((h) => (h as Partial<PermissionCheck>)[ACCEPTED_PERMISSIONS] !== undefined);
const routes = apiKeyRoutes();
const keyRoutes = routes.filter(({ route }) => !NO_KEY.includes(route));

describe('API key routes', () => {
  it('each require the listed permission, checked before the handler', () => {
    const required = Object.fromEntries(keyRoutes.map(({ route, handlers }) => {
      const at = checkOf(handlers);
      const check = handlers[at] as PermissionCheck | undefined;
      return [route, at >= 0 && at < handlers.length - 1 ? check![ACCEPTED_PERMISSIONS] : null];
    }));

    expect(required).toEqual(EXPECTED);
    expect(routes.map((r) => r.route).filter((r) => NO_KEY.includes(r))).toEqual(NO_KEY);
  });

  it('count against the per-user limit on every Stream Deck route', () => {
    for (const { route, handlers } of keyRoutes.filter((r) => / \/api\/streamdeck(\/|$)/.test(r.route))) {
      expect(handlers.indexOf(streamdeckUserLimiter), route).toBeGreaterThanOrEqual(0);
    }
  });

  it.each(Object.keys(EXPECTED))('%s refuses a key without the permission', async (route) => {
    const { handlers } = keyRoutes.find((r) => r.route === route)!;
    const [method, path] = route.split(' ') as [string, string];
    const app = express();
    const router = Router();
    router[method === 'GET' ? 'get' : 'post'](path, ...(handlers as RequestHandler[]));
    app.use(router);

    const res = await request(app)[method === 'GET' ? 'get' : 'post'](path).set('Authorization', 'Bearer tok');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'missing_permission', permission: EXPECTED[route]![0] });
  });
});

describe('GET /api/key among the other routes', () => {
  it('takes a Bearer key with no session, ahead of the panel\'s /api routes', async () => {
    const app = express();
    mountRoutes(app, { streamdeckLimiter: (_req, _res, next) => next() });

    const res = await request(app).get('/api/key').set('Authorization', 'Bearer tok');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, name: 'Stream Deck' });
  });
});

describe('the panel\'s key forms', () => {
  it('make no key for a request carrying only a Bearer key', async () => {
    const app = express();
    app.use((req, _res, next) => { req.session = {} as typeof req.session; next(); });
    mountRoutes(app, { streamdeckLimiter: (_req, _res, next) => next() });

    const res = await request(app).post('/api-keys/create').set('Authorization', 'Bearer tok')
      .type('form').send({ name: 'Mine', permissions: 'sfx.play', inactivity_days: '30', create_marker: '0' });

    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/login/);
    expect(createApiKey).not.toHaveBeenCalled();
  });
});
