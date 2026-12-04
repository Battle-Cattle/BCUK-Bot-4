import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  findNameClashes,
  findUnreferencedAssets,
  findUnusedTopLevelNames,
  identifierNames,
  scriptsLoadedBy,
} from '../test-utils/publicScriptAnalysis';

/**
 * Guards against dead code in the panel's browser scripts (`public/`), which Knip and ESLint
 * can't see: a `public/` file nothing loads, a top-level function or constant nothing uses, and
 * two scripts on one page declaring the same top-level name. The checks themselves are tested
 * against planted fixtures in `publicScriptAnalysis.test.ts`.
 */

const ROOT = path.join(__dirname, '../..');
const PUBLIC_DIR = path.join(ROOT, 'public');

/**
 * Files in `public/` that no view, partial or source file names, with the reason each is
 * still wanted. Keep it short: a file that is loaded by a view needs no entry.
 */
const UNREFERENCED_ALLOWLIST: Record<string, string> = {
  // (none today)
};

/**
 * Recursively lists files under a directory, skipping `node_modules` and `vendor`.
 * @param dir - Absolute path of the directory to walk
 * @param keep - Predicate choosing which file paths to return
 * @returns Absolute paths of the matching files
 */
function walk(dir: string, keep: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, keep));
    else if (keep(full)) out.push(full);
  }
  return out;
}

/**
 * Reads a file as UTF-8 text.
 * @param file - Absolute path of the file
 * @returns The file's text
 */
function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

const publicFiles = fs
  .readdirSync(PUBLIC_DIR, { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name);
const scripts = publicFiles.filter((f) => f.endsWith('.js'));
const assets = publicFiles.filter((f) => f.endsWith('.js') || f.endsWith('.css'));

const viewsDir = path.join(ROOT, 'views');
const viewFiles = walk(viewsDir, (f) => f.endsWith('.ejs'));
const viewSources = new Map(viewFiles.map((f) => [path.relative(viewsDir, f).slice(0, -4).split(path.sep).join('/'), read(f)]));
const sourceText = walk(path.join(ROOT, 'src'), (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(read);
const testText = walk(path.join(ROOT, 'src'), (f) => f.endsWith('.test.ts') && !f.endsWith('publicAssets.test.ts') && !f.endsWith('publicScriptAnalysis.test.ts')).map(read);
const scriptSource = new Map(scripts.map((f) => [f, read(path.join(PUBLIC_DIR, f))]));

describe('public/ assets are referenced', () => {
  it('every allowlist entry names an existing file', () => {
    for (const f of Object.keys(UNREFERENCED_ALLOWLIST)) expect(publicFiles).toContain(f);
  });

  it('every public/*.js and *.css is loaded by a view, partial, source file or script', () => {
    const missing = assets.filter((file) => {
      const others = [...scriptSource].filter(([f]) => f !== file).map(([, s]) => s);
      const texts = [...[...viewSources.values()].map((v) => v.replace(/<%#[\s\S]*?%>/g, '')), ...sourceText, ...others];
      return findUnreferencedAssets([file], texts, new Set(Object.keys(UNREFERENCED_ALLOWLIST))).length > 0;
    });
    expect(missing, 'public/ files nothing references').toEqual([]);
  });
});

describe('browser scripts have no unused top-level names', () => {
  it('every top-level function and constant is used by a script or test', () => {
    // Only tests that load something from public/ can use a script's names, and parsing every test file is slow.
    const testIdentifiers = new Set(testText.filter((t) => t.includes('public')).flatMap((t) => [...identifierNames(t)]));
    expect(findUnusedTopLevelNames(scriptSource, testIdentifiers)).toEqual([]);
  });
});

describe('scripts on one page never redeclare a top-level name', () => {
  const pages = [...viewSources.keys()].filter((name) => !name.includes('/'));

  it.each(pages)('%s', (view) => {
    expect(findNameClashes(scriptsLoadedBy(viewSources, view), scriptSource)).toEqual([]);
  });
});
