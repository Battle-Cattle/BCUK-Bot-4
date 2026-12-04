import { describe, expect, it } from 'vitest';
import {
  findNameClashes,
  findUnreferencedAssets,
  findUnusedTopLevelNames,
  identifierNames,
  scriptSrcs,
  scriptsLoadedBy,
} from './publicScriptAnalysis';
import { topLevelNames } from './scriptAst';
import { countReferences } from './scriptReferences';

describe('topLevelNames', () => {
  it('lists functions, classes and var/let/const, including destructured bindings', () => {
    const src = `function f() { const inner = 1; }
class C {}
let a = 1, { b, c: [d, ...e], g = 2 } = x, { ...rest } = y;
const [h] = z;`;
    expect(topLevelNames(src)).toEqual(['f', 'C', 'a', 'b', 'd', 'e', 'g', 'rest', 'h']);
  });
});

describe('countReferences', () => {
  it('counts calls but not the declaration, strings, property names or labels', () => {
    expect(countReferences('function f() { return "f"; } var o = { f: 1 }; o.f; ', 'f')).toBe(0);
    expect(countReferences('function f() {} f(); x = f;', 'f')).toBe(2);
  });

  it('ignores uses shadowed by a parameter, local declaration, catch parameter or loop variable', () => {
    expect(countReferences('function f() {} function g(f) { return f; }', 'f')).toBe(0);
    expect(countReferences('function f() {} function g() { const f = 1; return f; }', 'f')).toBe(0);
    expect(countReferences('function f() {} try { x(); } catch (f) { f; }', 'f')).toBe(0);
    expect(countReferences('function f() {} for (let f = 0; f < 3; f++) {}', 'f')).toBe(0);
  });

  it('counts uses inside rest bindings, classes and labelled loops', () => {
    expect(countReferences('const k = 1; const [a, ...[b = k]] = x;', 'k')).toBe(1);
    expect(countReferences('const k = 1; function g(...[c = k]) {}', 'k')).toBe(1);
    expect(countReferences('class Base {} class C extends Base { m() { return Base; } }', 'Base')).toBe(2);
    expect(countReferences('const k = 1; const C = class { [k]() {} };', 'k')).toBe(1);
    expect(countReferences('const k = 1; outer: for (;;) { k; break outer; }', 'k')).toBe(1);
    expect(countReferences('const outer = 1; outer: for (;;) { continue outer; }', 'outer')).toBe(0);
  });

  it('counts default values, computed keys and shorthand properties', () => {
    expect(countReferences('const k = 1; function g(a = k) {}', 'k')).toBe(1);
    expect(countReferences('const k = 1; const o = { [k]: 1 };', 'k')).toBe(1);
    expect(countReferences('const k = 1; const o = { k };', 'k')).toBe(1);
  });
});

describe('findUnusedTopLevelNames', () => {
  const scripts = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));

  it('flags a function whose only other mention is a string literal', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function unusedHelper() { return "unusedHelper"; }' }), new Set());
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: unusedHelper']);
  });

  it('flags an unused destructured constant', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'const { shared } = window;' }), new Set());
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: shared']);
  });

  it('accepts a name used by its own file, another script, or a test identifier', () => {
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {} f();' }), new Set())).toEqual([]);
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}', 'b.js': 'f();' }), new Set())).toEqual([]);
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}' }), identifierNames('ctx.f();'))).toEqual([]);
  });

  it('does not count a test declaration or object key that merely shares the name', () => {
    const text = 'const publicConfig = { f: true }; function f2(f: number) { const f3 = 1; } class K { f = 1; m() {} }';
    expect([...identifierNames(text)]).not.toContain('f');
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}' }), identifierNames(text))).toHaveLength(1);
  });

  it('counts property access and destructuring from a context as references', () => {
    expect(identifierNames('ctx.f(); const { g } = ctx; const { h: renamed } = ctx; run(i);')).toEqual(
      new Set(['ctx', 'f', 'g', 'h', 'run', 'i']),
    );
  });

  it('does not count the name in a test comment, string or template literal', () => {
    const text = '// f is unused\nconst a = "f"; const b = `f`; /* f */';
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}' }), identifierNames(text))).toEqual([
      'public/a.js declares top-level names nothing uses: f',
    ]);
  });

  it('does not count another script that shadows the name', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}', 'b.js': 'function g(f) { f(); } g();' }), new Set());
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: f']);
  });
});

describe('findUnreferencedAssets', () => {
  it('names an unreferenced file, and honours the allowlist', () => {
    const texts = ['<script src="/used.js"></script>', 'registers service-worker.js'];
    expect(findUnreferencedAssets(['used.js', 'foo.js', 'service-worker.js'], texts, new Set())).toEqual(['foo.js']);
    expect(findUnreferencedAssets(['foo.js'], texts, new Set(['foo.js']))).toEqual([]);
  });

  it('does not treat a longer file name as a reference', () => {
    expect(findUnreferencedAssets(['foo.js'], ['/myfoo.js and /foo.json'], new Set())).toEqual(['foo.js']);
  });
});

describe('scriptSrcs and scriptsLoadedBy', () => {
  it('reads script URLs that carry a query string or an EJS expression', () => {
    const ejs = '<script src="/a.js"></script><script src="/b.js?v=<%= v %>" defer></script><script defer src="/c.js<%= v %>"></script>';
    expect(scriptSrcs(ejs)).toEqual(['a.js', 'b.js', 'c.js']);
  });

  it('follows includes so a script loaded only through a partial is found', () => {
    const views = new Map([
      ['page', `<%- include('partials/page-end') %><script src="/own.js"></script>`],
      ['partials/page-end', `<script src="/shared.js"></script><%- include('partials/inner') %>`],
      ['partials/inner', `<script src="/deep.js"></script><%- include('partials/page-end') %>`],
    ]);
    expect(scriptsLoadedBy(views, 'page').sort()).toEqual(['deep.js', 'own.js', 'shared.js']);
  });
});

describe('findNameClashes', () => {
  it('reports a top-level name declared by two scripts on a page, including destructured ones', () => {
    const scripts = new Map([
      ['a.js', 'const { shared } = window; function only() {}'],
      ['b.js', 'let shared = 1;'],
      ['c.js', 'function only() {}'],
    ]);
    expect(findNameClashes(['a.js', 'b.js'], scripts)).toEqual(['shared: a.js, b.js']);
    expect(findNameClashes(['b.js', 'c.js'], scripts)).toEqual([]);
  });
});
