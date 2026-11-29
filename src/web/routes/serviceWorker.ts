import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { SERVED_PUBLIC_DIRS } from '../publicDirs';

const log = createLogger('ServiceWorker');
const router = Router();

const SERVICE_WORKER_FILE = 'service-worker.js';
const CACHE_VERSION_PLACEHOLDER = '__CACHE_VERSION__';

// Excluded from the version hash: `downloads/` holds runtime-generated content unrelated to
// app code, and service-worker.js itself is excluded so hashing doesn't depend on its own
// not-yet-substituted placeholder text.
const HASH_EXCLUDED_TOP_LEVEL_ENTRIES = new Set(['downloads', 'service-worker.js']);

/**
 * Recursively lists every file under `dir`, as paths relative to `rootDir`, skipping any
 * entry whose top-level (relative to `rootDir`) path segment is in
 * {@link HASH_EXCLUDED_TOP_LEVEL_ENTRIES}. Also skips any entry whose real (symlink-resolved)
 * path escapes `rootDir` — a containment check against `fs.realpathSync`, not just the literal
 * path string, since a symlink inside `rootDir` can point anywhere on disk and a naive
 * `path.relative`/`path.resolve` check never follows it. This guards against a future caller
 * passing untrusted `rootDir`/`dir` values, which could otherwise read outside the intended tree.
 * @param rootDir - The directory relative paths (and the exclusion/containment checks) are
 *   computed against. Resolved once per top-level call.
 * @param dir - Directory to walk on this call (absolute path); defaults to `rootDir` for the
 *   initial call, and is the current subdirectory on recursive calls.
 * @param realRoot - The symlink-resolved form of `rootDir`, threaded through recursive calls so
 *   it's only computed once; callers should omit this.
 * @returns Relative file paths, in directory-listing order (not yet sorted).
 */
function listFilesRecursive(
  rootDir: string,
  dir: string = rootDir,
  realRoot: string = fs.realpathSync(rootDir),
): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolutePath = path.resolve(dir, entry.name);
    const relativePath = path.relative(rootDir, absolutePath);
    if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      continue;
    }
    const realPath = fs.realpathSync(absolutePath);
    const realRelativePath = path.relative(realRoot, realPath);
    if (
      realRelativePath === '..' ||
      realRelativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelativePath)
    ) {
      continue;
    }
    const topLevelSegment = relativePath.split(path.sep)[0]!; // split() always returns at least one element
    if (HASH_EXCLUDED_TOP_LEVEL_ENTRIES.has(topLevelSegment)) continue;
    if (entry.isDirectory()) files.push(...listFilesRecursive(rootDir, absolutePath, realRoot));
    else files.push(relativePath);
  }
  return files;
}

/**
 * Finds the directory that serves a file: the first of `dirs` that has it, the same precedence
 * as the static mounts in `server.ts`, so the hash covers the bytes a browser actually gets.
 * @param dirs - Served directories, highest priority first.
 * @param relativePath - File path relative to each directory.
 * @returns Absolute path of the file in the highest-priority directory that has it.
 */
function servedPathOf(dirs: string[], relativePath: string): string {
  const owner = dirs.find((dir) => fs.existsSync(path.join(dir, relativePath))) ?? dirs[0]!; // dirs is never empty
  return path.join(owner, relativePath);
}

/**
 * Computes a short content hash of every file the panel serves from `publicDirs` (excluding
 * `downloads/` and `service-worker.js` itself), used as the service worker's cache-busting
 * version — so any static-asset change automatically invalidates old caches, with no version
 * string to remember to bump by hand. When a file exists in more than one directory, the copy
 * in the first directory is the one hashed, matching what is served.
 * @param publicDirs - Served directories, highest priority first (a single path is accepted too).
 *   Defaults to this process's served directories; overridable for tests.
 * @returns A 16-character hex digest.
 */
export function computeStaticAssetsVersion(publicDirs: string | string[] = SERVED_PUBLIC_DIRS): string {
  const dirs = Array.isArray(publicDirs) ? publicDirs : [publicDirs];
  const relativePaths = new Set(dirs.flatMap((dir) => (fs.existsSync(dir) ? listFilesRecursive(dir) : [])));
  const hash = createHash('sha256');
  for (const relativePath of [...relativePaths].sort()) {
    hash.update(relativePath);
    hash.update(fs.readFileSync(servedPathOf(dirs, relativePath)));
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Substitutes every occurrence of the `__CACHE_VERSION__` placeholder in `template` with
 * `version`.
 * @param template - The service worker source, containing the literal placeholder text.
 * @param version - The computed cache version to substitute in.
 * @returns The service worker source with the placeholder replaced.
 */
export function renderServiceWorker(template: string, version: string): string {
  return template.split(CACHE_VERSION_PLACEHOLDER).join(version);
}

/**
 * Builds the service worker script the panel serves: the template from the highest-priority
 * served directory with its cache-version placeholder replaced by the content hash. A failure
 * computing the hash (e.g. a broken symlink in a served directory) falls back to the raw,
 * unsubstituted template rather than crashing startup — the service worker still functions, just
 * without automatic cache invalidation.
 * @param publicDirs - Served directories, highest priority first.
 * @returns The service worker source to send.
 */
export function buildServiceWorkerBody(publicDirs: string[]): string {
  const template = fs.readFileSync(servedPathOf(publicDirs, SERVICE_WORKER_FILE), 'utf8');
  try {
    return renderServiceWorker(template, computeStaticAssetsVersion(publicDirs));
  } catch (err) {
    log.error('Failed to prepare service-worker.js — serving the unsubstituted template as a fallback:', err);
    return template;
  }
}

// Computed once at startup — the served files only change between deploys (process restarts),
// not while the process is running.
const serviceWorkerBody = buildServiceWorkerBody(SERVED_PUBLIC_DIRS);

/**
 * GET /service-worker.js — serves the service worker script with its cache-version
 * placeholder substituted for a content hash of every file in `public/`. `Cache-Control:
 * no-cache` ensures the browser always revalidates with the server before reusing a cached
 * copy of this script, so an updated hash is never masked by HTTP-level caching stacked on
 * top of the service worker's own update-check cycle.
 * @param _req - Express request (unused).
 * @param res - Express response; sends the substituted service worker source.
 */
router.get('/service-worker.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(serviceWorkerBody);
});

export default router;
