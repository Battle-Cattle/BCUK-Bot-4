import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canSymlinkFiles } from './symlinks';

/** Makes `fs.symlinkSync` fail with the given Node error code. */
function failWith(code: string): void {
  vi.spyOn(fs, 'symlinkSync').mockImplementation(() => {
    throw Object.assign(new Error(code), { code });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('canSymlinkFiles', () => {
  it('is true when the link can be created', () => {
    vi.spyOn(fs, 'symlinkSync').mockImplementation(() => {});
    expect(canSymlinkFiles()).toBe(true);
  });

  it('is false when the platform refuses for lack of privilege', () => {
    failWith('EPERM');
    expect(canSymlinkFiles()).toBe(false);
  });

  it('rethrows any other failure rather than skipping tests over it', () => {
    failWith('ENOSPC');
    expect(() => canSymlinkFiles()).toThrow('ENOSPC');
  });
});
