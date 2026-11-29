import fs from 'fs';
import path from 'path';

/**
 * Works out which directories serve the panel's static files, in priority order.
 *
 * In a deployed build, `deploy.sh` writes comment-stripped copies of the CSS and JS into
 * `dist/public`; those are served first, and the repository's `public/` (which still holds the
 * HTML, manifest, icons and downloads) answers whatever the built copy doesn't have. In
 * development, under ts-node and in tests, there is no built copy and only `public/` is served.
 * @param moduleDir directory of the running module: `dist/web` when built, `src/web` in development
 * @returns absolute paths of the directories to serve, highest priority first
 */
export function resolveServedPublicDirs(moduleDir: string): string[] {
  const builtDir = path.join(moduleDir, '../public');
  const repoDir = path.join(moduleDir, '../../public');
  return fs.existsSync(builtDir) ? [builtDir, repoDir] : [repoDir];
}

/** The directories this process serves static files from, highest priority first. */
export const SERVED_PUBLIC_DIRS: string[] = resolveServedPublicDirs(__dirname);
