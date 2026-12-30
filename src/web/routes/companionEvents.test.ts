import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

// Stub auth: tests drive it via the `x-test-discord-id` header instead of a real token,
// so SSE route behaviour can be exercised without re-testing requireApiPermission itself
// (that's covered in middleware.test.ts).
vi.mock('../../shared/config', () => ({
  COMPANION_MAX_SSE_PER_TOKEN: 3,
  COMPANION_MAX_SSE_PER_USER: 4,
  SSE_MAX_TOTAL_CONNECTIONS: 1000,
  // dashboardEvents.ts (imported here only for its RECENT_EVENTS_LIMIT constant) reads this
  // at module load time too.
  DASHBOARD_EVENTS_MAX_SSE_PER_STREAMER: 5,
}));

vi.mock('../apiKeyAuth', () => ({
  requireApiPermission: () => [(req: any, res: any, next: any) => {
    const id = req.headers['x-test-discord-id'];
    if (!id) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    req.apiKey = { id: Number(req.headers['x-test-key-id'] ?? 7), discordId: id, permissions: [], hash: `hash-${id}` };
    next();
  }],
}));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  getRecentStreamerEvents: vi.fn(),
  findCompanionKeyByHash: vi.fn(),
}));

import supertest from 'supertest';
import router, {
  pushCompanionEvent, disconnectCompanionConnections, disconnectCompanionKeys, MAX_SSE_CONNECTIONS_PER_TOKEN, MAX_SSE_CONNECTIONS_PER_USER, connections,
  hasCompanionConnection, connectedCompanionKeyIds,
} from './companionEvents';
import type { CompanionEvent } from '../../twitch/eventsub/twitchEventSubRuntime';
import { RECENT_EVENTS_LIMIT } from './dashboardEvents';
import { expectCompanionAcks, isFinalCompanionFailure } from '../../shared/companionAckRecipients';
import { waitFor } from '../../test-utils/waitFor';
import { getStreamerByDiscordId, getRecentStreamerEvents, findCompanionKeyByHash } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';

/** Builds a supertest-ready app: the companion events router with no body parser or session stub (auth is driven via a test header, see requireApiPermission mock above). */
function buildApp() {
  return buildTestApp({ router });
}

const sampleEvent: CompanionEvent = {
  type: 'channel_points_redemption',
  id: '17fa2df1-ad76-4804-bfa5-a40ef63efe63',
  rewardId: 'r1',
  rewardTitle: 'Test Reward',
  userLogin: 'viewer1',
  userName: 'Viewer1',
  userInput: '',
  ackRequired: false,
  redeemedAt: new Date().toISOString(),
};

beforeEach(() => {
  connections.clear();
  vi.clearAllMocks();
  vi.mocked(findCompanionKeyByHash).mockResolvedValue({ discordId: 'some-discord-id', expiresInSeconds: 3600 });
});

describe('GET /events — auth', () => {
  it('returns 401 when no token-derived discord ID is present', async () => {
    const res = await supertest(buildApp()).get('/events');
    expect(res.status).toBe(401);
  });
});

describe('GET /events — connection limit', () => {
  it('returns 429 when the user\'s slots are full', async () => {
    const dummies = new Set(Array.from({ length: MAX_SSE_CONNECTIONS_PER_USER }, () => ({}) as any));
    connections.set('user1', dummies);

    const res = await supertest(buildApp()).get('/events').set('x-test-discord-id', 'user1');
    expect(res.status).toBe(429);
  });

  it('accepts a connection when below the limit', async () => {
    const req = supertest(buildApp()).get('/events').set('x-test-discord-id', 'user1');
    const p = new Promise<{ status: number; close: () => void }>((resolve) => {
      req
        .buffer(false)
        .parse((_res, _cb) => {
          resolve({ status: _res.statusCode ?? 0, close: () => (_res as any).req.emit('close') });
          (_res as any).resume();
        })
        .end();
    });
    const { status, close } = await p;
    expect(status).toBe(200);
    close();
  });
});

