import ts from 'typescript';
import { countReferences } from './scriptReferences';
import { topLevelNames } from './scriptAst';

/**
 * File-level dead-code checks for the panel's classic browser scripts (`public/*.js`) and the
 * views that load them, used by `src/web/publicAssets.test.ts`. Pure functions over in-memory
 * text so the checks themselves can be tested with planted fixtures.
 */

/**
 * Escapes a string for use inside a regular expression.
 * @param s - Literal text
 * @returns The text with regex metacharacters escaped
 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether an identifier only names something being declared or keyed (a variable, parameter,
 * function, object key, class member), rather than referring to an existing binding or property.
 * Destructuring from a context (`const { name } = ctx`) does refer to the property.
 * @param node - An identifier node
 * @returns True when the identifier is a declaration name or an object key
 */
function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isBindingElement(parent)) return parent.propertyName === undefined ? !ts.isObjectBindingPattern(parent.parent) : parent.name === node;
  return !ts.isPropertyAccessExpression(parent) && (parent as { name?: ts.Node }).name === node;
}

/**
 * Collects the identifier names a TypeScript source uses as references: not comments, string
 * or template literals, and not declaration names or object keys. A test that reaches a
 * script's function through a `vm` context (`context.name`, `const { name } = context`)
 * references it; `const config = { name: true }` does not.
 * @param source - TypeScript source text, such as a test file
 * @returns The distinct identifier names
 */
export function identifierNames(source: string): Set<string> {
  const names = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !isDeclarationName(node)) names.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(ts.createSourceFile('test.ts', source, ts.ScriptTarget.Latest, true));
  return names;
}

/**
 * Finds the top-level names in each script that nothing references: not the script itself,
 * any other script, or a test. Views can't use a script's functions (the CSP forbids inline
 * handlers and scripts), so a name mentioned in a view's text is not a use.
 * @param scripts - Script source text keyed by file name
 * @param testIdentifiers - Identifier names used as code across the tests
 * @returns Messages naming each file and its unused names
 */
export function findUnusedTopLevelNames(scripts: ReadonlyMap<string, string>, testIdentifiers: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const [file, source] of scripts) {
    const unused = topLevelNames(source).filter((name) => {
      if (countReferences(source, name) > 0 || testIdentifiers.has(name)) return false;
      return ![...scripts].some(([other, otherSource]) => other !== file && countReferences(otherSource, name) > 0);
    });
    if (unused.length > 0) problems.push(`public/${file} declares top-level names nothing uses: ${unused.join(', ')}`);
  }
  return problems;
}

/**
 * Finds `public/` assets that nothing refers to by name.
 * @param assets - File names in `public/` to check
 * @param referenceTexts - Views, partials, source files and other scripts, searched as text
 * @param allowlist - File names allowed to be unreferenced
 * @returns The unreferenced file names
 */
export function findUnreferencedAssets(assets: readonly string[], referenceTexts: readonly string[], allowlist: ReadonlySet<string>): string[] {
  return assets.filter((file) => {
    if (allowlist.has(file)) return false;
    const re = new RegExp(`(?<![\\w.-])/?${escapeRe(file)}(?![\\w-])`);
    return !referenceTexts.some((t) => re.test(t));
  });
}

/**
 * Lists the `public/*.js` files a view text loads. A query string or an EJS expression after the
 * `.js` (`/x.js?v=<%= v %>`) does not hide the script.
 * @param ejs - View or partial source
 * @returns Script file names, in order
 */
export function scriptSrcs(ejs: string): string[] {
  return [...ejs.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']\/([\w.-]+\.js)(?=[?#"'\s]|<%)/g)].map((m) => m[1]!);
}

/**
 * Collects the scripts a view loads, following its `include('...')` partials.
 * @param views - View and partial source keyed by name relative to `views/`, without extension
 * @param name - The view to start from
 * @param seen - Partials already visited, to stop include cycles
 * @returns Script file names in load order
 */
export function scriptsLoadedBy(views: ReadonlyMap<string, string>, name: string, seen = new Set<string>()): string[] {
  const text = views.get(name);
  if (text === undefined || seen.has(name)) return [];
  seen.add(name);
  const out = scriptSrcs(text);
  for (const m of text.matchAll(/include\(\s*'([^']+)'/g)) out.push(...scriptsLoadedBy(views, m[1]!, seen));
  return out;
}

/**
 * Finds top-level names declared by more than one of the given scripts, which would throw a
 * SyntaxError (let/const) or silently overwrite (function) when loaded on one page.
 * @param files - Script file names loaded on one page
 * @param scripts - Script source text keyed by file name
 * @returns One message per clashing name
 */
export function findNameClashes(files: Iterable<string>, scripts: ReadonlyMap<string, string>): string[] {
  const owners = new Map<string, string[]>();
  for (const file of new Set(files)) {
    const src = scripts.get(file);
    if (src === undefined) continue;
    for (const name of topLevelNames(src)) owners.set(name, [...(owners.get(name) ?? []), file]);
  }
  return [...owners].filter(([, f]) => f.length > 1).map(([n, f]) => `${n}: ${f.join(', ')}`);
}
