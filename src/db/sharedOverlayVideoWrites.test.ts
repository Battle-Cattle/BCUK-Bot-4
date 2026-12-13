import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./sharedOverlayVideos', () => ({ removeSharedVideo: vi.fn(), setSharedVideoDigestIfMissing: vi.fn() }));
vi.mock('./sharedVideoDigestCache', () => ({ evictSharedVideoDigest: vi.fn() }));

import { removeSharedVideo as removeRecord, setSharedVideoDigestIfMissing as fillRecord } from './sharedOverlayVideos';
import { evictSharedVideoDigest } from './sharedVideoDigestCache';
import { removeSharedVideo, setSharedVideoDigestIfMissing } from './sharedOverlayVideoWrites';

beforeEach(() => { vi.clearAllMocks(); });

describe('removeSharedVideo', () => {
  it('forgets the removed file\'s digest and returns its name', async () => {
    vi.mocked(removeRecord).mockResolvedValue('a.webm');
    expect(await removeSharedVideo(3)).toBe('a.webm');
    expect(removeRecord).toHaveBeenCalledWith(3);
    expect(evictSharedVideoDigest).toHaveBeenCalledWith('a.webm');
  });

  it('evicts nothing when there was no such row', async () => {
    vi.mocked(removeRecord).mockResolvedValue(null);
    expect(await removeSharedVideo(4)).toBeNull();
    expect(evictSharedVideoDigest).not.toHaveBeenCalled();
  });

  it('evicts nothing when the removal fails', async () => {
    vi.mocked(removeRecord).mockRejectedValue(new Error('db down'));
    await expect(removeSharedVideo(5)).rejects.toThrow('db down');
    expect(evictSharedVideoDigest).not.toHaveBeenCalled();
  });
});

describe('setSharedVideoDigestIfMissing', () => {
  const content = { sha256: 'ab'.repeat(32), size: 5 };

  it('forgets the file\'s remembered digest once the row is filled, so a reset-and-backfill is picked up', async () => {
    vi.mocked(fillRecord).mockResolvedValue(true);
    expect(await setSharedVideoDigestIfMissing(3, content, 'a.webm')).toBe(true);
    expect(fillRecord).toHaveBeenCalledWith(3, content);
    expect(evictSharedVideoDigest).toHaveBeenCalledWith('a.webm');
  });

  it('evicts nothing when the row already had a digest, or the fill fails', async () => {
    vi.mocked(fillRecord).mockResolvedValueOnce(false);
    expect(await setSharedVideoDigestIfMissing(3, content, 'a.webm')).toBe(false);
    vi.mocked(fillRecord).mockRejectedValueOnce(new Error('db down'));
    await expect(setSharedVideoDigestIfMissing(3, content, 'a.webm')).rejects.toThrow('db down');
    expect(evictSharedVideoDigest).not.toHaveBeenCalled();
  });
});
