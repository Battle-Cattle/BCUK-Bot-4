import * as acorn from 'acorn';

/**
 * Syntax-tree helpers for a classic browser script: parsing it and listing the names it
 * declares. Used by `scriptReferences.ts` and `publicScriptAnalysis.ts`.
 */

export interface AstNode {
  type: string;
  [key: string]: unknown;
}


/**
 * Parses a classic script.
 * @param source - JavaScript source text
 * @returns The Program node
 */
export function parse(source: string): AstNode {
  return acorn.parse(source, { ecmaVersion: 2024, sourceType: 'script' }) as unknown as AstNode;
}

/**
 * Narrows an unknown value to an AST node.
 * @param v - Any property value of a node
 * @returns True when the value is a node object
 */
export function isNode(v: unknown): v is AstNode {
  return typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
}

/**
 * Lists the direct child nodes of a node.
 * @param node - The parent node
 * @returns Every child node, in property order
 */
export function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) out.push(...value.filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

const PATTERN_CHILDREN: Record<string, (p: AstNode) => unknown[]> = {
  ObjectPattern: (p) => (p.properties as AstNode[]).map((prop) => (prop.type === 'RestElement' ? prop.argument : prop.value)),
  ArrayPattern: (p) => p.elements as unknown[],
  AssignmentPattern: (p) => [p.left],
  RestElement: (p) => [p.argument],
};

/**
 * Collects every identifier a binding pattern declares, including destructured, defaulted
 * and rest bindings.
 * @param pattern - A declaration id, parameter or catch parameter (or null for an array hole)
 * @param out - Accumulator the names are appended to
 * @returns The same accumulator
 */
export function patternNames(pattern: unknown, out: string[] = []): string[] {
  if (!isNode(pattern)) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name as string);
  for (const child of PATTERN_CHILDREN[pattern.type]?.(pattern) ?? []) patternNames(child, out);
  return out;
}

/**
 * Names a single statement declares in its enclosing block (let, const, class, function; var too when asked).
 * @param stmt - A statement node
 * @param includeVar - Whether `var` declarations count
 * @returns The declared names
 */
export function declaredNames(stmt: AstNode, includeVar: boolean): string[] {
  if (stmt.type === 'VariableDeclaration') {
    return stmt.kind === 'var' && !includeVar ? [] : (stmt.declarations as AstNode[]).flatMap((d) => patternNames(d.id));
  }
  const isNamedDecl = stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration';
  return isNamedDecl && isNode(stmt.id) ? [stmt.id.name as string] : [];
}

/**
 * Collects `var` names declared anywhere in a function body without entering nested functions or
 * class static blocks (both are their own `var` scope).
 * @param node - Node to search
 * @param out - Accumulator the names are appended to
 * @returns The same accumulator
 */
export function varNames(node: AstNode, out: string[] = []): string[] {
  if (node.type === 'VariableDeclaration' && node.kind === 'var') out.push(...declaredNames(node, true));
  for (const child of children(node)) {
    if (!/^(Function|Arrow|StaticBlock)/.test(child.type)) varNames(child, out);
  }
  return out;
}

/**
 * Lists the names an already parsed script declares at the top level.
 * @param program - The script's Program node, from `parse`
 * @returns The top-level declared names
 */
export function topLevelNamesIn(program: AstNode): string[] {
  return (program.body as AstNode[]).flatMap((stmt) => declaredNames(stmt, true));
}

/**
 * Lists the names a top-level script declares (functions, classes, var/let/const including destructured bindings).
 * @param source - JavaScript source text
 * @returns The top-level declared names
 */
export function topLevelNames(source: string): string[] {
  return topLevelNamesIn(parse(source));
}
