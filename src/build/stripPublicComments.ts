/**
 * Deploy-time step: writes copies of the browser CSS and JS under `public/` with every comment
 * removed, so the comments (which stay in the sources) are not sent to browsers.
 *
 * It uses real parsers (acorn for JS, postcss for CSS) and cuts out only the comment ranges they
 * report, so every other byte is unchanged: no re-printing, no renaming, no syntax lowering.
 * Each output is checked against its source (JS: identical syntax tree; CSS: no comment node left
 * and identical rules, properties and values), and any failure throws, which fails the build and
 * rolls the deploy back. A comment that postcss keeps inside a selector, value or at-rule's
 * parameters (one glued between two tokens, as in `red/**\/blue`) is the author's own text and is
 * left as it is: removing it would mean re-implementing CSS tokenising, which is not worth the risk.
 *
 * Build-only: `deploy.sh` runs the compiled file before `npm prune --omit=dev`. Nothing in the
 * running app may import this module, because acorn and postcss are dev dependencies.
 */
import fs from 'fs';
import path from 'path';
import { parse as parseJs } from 'acorn';
import type { Comment } from 'acorn';
import { parse as parseCss } from 'postcss';
import type { AnyNode, Container } from 'postcss';
import { STRIP_MANIFEST_FILE, hashBytes, listAssetFiles } from '../web/publicManifest';

const CACHE_VERSION_PLACEHOLDER = '__CACHE_VERSION__';
const SERVICE_WORKER_FILE = 'service-worker.js';
const CSS_COMMENT_PATTERN = /\/\*[\s\S]*?\*\//g;
// Built from code points: a literal U+2028 or U+2029 in a regex literal is easily mangled by tools.
const LINE_BREAK_PATTERN = new RegExp(`\\r\\n|[\\r\\n${String.fromCharCode(0x2028, 0x2029)}]`, 'g');

/**
 * Throws when a safety check on a stripped file fails.
 * @param ok whether the check passed
 * @param message what went wrong, when it did not
 * @throws always when `ok` is false
 */
export function ensure(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}

/**
 * Parses a classic (non-module) script and returns the comments it contains.
 * @param src JavaScript source text
 * @returns the parsed syntax tree and every comment with its character range
 */
function parseScript(src: string): { ast: unknown; comments: Comment[] } {
  const comments: Comment[] = [];
  const ast = parseJs(src, { ecmaVersion: 'latest', sourceType: 'script', onComment: comments });
  return { ast, comments };
}

/**
 * Serialises a syntax tree without character positions, so two trees compare equal when the
 * code is the same even if its layout differs.
 * @param ast syntax tree from acorn
 * @returns a JSON string of the tree with `start` and `end` left out
 */
function positionFreeJson(ast: unknown): string {
  return JSON.stringify(ast, (key, value: unknown) => {
    if (key === 'start' || key === 'end') return undefined;
    return typeof value === 'bigint' ? String(value) : value; // BigInt literals (1n) can't be serialised as they are
  });
}

/**
 * Builds what replaces one comment: its line breaks (so line numbers and automatic semicolon
 * insertion are unchanged), or a single space for a comment on one line.
 * @param text the comment's full source text
 * @returns the replacement text
 */
function commentReplacement(text: string): string {
  const newlines = text.match(LINE_BREAK_PATTERN);
  if (newlines) return newlines.join('');
  return text.startsWith('//') ? '' : ' ';
}

/**
 * Removes every comment from a classic script, changing nothing else.
 * @param src JavaScript source text
 * @returns the source without comments
 * @throws if the source does not parse, or if the result is not the same program
 */
export function stripJs(src: string): string {
  const { ast, comments } = parseScript(src);
  let out = src;
  for (const comment of [...comments].sort((a, b) => b.start - a.start)) {
    const before = out.slice(0, comment.start).replace(/[ \t]+$/, '');
    out = before + commentReplacement(src.slice(comment.start, comment.end)) + out.slice(comment.end);
  }
  const stripped = parseScript(out);
  ensure(stripped.comments.length === 0, 'comments remain after stripping JavaScript');
  ensure(positionFreeJson(stripped.ast) === positionFreeJson(ast), 'stripping comments changed the JavaScript syntax tree');
  return out;
}

/**
 * Removes comments from what postcss keeps on a node besides its comment nodes: the raw whitespace
 * strings between tokens, and the raw copies of a value, selector or at-rule's parameters, which
 * is where postcss keeps a comment that has whitespace beside it. The cleaned `value`, `selector`
 * and `params` are used instead.
 * @param node a postcss node to clean in place
 */
