import { type AstNode, isNode } from './scriptAst';

/**
 * Reference counting inside binding patterns (destructuring, defaults, rest): the pattern's own
 * identifiers are bindings, but its default values and computed keys are references. The
 * expression walker is passed in so this file doesn't import the one that calls it.
 */

/** The name being counted and the number of unshadowed references found so far. */
export interface RefState {
  name: string;
  count: number;
}

export type Scopes = ReadonlyArray<ReadonlySet<string>>;
/** Walker that counts references to the name under an expression node. */
export type Visit = (node: AstNode, st: RefState, scopes: Scopes) => void;
type BindingHandler = (node: AstNode, st: RefState, scopes: Scopes, visit: Visit) => void;

/**
 * Counts the references that sit inside one property of an object pattern: computed keys and
 * default values.
 * @param prop - A Property or RestElement of an ObjectPattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 * @param visit - Walker that counts references in an expression node
 */
function bindingProperty(prop: AstNode, st: RefState, scopes: Scopes, visit: Visit): void {
  if (prop.type !== 'RestElement' && prop.computed) visit(prop.key as AstNode, st, scopes);
  bindingRefs(prop.type === 'RestElement' ? prop.argument : prop.value, st, scopes, visit);
}

const BINDING_HANDLERS: Record<string, BindingHandler> = {
  AssignmentPattern: (n, st, scopes, visit) => {
    bindingRefs(n.left, st, scopes, visit);
    visit(n.right as AstNode, st, scopes);
  },
  ObjectPattern: (n, st, scopes, visit) => {
    for (const p of n.properties as AstNode[]) bindingProperty(p, st, scopes, visit);
  },
  ArrayPattern: (n, st, scopes, visit) => {
    for (const e of n.elements as unknown[]) bindingRefs(e, st, scopes, visit);
  },
  RestElement: (n, st, scopes, visit) => bindingRefs(n.argument, st, scopes, visit),
};

/**
 * Counts, inside a binding pattern, the references that are not themselves bindings:
 * default values and computed keys.
 * @param pattern - A binding pattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 * @param visit - Walker that counts references in an expression node
 */
export function bindingRefs(pattern: unknown, st: RefState, scopes: Scopes, visit: Visit): void {
  if (isNode(pattern)) BINDING_HANDLERS[pattern.type]?.(pattern, st, scopes, visit);
}

