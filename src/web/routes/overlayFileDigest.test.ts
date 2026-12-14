import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { digestFile } from './overlayFileDigest';

let dir = '';
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('digestFile', () => {
  it('returns the SHA-256 and the byte count of the same bytes', async () => {
    const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
    const file = path.join(dir, 'big.webm');
    fs.writeFileSync(file, bytes);
    await expect(digestFile(file)).resolves.toEqual({
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    });
  });

  it('digests an empty file', async () => {
    const file = path.join(dir, 'empty.webm');
    fs.writeFileSync(file, '');
    await expect(digestFile(file)).resolves.toEqual({
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      size: 0,
    });
  });

  it('rejects with ENOENT for a missing file', async () => {
    await expect(digestFile(path.join(dir, 'nope.webm'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
