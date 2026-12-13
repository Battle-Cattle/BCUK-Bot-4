import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./sharedOverlayVideos', () => ({ getSharedVideoDigestByFilename: vi.fn() }));

import { getSharedVideoDigestByFilename } from './sharedOverlayVideos';
import { getSharedVideoDigest, evictSharedVideoDigest } from './sharedVideoDigestCache';

const lookup = vi.mocked(getSharedVideoDigestByFilename);
let n = 0;
/** A file name no earlier test cached (the cache is module-level). */
const fresh = () => `f${++n}.webm`;

beforeEach(() => { lookup.mockReset(); });

describe('getSharedVideoDigest', () => {
  it('looks a digest up once and then answers from memory', async () => {
    const name = fresh();
    lookup.mockResolvedValue('aa');
    expect(await getSharedVideoDigest(name)).toBe('aa');
    expect(await getSharedVideoDigest(name)).toBe('aa');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(name);
  });

  it('does not remember a missing digest, so a back-fill is picked up', async () => {
    const name = fresh();
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce('bb');
    expect(await getSharedVideoDigest(name)).toBeNull();
    expect(await getSharedVideoDigest(name)).toBe('bb');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('looks up again after the file name is evicted', async () => {
    const name = fresh();
    lookup.mockResolvedValueOnce('cc').mockResolvedValueOnce(null);
    await getSharedVideoDigest(name);
    evictSharedVideoDigest(name);
    expect(await getSharedVideoDigest(name)).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('does not re-cache a digest whose lookup was in flight across an eviction', async () => {
    const name = fresh();
    let resolve!: (v: string) => void;
    lookup.mockReturnValueOnce(new Promise<string>((r) => { resolve = r; }));
    const pending = getSharedVideoDigest(name);
    evictSharedVideoDigest(name);
    resolve('dd');
    expect(await pending).toBe('dd');
    lookup.mockResolvedValueOnce(null);
    expect(await getSharedVideoDigest(name)).toBeNull();
  });
});
