import { describe, expect, it } from 'vitest';
import {
  findNameClashes,
  findUnreferencedAssets,
  findUnusedTopLevelNames,
  scriptSrcs,
  stripEjsComments,
  scriptsLoadedBy,
} from './publicScriptAnalysis';
import { parse, topLevelNames, topLevelNamesIn } from './scriptAst';
import { countReferences, countReferencesIn } from './scriptReferences';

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

  it('gives a class static block its own scope, but still counts outer references inside it', () => {
    expect(countReferences('const k = 1; class C { static { const k = 2; window.consume(k); } } new C();', 'k')).toBe(0);
    expect(countReferences('var k = 1; class C { static { var k = 2; window.consume(k); } } new C();', 'k')).toBe(0);
    expect(countReferences('const k = 1; class C { static { window.consume(k); } } new C();', 'k')).toBe(1);
  });

  it('does not let a var in a nested class static block shadow the outer static block', () => {
    const src = 'const k = 1; class C { static { class D { static { var k = 2; } } window.consume(k); } } new C(); new C.D();';
    expect(countReferences(src, 'k')).toBe(1);
  });

  it('does not count the property of new.target as a reference', () => {
    expect(countReferences('const target = 1; function C() { return new.target; } new C();', 'target')).toBe(0);
  });

  it('counts uses inside rest bindings, classes and labelled loops', () => {
    expect(countReferences('const k = 1; const [a, ...[b = k]] = x;', 'k')).toBe(1);
    expect(countReferences('const k = 1; function g(...[c = k]) {}', 'k')).toBe(1);
    expect(countReferences('class Base {} class C extends Base { m() { return Base; } }', 'Base')).toBe(2);
    expect(countReferences('const k = 1; const C = class { [k]() {} };', 'k')).toBe(1);
    expect(countReferences('const k = 1; outer: for (;;) { k; break outer; }', 'k')).toBe(1);
    expect(countReferences('const outer = 1; outer: for (;;) { continue outer; }', 'outer')).toBe(0);
  });

  it('lets a parameter default read the global even when the body declares the same name', () => {
    expect(countReferences('const k = 1; function g(a = k) { const k = 2; return a + k; }', 'k')).toBe(1);
  });

  it('treats a named class expression as bound inside the class, an anonymous one as transparent', () => {
    expect(countReferences('function f() {} const X = class f { m() { return f; } };', 'f')).toBe(0);
    expect(countReferences('function f() {} const X = class { m() { return f; } };', 'f')).toBe(1);
  });

  it('scopes let/const declared in a switch case to the whole switch', () => {
    expect(countReferences('const k = 1; switch (0) { case 0: const k = 2; run(k); }', 'k')).toBe(0);
    expect(countReferences('const k = 1; switch (k) { case 0: run(); }', 'k')).toBe(1);
  });

  it('counts default values, computed keys and shorthand properties', () => {
    expect(countReferences('const k = 1; function g(a = k) {}', 'k')).toBe(1);
    expect(countReferences('const k = 1; const o = { [k]: 1 };', 'k')).toBe(1);
    expect(countReferences('const k = 1; const o = { k };', 'k')).toBe(1);
  });
});

describe('parsed-tree variants', () => {
  it('count several names, and list declarations, from one parsed tree', () => {
    const src = 'const a = 1; function f() { return a; } f();';
    const program = parse(src);
    expect(topLevelNamesIn(program)).toEqual(topLevelNames(src));
    expect(countReferencesIn(program, 'a')).toBe(countReferences(src, 'a'));
    expect(countReferencesIn(program, 'f')).toBe(1);
    expect(countReferencesIn(program, 'missing')).toBe(0);
  });
});

describe('findUnusedTopLevelNames', () => {
  const scripts = (o: Record<string, string>): Map<string, string> => new Map(Object.entries(o));

  it('flags a function whose only other mention is a string literal', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function unusedHelper() { return "unusedHelper"; }' }));
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: unusedHelper']);
  });

  it('flags a name only a static block local or new.target mentions', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'const k = 1; class C { static { const k = 2; window.consume(k); } } new C();', 'b.js': 'const target = 1; function D() { return new.target; } new D();' }));
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: k', 'public/b.js declares top-level names nothing uses: target']);
  });

  it('flags an unused destructured constant', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'const { shared } = window;' }));
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: shared']);
  });

  it('accepts a name used by its own file or another script', () => {
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {} f();' }))).toEqual([]);
    expect(findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}', 'b.js': 'f();' }))).toEqual([]);
  });

  it('still flags a name whose text only appears inside a longer identifier elsewhere', () => {
    // The text prefilter is only a necessary condition: `foo` is a substring of `foobar` but unreferenced.
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function foo() {}', 'b.js': 'function foobar() {} foobar();' }));
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: foo']);
  });

  it('counts a reference spelled with a unicode escape in another script', () => {
    // Acorn decodes `\u0066oo` to `foo`, so the raw text never contains the name.
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function foo() {}', 'b.js': '\\u0066oo();' }));
    expect(out).toEqual([]);
  });

  it('does not count another script that shadows the name', () => {
    const out = findUnusedTopLevelNames(scripts({ 'a.js': 'function f() {}', 'b.js': 'function g(f) { f(); } g();' }));
    expect(out).toEqual(['public/a.js declares top-level names nothing uses: f']);
  });
});

describe('findUnreferencedAssets', () => {
  it('names an unreferenced file, and honours the allowlist', () => {
    const texts = ['<script src="/used.js"></script>', 'registers service-worker.js'];
    expect(findUnreferencedAssets(['used.js', 'foo.js', 'service-worker.js'], texts, new Set())).toEqual(['foo.js']);
    expect(findUnreferencedAssets(['foo.js'], texts, new Set(['foo.js']))).toEqual([]);
  });

  it('does not treat a source map or other extension after the name as a reference', () => {
    expect(findUnreferencedAssets(['foo.js'], ['/foo.js.map'], new Set())).toEqual(['foo.js']);
    expect(findUnreferencedAssets(['foo.js'], ['/foo.js?v=3'], new Set())).toEqual([]);
    expect(findUnreferencedAssets(['foo.js'], ['see /foo.js.'], new Set())).toEqual([]);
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

  it('ignores a script tag or include inside an EJS comment', () => {
    expect(stripEjsComments('a<%# <script src="/x.js"></script> %>b')).toBe('ab');
    expect(scriptSrcs('<%# <script src="/old.js"></script> %><script src="/new.js"></script>')).toEqual(['new.js']);
    const views = new Map([
      ['page', `<%# <%- include('partials/gone') %> %><script src="/own.js"></script>`],
      ['partials/gone', '<script src="/gone.js"></script>'],
    ]);
    expect(scriptsLoadedBy(views, 'page')).toEqual(['own.js']);
  });

  it('resolves an include relative to the including partial, as EJS does', () => {
    const views = new Map([
      ['page', `<%- include('partials/page-end') %>`],
      ['partials/page-end', `<%- include('pwa-register') %>`],
      ['partials/pwa-register', '<script src="/pwa-register.js" defer></script><script src="/session-renew.js" defer></script>'],
    ]);
    expect(scriptsLoadedBy(views, 'page')).toEqual(['pwa-register.js', 'session-renew.js']);
  });

  it('follows includes so a script loaded only through a partial is found', () => {
    const views = new Map([
      ['page', `<%- include('partials/page-end') %><script src="/own.js"></script>`],
      ['partials/page-end', `<script src="/shared.js"></script><%- include('inner') %>`],
      ['partials/inner', `<script src="/deep.js"></script><%- include('page-end') %>`],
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
