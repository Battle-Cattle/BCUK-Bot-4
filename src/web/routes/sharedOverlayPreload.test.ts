import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { Readable } from 'stream';
import type { AddressInfo } from 'net';
import { mockLogger } from '../../test-utils/loggerMock';
import { waitFor } from '../../test-utils/waitFor';

const dir = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/shared-preload-${process.pid}-${Date.now()}`);
const getSharedVideoDigest = vi.hoisted(() => vi.fn());
vi.mock('../../db', () => ({ getSharedVideoDigest: (...a: unknown[]) => getSharedVideoDigest(...a) }));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
// 16 KB/s: the bucket holds one 16 KB slice, so the 400 KB file takes ~25s (slow enough to hold a
// preload open) while a test that drains the bucket leaves the next small read only ~60ms of refill
// to wait for, not the ~1s a 1 KB/s budget would.
vi.mock('../../shared/config', () => ({ OVERLAY_FOLDER: dir, SHARED_OVERLAY_PRELOAD_KB_PER_SECOND: 16 }));

import express from 'express';
import { rateLimit } from 'express-rate-limit';
import supertest from 'supertest';
import { servePreloadVideo, parseByteRange, preloadBudget, openPreloadCount } from './sharedOverlayPreload';

const content = Buffer.from(Array.from({ length: 1000 }, (_v, i) => i % 251));

beforeAll(() => {
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shared', 'small.webm'), content);
  fs.writeFileSync(path.join(dir, 'shared', 'empty.webm'), '');
  fs.writeFileSync(path.join(dir, 'shared', 'big.webm'), Buffer.alloc(400 * 1024, 1));
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { getSharedVideoDigest.mockReset(); getSharedVideoDigest.mockResolvedValue(null); });

// A generous limiter in front of the handler, as route handlers that read files are expected to have
// one (the real route sits behind the app's limiters); it never trips in these tests.
const testLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10_000, standardHeaders: false, legacyHeaders: false });
const app = () => {
  const a = express();
  a.get('/videos/:filename', testLimiter, servePreloadVideo);
  return a;
};
const get = (name: string, range?: string, headers: Record<string, string> = {}) => {
  const req = supertest(app()).get(`/videos/${name}`).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  return range ? req.set({ Range: range, ...headers }) : req.set(headers);
};

describe('parseByteRange', () => {
  it.each([
    [undefined, null],
    ['bytes=10-19', { start: 10, end: 19 }],
    ['bytes=990-', { start: 990, end: 999 }],
    ['bytes=-5', { start: 995, end: 999 }],
    ['bytes=0-99999', { start: 0, end: 999 }],
    ['bytes=-5000', { start: 0, end: 999 }],
  ])('parses %s', (header, expected) => {
    expect(parseByteRange(header, 1000)).toEqual(expected);
  });

  it.each(['bytes=5000-', 'bytes=20-10', 'bytes=-', 'bytes=0-1,3-4', 'items=0-1', 'bytes=a-b'])('rejects %s', (header) => {
    expect(parseByteRange(header, 1000)).toBe('invalid');
  });
});

describe('servePreloadVideo', () => {
  it('sends the whole file with range headers when no Range is asked for', async () => {
    const res = await get('small.webm');
    expect(res.status).toBe(200);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-length']).toBe('1000');
    expect(res.headers['content-type']).toBe('video/webm');
    expect(Buffer.from(res.body).equals(content)).toBe(true);
  });

  it('returns exactly the requested bytes for a range', async () => {
    const res = await get('small.webm', 'bytes=10-19');
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 10-19/1000');
    expect(res.headers['content-length']).toBe('10');
    expect(Buffer.from(res.body).equals(content.subarray(10, 20))).toBe(true);
  });

  it('supports open-ended and suffix ranges', async () => {
    expect(Buffer.from((await get('small.webm', 'bytes=990-')).body).equals(content.subarray(990))).toBe(true);
    expect(Buffer.from((await get('small.webm', 'bytes=-5')).body).equals(content.subarray(995))).toBe(true);
  });

  it('answers 416 with the size for an unsatisfiable range', async () => {
    const res = await get('small.webm', 'bytes=5000-');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */1000');
  });

  it('sends an empty file as an empty 200', async () => {
    const res = await get('empty.webm');
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('0');
  });

  it('answers 404 when the file vanishes between the checks and reading its size', async () => {
    const stat = vi.spyOn(fs.promises, 'stat').mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect((await get('small.webm')).status).toBe(404);
    stat.mockRestore();
  });

  it('refuses unsafe or unsupported names and 404s a missing file', async () => {
    expect((await get('..%2Fsmall.webm')).status).toBe(400);
    expect((await get('small.mp4')).status).toBe(400);
    expect((await get('missing.webm')).status).toBe(404);
  });

  it('stops reading and gives up its share of the budget when the client goes away', async () => {
    const server = http.createServer(app());
    await new Promise<void>((resolve) => { server.listen(0, resolve); });
    const { port } = server.address() as AddressInfo;
    const received = await new Promise<number>((resolve) => {
      const req = http.get({ port, path: '/videos/big.webm' }, (res) => {
        let bytes = 0;
        res.on('data', (c: Buffer) => {
          bytes += c.length;
          if (bytes > 0) { req.destroy(); resolve(bytes); }
        });
      });
      req.on('error', () => {});
    });
    expect(received).toBeGreaterThan(0);
    await waitFor(() => { expect(preloadBudget.pending()).toBe(0); });
    await waitFor(() => { expect(openPreloadCount()).toBe(0); });
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  });
});

describe('servePreloadVideo — open preloads per IP (#1006)', () => {
  /** The handler behind `trust proxy`, so each request can say which client IP it comes from. */
  const proxiedApp = () => {
    const a = express();
    a.set('trust proxy', true);
    a.get('/videos/:filename', testLimiter, servePreloadVideo);
    return a;
  };

  /** Starts a (slow, budget-limited) download of big.webm from `ip`, without waiting for any bytes. */
  function openSlowDownload(port: number, ip: string): http.ClientRequest {
    const req = http.get({ port, path: '/videos/big.webm', headers: { 'X-Forwarded-For': ip } }, (res) => { res.resume(); });
    req.on('error', () => {});
    return req;
  }

  it('refuses a third concurrent preload from one IP with 429, allows another IP, and frees the slot when one closes', async () => {
    const server = http.createServer(proxiedApp());
    await new Promise<void>((resolve) => { server.listen(0, resolve); });
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const open: http.ClientRequest[] = [];
    try {
      open.push(openSlowDownload(port, '203.0.113.1'), openSlowDownload(port, '203.0.113.1'));
      await waitFor(() => { expect(openPreloadCount()).toBe(2); });

      const refused = await supertest(base).get('/videos/small.webm').set('X-Forwarded-For', '203.0.113.1');
      expect(refused.status).toBe(429);
      expect(refused.headers['retry-after']).toBe('10');
      expect(openPreloadCount()).toBe(2);

      // Another client's preloads don't count against the first one's.
      open.push(openSlowDownload(port, '203.0.113.2'));
      await waitFor(() => { expect(openPreloadCount()).toBe(3); });

      // Closing one of the first client's downloads gives it a slot back.
      open[0]!.destroy();
      await waitFor(() => { expect(openPreloadCount()).toBe(2); });
      open.push(openSlowDownload(port, '203.0.113.1'));
      await waitFor(() => { expect(openPreloadCount()).toBe(3); });
    } finally {
      for (const req of open) req.destroy();
      await waitFor(() => { expect(openPreloadCount()).toBe(0); });
      await waitFor(() => { expect(preloadBudget.pending()).toBe(0); });
      await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); });
    }
  });

  it('releases the slot after a finished, refused or missing-file response', async () => {
    await get('small.webm');
    await get('nope.webm').expect(404);
    await get('small.webm', 'bytes=5000-').expect(416);
    expect(openPreloadCount()).toBe(0);
  });
});

describe('servePreloadVideo — validators (#1159)', () => {
  const ETAG = `"${'ab'.repeat(32)}"`;
  const CACHE_CONTROL = 'public, max-age=86400, immutable';
  beforeEach(() => { getSharedVideoDigest.mockResolvedValue('ab'.repeat(32)); });

  it('sends the strong ETag and Cache-Control on 200 and 206, and looks the digest up by file name', async () => {
    const full = await get('small.webm');
    expect(full.status).toBe(200);
    expect(full.headers.etag).toBe(ETAG);
    expect(full.headers['cache-control']).toBe(CACHE_CONTROL);
    const part = await get('small.webm', 'bytes=10-19');
    expect(part.status).toBe(206);
    expect(part.headers.etag).toBe(ETAG);
    expect(part.headers['cache-control']).toBe(CACHE_CONTROL);
    expect(getSharedVideoDigest).toHaveBeenCalledWith('small.webm');
  });

  it.each([
    ['the exact ETag', ETAG],
    ['a weak form of it', `W/${ETAG}`],
    ['a list containing it', `"other", ${ETAG}`],
    ['*', '*'],
  ])('answers 304 with no body for an If-None-Match of %s, with or without a Range', async (_name, header) => {
    for (const range of [undefined, 'bytes=10-19']) {
      const res = await get('small.webm', range, { 'If-None-Match': header });
      expect(res.status).toBe(304);
      expect(res.headers.etag).toBe(ETAG);
      expect(res.headers['cache-control']).toBe(CACHE_CONTROL);
      expect(Buffer.from(res.body).length).toBe(0);
    }
    expect(openPreloadCount()).toBe(0);
  });

  it('serves the file when If-None-Match is another validator', async () => {
    expect((await get('small.webm', undefined, { 'If-None-Match': '"nope"' })).status).toBe(200);
  });

  it('keeps the range for an If-Range of the exact ETag', async () => {
    const res = await get('small.webm', 'bytes=10-19', { 'If-Range': ETAG });
    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 10-19/1000');
  });

  it.each([
    ['another ETag', '"nope"'],
    ['a weak ETag', `W/${ETAG}`],
    ['a date', 'Wed, 21 Oct 2015 07:28:00 GMT'],
  ])('sends the whole file for an If-Range of %s', async (_name, header) => {
    const res = await get('small.webm', 'bytes=10-19', { 'If-Range': header });
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).equals(content)).toBe(true);
  });

  it('sends the whole file, not a 416, when a stale If-Range comes with a range that no longer fits', async () => {
    expect((await get('small.webm', 'bytes=5000-', { 'If-Range': '"nope"' })).status).toBe(200);
  });

  it('ignores an If-Range that comes without a Range', async () => {
    expect((await get('small.webm', undefined, { 'If-Range': '"nope"' })).status).toBe(200);
  });

  it('sends neither validator nor Cache-Control on a 416', async () => {
    const res = await get('small.webm', 'bytes=5000-');
    expect(res.status).toBe(416);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('sends no ETag, Cache-Control or conditional handling when no digest is recorded', async () => {
    getSharedVideoDigest.mockResolvedValue(null);
    const res = await get('small.webm', undefined, { 'If-None-Match': '*' });
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
    const part = await get('small.webm', 'bytes=10-19', { 'If-Range': ETAG });
    expect(part.status).toBe(206);
  });

  it('serves without validators when the digest lookup fails', async () => {
    getSharedVideoDigest.mockRejectedValue(new Error('db down'));
    const res = await get('small.webm');
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBeUndefined();
  });

  it('never sends Cache-Control on errors, and never looks up a digest for them', async () => {
    for (const name of ['..%2Fsmall.webm', 'small.mp4', 'missing.webm']) {
      const res = await get(name);
      expect(res.headers['cache-control']).toBeUndefined();
      expect(res.headers.etag).toBeUndefined();
    }
    expect(getSharedVideoDigest).not.toHaveBeenCalled();
  });

  it('frees the slot when reading the file fails after the response has started', async () => {
    const failing = new Readable({ read() { this.destroy(new Error('disk gone')); } });
    const open = vi.spyOn(fs, 'createReadStream').mockReturnValueOnce(failing as unknown as fs.ReadStream);
    await get('small.webm').catch(() => undefined);
    open.mockRestore();
    await waitFor(() => { expect(openPreloadCount()).toBe(0); });
  });

  it('opens no file when the client goes away while the digest is looked up, and frees the slot', async () => {
    let release!: (digest: string) => void;
    getSharedVideoDigest.mockReturnValueOnce(new Promise<string>((resolve) => { release = resolve; }));
    const open = vi.spyOn(fs, 'createReadStream');
    const server = http.createServer(app());
    await new Promise<void>((resolve) => { server.listen(0, resolve); });
    const { port } = server.address() as AddressInfo;
    const req = http.get({ port, path: '/videos/small.webm' });
    req.on('error', () => {});
    await waitFor(() => { expect(getSharedVideoDigest).toHaveBeenCalled(); });
    req.destroy();
    await waitFor(() => { expect(openPreloadCount()).toBe(0); });
    release('ab'.repeat(32));
    await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); });
  });

  it('frees the slot after every response path', async () => {
    await get('small.webm');
    await get('small.webm', 'bytes=10-19');
    await get('small.webm', undefined, { 'If-None-Match': '*' });
    await get('small.webm', 'bytes=5000-');
    await get('small.mp4');
    await get('missing.webm');
    const stat = vi.spyOn(fs.promises, 'stat').mockRejectedValueOnce(new Error('gone'));
    await get('small.webm');
    stat.mockRestore();
    expect(openPreloadCount()).toBe(0);
  });
});
