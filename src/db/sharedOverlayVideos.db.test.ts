import { describe, it, expect } from 'vitest';
import {
  addSharedVideo, getSharedVideo, listEnabledSharedVideos, listSharedVideos, listSharedVideosWithoutDigest, setSharedVideoDigestIfMissing,
} from './sharedOverlayVideos';
import { getPool } from './pool';

// The shared video hash and size (#1158) against a real MySQL (npm run test:db): the CHAR(64) and
// INT UNSIGNED columns round-trip, including the largest size, and a row inserted without them
// (a legacy row) reads back NULL.

describe('shared_overlay_video content columns (real MySQL)', () => {
  it('round-trips the SHA-256 and size through add, get and both lists', async () => {
    const sha256 = 'ab'.repeat(32);
    const id = await addSharedVideo('Clap', 'clap.webm', null, { sha256, size: 4_294_967_295 });
    const expected = { content_sha256: sha256, size_bytes: 4_294_967_295 };
    await expect(getSharedVideo(id)).resolves.toMatchObject(expected);
    await expect(listEnabledSharedVideos()).resolves.toEqual([expect.objectContaining(expected)]);
    await expect(listSharedVideos()).resolves.toEqual([expect.objectContaining(expected)]);
  });

  it('reads a row recorded without them as null and null', async () => {
    await getPool().execute(`INSERT INTO shared_overlay_video (name, filename) VALUES ('Legacy', 'legacy.webm')`);
    const [legacy] = await listSharedVideos();
    expect(legacy).toMatchObject({ filename: 'legacy.webm', content_sha256: null, size_bytes: null });
  });

  it('back-fills only unhashed rows, only once, and never overwrites a stored hash', async () => {
    await getPool().execute(`INSERT INTO shared_overlay_video (name, filename) VALUES ('Legacy', 'legacy.webm')`);
    await addSharedVideo('Hashed', 'hashed.webm', null, { sha256: 'cd'.repeat(32), size: 7 });
    const unhashed = await listSharedVideosWithoutDigest();
    const legacy = unhashed[0];
    if (!legacy) throw new Error('the legacy row just inserted was not listed');
    expect(unhashed).toEqual([{ id: legacy.id, filename: 'legacy.webm', size_bytes: null }]);

    const content = { sha256: 'ab'.repeat(32), size: 123 };
    await expect(setSharedVideoDigestIfMissing(legacy.id, content)).resolves.toBe(true);
    await expect(setSharedVideoDigestIfMissing(legacy.id, { sha256: 'ef'.repeat(32), size: 5 })).resolves.toBe(false);
    await expect(getSharedVideo(legacy.id)).resolves.toMatchObject({ content_sha256: content.sha256, size_bytes: 123 });
    await expect(listSharedVideosWithoutDigest()).resolves.toEqual([]);
    await expect(setSharedVideoDigestIfMissing(2_000_000_000, content)).resolves.toBe(false);
  });
});
