import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => mockLog }));
vi.mock('../../shared/config', async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return { OVERLAY_FOLDER: mkdtempSync(join(tmpdir(), 'shared-backfill-')) };
});
vi.mock('../../db', () => ({
  listSharedVideosWithoutDigest: vi.fn(),
  setSharedVideoDigestIfMissing: vi.fn(),
  getSharedVideo: vi.fn(),
}));
// The real digest, counting how many run at once.
const running = vi.hoisted(() => ({ now: 0, max: 0, order: [] as string[], fake: undefined as { sha256: string; size: number } | undefined }));
vi.mock('./overlayFileDigest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./overlayFileDigest')>();
  return {
    digestFile: async (filePath: string) => {
      running.now++;
      running.max = Math.max(running.max, running.now);
      running.order.push(path.basename(filePath));
      try {
        return running.fake ?? await actual.digestFile(filePath);
      } finally {
        running.now--;
      }
    },
  };
});

import { OVERLAY_FOLDER } from '../../shared/config';
import { getSharedVideo, listSharedVideosWithoutDigest, setSharedVideoDigestIfMissing } from '../../db';
import { backfillSharedVideoDigests } from './sharedOverlayBackfill';

const sharedDir = path.join(OVERLAY_FOLDER, 'shared');

/** Writes a shared video file and returns its bytes' SHA-256 and size. */
function writeVideo(filename: string, bytes: Buffer): { sha256: string; size: number } {
  fs.writeFileSync(path.join(sharedDir, filename), bytes);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

/** Makes the DB report these unhashed rows. */
function unhashed(...rows: Array<{ id: number; filename: string; size_bytes?: number | null }>): void {
  vi.mocked(listSharedVideosWithoutDigest).mockResolvedValue(rows.map((r) => ({ size_bytes: null, ...r })));
}

beforeEach(() => {
  vi.clearAllMocks();
  running.now = 0;
  running.max = 0;
  running.order = [];
  running.fake = undefined;
  fs.rmSync(sharedDir, { recursive: true, force: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  vi.mocked(setSharedVideoDigestIfMissing).mockResolvedValue(true);
  vi.mocked(getSharedVideo).mockResolvedValue(null);
});

afterAll(() => { fs.rmSync(OVERLAY_FOLDER, { recursive: true, force: true }); });

describe('backfillSharedVideoDigests', () => {
  it('records the hash and size of each unhashed video, through a stream, one file at a time', async () => {
    // Bigger than a read stream's 64 KiB buffer, so it arrives in several chunks.
    const big = writeVideo('a.webm', Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251)));
    const small = writeVideo('b.webm', Buffer.from('small'));
    unhashed({ id: 1, filename: 'a.webm' }, { id: 2, filename: 'b.webm' });

    await expect(backfillSharedVideoDigests()).resolves.toBe(2);

    expect(setSharedVideoDigestIfMissing).toHaveBeenNthCalledWith(1, 1, big, 'a.webm');
    expect(setSharedVideoDigestIfMissing).toHaveBeenNthCalledWith(2, 2, small, 'b.webm');
    expect(running.order).toEqual(['a.webm', 'b.webm']);
    expect(running.max).toBe(1);
  });

  it('only reads the rows the DB lists as unhashed, and does nothing when there are none', async () => {
    writeVideo('hashed.webm', Buffer.from('x'));
    unhashed();
    await expect(backfillSharedVideoDigests()).resolves.toBe(0);
    expect(running.order).toEqual([]);
    expect(setSharedVideoDigestIfMissing).not.toHaveBeenCalled();
  });

  it('skips a missing file without an error and still fills the other rows', async () => {
    const present = writeVideo('b.webm', Buffer.from('bytes'));
    unhashed({ id: 1, filename: 'gone.webm' }, { id: 2, filename: 'b.webm' });

    await expect(backfillSharedVideoDigests()).resolves.toBe(1);

    expect(setSharedVideoDigestIfMissing).toHaveBeenCalledExactlyOnceWith(2, present, 'b.webm');
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('file is missing'));
    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it('logs a read error or a DB error on one row and carries on with the next', async () => {
    writeVideo('b.webm', Buffer.from('b'));
    writeVideo('c.webm', Buffer.from('c'));
    fs.mkdirSync(path.join(sharedDir, 'dir.webm')); // reading a directory fails with EISDIR, not ENOENT
    unhashed({ id: 1, filename: 'dir.webm' }, { id: 2, filename: 'b.webm' }, { id: 3, filename: 'c.webm' });
    vi.mocked(setSharedVideoDigestIfMissing).mockRejectedValueOnce(new Error('db down')).mockResolvedValue(true);

    await expect(backfillSharedVideoDigests()).resolves.toBe(1);

    expect(setSharedVideoDigestIfMissing).toHaveBeenCalledTimes(2);
    expect(mockLog.error).toHaveBeenCalledTimes(2);
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('1 (dir.webm)'), expect.anything());
    expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('2 (b.webm)'), expect.any(Error));
  });

  it('skips a filename that is not a single path segment', async () => {
    unhashed({ id: 1, filename: '../escape.webm' });
    await expect(backfillSharedVideoDigests()).resolves.toBe(0);
    expect(running.order).toEqual([]);
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('unsafe filename'));
  });

  it('rejects when the unhashed rows cannot be listed, so the sweep can log it', async () => {
    vi.mocked(listSharedVideosWithoutDigest).mockRejectedValue(new Error('db down'));
    await expect(backfillSharedVideoDigests()).rejects.toThrow('db down');
  });

  it('does not count a row filled or removed meanwhile, and leaves a matching stored hash unremarked', async () => {
    const video = writeVideo('a.webm', Buffer.from('bytes'));
    unhashed({ id: 1, filename: 'a.webm' }, { id: 2, filename: 'a.webm' });
    vi.mocked(setSharedVideoDigestIfMissing).mockResolvedValue(false);
    vi.mocked(getSharedVideo)
      .mockResolvedValueOnce(null) // removed meanwhile
      .mockResolvedValueOnce({ content_sha256: video.sha256 } as never); // filled with the same hash

    await expect(backfillSharedVideoDigests()).resolves.toBe(0);

    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  it('logs when a different hash was stored meanwhile, and leaves it as stored', async () => {
    writeVideo('a.webm', Buffer.from('bytes'));
    unhashed({ id: 1, filename: 'a.webm' });
    vi.mocked(setSharedVideoDigestIfMissing).mockResolvedValue(false);
    vi.mocked(getSharedVideo).mockResolvedValue({ content_sha256: 'f'.repeat(64) } as never);

    await expect(backfillSharedVideoDigests()).resolves.toBe(0);

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('a different hash was stored meanwhile'));
  });

  it('logs when the recorded size differs from the file, and still records the file size', async () => {
    const video = writeVideo('a.webm', Buffer.from('twelve bytes'));
    unhashed({ id: 1, filename: 'a.webm', size_bytes: 5 }, { id: 2, filename: 'a.webm', size_bytes: video.size });

    await expect(backfillSharedVideoDigests()).resolves.toBe(2);

    expect(setSharedVideoDigestIfMissing).toHaveBeenCalledWith(1, video, 'a.webm');
    expect(mockLog.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('recorded size 5 differs'));
  });

  it('skips a file too large for the size column instead of clamping it, and records the largest that fits', async () => {
    writeVideo('a.webm', Buffer.from('x'));
    unhashed({ id: 1, filename: 'a.webm' });
    running.fake = { sha256: 'a'.repeat(64), size: 0x100000000 }; // one byte past INT UNSIGNED

    await expect(backfillSharedVideoDigests()).resolves.toBe(0);

    expect(setSharedVideoDigestIfMissing).not.toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('too large to record'));

    running.fake = { sha256: 'b'.repeat(64), size: 0xffffffff };
    await expect(backfillSharedVideoDigests()).resolves.toBe(1);
    expect(setSharedVideoDigestIfMissing).toHaveBeenCalledWith(1, running.fake, 'a.webm');
  });
});