describe('GET /events — keepalive ping and connection close cleanup', () => {
  /**
   * Opens an SSE connection and resolves once headers arrive, leaving the stream open.
   * @param discordId - Value sent via the `x-test-discord-id` header to drive the stubbed auth.
   * @returns The response status plus a `close()` callback that emits `'close'` on the
   * underlying request, so tests can release the connection (and its keepalive interval)
   * instead of leaving it open for the rest of the suite.
   */
  function connect(discordId: string) {
    const req = supertest(buildApp()).get('/events').set('x-test-discord-id', discordId);
    return new Promise<{ status: number; close: () => void }>((resolve) => {
      req
        .buffer(false)
        .parse((_res, _cb) => {
          resolve({ status: _res.statusCode ?? 0, close: () => (_res as any).req.emit('close') });
          (_res as any).resume();
        })
        .end();
    });
  }

  it('clears the interval and drops the connection when a keepalive ping write throws', async () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    const { status } = await connect('user1');
    expect(status).toBe(200);

    const keepaliveCallback = setIntervalSpy.mock.calls[0]![0] as () => void;
    const [res] = Array.from(connections.get('user1')!);
    res!.write = vi.fn(() => {
      throw new Error('client gone');
    });

    keepaliveCallback();

    expect(connections.has('user1')).toBe(false);
  });

  it('leaves other connections for the same discord ID intact when only one ping fails', async () => {
    const setIntervalSpy = vi.spyOn(global, 'setInterval');

    const { status: status1 } = await connect('user1');
    expect(status1).toBe(200);
    const keepaliveCallback1 = setIntervalSpy.mock.calls[0]![0] as () => void;
    const [deadRes] = Array.from(connections.get('user1')!);
    deadRes!.write = vi.fn(() => {
      throw new Error('client gone');
    });

    const { status: status2, close: close2 } = await connect('user1');
    expect(status2).toBe(200);

    keepaliveCallback1();

    const remaining = connections.get('user1');
    expect(remaining?.has(deadRes!)).toBe(false);
    expect(remaining?.size).toBe(1);

    close2();
  });

  it('removes the connection when the underlying request closes', async () => {
    const { status } = await connect('user1');
    expect(status).toBe(200);
    expect(connections.has('user1')).toBe(true);

    const [res] = Array.from(connections.get('user1')!);
    (res!.req as any).emit('close');

    expect(connections.has('user1')).toBe(false);
  });

  it('does nothing on close if the discord ID has already been removed from the map', async () => {
    const { status } = await connect('user1');
    expect(status).toBe(200);

    const [res] = Array.from(connections.get('user1')!);
    connections.delete('user1');

    expect(() => (res!.req as any).emit('close')).not.toThrow();
    expect(connections.has('user1')).toBe(false);
  });
});

describe('several keys on one user', () => {
  /** Opens a stream for one key; resolves with its status and a function that closes it. */
  function open(keyId: number) {
    const req = supertest(buildApp()).get('/events').set('x-test-discord-id', 'multi').set('x-test-key-id', String(keyId));
    return new Promise<{ status: number; close: () => void }>((resolve) => {
      req.buffer(false).parse((res: any) => {
        resolve({ status: res.statusCode ?? 0, close: () => (res as any).req.emit('close') });
        (res as any).resume();
      }).end();
    });
  }

  it('limits each key on its own, and all of a user\'s keys together', async () => {
    const streams = [];
    for (let i = 0; i < MAX_SSE_CONNECTIONS_PER_TOKEN; i++) streams.push(await open(1));

    const overKey = await supertest(buildApp()).get('/events').set('x-test-discord-id', 'multi').set('x-test-key-id', '1');
    expect(overKey.status).toBe(429);
    streams.push(await open(2));
    const overUser = await supertest(buildApp()).get('/events').set('x-test-discord-id', 'multi').set('x-test-key-id', '3');
    expect(overUser.status).toBe(429);
    expect(pushCompanionEvent('multi', sampleEvent)).toEqual([1, 2]);
    streams.forEach((s) => s.close());
  });

  it('refunds a failed event once the last other recipient disconnects', async () => {
    await open(1);
    await open(2);
    const onAllFailed = vi.fn();
    expectCompanionAcks('e1', 'multi', pushCompanionEvent('multi', sampleEvent), onAllFailed);
    isFinalCompanionFailure('e1', 1, 'no lamp');

    disconnectCompanionKeys('multi', [2]);
    await waitFor(() => expect(onAllFailed).toHaveBeenCalledWith('no lamp'));
    disconnectCompanionConnections('multi');
  });
});

