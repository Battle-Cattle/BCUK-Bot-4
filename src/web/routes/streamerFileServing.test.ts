import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../shared/pathUtils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/pathUtils')>();
  return { ...actual, realPathWithin: vi.fn() };
});

import express, { type Response } from 'express';
import rateLimit from 'express-rate-limit';
import supertest from 'supertest';
import path from 'path';
import { realPathWithin } from '../../shared/pathUtils';
import { resolveStreamerFile, resolveSharedFile, sendStreamerFile } from './streamerFileServing';

const FOLDER = '/srv/files';
const FILENAME_RE = /^[\w-]+\.(png|mp4)$/i;

function mockRes(headersSent = false) {
  const res = {
    headersSent,
    status: vi.fn(),
    end: vi.fn(),
    sendFile: vi.fn(),
    set: vi.fn(),
    removeHeader: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
}

beforeEach(() => {
  vi.mocked(realPathWithin).mockReset();
});

describe('resolveStreamerFile', () => {
  it('returns the real path and filename match for a valid request', async () => {
    vi.mocked(realPathWithin).mockResolvedValue('/srv/files/12/clip.MP4');
    const res = mockRes();
    const file = await resolveStreamerFile(res as unknown as Response, FOLDER, { streamerId: '12', filename: 'clip.MP4' }, FILENAME_RE);
    expect(file?.realPath).toBe('/srv/files/12/clip.MP4');
    expect(file?.match[1]).toBe('MP4');
    expect(realPathWithin).toHaveBeenCalledWith(FOLDER, '/srv/files/12/clip.MP4');
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-numeric streamer id', { streamerId: '1a', filename: 'clip.mp4' }],
    ['a traversal streamer id', { streamerId: '..', filename: 'clip.mp4' }],
    ['a filename outside the pattern', { streamerId: '12', filename: 'clip.exe' }],
    ['a filename with a path separator', { streamerId: '12', filename: '../clip.mp4' }],
  ])('replies 400 for %s without touching the filesystem', async (_label, params) => {
    const res = mockRes();
    expect(await resolveStreamerFile(res as unknown as Response, FOLDER, params, FILENAME_RE)).toBeNull();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.end).toHaveBeenCalled();
    expect(realPathWithin).not.toHaveBeenCalled();
  });

  it('replies 404 when the real path is missing or escapes the folder', async () => {
    vi.mocked(realPathWithin).mockResolvedValue(null);
    const res = mockRes();
    expect(await resolveStreamerFile(res as unknown as Response, FOLDER, { streamerId: '12', filename: 'clip.mp4' }, FILENAME_RE)).toBeNull();
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('replies 404 when resolving the real path throws', async () => {
    vi.mocked(realPathWithin).mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const res = mockRes();
    expect(await resolveStreamerFile(res as unknown as Response, FOLDER, { streamerId: '12', filename: 'clip.mp4' }, FILENAME_RE)).toBeNull();
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('resolveSharedFile', () => {
  it('resolves a file directly inside the folder', async () => {
    vi.mocked(realPathWithin).mockResolvedValue('/srv/files/clip.mp4');
    const res = mockRes();
    const file = await resolveSharedFile(res as unknown as Response, FOLDER, 'clip.mp4', FILENAME_RE);
    expect(file?.realPath).toBe('/srv/files/clip.mp4');
    expect(realPathWithin).toHaveBeenCalledWith(FOLDER, '/srv/files/clip.mp4');
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    ['a filename outside the pattern', 'clip.exe'],
    ['a traversal filename', '../clip.mp4'],
    ['a dot-dot filename', '..'],
  ])('replies 400 for %s without touching the filesystem', async (_label, filename) => {
    const res = mockRes();
    expect(await resolveSharedFile(res as unknown as Response, FOLDER, filename, FILENAME_RE)).toBeNull();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(realPathWithin).not.toHaveBeenCalled();
  });

  it('replies 404 when the file is missing or its real path escapes the folder', async () => {
    vi.mocked(realPathWithin).mockResolvedValue(null);
    const res = mockRes();
    expect(await resolveSharedFile(res as unknown as Response, FOLDER, 'clip.mp4', FILENAME_RE)).toBeNull();
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('sendStreamerFile', () => {
  it('sends the file and does nothing more on success', () => {
    const res = mockRes();
    res.sendFile.mockImplementation((_path: string, cb: (err?: Error) => void) => cb());
    sendStreamerFile(res as unknown as Response, '/srv/files/12/clip.mp4');
    expect(res.sendFile).toHaveBeenCalledWith('/srv/files/12/clip.mp4', expect.any(Function));
    expect(res.status).not.toHaveBeenCalled();
  });

  it('replies 404 when the file vanishes before it is sent', () => {
    const res = mockRes();
    res.sendFile.mockImplementation((_path: string, cb: (err?: Error) => void) => cb(new Error('ENOENT')));
    sendStreamerFile(res as unknown as Response, '/srv/files/12/clip.mp4');
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it.each([
    [416, { 'Content-Range': 'bytes */9' }],
    [412, undefined],
  ])('keeps a %i from send, with its headers', (status, headers) => {
    const res = mockRes();
    res.sendFile.mockImplementation((_path: string, cb: (err?: Error) => void) => cb(Object.assign(new Error('no'), { status, headers })));
    sendStreamerFile(res as unknown as Response, '/srv/files/12/clip.mp4');
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.set.mock.calls).toEqual(headers ? [[headers]] : []);
  });

  it('leaves the response alone when the send fails after headers went out', () => {
    const res = mockRes(true);
    res.sendFile.mockImplementation((_path: string, cb: (err?: Error) => void) => cb(new Error('aborted')));
    sendStreamerFile(res as unknown as Response, '/srv/files/12/clip.mp4');
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('sendStreamerFile (real Express sendFile)', () => {
  const testLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10_000, standardHeaders: false, legacyHeaders: false });
  const app = express().get('/file', testLimiter, (_req, res) => sendStreamerFile(res, path.resolve('package.json')));

  it.each<[number, Record<string, string>, unknown]>([
    [416, { Range: 'bytes=99999999-' }, expect.stringMatching(/^bytes \*\/\d+$/)],
    [412, { 'If-Match': '"other"' }, undefined],
  ])('answers %i without the validator or caching headers', async (status, headers, contentRange) => {
    const res = await supertest(app).get('/file').set(headers);
    expect(res.status).toBe(status);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['cache-control']).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
    expect(res.headers['content-range']).toEqual(contentRange);
  });
});
