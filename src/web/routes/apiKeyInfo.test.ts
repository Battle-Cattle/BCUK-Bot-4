import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../db', () => ({ findActiveKeyByHash: vi.fn(), touchApiKeys: vi.fn(), getApiKeyDetails: vi.fn(), getApiKeyServers: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => mockLogger() }));
vi.mock('../../shared/rateLimitLog', () => ({ recordRateLimitedPath: vi.fn() }));

import router from './apiKeyInfo';
import { findActiveKeyByHash, getApiKeyDetails, getApiKeyServers, touchApiKeys } from '../../db';
import { generalLimiterSkip, preSessionLimiterSkip, sessionLimiterSkip } from '../rateLimits';

function app() {
  const a = express();
  a.use('/api', router);
  return a;
}

const get = () => request(app()).get('/api/key').set('Authorization', 'Bearer tok');
const server = { guildId: 'g1', name: 'One', status: 'approved' as const, regenerateRequired: false };

beforeEach(() => {
  vi.mocked(findActiveKeyByHash).mockReset().mockResolvedValue({ expired: false, stale: false, expiresInSeconds: 3600, id: 7, discordId: '42', permissions: ['sfx.play'] });
  vi.mocked(getApiKeyDetails).mockReset().mockResolvedValue({ name: 'Stream Deck', ownerName: 'Sam', expiresAt: new Date('2027-03-28T10:00:00Z') });
  vi.mocked(getApiKeyServers).mockReset().mockResolvedValue([server]);
  vi.mocked(touchApiKeys).mockReset().mockResolvedValue();
});

describe('GET /api/key', () => {
  it('describes the calling key, uncached', async () => {
    const res = await get();

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      ok: true, name: 'Stream Deck', permissions: ['sfx.play'], expiresAt: '2027-03-28T10:00:00.000Z',
      owner: { displayName: 'Sam' }, servers: [server],
    });
    expect(getApiKeyDetails).toHaveBeenCalledWith(7, createHash('sha256').update('tok').digest('hex'));
    expect(getApiKeyServers).toHaveBeenCalledWith(7);
  });

  it('writes this use before reading the expiry, and reports the stored one when the write fails', async () => {
    vi.mocked(touchApiKeys).mockRejectedValue(new Error('db down'));

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body.expiresAt).toBe('2027-03-28T10:00:00.000Z');
    expect(touchApiKeys).toHaveBeenCalledWith([7]);
    expect(getApiKeyDetails).toHaveBeenCalledOnce();
    // Both `!`: each mock has a call, as asserted just above.
    expect(vi.mocked(touchApiKeys).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(getApiKeyDetails).mock.invocationCallOrder[0]!);
  });

  it('answers a key with no permissions too', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue({ expired: false, stale: false, expiresInSeconds: 3600, id: 8, discordId: '42', permissions: [] });

    expect((await get()).status).toBe(200);
  });

  it('answers an unknown key with the bearer 401, uncached', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue(null);

    const res = await get();

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error: 'Unauthorized' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('tells an app its key has expired, without reading anything about it', async () => {
    vi.mocked(findActiveKeyByHash).mockResolvedValue({ expired: true });

    const res = await get();

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ ok: false, error: 'key_expired' });
    expect(getApiKeyDetails).not.toHaveBeenCalled();
  });

  it('answers 401 when the key is revoked or regenerated between authentication and the read', async () => {
    vi.mocked(getApiKeyDetails).mockResolvedValue(null);

    expect((await get()).status).toBe(401);
  });

  it('answers 500 when the read fails', async () => {
    vi.mocked(getApiKeyServers).mockRejectedValue(new Error('db down'));

    const res = await get();

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'Internal server error' });
  });
});

describe('the IP and session limiters', () => {
  const at = (path: string) => ({ path, headers: {}, session: { user: {} }, method: 'GET' }) as any;
  const anonymous = (path: string) => ({ path, headers: {}, method: 'GET' }) as any;

  it('leave /api/key to its own limiter', () => {
    expect(generalLimiterSkip(anonymous('/api/key'))).toBe(true);
    expect(preSessionLimiterSkip(anonymous('/api/key'))).toBe(true);
    expect(sessionLimiterSkip(at('/api/key'))).toBe(true);
  });

  it.each(['/api/key/', '/api/KEY'])('leave %s, which reaches the same route, to it too', (path) => {
    expect(generalLimiterSkip(anonymous(path))).toBe(true);
    expect(preSessionLimiterSkip(anonymous(path))).toBe(true);
    expect(sessionLimiterSkip(at(path))).toBe(true);
  });

  it('still count other methods on /api/key, which never reach its limiter', () => {
    expect(generalLimiterSkip({ ...anonymous('/api/key'), method: 'POST' })).toBe(false);
  });

  it('still count the panel routes under /api', () => {
    expect(generalLimiterSkip(anonymous('/api/keys'))).toBe(false);
    expect(preSessionLimiterSkip(anonymous('/api/keys'))).toBe(false);
    expect(sessionLimiterSkip(at('/api/keys'))).toBe(false);
  });
});
