import * as acorn from 'acorn';

/**
 * Static analysis of the panel's classic browser scripts (`public/*.js`) and the views that
 * load them, used by `src/web/publicAssets.test.ts` to find dead code. Pure functions over
 * in-memory text so the checks themselves can be tested with planted fixtures.
 */

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

/** The name being counted and the number of unshadowed references found so far. */
interface RefState {
  name: string;
  count: number;
}

type Scopes = ReadonlyArray<ReadonlySet<string>>;

/**
 * Parses a classic script.
 * @param source - JavaScript source text
 * @returns The Program node
 */
function parse(source: string): AstNode {
  return acorn.parse(source, { ecmaVersion: 2024, sourceType: 'script' }) as unknown as AstNode;
}

/**
 * Narrows an unknown value to an AST node.
 * @param v - Any property value of a node
 * @returns True when the value is a node object
 */
function isNode(v: unknown): v is AstNode {
  return typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
}

/**
 * Lists the direct child nodes of a node.
 * @param node - The parent node
 * @returns Every child node, in property order
 */
function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) out.push(...value.filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

/**
 * Collects every identifier a binding pattern declares, including destructured, defaulted
 * and rest bindings.
 * @param pattern - A declaration id, parameter or catch parameter (or null for an array hole)
 * @param out - Accumulator the names are appended to
 * @returns The same accumulator
 */
function patternNames(pattern: unknown, out: string[] = []): string[] {
  if (!isNode(pattern)) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name as string);
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties as AstNode[]) patternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
  } else if (pattern.type === 'ArrayPattern') for (const el of pattern.elements as unknown[]) patternNames(el, out);
  else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out);
  else if (pattern.type === 'RestElement') patternNames(pattern.argument, out);
  return out;
}

/**
 * Names a single statement declares in its enclosing block (let, const, class, function; var too when asked).
 * @param stmt - A statement node
 * @param includeVar - Whether `var` declarations count
 * @returns The declared names
 */
function declaredNames(stmt: AstNode, includeVar: boolean): string[] {
  if (stmt.type === 'VariableDeclaration') {
    if (stmt.kind === 'var' && !includeVar) return [];
    return (stmt.declarations as AstNode[]).flatMap((d) => patternNames(d.id));
  }
  if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && isNode(stmt.id)) return [stmt.id.name as string];
  return [];
}

/**
 * Collects `var` names declared anywhere in a function body without entering nested functions.
 * @param node - Node to search
 * @param out - Accumulator the names are appended to
 * @returns The same accumulator
 */
function varNames(node: AstNode, out: string[] = []): string[] {
  if (node.type === 'VariableDeclaration' && node.kind === 'var') out.push(...declaredNames(node, true));
  for (const child of children(node)) {
    if (!/^(Function|Arrow)/.test(child.type)) varNames(child, out);
  }
  return out;
}

/**
 * Lists the names a top-level script declares (functions, classes, var/let/const including destructured bindings).
 * @param source - JavaScript source text
 * @returns The top-level declared names
 */
export function topLevelNames(source: string): string[] {
  return (parse(source).body as AstNode[]).flatMap((stmt) => declaredNames(stmt, true));
}

/**
 * Counts, inside a binding pattern, the references that are not themselves bindings:
 * default values and computed keys.
 * @param pattern - A binding pattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function bindingRefs(pattern: unknown, st: RefState, scopes: Scopes): void {
  if (!isNode(pattern)) return;
  if (pattern.type === 'AssignmentPattern') {
    bindingRefs(pattern.left, st, scopes);
    visit(pattern.right as AstNode, st, scopes);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties as AstNode[]) {
      if (prop.type === 'RestElement') bindingRefs(prop.argument, st, scopes);
      else {
        if (prop.computed) visit(prop.key as AstNode, st, scopes);
        bindingRefs(prop.value, st, scopes);
      }
    }
  } else if (pattern.type === 'ArrayPattern') for (const el of pattern.elements as unknown[]) bindingRefs(el, st, scopes);
  else if (pattern.type === 'RestElement') bindingRefs(pattern.argument, st, scopes);
}

/**
 * Visits a function, with its parameters, hoisted vars and own body declarations shadowing the name.
 * @param fn - A function declaration, expression or arrow
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitFunction(fn: AstNode, st: RefState, scopes: Scopes): void {
  const names = new Set<string>((fn.params as AstNode[]).flatMap((p) => patternNames(p)));
  if (fn.type === 'FunctionExpression' && isNode(fn.id)) names.add(fn.id.name as string);
  const body = fn.body as AstNode;
  if (body.type === 'BlockStatement') {
    for (const n of varNames(body)) names.add(n);
    for (const stmt of body.body as AstNode[]) for (const n of declaredNames(stmt, false)) names.add(n);
  }
  const inner = [...scopes, names];
  for (const p of fn.params as AstNode[]) bindingRefs(p, st, inner);
  if (body.type === 'BlockStatement') for (const stmt of body.body as AstNode[]) visit(stmt, st, inner);
  else visit(body, st, inner);
}

/**
 * Visits the nodes whose scope or binding rules differ from a plain child walk.
 * @param node - The node to visit
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 * @returns True when the node was handled here
 */
