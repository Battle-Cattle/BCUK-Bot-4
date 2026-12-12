import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

// The shared video storage on a real disk (the sibling test mocks fs): the recorded hash and size
// are those of the final WebM the conversion wrote, not of the uploaded input, and a failed
// hash or insert leaves no file behind.

vi.mock('../../shared/config', async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return { OVERLAY_FOLDER: mkdtempSync(join(tmpdir(), 'shared-storage-')) };
});
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
const { storeMov, addVideo, digestFailure } = vi.hoisted(() => ({
  storeMov: vi.fn(), addVideo: vi.fn(), digestFailure: { error: undefined as Error | undefined },
}));
vi.mock('./overlayMovConversion', () => ({ storeMovAsWebm: storeMov }));
vi.mock('../../db', () => ({ addSharedVideo: addVideo }));
vi.mock('./overlayFileDigest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./overlayFileDigest')>();
  return {
    digestFile: async (filePath: string) => {
      if (digestFailure.error) throw digestFailure.error;
      return actual.digestFile(filePath);
    },
  };
});

import { OVERLAY_FOLDER } from '../../shared/config';
import { storeAndRecordSharedVideo } from './sharedOverlayVideoStorage';

const sharedDir = path.join(OVERLAY_FOLDER, 'shared');
const input = Buffer.from('the uploaded MOV bytes');
const output = Buffer.from('the transcoded WebM bytes, which differ from the input');
const video = { name: 'Clap', uploadedBy: 'u1' };

beforeEach(() => {
  vi.clearAllMocks();
  digestFailure.error = undefined;
  fs.rmSync(sharedDir, { recursive: true, force: true });
  // Like storeMovAsWebm: reads the placed source and writes different bytes to <base>.webm.
  storeMov.mockImplementation(async (dir: string, baseName: string, placeSource: (p: string) => Promise<void>) => {
    const source = path.join(dir, `${baseName}.source`);
    await placeSource(source);
    fs.rmSync(source);
    fs.writeFileSync(path.join(dir, `${baseName}.webm`), output);
    return `${baseName}.webm`;
  });
  addVideo.mockResolvedValue(4);
});

afterAll(() => { fs.rmSync(OVERLAY_FOLDER, { recursive: true, force: true }); });

describe('shared video storage on disk', () => {
  it('records the hash and size of the final transcoded file, not of the input', async () => {
    const filename = await storeAndRecordSharedVideo(video, async (p) => { fs.writeFileSync(p, input); });
    expect(addVideo).toHaveBeenCalledWith('Clap', filename, 'u1', {
      sha256: createHash('sha256').update(output).digest('hex'),
      size: output.length,
    });
    expect(createHash('sha256').update(input).digest('hex')).not.toBe(addVideo.mock.calls[0]![3].sha256);
    expect(fs.existsSync(path.join(sharedDir, filename))).toBe(true);
  });

  it('leaves no file and no row when hashing fails', async () => {
    digestFailure.error = Object.assign(new Error('read'), { code: 'EIO' });
    await expect(storeAndRecordSharedVideo(video, async (p) => { fs.writeFileSync(p, input); }))
      .rejects.toMatchObject({ code: 'EIO' });
    expect(addVideo).not.toHaveBeenCalled();
    expect(fs.readdirSync(sharedDir)).toEqual([]);
  });

  it('leaves no file behind when the insert fails', async () => {
    addVideo.mockRejectedValue(new Error('db'));
    await expect(storeAndRecordSharedVideo(video, async (p) => { fs.writeFileSync(p, input); })).rejects.toThrow('db');
    expect(fs.readdirSync(sharedDir)).toEqual([]);
  });
});
