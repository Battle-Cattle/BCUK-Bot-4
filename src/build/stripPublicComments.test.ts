import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensure, removeCssComments, runCli, stripCss, stripJs, stripPublicTree } from './stripPublicComments';

const PUBLIC_DIR = path.join(__dirname, '../../public');

describe('stripJs', () => {
  it('removes line, block and JSDoc comments and keeps the code', () => {
    const out = stripJs('/** doc */\nconst a = 1; // trailing\n/* block */ const b = 2;\n');
    expect(out).not.toMatch(/doc|trailing|block/);
    expect(out).toContain('const a = 1;');
    expect(out).toContain('const b = 2;');
  });

  it('leaves comment-like text inside strings, templates, URLs and regex literals alone', () => {
    const src = [
      "const a = '// not a comment';",
      'const b = "/* nor this */";',
      ['const c = `// template ', '{1} /* still text */`;'].join('$'),
      "const d = 'https://example.com/a//b';",
      'const e = /\\/\\//;',
      'const f = /[/*]/;',
      '',
    ].join('\n');
    expect(stripJs(src)).toBe(src);
  });

  it('keeps line numbers and the newline that ends a statement', () => {
    const src = 'function f() {\n  return /*\n  a note\n  */\n  1;\n}\n';
    const out = stripJs(src);
    expect(out.split('\n')).toHaveLength(src.split('\n').length);
    // `return` must still be followed by a line break, or the `1` would become its value
    expect(out).toMatch(/return\n/);
  });

  it('handles BigInt literals, which a JSON comparison of the syntax tree cannot print as they are', () => {
    const src = '// big\nconst a = 1n;\nconst b = 0x1fn; /* hex */\n';
    const out = stripJs(src);
    expect(out).not.toMatch(/big|hex/);
    expect(out).toContain('const a = 1n;');
    expect(out).toContain('const b = 0x1fn;');
  });

  it('keeps the cache version placeholder', () => {
    expect(stripJs("// header\nconst V = '__CACHE_VERSION__';")).toContain("'__CACHE_VERSION__'");
  });

  it('throws on a syntax error, so a deploy fails instead of shipping a broken file', () => {
    expect(() => stripJs('const = ;')).toThrow();
  });
});

