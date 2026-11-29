import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ensure, runCli, stripCss, stripJs, stripPublicTree } from './stripPublicComments';
import { STRIP_MANIFEST_FILE, listAssetFiles, manifestStaleReason } from '../web/publicManifest';

const PUBLIC_DIR = path.join(__dirname, '../../public');

/** Quoted strings and unquoted url() addresses, where the function name may use CSS escapes (`\75rl(`) and escaped parentheses in the address. */
const URL_OR_STRING =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w\\\u0080-\uFFFF-])(?:u|\\0{0,4}75[ \t\n]?|\\u)(?:r|\\0{0,4}72[ \t\n]?|\\r)(?:l|\\0{0,4}6c[ \t\n]?|\\l)\((?:\\.|[^)\\])*\)/gi;

/**
 * Whether CSS text still holds a comment, ignoring comment-like text inside quoted strings and
 * url() addresses, which is valid CSS content and not a comment.
 * @param css stylesheet text
 * @returns true when a `/*` is left outside a string or a url()
 */
function hasCssComment(css: string): boolean {
  const withoutLiterals = css.replace(URL_OR_STRING, '');
  return withoutLiterals.includes('/*');
}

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

  it('strips a comment before a semicolon or an !important flag, the usual places for one', () => {
    expect(stripCss('a{color: red /* fallback */;}')).not.toContain('/*');
    expect(stripCss('a{margin: 0 /* reset */ !important;}')).not.toContain('/*');
    expect(stripCss('a{margin: 0 !important /* why */;}')).not.toContain('/*');
    expect(stripCss('a{color:red /* a */ ; /* b */ margin:0 /* c */}')).not.toContain('/*');
    expect(stripCss('@media /* c */ (max-width: 1px) /* d */ { a { top: 0 } }')).not.toContain('/*');
    const out = stripCss('a{margin: 0 /* reset */ !important;}');
    expect(out).toMatch(/margin:\s*0\s*!important/);
  });

  it('leaves a comment glued directly between two tokens as the author wrote it, without failing', () => {
    // postcss keeps these inside the selector, value or parameters; removing them would mean
    // re-implementing CSS tokenising, so they stay (a few harmless bytes of our own text)
    const src = '.a/**/.b { color: red/**/blue; background: url(a/*b*/c) } .c { top: 0 }\n';
    expect(stripCss(src)).toBe(src);
  });

  it('removes a comment between an at-rule name and its parameters', () => {
    expect(stripCss('@media/**/(max-width: 1px) { .c { top: 0 } }')).toBe('@media(max-width: 1px) { .c { top: 0 } }');
  });

  it('keeps at-rules, custom properties and important flags', () => {
    const src = '@media (max-width: 600px) { :root { --x: 1px !important } }\n';
    expect(stripCss(src)).toBe(src);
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

  it('writes a manifest of the source hashes, which matches until a source changes', () => {
    put('a.js', '// c\nrun();');
    put('sub/b.css', '/* c */ a { color: red }');
    const out = path.join(root, 'out');
    stripPublicTree(path.join(root, 'src'), out);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, STRIP_MANIFEST_FILE), 'utf8')) as Record<string, string>;
    expect(Object.keys(manifest).sort()).toEqual(['a.js', path.join('sub', 'b.css')]);
    expect(Object.values(manifest).every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true);
    expect(manifestStaleReason(path.join(root, 'src'), out)).toBeNull();
    put('a.js', '// c\nrun(2);');
    expect(manifestStaleReason(path.join(root, 'src'), out)).toMatch(/a\.js changed/);
  });

  it('records the hash of the bytes it stripped, so a source edited mid-strip is reported stale', () => {
    put('a.js', '// c\nrun();');
    const out = path.join(root, 'out');
    const realUtimes = fs.utimesSync;
    let edited = false;
    const spy = vi.spyOn(fs, 'utimesSync').mockImplementation((target, atime, mtime) => {
      if (!edited) {
        edited = true;
        put('a.js', '// c\nrun(2);'); // edited after it was read and stripped, before the manifest is written
      }
      realUtimes(target, atime, mtime);
    });
    try {
      stripPublicTree(path.join(root, 'src'), out);
    } finally {
      spy.mockRestore();
    }
    expect(edited).toBe(true);
    expect(manifestStaleReason(path.join(root, 'src'), out)).toMatch(/a\.js changed/);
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
    // The files the stripper reads: downloads/ is left out, because it is never stripped
    const files = listAssetFiles(PUBLIC_DIR);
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
      // A comment left in a served stylesheet fails here, in CI, rather than showing up after a deploy
      const cssWithComments = written.filter((file) => file.endsWith('.css') && hasCssComment(fs.readFileSync(path.join(out, file), 'utf8')));
      expect(cssWithComments).toEqual([]);
      expect(fs.readFileSync(path.join(out, 'service-worker.js'), 'utf8')).toContain('__CACHE_VERSION__');
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});

describe('hasCssComment', () => {
  it('ignores comment-like text in strings and urls, and finds a real comment', () => {
    expect(hasCssComment('a{content:"/* x */"}')).toBe(false);
    expect(hasCssComment("a{content:'it\\'s /* x */'}")).toBe(false);
    expect(hasCssComment('a{background:url(a/*b*/c)}')).toBe(false);
    expect(hasCssComment('a{background:\\75rl(a/*b*/c)}')).toBe(false);
    expect(hasCssComment('a{background:url(a\\)/*b*/c)}')).toBe(false);
    expect(hasCssComment('a{--x:myurl(red/**/blue)}')).toBe(true);
    expect(hasCssComment('a{--x:\u00e9url(red/**/blue)}')).toBe(true);
    expect(hasCssComment('a{color:red/**/blue}')).toBe(true);
    expect(hasCssComment('/* top */ a{color:red}')).toBe(true);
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
