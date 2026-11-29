import fs from 'fs';
import path from 'path';
import { createLogger } from '../shared/logger';
import { manifestStaleReason } from './publicManifest';

const log = createLogger('PublicDirs');

/**
 * Works out which directories serve the panel's static files, in priority order.
 *
 * In a deployed build, `deploy.sh` writes comment-stripped copies of the CSS and JS into
 * `dist/public`, with a manifest of the sources they were made from; those are served first, and
 * the repository's `public/` (which still holds the HTML, manifest, icons and downloads) answers
 * whatever the built copy doesn't have. In development, under ts-node and in tests, there is no
 * built copy and only `public/` is served.
 *
 * A built copy whose manifest no longer matches `public/` (the sources were edited, or an older
 * `dist/` was rebuilt by hand without a deploy) is ignored, so a stale copy can never hide the
 * edited files: failing safe only means the comments are served. The check, like the rest of this
 * list, runs once when the process starts, so a source edited while the bot is running is picked
 * up on the next restart, not immediately.
 * @param moduleDir directory of the running module: `dist/web` when built, `src/web` in development
 * @param warn called with a message when a built copy is ignored because it is stale
 * @returns absolute paths of the directories to serve, highest priority first
 */
export function resolveServedPublicDirs(moduleDir: string, warn: (message: string) => void = () => undefined): string[] {
  const builtDir = path.join(moduleDir, '../public');
  const repoDir = path.join(moduleDir, '../../public');
  if (!fs.existsSync(builtDir)) return [repoDir];
  let stale: string | null;
  try {
    stale = manifestStaleReason(repoDir, builtDir);
  } catch (err) {
    // An unreadable source (a dangling symlink, a permissions error) must not stop the bot starting
    stale = `it could not be checked: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (stale === null) return [builtDir, repoDir];
  warn(`Ignoring the stripped copy in ${builtDir} (${stale}); serving public/ as it is. A deploy rebuilds it.`);
  return [repoDir];
}

/** The directories this process serves static files from, highest priority first. */
export const SERVED_PUBLIC_DIRS: string[] = resolveServedPublicDirs(__dirname, (message) => log.warn(message));
