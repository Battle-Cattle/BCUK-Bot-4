import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import * as acorn from 'acorn';

/**
 * Guards against dead code in the panel's browser scripts (`public/`), which Knip and ESLint
 * can't see: a `public/` file nothing loads, and a top-level function or constant nothing uses.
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
 * Recursively lists files under a directory.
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

/**
 * Escapes a string for use inside a regular expression.
 * @param s - Literal text
 * @returns The text with regex metacharacters escaped
 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes the comments from a browser script so a global-name header or a JSDoc mention
 * doesn't count as a use.
 * @param source - JavaScript source text
 * @returns The source with every comment blanked out
 */
function stripComments(source: string): string {
  const ranges: Array<[number, number]> = [];
  acorn.parse(source, { ecmaVersion: 2024, sourceType: 'script', onComment: (_b, _t, start, end) => ranges.push([start, end]) });
  let out = '';
  let pos = 0;
  for (const [start, end] of ranges) {
    out += source.slice(pos, start) + ' ';
    pos = end;
  }
  return out + source.slice(pos);
}

/**
 * Lists the names a classic script declares at its top level (functions, classes, var/let/const).
 * @param source - JavaScript source text
 * @returns The top-level declared names
 */
function topLevelNames(source: string): string[] {
  const ast = acorn.parse(source, { ecmaVersion: 2024, sourceType: 'script' });
  const names: string[] = [];
  for (const node of ast.body) {
    if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) names.push(node.id.name);
    else if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) if (d.id.type === 'Identifier') names.push(d.id.name);
    }
  }
  return names;
}

const publicFiles = fs
  .readdirSync(PUBLIC_DIR, { withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => e.name);
const scripts = publicFiles.filter((f) => f.endsWith('.js'));
const stylesheets = publicFiles.filter((f) => f.endsWith('.css'));

const viewText = walk(path.join(ROOT, 'views'), (f) => f.endsWith('.ejs')).map(read);
const sourceText = walk(path.join(ROOT, 'src'), (f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map(read);
const testText = walk(path.join(ROOT, 'src'), (f) => f.endsWith('.test.ts') && !f.endsWith('publicAssets.test.ts')).map(read);
const scriptSource = new Map(scripts.map((f) => [f, read(path.join(PUBLIC_DIR, f))]));
const strippedScripts = new Map([...scriptSource].map(([f, src]) => [f, stripComments(src)]));

describe('public/ assets are referenced', () => {
  it('every allowlist entry names an existing file', () => {
    for (const f of Object.keys(UNREFERENCED_ALLOWLIST)) expect(publicFiles).toContain(f);
  });

  it.each([...scripts, ...stylesheets])('%s is loaded by a view, partial or source file', (file) => {
    if (file in UNREFERENCED_ALLOWLIST) return;
    const re = new RegExp(`(?<![\\w.-])/?${escapeRe(file)}(?![\\w-])`);
    const others = [...strippedScripts].filter(([f]) => f !== file).map(([, s]) => s);
    const referenced = [...viewText, ...sourceText, ...others].some((t) => re.test(t));
    expect(referenced, `public/${file} is not referenced by any view, partial, source file or script`).toBe(true);
  });
});

describe('browser scripts have no unused top-level names', () => {
  it.each(scripts)('%s', (file) => {
    const own = strippedScripts.get(file) ?? '';
    const elsewhere = [
      ...[...strippedScripts].filter(([f]) => f !== file).map(([, s]) => s),
      ...viewText,
      ...testText,
    ].join('\n');
    const unused = topLevelNames(own).filter((name) => {
      const re = new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`, 'g');
      const usedHere = (own.match(re) ?? []).length > 1; // 1 = its own declaration
      return !usedHere && !new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`).test(elsewhere);
    });
    expect(unused, `public/${file} declares top-level names nothing uses`).toEqual([]);
  });
});

/**
 * Collects the `public/` scripts a view loads, following its `include('...')` partials.
 * @param viewsDir - Absolute path of the views directory
 * @param name - View or partial name relative to `views/`, without extension
 * @param seen - Partials already visited, to stop include cycles
 * @returns Script file names in load order
 */
function scriptsLoadedBy(viewsDir: string, name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const file = path.join(viewsDir, `${name}.ejs`);
  if (!fs.existsSync(file)) return [];
  const text = read(file);
  const out: string[] = [];
  for (const m of text.matchAll(/<script[^>]*\ssrc="\/([\w.-]+\.js)"/g)) out.push(m[1]!);
  const dir = path.dirname(name);
  for (const m of text.matchAll(/include\(\s*'([^']+)'/g)) {
    const target = m[1]!.startsWith('partials/') ? m[1]! : path.posix.join(dir === '.' ? '' : dir, m[1]!);
    out.push(...scriptsLoadedBy(viewsDir, target, seen));
  }
  return out;
}

describe('scripts on one page never redeclare a top-level name', () => {
  const viewsDir = path.join(ROOT, 'views');
  const views = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ejs')).map((f) => f.slice(0, -4));

  it.each(views)('%s', (view) => {
    const owners = new Map<string, string[]>();
    for (const file of new Set(scriptsLoadedBy(viewsDir, view))) {
      const src = scriptSource.get(file);
      if (src === undefined) continue;
      for (const name of topLevelNames(src)) owners.set(name, [...(owners.get(name) ?? []), file]);
    }
    const clashes = [...owners].filter(([, files]) => files.length > 1).map(([n, files]) => `${n}: ${files.join(', ')}`);
    expect(clashes).toEqual([]);
  });
});