function cleanRaws(node: AnyNode): void {
  const raws = node.raws as Record<string, unknown>;
  for (const key of Object.keys(raws)) {
    const raw = raws[key];
    if (key === 'value' || key === 'selector' || key === 'params') delete raws[key];
    else if (typeof raw === 'string') raws[key] = raw.replace(CSS_COMMENT_PATTERN, '');
  }
}

/**
 * Lists a CSS tree's rules, at-rules and declarations in order, ignoring comments and layout.
 * Whitespace is collapsed, because removing a comment can leave a different amount of it.
 * @param node the container to describe (a root, rule or at-rule)
 * @param into the list to append to
 * @returns the same list, for chaining
 */
function describeCss(node: Container, into: string[] = []): string[] {
  const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
  node.each((child) => {
    if (child.type === 'decl') into.push(`decl ${child.prop}:${squash(child.value)}${child.important ? '!' : ''}`);
    else if (child.type === 'rule') into.push(squash(`rule ${child.selector}`));
    else if (child.type === 'atrule') into.push(squash(`at ${child.name} ${child.params}`));
    if (child.type === 'rule' || child.type === 'atrule') describeCss(child, into);
  });
  return into;
}

/**
 * Removes every comment postcss reports from a stylesheet, changing nothing else.
 * @param src CSS source text
 * @returns the stylesheet without those comments
 * @throws if the source does not parse, or if the result still has a comment node or different rules
 */
export function stripCss(src: string): string {
  const root = parseCss(src);
  const before = describeCss(root);
  root.walkComments((comment) => {
    comment.remove();
  });
  root.walk(cleanRaws);
  root.raws.after = (root.raws.after ?? '').replace(CSS_COMMENT_PATTERN, '');
  const out = root.toString();
  const stripped = parseCss(out);
  let commentNodes = 0;
  stripped.walkComments(() => {
    commentNodes++;
  });
  ensure(commentNodes === 0, 'comments remain after stripping CSS');
  ensure(JSON.stringify(describeCss(stripped)) === JSON.stringify(before), 'stripping comments changed the CSS rules');
  return out;
}

/**
 * Writes comment-free copies of every `.js` and `.css` file under `srcDir` into `outDir`, with
 * the same relative paths and the sources' modification times (static file ETags are built from
 * size and modification time, so a fresh time would make every browser re-download every file
 * after each deploy). Other files, such as HTML, the manifest and icons, are not copied: the app
 * serves those from the repository's `public/`.
 * @param srcDir absolute or relative path of the repository's `public/`
 * @param outDir path to write the stripped copies into (created if missing)
 * @returns the relative paths of the files written
 * @throws if any file fails to strip or verify, or the service worker loses its cache placeholder
 */
export function stripPublicTree(srcDir: string, outDir: string): string[] {
  const files = listAssetFiles(srcDir);
  // The hash of the bytes each copy was made from, taken when they are read, not read again afterwards
  const sourceHashes: Array<[string, string]> = [];
  for (const relative of files) {
    const source = path.join(srcDir, relative);
    const bytes = fs.readFileSync(source);
    sourceHashes.push([relative, hashBytes(bytes)]);
    const text = bytes.toString('utf8');
    let stripped: string;
    try {
      stripped = relative.endsWith('.css') ? stripCss(text) : stripJs(text);
    } catch (err) {
      throw new Error(`${relative}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    ensure(
      relative !== SERVICE_WORKER_FILE || stripped.includes(CACHE_VERSION_PLACEHOLDER),
      `${relative}: lost the ${CACHE_VERSION_PLACEHOLDER} placeholder`,
    );
    const target = path.join(outDir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, stripped);
    const { atime, mtime } = fs.statSync(source);
    fs.utimesSync(target, atime, mtime);
  }
  // Which sources this strip was made from, so the app can tell when the copies have gone stale
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = Object.fromEntries(sourceHashes.sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(path.join(outDir, STRIP_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return files;
}

/**
 * Command-line logic: `stripPublicComments.js <publicDir> <outDir>`.
 * @param argv the two path arguments
 * @param out where the one-line result goes
 * @param err where a usage or failure message goes
 * @returns the process exit code: 0 on success, 1 when stripping failed, 2 for bad arguments
 */
export function runCli(argv: string[], out: (line: string) => void, err: (line: string) => void): number {
  const [srcDir, outDir] = argv;
  if (!srcDir || !outDir) {
    err('usage: node stripPublicComments.js <publicDir> <outDir>');
    return 2;
  }
  try {
    out(`Stripped comments from ${stripPublicTree(srcDir, outDir).length} files into ${outDir}`);
    return 0;
  } catch (error) {
    err(`Stripping comments failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = runCli(
    process.argv.slice(2),
    (line) => process.stdout.write(`${line}\n`),
    (line) => process.stderr.write(`${line}\n`),
  );
}
