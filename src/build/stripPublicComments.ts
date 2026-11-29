/**
 * Deploy-time step: writes copies of the browser CSS and JS under `public/` with every comment
 * removed, so the comments (which stay in the sources) are not sent to browsers.
 *
 * It uses real parsers (acorn for JS, postcss for CSS) and cuts out only the comment ranges they
 * report, so every other byte is unchanged: no re-printing, no renaming, no syntax lowering.
 * Each output is checked against its source (JS: identical syntax tree; CSS: identical rules,
 * properties and values), and any failure throws, which fails the build and rolls the deploy back.
 *
 * Build-only: `deploy.sh` runs the compiled file before `npm prune --omit=dev`. Nothing in the
 * running app may import this module, because acorn and postcss are dev dependencies.
 */
import fs from 'fs';
import path from 'path';
import { parse as parseJs } from 'acorn';
import type { Comment } from 'acorn';
import { parse as parseCss } from 'postcss';
import type { AnyNode, Container, Root } from 'postcss';

const CACHE_VERSION_PLACEHOLDER = '__CACHE_VERSION__';
const SERVICE_WORKER_FILE = 'service-worker.js';
/** Top-level entries of `public/` that are never copied: runtime-generated content. */
const SKIPPED_TOP_LEVEL_ENTRIES = new Set(['downloads']);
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
 * Whether a character can be part of a CSS identifier or number, so two of them side by side
 * would merge into one token.
 * @param ch a single character, or undefined at the start or end of the text
 * @returns true when the character is a letter, digit, hyphen, underscore, backslash or non-ASCII
 */
function isTokenChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return ch.charCodeAt(0) > 0x7f || /[\w\\-]/.test(ch);
}

/**
 * Finds where a comment-free scan should resume after `url(` with an unquoted address, whose
 * contents (which may include `/*`) are not comments.
 * @param text the CSS text
 * @param start index just after the opening parenthesis
 * @returns the index just after the closing parenthesis, or `start` when the address is quoted
 */
function skipUnquotedUrl(text: string, start: number): number {
  let i = start;
  // CSS whitespace: space, tab, line feed, carriage return and form feed (not JavaScript's wider \s)
  while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r' || text[i] === '\f') i++;
  if (text[i] === '"' || text[i] === "'") return start;
  // The first closing parenthesis that is not escaped with a backslash
  while (i < text.length && text[i] !== ')') i += text[i] === '\\' ? 2 : 1;
  return Math.min(i + 1, text.length);
}

/**
 * Reads the CSS identifier that starts at `start` and decodes its escapes: a backslash followed
 * by one to six hex digits (and one optional whitespace character) is that code point, and a
 * backslash followed by anything else is that character.
 * @param text the CSS text
 * @param start index of the identifier's first character
 * @returns the decoded name and the index just after the identifier
 */
function readIdentifier(text: string, start: number): { name: string; end: number } {
  let name = '';
  let i = start;
  while (i < text.length && isTokenChar(text[i])) {
    if (text[i] !== '\\') {
      name += text[i];
      i++;
      continue;
    }
    const hex = /^[0-9a-f]{1,6}/i.exec(text.slice(i + 1, i + 7));
    i += 1 + (hex ? hex[0].length : 0);
    name += hex ? String.fromCodePoint(Math.min(parseInt(hex[0], 16), 0x10ffff)) : (text[i] ?? '');
    i += hex ? Number(/^(\r\n|[ \t\n\r\f])/.exec(text.slice(i, i + 2))?.[0].length ?? 0) : 1;
  }
  return { name, end: i };
}

/**
 * Finds where the unquoted `url(` address begins when a url function name starts at `start`.
 * The name is matched as a whole identifier, without regard to case and after decoding escapes
 * (`URL(`, `\url(` and `\75rl(` all name it), so MYURL( and x-url( are other functions whose
 * contents are not a URL.
 * @param text the CSS text
 * @param start index to look at
 * @returns the index just after the opening parenthesis, or -1 when no url( starts there
 */
function urlOpenEnd(text: string, start: number): number {
  if (isTokenChar(text[start - 1])) return -1;
  const { name, end } = readIdentifier(text, start);
  return name.toLowerCase() === 'url' && text[end] === '(' ? end + 1 : -1;
}

/**
 * Finds the end of a quoted string or an unquoted `url(...)` address that starts at `start`,
 * both of which can contain comment-like text that is not a comment.
 * @param text the CSS text
 * @param start index to look at
 * @returns the index just after the literal, or `start` when none begins there
 */
function literalEnd(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"' || ch === "'") {
    let j = start + 1;
    while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
    return Math.min(j + 1, text.length);
  }
  const open = urlOpenEnd(text, start);
  return open === -1 ? start : Math.max(skipUnquotedUrl(text, open), open);
}

/**
 * Removes every comment from a piece of CSS text (a selector, a value or at-rule parameters),
 * leaving quoted strings and unquoted `url(...)` addresses alone. A comment between two
 * characters that would merge into one token (`red/**\/blue`) becomes a space, so it still reads
 * as two tokens; any other comment (`.a/**\/.b`) is removed outright.
 * @param text the CSS text to clean
 * @returns the text without comments
 */
