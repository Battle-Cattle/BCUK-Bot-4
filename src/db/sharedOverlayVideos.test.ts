import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => {
  const getPool = vi.fn();
  const withTransactionOrNotFound = async (
    work: (conn: unknown, notFound: () => never) => Promise<unknown>,
  ) => {
    const signal = new Error('not found');
    const conn = await getPool().getConnection();
    try {
      return await work(conn, () => { throw signal; });
    } catch (err) {
      if (err === signal) return null;
      throw err;
    } finally {
      conn.release();
    }
  };
  return { getPool, withTransactionOrNotFound };
});
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  listSharedVideos, listEnabledSharedVideos, getSharedVideo, getRecordedSharedVideoFilenames, addSharedVideo,
  renameSharedVideo, setSharedVideoEnabled, removeSharedVideo, listSharedVideosWithoutDigest, setSharedVideoDigestIfMissing,
  getSharedVideoDigestByFilename,
} from './sharedOverlayVideos';
import { makeMockPool } from '../test-utils/mockMysqlPool';
import { schemaFromMigrations } from '../test-utils/migrationSchema';

const row = { id: 1, name: 'Clap', filename: 'a.webm', content_sha256: null, size_bytes: null, uploaded_by: null, enabled: 1, created_at: new Date(0) };

beforeEach(() => { vi.clearAllMocks(); });

describe('shared_overlay_video schema', () => {
  const def = schemaFromMigrations().get('shared_overlay_video')!.definition;

  it('keeps the video with a null uploader when the uploader is deleted', () => {
    expect(def).toMatch(/FOREIGN KEY \(uploaded_by\) REFERENCES `user`\(discord_id\) ON DELETE SET NULL/);
  });

  it('never reuses a filename and defaults to enabled', () => {
    expect(def).toContain('UNIQUE KEY uq_shared_overlay_video_filename (filename)');
    expect(def).toMatch(/enabled\s+BOOLEAN\s+NOT NULL DEFAULT TRUE/);
  });
});

