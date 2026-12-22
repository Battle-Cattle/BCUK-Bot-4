import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { mockLogger } from '../../test-utils/loggerMock';

const dir = vi.hoisted(() => `${process.env.TMPDIR ?? '/tmp'}/shared-http-cache-${process.pid}-${Date.now()}`);
const getSharedVideoDigest = vi.hoisted(() => vi.fn());
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({ getSharedVideoDigest: (...a: unknown[]) => getSharedVideoDigest(...a) }));

import express from 'express';
import { rateLimit } from 'express-rate-limit';
import supertest from 'supertest';
import {
  ifNoneMatchMatches, ifRangeAllowsRange, lookUpSharedVideoEtag, sendSharedVideoFile, SHARED_VIDEO_CACHE_CONTROL,
} from './sharedVideoHttpCache';

const ETAG = `"${'ab'.repeat(32)}"`;
const content = Buffer.from(Array.from({ length: 1000 }, (_v, i) => i % 251));

beforeAll(() => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.webm'), content);
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// A generous limiter in front of the handler, as route handlers that read files are expected to have
// one (CodeQL's missing-rate-limiting rule); it never trips in these tests.
const testLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10_000, standardHeaders: false, legacyHeaders: false });

/** The real Express `sendFile` behind the helper, so what `send` does with the headers is checked. */
const app = () => {
  const a = express();
  a.get('/:name', testLimiter, (req, res) => { sendSharedVideoFile(req, res, path.join(dir, String(req.params.name)), ETAG); });
  return a;
};
const get = (name: string, headers: Record<string, string> = {}) => supertest(app()).get(`/${name}`).set(headers);

describe('ifNoneMatchMatches', () => {
  it.each([
    [ETAG, true], [`W/${ETAG}`, true], [` "x" , ${ETAG} `, true], ['*', true],
    ['"x"', false], ['', false], [undefined, false],
  ])('%s -> %s', (header, expected) => {
    expect(ifNoneMatchMatches(header, ETAG)).toBe(expected);
  });
});

describe('ifRangeAllowsRange', () => {
  it.each([
    [undefined, true], [ETAG, true], [` ${ETAG} `, true],
    [`W/${ETAG}`, false], ['"x"', false], ['Wed, 21 Oct 2015 07:28:00 GMT', false],
  ])('%s -> %s', (header, expected) => {
    expect(ifRangeAllowsRange(header, ETAG)).toBe(expected);
  });
});

describe('lookUpSharedVideoEtag', () => {
  it('quotes the digest, and gives null for none or a failed lookup', async () => {
    getSharedVideoDigest.mockResolvedValueOnce('ab'.repeat(32));
    expect(await lookUpSharedVideoEtag('a.webm')).toBe(ETAG);
    getSharedVideoDigest.mockResolvedValueOnce(null);
    expect(await lookUpSharedVideoEtag('a.webm')).toBeNull();
    getSharedVideoDigest.mockRejectedValueOnce(new Error('db down'));
    expect(await lookUpSharedVideoEtag('a.webm')).toBeNull();
  });
});

describe('sendSharedVideoFile (real Express sendFile)', () => {
  it('sends the strong ETag and Cache-Control on 200 and 206', async () => {
    const full = await get('a.webm');
    expect(full.status).toBe(200);
    expect(full.headers.etag).toBe(ETAG);
    expect(full.headers['cache-control']).toBe(SHARED_VIDEO_CACHE_CONTROL);
    const part = await get('a.webm', { Range: 'bytes=10-19' });
    expect(part.status).toBe(206);
    expect(part.headers.etag).toBe(ETAG);
    expect(part.headers['cache-control']).toBe(SHARED_VIDEO_CACHE_CONTROL);
  });

  it.each([ETAG, `W/${ETAG}`, `"x", ${ETAG}`, '*'])('answers 304 with both headers for an If-None-Match of %s', async (header) => {
    const res = await get('a.webm', { 'If-None-Match': header });
    expect(res.status).toBe(304);
    expect(res.headers.etag).toBe(ETAG);
    expect(res.headers['cache-control']).toBe(SHARED_VIDEO_CACHE_CONTROL);
  });

  it('answers 304 even with a Range, and 200 for another validator', async () => {
    expect((await get('a.webm', { 'If-None-Match': ETAG, Range: 'bytes=10-19' })).status).toBe(304);
    expect((await get('a.webm', { 'If-None-Match': '"x"' })).status).toBe(200);
  });

  it('keeps the range for an exact If-Range, and sends the whole file for a weak, date or other one', async () => {
    expect((await get('a.webm', { Range: 'bytes=10-19', 'If-Range': ETAG })).status).toBe(206);
    for (const ifRange of [`W/${ETAG}`, '"x"', 'Wed, 21 Oct 2015 07:28:00 GMT']) {
      const res = await get('a.webm', { Range: 'bytes=10-19', 'If-Range': ifRange });
      expect(res.status).toBe(200);
      expect(res.headers['content-range']).toBeUndefined();
    }
  });

  it('answers a Range the file cannot satisfy with 416 and the size, carrying no validator or Cache-Control', async () => {
    const res = await get('a.webm', { Range: 'bytes=5000-' });
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toMatch(/^bytes \*\/\d+$/);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('answers a failed precondition with 412, carrying no validator or Cache-Control', async () => {
    const res = await get('a.webm', { 'If-Match': '"other"' });
    expect(res.status).toBe(412);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('answers 404 with neither validator nor Cache-Control when the file is gone', async () => {
    const res = await get('gone.webm');
    expect(res.status).toBe(404);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
  });
});
