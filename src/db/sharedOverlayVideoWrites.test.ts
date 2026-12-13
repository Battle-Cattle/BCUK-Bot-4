import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./sharedOverlayVideos', () => ({ removeSharedVideo: vi.fn() }));
vi.mock('./sharedVideoDigestCache', () => ({ evictSharedVideoDigest: vi.fn() }));

import { removeSharedVideo as removeRecord } from './sharedOverlayVideos';
import { evictSharedVideoDigest } from './sharedVideoDigestCache';
import { removeSharedVideo } from './sharedOverlayVideoWrites';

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
