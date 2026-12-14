import fs from 'fs';
import { createHash } from 'crypto';

/** The SHA-256 and byte size of one file, taken in a single read so they describe the same bytes. */
export interface FileDigest {
  /** Lowercase hex SHA-256 of the file's bytes. */
  sha256: string;
  /** Number of bytes that were hashed. */
  size: number;
}

/**
 * Streams a file through SHA-256, counting the bytes as it goes, so a large video is never held in
 * memory and the size is exactly what was hashed (not a separate `stat` that could disagree).
 * @param filePath - Absolute path of the file to digest.
 * @returns The file's hash and size.
 * @throws The read error (e.g. `code: 'ENOENT'` when the file is missing).
 */
export async function digestFile(filePath: string): Promise<FileDigest> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.length;
  }
  return { sha256: hash.digest('hex'), size };
}
