import { describe, it, expect } from 'vitest';
import { addSharedVideo, getSharedVideo, listEnabledSharedVideos, listSharedVideos } from './sharedOverlayVideos';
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
});
