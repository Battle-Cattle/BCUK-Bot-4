import { type AstNode, children, declaredNames, isNode, parse, patternNames, varNames } from './scriptAst';
import { bindingRefs as visitBindings, type RefState, type Scopes } from './scriptBindings';

/**
 * Scope-aware reference counting for a classic browser script: how many times a global name is
 * really referenced. Pure functions over source text, used by `publicScriptAnalysis.ts`.
 */

type Handler = (node: AstNode, st: RefState, scopes: Scopes) => void;

/**
 * Counts, inside a binding pattern, the references that are not themselves bindings.
 * @param pattern - A binding pattern
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function bindingRefs(pattern: unknown, st: RefState, scopes: Scopes): void {
  visitBindings(pattern, st, scopes, visit);
}

/**
 * Visits a function, with its parameters, hoisted vars and own body declarations shadowing the name.
 * @param fn - A function declaration, expression or arrow
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitFunction(fn: AstNode, st: RefState, scopes: Scopes): void {
  const paramNames = new Set<string>((fn.params as AstNode[]).flatMap((p) => patternNames(p)));
  if (fn.type === 'FunctionExpression' && isNode(fn.id)) paramNames.add(fn.id.name as string);
  // Parameter defaults see the parameters but not the body's own declarations.
  const paramScope = [...scopes, paramNames];
  for (const p of fn.params as AstNode[]) bindingRefs(p, st, paramScope);
  const body = fn.body as AstNode;
  const statements = body.type === 'BlockStatement' ? (body.body as AstNode[]) : [];
  const hoisted = body.type === 'BlockStatement' ? varNames(body) : [];
  const bodyNames = new Set([...paramNames, ...hoisted, ...statements.flatMap((stmt) => declaredNames(stmt, false))]);
  const inner = [...scopes, bodyNames];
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
 * Visits a class static block, which is its own function-like scope: its let/const/class/function
 * declarations and its hoisted vars shadow the name inside it.
 * @param node - A StaticBlock
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitStaticBlock(node: AstNode, st: RefState, scopes: Scopes): void {
  const body = node.body as AstNode[];
  const inner = [...scopes, new Set([...varNames(node), ...body.flatMap((s) => declaredNames(s, false))])];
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
  // A named class expression binds its own name inside the class only.
  const inner = node.type === 'ClassExpression' && isNode(node.id) ? [...scopes, new Set([node.id.name as string])] : scopes;
  if (isNode(node.superClass)) visit(node.superClass, st, inner);
  visit(node.body as AstNode, st, inner);
}

/**
 * Visits a switch: the discriminant sees the enclosing scope, while the cases share one scope
 * for their let/const/class/function declarations.
 * @param node - A SwitchStatement
 * @param st - Counting state
 * @param scopes - Enclosing scopes that shadow the name
 */
function visitSwitch(node: AstNode, st: RefState, scopes: Scopes): void {
  visit(node.discriminant as AstNode, st, scopes);
  const cases = node.cases as AstNode[];
  const inner = [...scopes, new Set(cases.flatMap((c) => (c.consequent as AstNode[]).flatMap((s) => declaredNames(s, false))))];
  for (const c of cases) for (const child of children(c)) visit(child, st, inner);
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
  StaticBlock: visitStaticBlock,
  CatchClause: visitCatch,
  SwitchStatement: visitSwitch,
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
  MetaProperty: skipNode,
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
 * Counts the identifier references to a global name in an already parsed script, so a caller
 * checking many names can parse each script once.
 * @param program - The script's Program node, from `parse`
 * @param name - The global name to count
 * @returns The number of references
 */
export function countReferencesIn(program: AstNode, name: string): number {
  const st: RefState = { name, count: 0 };
  visit(program, st, []);
  return st.count;
}

/**
 * Counts the identifier references to a global name in a script: not its declaration, string
 * literals, property names or labels, and not uses shadowed by a parameter or local declaration.
 * @param source - JavaScript source text
 * @param name - The global name to count
 * @returns The number of references
 */
export function countReferences(source: string, name: string): number {
  return countReferencesIn(parse(source), name);
}