function visitSpecial(node: AstNode, st: RefState, scopes: Scopes): boolean {
  switch (node.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      visitFunction(node, st, scopes);
      return true;
    case 'BlockStatement': {
      const names = new Set((node.body as AstNode[]).flatMap((s) => declaredNames(s, false)));
      for (const stmt of node.body as AstNode[]) visit(stmt, st, [...scopes, names]);
      return true;
    }
    case 'CatchClause': {
      const inner = [...scopes, new Set(patternNames(node.param))];
      bindingRefs(node.param, st, inner);
      visit(node.body as AstNode, st, inner);
      return true;
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const head = (node.init ?? node.left) as AstNode | null;
      const inner = head?.type === 'VariableDeclaration' ? [...scopes, new Set(declaredNames(head, false))] : scopes;
      for (const child of children(node)) visit(child, st, inner);
      return true;
    }
    case 'VariableDeclaration':
      for (const d of node.declarations as AstNode[]) {
        bindingRefs(d.id, st, scopes);
        if (isNode(d.init)) visit(d.init, st, scopes);
      }
      return true;
    default:
      return false;
  }
}

/**
 * Visits the nodes where an Identifier is a name rather than a reference (property keys, labels).
 * @param node - The node to visit
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 * @returns True when the node was handled here
 */
function visitNonReference(node: AstNode, st: RefState, scopes: Scopes): boolean {
  switch (node.type) {
    case 'MemberExpression':
      visit(node.object as AstNode, st, scopes);
      if (node.computed) visit(node.property as AstNode, st, scopes);
      return true;
    case 'Property':
    case 'MethodDefinition':
    case 'PropertyDefinition':
      if (node.computed) visit(node.key as AstNode, st, scopes);
      if (isNode(node.value)) visit(node.value, st, scopes);
      return true;
    case 'LabeledStatement':
      visit(node.body as AstNode, st, scopes);
      return true;
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (isNode(node.superClass)) visit(node.superClass, st, scopes);
      visit(node.body as AstNode, st, scopes);
      return true;
    default:
      return false;
  }
}

/**
 * Counts the references to the name under a node.
 * @param node - The node to visit
 * @param st - Counting state, updated in place
 * @param scopes - Enclosing scopes that shadow the name
 */
function visit(node: AstNode, st: RefState, scopes: Scopes): void {
  if (node.type === 'Identifier') {
    if (node.name === st.name && !scopes.some((s) => s.has(st.name))) st.count++;
    return;
  }
  if (visitSpecial(node, st, scopes) || visitNonReference(node, st, scopes)) return;
  for (const child of children(node)) visit(child, st, scopes);
}

/**
 * Counts the identifier references to a global name in a script: not its declaration, string
 * literals, property names or labels, and not uses shadowed by a parameter or local declaration.
 * @param source - JavaScript source text
 * @param name - The global name to count
 * @returns The number of references
 */
export function countReferences(source: string, name: string): number {
  const st: RefState = { name, count: 0 };
  visit(parse(source), st, []);
  return st.count;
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
 * Finds the top-level names in each script that nothing references: not the script itself, any
 * other script, a view, or the extra text (tests).
 * @param scripts - Script source text keyed by file name
 * @param looseText - Views and tests, searched as plain text for a use
 * @returns Messages naming each file and its unused names
 */
export function findUnusedTopLevelNames(scripts: ReadonlyMap<string, string>, looseText: string): string[] {
  const problems: string[] = [];
  for (const [file, source] of scripts) {
    const unused = topLevelNames(source).filter((name) => {
      if (countReferences(source, name) > 0) return false;
      for (const [other, otherSource] of scripts) if (other !== file && countReferences(otherSource, name) > 0) return false;
      return !new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`).test(looseText);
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