describe('GET /events — post-connect token re-check', () => {
  /**
   * Extracts the `/events` route's actual handler (the last middleware in its stack, after
   * `requireApiPermission`) so it can be invoked directly with fully-controlled mock req/res —
   * avoids real-socket timing around the async post-connect `findCompanionKeyByHash` re-check.
   */
  function getEventsHandler(): (req: any, res: any) => Promise<void> {
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/events');
    const handlers = layer.route.stack;
    return handlers[handlers.length - 1].handle;
  }

  /** Builds a fake Express `res` covering the SSE-specific methods the route handler uses. */
  function makeSseRes() {
    return {
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      status: vi.fn().mockReturnThis(),
      on: vi.fn(),
    };
  }

  /** Builds a fake Express `req` with a `close`-event hook, plus a `triggerClose()` helper. */
  function makeSseReq(discordId: string, tokenHash: string) {
    let closeCb: (() => void) | undefined;
    return {
      req: {
        apiKey: { id: 7, discordId, permissions: [], hash: tokenHash },
        on: (event: string, cb: () => void) => {
          if (event === 'close') closeCb = cb;
        },
      },
      triggerClose: () => closeCb?.(),
    };
  }

  it('leaves the connection open when the exact presented token is still active', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue({ discordId: 'user1', expiresInSeconds: 3600 });
    const handler = getEventsHandler();
    const res = makeSseRes();
    const { req, triggerClose } = makeSseReq('user1', 'hash-a');

    await handler(req, res);

    expect(findCompanionKeyByHash).toHaveBeenCalledWith('hash-a');
    expect(res.end).not.toHaveBeenCalled();
    expect(connections.get('user1')?.has(res as any)).toBe(true);

    triggerClose();
  });

  it('ends an open connection once its key expires', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(findCompanionKeyByHash)
        .mockResolvedValueOnce({ discordId: 'user1', expiresInSeconds: 60 })
        .mockResolvedValue(null);
      const res = makeSseRes();
      const { req, triggerClose } = makeSseReq('user1', 'hash-a');

      await getEventsHandler()(req, res);
      expect(res.end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(61_000);

      expect(res.end).toHaveBeenCalledOnce();
      triggerClose(); // res.end() is mocked, so it doesn't emit 'close' itself
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the connection when the token was revoked in the gap between auth and admission', async () => {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue(null);
    const handler = getEventsHandler();
    const res = makeSseRes();
    const { req, triggerClose } = makeSseReq('user1', 'hash-a');

    await handler(req, res);

    expect(res.end).toHaveBeenCalled();
    triggerClose(); // clears the 25s keepalive interval so it doesn't leak into other tests — res.end() is mocked here, so it doesn't itself emit 'close'
  });

  it('ends the connection when the old token was revoked even though the user has since issued a new one', async () => {
    // The connection was authenticated with hash-old. By the time this re-check runs, hash-old
    // has been revoked and a *different* token (hash-new) is now the user's active one —
    // findCompanionKeyByHash('hash-old') correctly returns null rather than "yes, this
    // discord ID has some active token."
    vi.mocked(findCompanionKeyByHash).mockResolvedValue(null);
    const handler = getEventsHandler();
    const res = makeSseRes();
    const { req, triggerClose } = makeSseReq('user1', 'hash-old');

    await handler(req, res);

    expect(findCompanionKeyByHash).toHaveBeenCalledWith('hash-old');
    expect(res.end).toHaveBeenCalled();
    triggerClose();
  });

  it('fails closed (ends the connection) when the re-check itself errors', async () => {
    vi.mocked(findCompanionKeyByHash).mockRejectedValue(new Error('db down'));
    const handler = getEventsHandler();
    const res = makeSseRes();
    const { req, triggerClose } = makeSseReq('user1', 'hash-a');

    await expect(handler(req, res)).resolves.toBeUndefined();

    expect(res.end).toHaveBeenCalled();
    triggerClose();
  });
});

