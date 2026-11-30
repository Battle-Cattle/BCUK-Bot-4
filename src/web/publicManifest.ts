import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * Name of the file the deploy-time comment stripper writes beside its stripped copies. It is a
 * dotfile, so `express.static` (which ignores dotfiles) never serves it.
 */
export const STRIP_MANIFEST_FILE = '.strip-manifest.json';

/** Top-level entries of `public/` that are never stripped or tracked: runtime-generated content. */
const SKIPPED_TOP_LEVEL_ENTRIES = new Set(['downloads']);

/**
 * Lists every `.js` and `.css` file under a directory, as paths relative to it, skipping the
 * top-level entries in {@link SKIPPED_TOP_LEVEL_ENTRIES}.
 * @param root absolute path of the directory being scanned
 * @param dir directory to read on this call (the recursion's current directory)
 * @returns relative file paths
 */
export function listAssetFiles(root: string, dir: string = root): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    const relative = path.relative(root, full);
    if (SKIPPED_TOP_LEVEL_ENTRIES.has(relative.split(path.sep)[0]!)) return []; // split() always returns one element
    if (entry.isDirectory()) return listAssetFiles(root, full);
    return /\.(js|css)$/.test(entry.name) ? [relative] : [];
  });
}

/**
 * Hashes bytes.
 * @param bytes the content to hash
 * @returns the SHA-256 digest, as hex
 */
export function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Hashes a file's contents.
 * @param file path of the file to read
 * @returns the SHA-256 digest of its bytes, as hex
 */
function hashFile(file: string): string {
  return hashBytes(fs.readFileSync(file));
}

/**
 * Records the content hash of each source file a strip was made from.
 * @param srcDir directory the sources are read from (the repository's `public/`)
 * @param files relative paths of the files that were stripped
 * @returns a map from relative path to the SHA-256 of that source file
 */
export function buildManifest(srcDir: string, files: string[]): Record<string, string> {
  return Object.fromEntries([...files].sort().map((relative) => [relative, hashFile(path.join(srcDir, relative))]));
}

/**
 * Reads the manifest a strip left in a built directory.
 * @param builtDir directory holding the stripped copies
 * @returns the manifest, or null when it is missing or not a map of strings
 */
function readManifest(builtDir: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(builtDir, STRIP_MANIFEST_FILE), 'utf8'));
    const entries = typeof parsed === 'object' && parsed !== null ? Object.values(parsed) : [];
    return entries.every((value) => typeof value === 'string') ? (parsed as Record<string, string>) : null;
  } catch {
    return null;
  }
}

/**
 * Says whether a stripped copy no longer matches the sources it was made from, which happens when
 * `public/` is edited, or an older `dist/` is rebuilt by hand, after the last deploy's strip.
 * Serving such a copy would show browsers old CSS and JS in place of the edited files.
 * @param srcDir the repository's `public/`
 * @param builtDir the directory holding the stripped copies and their manifest
 * @returns why the copy is stale, or null when it matches the sources exactly
 */
export function manifestStaleReason(srcDir: string, builtDir: string): string | null {
  const manifest = readManifest(builtDir);
  if (!manifest) return 'it has no readable manifest';
  const current = listAssetFiles(srcDir);
  if (current.length !== Object.keys(manifest).length) return 'the set of CSS and JS files changed since the strip';
  for (const relative of current) {
    if (manifest[relative] !== hashFile(path.join(srcDir, relative))) return `${relative} changed since the strip`;
    if (!fs.existsSync(path.join(builtDir, relative))) return `${relative} is missing from it`;
  }
  return null;
}
