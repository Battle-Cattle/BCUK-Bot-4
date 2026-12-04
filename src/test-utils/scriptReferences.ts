import { type AstNode, children, declaredNames, isNode, parse, patternNames, varNames } from './scriptAst';

/**
 * Scope-aware reference counting for a classic browser script: how many times a global name is
 * really referenced. Pure functions over source text, used by `publicScriptAnalysis.ts`.
 */

/** The name being counted and the number of unshadowed references found so far. */
interface RefState {
  name: string;
  count: number;
}

type Scopes = ReadonlyArray<ReadonlySet<string>>;
type Handler = (node: AstNode, st: RefState, scopes: Scopes) => void;

/**
 * Counts the references that sit inside one property of an object pattern: computed keys and
 * default values.
 * @param prop - A Property or RestElement of an ObjectPattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function bindingProperty(prop: AstNode, st: RefState, scopes: Scopes): void {
  if (prop.type !== 'RestElement' && prop.computed) visit(prop.key as AstNode, st, scopes);
  bindingRefs(prop.type === 'RestElement' ? prop.argument : prop.value, st, scopes);
}

const BINDING_HANDLERS: Record<string, Handler> = {
  AssignmentPattern: (n, st, scopes) => {
    bindingRefs(n.left, st, scopes);
    visit(n.right as AstNode, st, scopes);
  },
  ObjectPattern: (n, st, scopes) => {
    for (const p of n.properties as AstNode[]) bindingProperty(p, st, scopes);
  },
  ArrayPattern: (n, st, scopes) => {
    for (const e of n.elements as unknown[]) bindingRefs(e, st, scopes);
  },
  RestElement: (n, st, scopes) => bindingRefs(n.argument, st, scopes),
};

/**
 * Counts, inside a binding pattern, the references that are not themselves bindings:
 * default values and computed keys.
 * @param pattern - A binding pattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function bindingRefs(pattern: unknown, st: RefState, scopes: Scopes): void {
  if (isNode(pattern)) BINDING_HANDLERS[pattern.type]?.(pattern, st, scopes);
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
  const statements = body.type === 'BlockStatement' ? (body.body as AstNode[]) : [];
  const hoisted = body.type === 'BlockStatement' ? varNames(body) : [];
  for (const n of [...hoisted, ...statements.flatMap((stmt) => declaredNames(stmt, false))]) names.add(n);
  const inner = [...scopes, names];
  for (const p of fn.params as AstNode[]) bindingRefs(p, st, inner);
  for (const stmt of body.type === 'BlockStatement' ? statements : [body]) visit(stmt, st, inner);
}

/**
 * Visits a block, whose own let/const/class/function declarations shadow the name inside it.
 * @param node - A BlockStatement
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitBlock(node: AstNode, st: RefState, scopes: Scopes): void {
  const body = node.body as AstNode[];
  const inner = [...scopes, new Set(body.flatMap((s) => declaredNames(s, false)))];
  for (const stmt of body) visit(stmt, st, inner);
}

/**
 * Visits a catch clause, whose parameter shadows the name inside its body.
 * @param node - A CatchClause
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitCatch(node: AstNode, st: RefState, scopes: Scopes): void {
  const inner = [...scopes, new Set(patternNames(node.param))];
  bindingRefs(node.param, st, inner);
  visit(node.body as AstNode, st, inner);
}

/**
 * Visits a for/for-in/for-of loop, whose let/const head shadows the name inside it.
 * @param node - A loop statement
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitFor(node: AstNode, st: RefState, scopes: Scopes): void {
  const head = (node.init ?? node.left) as AstNode | null;
  const inner = head?.type === 'VariableDeclaration' ? [...scopes, new Set(declaredNames(head, false))] : scopes;
  for (const child of children(node)) visit(child, st, inner);
}

/**
 * Visits a declaration list: the ids are bindings, the initialisers are references.
 * @param node - A VariableDeclaration
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitDeclaration(node: AstNode, st: RefState, scopes: Scopes): void {
  for (const d of node.declarations as AstNode[]) {
    bindingRefs(d.id, st, scopes);
    if (isNode(d.init)) visit(d.init, st, scopes);
  }
}

/**
 * Visits a member access: only the object, and a computed property, can reference the name.
 * @param node - A MemberExpression
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitMember(node: AstNode, st: RefState, scopes: Scopes): void {
  visit(node.object as AstNode, st, scopes);
  if (node.computed) visit(node.property as AstNode, st, scopes);
}

/**
 * Visits an object or class member: its key is a name unless computed, its value is code.
 * @param node - A Property, MethodDefinition or PropertyDefinition
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitKeyed(node: AstNode, st: RefState, scopes: Scopes): void {
  if (node.computed) visit(node.key as AstNode, st, scopes);
  if (isNode(node.value)) visit(node.value, st, scopes);
}

/**
 * Visits a class: its own name is a binding, not a reference.
 * @param node - A ClassDeclaration or ClassExpression
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitClass(node: AstNode, st: RefState, scopes: Scopes): void {
  if (isNode(node.superClass)) visit(node.superClass, st, scopes);
  visit(node.body as AstNode, st, scopes);
}

/** Handler for nodes whose identifiers are never references (break/continue labels). */
function skipNode(): void {
  // nothing to count
}

const NODE_HANDLERS: Record<string, Handler> = {
  FunctionDeclaration: visitFunction,
  FunctionExpression: visitFunction,
  ArrowFunctionExpression: visitFunction,
  BlockStatement: visitBlock,
  CatchClause: visitCatch,
  ForStatement: visitFor,
  ForInStatement: visitFor,
  ForOfStatement: visitFor,
  VariableDeclaration: visitDeclaration,
  MemberExpression: visitMember,
  Property: visitKeyed,
  MethodDefinition: visitKeyed,
  PropertyDefinition: visitKeyed,
  ClassDeclaration: visitClass,
  ClassExpression: visitClass,
  LabeledStatement: (n, st, scopes) => visit(n.body as AstNode, st, scopes),
  BreakStatement: skipNode,
  ContinueStatement: skipNode,
};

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
  const handler = NODE_HANDLERS[node.type];
  if (handler) handler(node, st, scopes);
  else for (const child of children(node)) visit(child, st, scopes);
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