describe('pushCompanionEvent', () => {
  it('writes the event payload to all connected clients for the given discord ID', () => {
    const res = { write: vi.fn() } as any;
    connections.set('user1', new Set([res]));

    pushCompanionEvent('user1', sampleEvent);

    expect(res.write).toHaveBeenCalledWith(`data: ${JSON.stringify(sampleEvent)}\n\n`);
  });

  it('does not deliver events to a different discord ID', () => {
    const resA = { write: vi.fn() } as any;
    const resB = { write: vi.fn() } as any;
    connections.set('userA', new Set([resA]));
    connections.set('userB', new Set([resB]));

    pushCompanionEvent('userA', sampleEvent);

    expect(resA.write).toHaveBeenCalled();
    expect(resB.write).not.toHaveBeenCalled();
  });

  it('removes dead connections that throw on write', () => {
    const deadRes = { write: vi.fn(() => { throw new Error('client gone'); }) } as any;
    const liveRes = { write: vi.fn() } as any;
    connections.set('user1', new Set([deadRes, liveRes]));

    pushCompanionEvent('user1', sampleEvent);

    expect(connections.get('user1')?.has(deadRes)).toBe(false);
    expect(connections.get('user1')?.has(liveRes)).toBe(true);
  });

  it('removes the discord ID entry entirely once all its connections are dead', () => {
    const deadRes = { write: vi.fn(() => { throw new Error('client gone'); }) } as any;
    connections.set('user1', new Set([deadRes]));

    pushCompanionEvent('user1', sampleEvent);

    expect(connections.has('user1')).toBe(false);
  });

  it('is a no-op when no clients are connected for the discord ID', () => {
    expect(() => pushCompanionEvent('nobody', sampleEvent)).not.toThrow();
  });
});

describe('hasCompanionConnection', () => {
  it('is true only while the user has at least one open connection', () => {
    connections.delete('hc-user');
    expect(hasCompanionConnection('hc-user')).toBe(false);
    connections.set('hc-user', new Set());
    expect(hasCompanionConnection('hc-user')).toBe(false);
    connections.set('hc-user', new Set([{} as any]));
    expect(hasCompanionConnection('hc-user')).toBe(true);
    connections.delete('hc-user');
  });
});

describe('disconnectCompanionConnections', () => {
  it('ends every open connection for the given discord ID', () => {
    const resA = { end: vi.fn() } as any;
    const resB = { end: vi.fn() } as any;
    connections.set('user1', new Set([resA, resB]));

    disconnectCompanionConnections('user1');

    expect(resA.end).toHaveBeenCalled();
    expect(resB.end).toHaveBeenCalled();
  });

  it('does not end connections for a different discord ID', () => {
    const resA = { end: vi.fn() } as any;
    const resB = { end: vi.fn() } as any;
    connections.set('userA', new Set([resA]));
    connections.set('userB', new Set([resB]));

    disconnectCompanionConnections('userA');

    expect(resA.end).toHaveBeenCalled();
    expect(resB.end).not.toHaveBeenCalled();
  });

  it('is a no-op when no clients are connected for the discord ID', () => {
    expect(() => disconnectCompanionConnections('nobody')).not.toThrow();
  });

  it('logs and continues when one connection throws on end()', () => {
    const throwing = { end: vi.fn(() => { throw new Error('already destroyed'); }) } as any;
    const live = { end: vi.fn() } as any;
    connections.set('user1', new Set([throwing, live]));

    expect(() => disconnectCompanionConnections('user1')).not.toThrow();

    expect(throwing.end).toHaveBeenCalled();
    expect(live.end).toHaveBeenCalled();
  });
});

