import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Says whether this machine can create a file symlink. Windows refuses (`EPERM`) without the
 * symlink privilege, so a test that needs one skips there. A link to a directory needs no
 * privilege when it is created as a `'junction'` (ignored on other platforms), so don't skip for those.
 * @returns true when a file symlink could be created in the temp directory
 */
export function canSymlinkFiles(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-probe-'));
  try {
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'file');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw err;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