describe('shared overlay video queries', () => {
  it('lists all videos with the uploader login, null when unknown', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([[{ ...row, uploader_login: 'bob' }, { ...row, id: 2, uploader_login: null }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const out = await listSharedVideos();
    expect(out.map((v) => v.uploader_login)).toEqual(['bob', null]);
    expect(out[0]!.enabled).toBe(true);
  });

  it('lists only enabled videos', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([[row], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(listEnabledSharedVideos()).resolves.toHaveLength(1);
    expect(pool.execute.mock.calls[0]![0]).toContain('enabled = TRUE');
  });

  it('gets one video, or null when missing', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([[row], []]).mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(getSharedVideo(1)).resolves.toMatchObject({ id: 1, name: 'Clap' });
    await expect(getSharedVideo(9)).resolves.toBeNull();
  });

  it('returns which of the filenames have a row, in one IN query', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([[{ filename: 'a.webm' }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(getRecordedSharedVideoFilenames(['a.webm', 'b.webm'])).resolves.toEqual(new Set(['a.webm']));
    expect(pool.execute).toHaveBeenCalledWith(
      expect.stringContaining('FROM shared_overlay_video WHERE filename IN (?, ?)'), ['a.webm', 'b.webm'],
    );
  });

  it('adds a video and returns the new id', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([{ insertId: 4 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const content = { sha256: 'ab'.repeat(32), size: 1234 };
    await expect(addSharedVideo('Clap', 'a.webm', '123', content)).resolves.toBe(4);
    expect(pool.execute).toHaveBeenCalledWith(
      expect.stringContaining('(name, filename, content_sha256, size_bytes, uploaded_by)'),
      ['Clap', 'a.webm', 'ab'.repeat(32), 1234, '123'],
    );
  });

  it('reads the hash and size back, and null for a legacy row or a row missing them', async () => {
    const hashed = { ...row, id: 2, content_sha256: 'cd'.repeat(32), size_bytes: 99 };
    const bare: Record<string, unknown> = { ...row, id: 3 };
    delete bare.content_sha256;
    delete bare.size_bytes;
    const pool = makeMockPool();
    pool.execute
      .mockResolvedValueOnce([[hashed, row, bare], []])
      .mockResolvedValueOnce([[hashed, row], []])
      .mockResolvedValueOnce([[hashed], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const picks = (v: { content_sha256: string | null; size_bytes: number | null }) => [v.content_sha256, v.size_bytes];
    expect((await listSharedVideos()).map(picks)).toEqual([['cd'.repeat(32), 99], [null, null], [null, null]]);
    expect((await listEnabledSharedVideos()).map(picks)).toEqual([['cd'.repeat(32), 99], [null, null]]);
    await expect(getSharedVideo(2)).resolves.toMatchObject({ content_sha256: 'cd'.repeat(32), size_bytes: 99 });
    for (const call of pool.execute.mock.calls) expect(call[0]).toContain('content_sha256, ');
    for (const call of pool.execute.mock.calls) expect(call[0]).toContain('size_bytes');
  });

  it('lists the videos with no hash, with a null size when none is recorded', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([[{ id: 1, filename: 'a.webm', size_bytes: null }, { id: 2, filename: 'b.webm', size_bytes: 9 }, { id: 3, filename: 'c.webm' }], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(listSharedVideosWithoutDigest()).resolves.toEqual([
      { id: 1, filename: 'a.webm', size_bytes: null }, { id: 2, filename: 'b.webm', size_bytes: 9 }, { id: 3, filename: 'c.webm', size_bytes: null },
    ]);
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('WHERE content_sha256 IS NULL'));
  });

  it('records a hash and size only while the row has none, and says whether it did', async () => {
    const pool = makeMockPool();
    pool.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    const content = { sha256: 'ab'.repeat(32), size: 12 };
    await expect(setSharedVideoDigestIfMissing(4, content)).resolves.toBe(true);
    await expect(setSharedVideoDigestIfMissing(4, content)).resolves.toBe(false);
    expect(pool.execute).toHaveBeenCalledWith(
      expect.stringContaining('SET content_sha256 = ?, size_bytes = ? WHERE id = ? AND content_sha256 IS NULL'),
      ['ab'.repeat(32), 12, 4],
    );
  });

  it('rename and enable report not found for a missing id', async () => {
    const pool = makeMockPool();
    pool.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(renameSharedVideo(1, 'x')).resolves.toBe(true);
    await expect(renameSharedVideo(9, 'x')).resolves.toBe(false);
    await expect(setSharedVideoEnabled(1, false)).resolves.toBe(true);
    await expect(setSharedVideoEnabled(9, false)).resolves.toBe(false);
  });

  it('remove returns the filename, or null for a missing id', async () => {
    const pool = makeMockPool();
    pool._conn.execute
      .mockResolvedValueOnce([[{ filename: 'a.webm' }], []])
      .mockResolvedValueOnce([{}, []])
      .mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(removeSharedVideo(1)).resolves.toBe('a.webm');
    await expect(removeSharedVideo(9)).resolves.toBeNull();
    expect(pool._conn.execute).toHaveBeenCalledTimes(3);
  });
});

describe('getSharedVideoDigestByFilename', () => {
  it('returns the recorded digest, whatever the enabled flag, and null for a NULL digest or a missing row', async () => {
    const pool = makeMockPool();
    pool.execute
      .mockResolvedValueOnce([[{ content_sha256: 'ab'.repeat(32) }], []])
      .mockResolvedValueOnce([[{ content_sha256: null }], []])
      .mockResolvedValueOnce([[], []]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await getSharedVideoDigestByFilename('a.webm')).toBe('ab'.repeat(32));
    expect(await getSharedVideoDigestByFilename('b.webm')).toBeNull();
    expect(await getSharedVideoDigestByFilename('c.webm')).toBeNull();
    expect(pool.execute).toHaveBeenCalledTimes(3);
    const [sql, params] = pool.execute.mock.calls[0]!; // the call-count check above guarantees a first call
    expect(sql).toMatch(/WHERE filename = \?/);
    expect(sql).not.toMatch(/enabled/);
    expect(params).toEqual(['a.webm']);
  });
});