describe('GET /events/recent', () => {
  it('returns 401 when no token-derived discord ID is present', async () => {
    const res = await supertest(buildApp()).get('/events/recent');
    expect(res.status).toBe(401);
  });

  it('returns an empty events array when the discord ID has no linked streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await supertest(buildApp()).get('/events/recent').set('x-test-discord-id', 'user1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, events: [] });
    expect(getRecentStreamerEvents).not.toHaveBeenCalled();
  });

  it('sends Cache-Control: no-store, since the response is identity-scoped activity data', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123 } as any);
    vi.mocked(getRecentStreamerEvents).mockResolvedValue([]);
    const res = await supertest(buildApp()).get('/events/recent').set('x-test-discord-id', 'user1');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns 500 (and logs) when getStreamerByDiscordId rejects', async () => {
    vi.mocked(getStreamerByDiscordId).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).get('/events/recent').set('x-test-discord-id', 'user1');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false });
  });

  it('returns 500 (and logs) when getRecentStreamerEvents rejects', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123 } as any);
    vi.mocked(getRecentStreamerEvents).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).get('/events/recent').set('x-test-discord-id', 'user1');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false });
  });

  it('returns activity events mapped to the companion shape, filtering out redemption and raffle payout failure rows', async () => {
    const occurredAt = new Date('2026-07-17T12:00:00Z');
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123 } as any);
    vi.mocked(getRecentStreamerEvents).mockResolvedValue([
      { id: 42, eventType: 'raid', displayName: 'raider1', detail: '12 viewers', occurredAt },
      { id: 43, eventType: 'redemption', displayName: 'redeemer1', detail: 'Cool Reward', occurredAt },
      { id: 44, eventType: 'raffle_payout_failed', displayName: 'winner1', detail: "50 points couldn't be added", occurredAt },
    ]);

    const res = await supertest(buildApp()).get('/events/recent').set('x-test-discord-id', 'user1');

    expect(res.status).toBe(200);
    expect(getRecentStreamerEvents).toHaveBeenCalledWith(123, RECENT_EVENTS_LIMIT);
    expect(res.body).toEqual({
      ok: true,
      events: [{ type: 'raid', id: 42, displayName: 'raider1', detail: '12 viewers', occurredAt: occurredAt.toISOString() }],
    });
  });
});

describe('disconnectCompanionKeys', () => {
  /** Opens a real stream for a key through the route handler, and returns its response. */
  async function open(discordId: string, keyId: number) {
    vi.mocked(findCompanionKeyByHash).mockResolvedValue({ discordId, expiresInSeconds: 3600 });
    const stack = (router as any).stack.find((l: any) => l.route?.path === '/events').route.stack;
    let close = (): void => {};
    const res = { setHeader: vi.fn(), flushHeaders: vi.fn(), write: vi.fn(), end: vi.fn(() => close()), status: vi.fn().mockReturnThis(), on: vi.fn() };
    const req = {
      apiKey: { id: keyId, discordId, permissions: [], hash: 'h' },
      on: (event: string, cb: () => void) => { if (event === 'close') close = cb; },
    };
    await stack[stack.length - 1].handle(req, res);
    return res;
  }

  it('ends only the streams of the keys named, for that owner', async () => {
    const first = await open('owner', 1);
    const second = await open('owner', 2);
    const other = await open('someone-else', 1);

    disconnectCompanionKeys('owner', [1]);

    expect(first.end).toHaveBeenCalled();
    expect(second.end).not.toHaveBeenCalled();
    expect(other.end).not.toHaveBeenCalled();
    second.end();
    other.end();
  });

  it('closes nothing for a key id that belongs to another user', async () => {
    const stream = await open('owner', 3);

    disconnectCompanionKeys('intruder', [3]);

    expect(stream.end).not.toHaveBeenCalled();
    stream.end();
  });

  it('carries on when one connection throws on end()', async () => {
    const throwing = await open('owner', 4);
    const live = await open('owner', 5);
    const close = throwing.end.getMockImplementation()!;
    throwing.end.mockImplementationOnce(() => { throw new Error('already destroyed'); });

    disconnectCompanionKeys('owner', [4, 5]);

    expect(live.end).toHaveBeenCalled();
    close();
  });
});

describe('connectedCompanionKeyIds', () => {
  it('names each key with an open stream once', async () => {
    const app = buildApp();
    const server = app.listen(0);
    const { port } = server.address() as { port: number };
    const open = (user: string, keyId: string) => fetch(`http://127.0.0.1:${port}/events`, {
      headers: { 'x-test-discord-id': user, 'x-test-key-id': keyId },
    });
    try {
      await Promise.all([open('a', '1'), open('a', '1'), open('a', '2'), open('b', '3')]);

      expect(connectedCompanionKeyIds().sort()).toEqual([1, 2, 3]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
