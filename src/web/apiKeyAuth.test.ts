import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { mockLogger } from '../test-utils/loggerMock';

vi.mock('../db', () => ({ findActiveKeyByHash: vi.fn(), touchApiKeys: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLogger() }));
vi.mock('../shared/rateLimitLog', () => ({ recordRateLimitedPath: vi.fn() }));

import { authenticateApiKey, requireApiPermission, requireStreamdeckPermission } from './apiKeyAuth';
import { findActiveKeyByHash, touchApiKeys } from '../db';
import type { ApiPermission } from '../shared/apiPermissions';

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const keyWith = (discordId: string, permissions: ApiPermission[], stale = false) =>
  ({ expired: false as const, stale, expiresInSeconds: 3600, id: 1, discordId, permissions });

function app() {
  const a = express();
  a.get('/sfx', ...requireStreamdeckPermission('sfx.play'), (req, res) => { res.json(req.apiKey); });
  a.get('/voice', ...requireStreamdeckPermission('voice.control'), (_req, res) => { res.json({ ok: true }); });
  a.get('/commands', ...requireApiPermission('commands.trigger', 'commands.manage'), (_req, res) => { res.json({ ok: true }); });
  a.get('/any', authenticateApiKey, (_req, res) => { res.json({ ok: true }); });
  return a;
}

const get = (path: string, header?: string) => {
  const req = request(app()).get(path);
  return header === undefined ? req : req.set('Authorization', header);
};

beforeEach(() => {
  vi.mocked(findActiveKeyByHash).mockReset();
  vi.mocked(touchApiKeys).mockReset().mockResolvedValue();
});

describe('authenticateApiKey', () => {
  it.each([undefined, 'Basic abc', 'Bearer', 'Bearertoken'])('answers 401 for the header %s without a lookup', async (header) => {
    const res = await get('/any', header);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error: 'Unauthorized' });
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it('answers 401 for an unknown or revoked key', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(null);

    expect((await get('/sfx', 'Bearer nope')).status).toBe(401);
  });

  it.each(['Bearer tok', 'bearer tok', 'BEARER tok'])('looks the key up by its hash whatever the scheme\'s case (%s, #923)', async (header) => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('case-user', ['sfx.play']));

    const res = await get('/sfx', header);

    expect(findActiveKeyByHash).toHaveBeenCalledWith(hashOf('tok'));
    expect(res.body).toEqual({ id: 1, discordId: 'case-user', permissions: ['sfx.play'], hash: hashOf('tok') });
  });

  it('lets a key with no permissions through', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('bare-user', []));

    expect((await get('/any', 'Bearer tok')).status).toBe(200);
  });

  it('answers 401 key_expired for an expired key, without recording a use', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue({ expired: true });

    const res = await get('/any', 'Bearer tok');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error: 'key_expired' });
    expect(touchApiKeys).not.toHaveBeenCalled();
  });

  it('marks an expired key\'s 401, so the failure limiters don\'t count it', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValueOnce({ expired: true }).mockResolvedValueOnce(null);
    const marks: unknown[] = [];
    const a = express();
    a.get('/any', (_req, res, next) => { res.on('finish', () => marks.push(res.locals.apiKeyExpired)); next(); }, authenticateApiKey);

    await request(a).get('/any').set('Authorization', 'Bearer old');
    await request(a).get('/any').set('Authorization', 'Bearer guess');

    expect(marks).toEqual([true, undefined]);
  });

  it.each([[true, 1], [false, 0]])('records the use of a key whose last one is stale (%s)', async (stale, writes) => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('use-user', [], stale));

    expect((await get('/any', 'Bearer tok')).status).toBe(200);
    expect(touchApiKeys).toHaveBeenCalledTimes(writes);
  });

  it('does not wait for, or fail on, the write of the use', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('slow-user', [], true));
    vi.mocked(touchApiKeys).mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(new Error('db down'));

    expect((await get('/any', 'Bearer tok')).status).toBe(200);
    expect((await get('/any', 'Bearer tok')).status).toBe(200);
  });

  it('answers 500 when the lookup fails', async () => {
    vi.mocked(findActiveKeyByHash).mockRejectedValue(new Error('db down'));

    const res = await get('/any', 'Bearer tok');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'Internal server error' });
  });
});

describe('permission checks', () => {
  it('refuses a key without the permission with 403, naming it', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('refused-user', ['companion.events']));

    const res = await get('/sfx', 'Bearer tok');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ ok: false, error: 'missing_permission', permission: 'sfx.play' });
  });

  it.each(['commands.trigger', 'commands.manage'] as const)('accepts either listed permission (%s)', async (permission) => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('either-user', [permission]));

    expect((await get('/commands', 'Bearer tok')).status).toBe(200);
  });

  it('names the first listed permission when a key holds neither', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('neither-user', []));

    expect((await get('/commands', 'Bearer tok')).body.permission).toBe('commands.trigger');
  });
});

describe('a key holding both kinds of permission', () => {
  it('reaches Stream Deck and companion routes', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('both-user', ['sfx.play', 'companion.events']));
    const a = app();
    a.get('/companion', ...requireApiPermission('companion.events'), (_req, res) => { res.json({ ok: true }); });

    for (const path of ['/sfx', '/companion']) {
      expect((await request(a).get(path).set('Authorization', 'Bearer tok')).status, path).toBe(200);
    }
  });
});

describe('per-user Stream Deck rate limit', () => {
  it('is not spent by a key that lacks the route\'s permission', async () => {
    const a = app();
    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('refused-user', ['companion.events']));
    for (let i = 0; i < 121; i++) await request(a).get('/sfx').set('Authorization', 'Bearer companion');

    vi.mocked(findActiveKeyByHash).mockResolvedValue(keyWith('refused-user', ['sfx.play']));

    expect((await request(a).get('/sfx').set('Authorization', 'Bearer deck')).status).toBe(200);
  });

  it('is shared by two keys of one user across routes, and not by another user', async () => {
    vi.mocked(findActiveKeyByHash).mockImplementation(async (hash) => ({
      expired: false as const,
      stale: false, expiresInSeconds: 3600,
      id: hash === hashOf('second') ? 2 : 1,
      discordId: hash === hashOf('other') ? 'other-user' : 'limited-user',
      permissions: ['sfx.play', 'voice.control'],
    }));
    const shared = app();
    const call = (path: string, token: string) => request(shared).get(path).set('Authorization', `Bearer ${token}`);
    for (let i = 0; i < 60; i += 1) {
      expect((await call('/sfx', 'first')).status).toBe(200);
      expect((await call('/voice', 'second')).status).toBe(200);
    }

    expect((await call('/sfx', 'first')).status).toBe(429);
    expect((await call('/voice', 'second')).status).toBe(429);
    expect((await call('/sfx', 'other')).status).toBe(200);
  });
});