export function removeCssComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const kept = literalEnd(text, i);
    if (kept > i) {
      out += text.slice(i, kept);
      i = kept;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      const next = close === -1 ? text.length : close + 2;
      out += isTokenChar(out.at(-1)) && isTokenChar(text[next]) ? ' ' : '';
      i = next;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

/**
 * Removes comments from everything postcss keeps on a node: the raw whitespace strings, the
 * selector, the value and the at-rule parameters. Postcss keeps a comment that sits directly
 * between two tokens inside `selector`, `value` or `params` themselves, and keeps another copy
 * with the comments in `raws.value`, `raws.selector` and `raws.params`, which are dropped.
 * @param node a postcss node to clean in place
 */
function cleanRaws(node: AnyNode): void {
  const raws = node.raws as Record<string, unknown>;
  for (const key of Object.keys(raws)) {
    const raw = raws[key];
    if (key === 'value' || key === 'selector' || key === 'params') delete raws[key];
    else if (typeof raw === 'string') raws[key] = raw.replace(CSS_COMMENT_PATTERN, '');
  }
  if (node.type === 'rule') node.selector = removeCssComments(node.selector);
  else if (node.type === 'decl') node.value = removeCssComments(node.value);
  else if (node.type === 'atrule') node.params = removeCssComments(node.params);
}

/**
 * Lists a CSS tree's rules, at-rules and declarations in order, ignoring comments and layout.
 * @param node the container to describe (a root, rule or at-rule)
 * @param into the list to append to
 * @returns the same list, for chaining
 */
function describeCss(node: Container, into: string[] = []): string[] {
  node.each((child) => {
    if (child.type === 'decl') into.push(`decl ${child.prop}:${child.value}${child.important ? '!' : ''}`);
    else if (child.type === 'rule') into.push(`rule ${child.selector}`);
    else if (child.type === 'atrule') into.push(`at ${child.name} ${child.params}`);
    if (child.type === 'rule' || child.type === 'atrule') describeCss(child, into);
  });
  return into;
}

/**
 * Lists what is wrong with a node's raw token strings: a `/*` left in one, or a raw copy of a
 * value, selector or parameter list that was meant to be dropped.
 * @param node a postcss node
 * @returns one description per problem found
 */
function rawProblems(node: AnyNode): string[] {
  const found: string[] = [];
  for (const [key, raw] of Object.entries(node.raws as Record<string, unknown>)) {
    if (key === 'value' || key === 'selector' || key === 'params') found.push(`raws.${key} kept`);
    else if (typeof raw === 'string' && raw.includes('/*')) found.push(`/* in raws.${key}`);
  }
  return found;
}

/**
 * Confirms a stylesheet holds no comments: not as nodes, not inside raw token text and not inside
 * a selector, value or parameter list.
 * @param root a parsed stylesheet
 * @returns true when no comment is left
 */
function hasNoComments(root: Root): boolean {
  const found: string[] = [];
  root.walk((node) => {
    if (node.type === 'comment') found.push('comment node');
    found.push(...rawProblems(node));
  });
  // Postcss keeps a comment glued between two tokens inside these fields themselves
  const checkField = (text: string, what: string): void => {
    if (removeCssComments(text) !== text) found.push(`comment inside a ${what}`);
  };
  root.walkRules((rule) => checkField(rule.selector, 'selector'));
  root.walkDecls((decl) => checkField(decl.value, 'value'));
  root.walkAtRules((atRule) => checkField(atRule.params, 'at-rule'));
  if ((root.raws.after ?? '').includes('/*')) found.push('/* after the last rule');
  return found.length === 0;
}

/**
 * Removes every comment from a stylesheet, changing nothing else.
 * @param src CSS source text
 * @returns the stylesheet without comments
 * @throws if the source does not parse, or if the result has a comment left or different rules
 */
export function stripCss(src: string): string {
  const root = parseCss(src);
  const before = describeCss(root).map(removeCssComments);
  root.walkComments((comment) => {
    comment.remove();
  });
  root.walk(cleanRaws);
  root.raws.after = (root.raws.after ?? '').replace(CSS_COMMENT_PATTERN, '');
  const out = root.toString();
  const stripped = parseCss(out);
  ensure(hasNoComments(stripped), 'comments remain after stripping CSS');
  ensure(JSON.stringify(describeCss(stripped)) === JSON.stringify(before), 'stripping comments changed the CSS rules');
  return out;
}

/**
 * Lists every `.js` and `.css` file under a directory, as paths relative to it, skipping the
 * top-level entries in {@link SKIPPED_TOP_LEVEL_ENTRIES}.
 * @param root absolute path of the directory being scanned
 * @param dir directory to read on this call (the recursion's current directory)
 * @returns relative file paths
 */
function listAssetFiles(root: string, dir: string = root): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    const relative = path.relative(root, full);
    if (SKIPPED_TOP_LEVEL_ENTRIES.has(relative.split(path.sep)[0]!)) return []; // split() always returns one element
    if (entry.isDirectory()) return listAssetFiles(root, full);
    return /\.(js|css)$/.test(entry.name) ? [relative] : [];
  });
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
  for (const relative of files) {
    const source = path.join(srcDir, relative);
    const text = fs.readFileSync(source, 'utf8');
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