describe('stripCss', () => {
  it('removes comments between rules, inside rules, and inside values and selectors', () => {
    const out = stripCss('/* top */\na /* in selector */ b { color: /* in value */ red; /* gap */ margin: 0 }\n/* end */');
    expect(out).not.toContain('/*');
    expect(out).toMatch(/a\s+b\s*\{/);
    expect(out).toMatch(/color:\s*red/);
    expect(out).toContain('margin: 0');
  });

  it('keeps comment-like text inside strings and urls', () => {
    const src = 'a::after { content: "/* x */"; background: url(http://a//b.png) }\n';
    expect(stripCss(src)).toBe(src);
  });

  it('removes a comment placed directly between two tokens in a selector, a value or at-rule parameters', () => {
    const out = stripCss('.a/**/.b { color: red/**/blue; margin: 1px/**/2px } @media/**/(max-width: 1px)/**/and/**/(min-width: 0) { .c { top: 0 } }');
    expect(out).not.toContain('/*');
    expect(out).toContain('.a.b {'); // `.a/**/.b` is the compound selector .a.b
    expect(out).toContain('color: red blue'); // not `redblue`, which is one token
    expect(out).toContain('margin: 1px 2px');
    expect(out).toMatch(/@media\s*\(max-width: 1px\)\s*and\s*\(min-width: 0\)/);
  });

  it('keeps at-rules, custom properties and important flags', () => {
    const src = '@media (max-width: 600px) { :root { --x: 1px !important } }\n';
    expect(stripCss(src)).toBe(src);
  });
});

describe('removeCssComments', () => {
  it('drops a comment between non-merging characters and spaces one between merging characters', () => {
    expect(removeCssComments('.a/**/.b')).toBe('.a.b');
    expect(removeCssComments('red/**/blue')).toBe('red blue');
    expect(removeCssComments('1px /* x */ 2px')).toBe('1px  2px');
    expect(removeCssComments('a/**/-b')).toBe('a -b');
  });

  it('leaves comment-like text in quoted strings and unquoted url() addresses', () => {
    expect(removeCssComments('"/* a */"')).toBe('"/* a */"');
    expect(removeCssComments("'it\\'s /* a */' /* b */")).toBe("'it\\'s /* a */' ");
    expect(removeCssComments('url(http://a/*b/c.png) /* d */')).toBe('url(http://a/*b/c.png) ');
    expect(removeCssComments('url( "a/* b */.png" ) /* c */')).toBe('url( "a/* b */.png" ) ');
  });

  it('treats url( case-insensitively, and an escaped ) or any CSS whitespace before a quote as part of the url', () => {
    expect(removeCssComments('URL(/a/*keep*/b.png) /* c */')).toBe('URL(/a/*keep*/b.png) ');
    expect(removeCssComments('Url(/a/*keep*/b.png)')).toBe('Url(/a/*keep*/b.png)');
    expect(removeCssComments('url(/a\\)/*keep*/b.png) /* c */')).toBe('url(/a\\)/*keep*/b.png) ');
    expect(removeCssComments('url(\f"/a)/*keep*/b.png") /* c */')).toBe('url(\f"/a)/*keep*/b.png") ');
    expect(removeCssComments('url(\r\n"/a)/*keep*/b.png")')).toBe('url(\r\n"/a)/*keep*/b.png")');
  });

  it('treats url( as a url only when url is a whole name, so MYURL(a/**/b) loses its comment', () => {
    expect(removeCssComments('MYURL(a/**/b)')).toBe('MYURL(a b)');
    expect(removeCssComments('x-url(a/**/b)')).toBe('x-url(a b)');
    expect(removeCssComments('a:url(x/**/y)')).toBe('a:url(x/**/y)');
    expect(removeCssComments('(url(x/**/y))')).toBe('(url(x/**/y))');
    expect(removeCssComments('url(x/**/y)')).toBe('url(x/**/y)');
  });

  it('recognises a url function name written with CSS escapes, and not other functions', () => {
    expect(removeCssComments('\\url(/a/*keep*/b.png) /* c */')).toBe('\\url(/a/*keep*/b.png) ');
    expect(removeCssComments('\\75rl(/a/*keep*/b.png)')).toBe('\\75rl(/a/*keep*/b.png)');
    expect(removeCssComments('\\75 rl(/a/*keep*/b.png)')).toBe('\\75 rl(/a/*keep*/b.png)');
    expect(removeCssComments('u\\72l(/a/*keep*/b.png)')).toBe('u\\72l(/a/*keep*/b.png)');
    expect(removeCssComments('U\\52 L(/a/*keep*/b.png)')).toBe('U\\52 L(/a/*keep*/b.png)');
    expect(removeCssComments('\\75\r\nrl(/a/*keep*/b.png)')).toBe('\\75\r\nrl(/a/*keep*/b.png)');
    expect(removeCssComments('\\MYurl(a/**/b)')).toBe('\\MYurl(a b)');
    expect(removeCssComments('\\75rls(a/**/b)')).toBe('\\75rls(a b)');
  });

  it('copes with an unterminated comment or url', () => {
    expect(removeCssComments('a /* never closed')).toBe('a ');
    expect(removeCssComments('url(never-closed')).toBe('url(never-closed');
  });
});

describe('stripPublicTree', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-public-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * Writes a file under the temp source dir, creating its folder.
   * @param relative path under the source dir
   * @param content file text
   */
  function put(relative: string, content: string): void {
    const full = path.join(root, 'src', relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  it('copies only js and css, skipping downloads, html and other files', () => {
    put('a.js', '// c\nrun();');
    put('sub/b.css', '/* c */ a { color: red }');
    put('page.html', '<!-- c --><p>x</p>');
    put('manifest.json', '{}');
    put('downloads/tool.js', '// c');
    const written = stripPublicTree(path.join(root, 'src'), path.join(root, 'out'));
    expect(written.sort()).toEqual(['a.js', path.join('sub', 'b.css')]);
    expect(fs.existsSync(path.join(root, 'out/page.html'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'out/downloads'))).toBe(false);
  });

  it('keeps each file\'s modification time, so ETags stay stable across deploys', () => {
    put('a.js', '// c\nrun();');
    const old = new Date('2024-01-02T03:04:05Z');
    fs.utimesSync(path.join(root, 'src/a.js'), old, old);
    stripPublicTree(path.join(root, 'src'), path.join(root, 'out'));
    expect(fs.statSync(path.join(root, 'out/a.js')).mtime.getTime()).toBe(old.getTime());
  });

  it('fails, naming the file, when one does not parse', () => {
    put('bad.js', 'const = ;');
    expect(() => stripPublicTree(path.join(root, 'src'), path.join(root, 'out'))).toThrow(/bad\.js/);
  });

  it('fails when the service worker would lose its cache version placeholder', () => {
    put('service-worker.js', "// the placeholder is only in this comment: __CACHE_VERSION__\nconst v = 'x';");
    expect(() => stripPublicTree(path.join(root, 'src'), path.join(root, 'out'))).toThrow(/__CACHE_VERSION__/);
  });
});

describe('the real public/ tree', () => {
  it('has no licence or source map comment that stripping would drop', () => {
    const files = fs.readdirSync(PUBLIC_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(js|css)$/.test(f));
    for (const file of files) {
      const text = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
      expect(text, file).not.toMatch(/\/\*!|@license|@preserve|sourceMappingURL/);
    }
  });

  it('strips every js and css file, leaving no comment and the service worker placeholder', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-real-'));
    try {
      const written = stripPublicTree(PUBLIC_DIR, out);
      expect(written.length).toBeGreaterThan(50);
      for (const file of written) {
        const text = fs.readFileSync(path.join(out, file), 'utf8');
        expect(text, file).not.toMatch(/^\s*\/\//m);
      }
      expect(fs.readFileSync(path.join(out, 'service-worker.js'), 'utf8')).toContain('__CACHE_VERSION__');
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('ensure', () => {
  it('passes silently when the check holds and throws the message when it does not', () => {
    expect(() => ensure(true, 'unused')).not.toThrow();
    expect(() => ensure(false, 'the check failed')).toThrow('the check failed');
  });
});

describe('runCli', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-cli-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('exits 2 with a usage line when a path is missing', () => {
    const errors: string[] = [];
    expect(runCli([path.join(root, 'src')], () => undefined, (line) => errors.push(line))).toBe(2);
    expect(errors[0]).toContain('usage');
  });

  it('exits 0 and reports the file count when everything strips', () => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), '// c\nrun();');
    const lines: string[] = [];
    expect(runCli([path.join(root, 'src'), path.join(root, 'out')], (line) => lines.push(line), () => undefined)).toBe(0);
    expect(lines[0]).toContain('1 files');
  });

  it('exits 1 and names the failing file when one does not parse', () => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/bad.js'), 'const = ;');
    const errors: string[] = [];
    expect(runCli([path.join(root, 'src'), path.join(root, 'out')], () => undefined, (line) => errors.push(line))).toBe(1);
    expect(errors[0]).toMatch(/failed: bad\.js/);
  });
});
