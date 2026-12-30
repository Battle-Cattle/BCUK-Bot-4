import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { srcsetUrls, startTags } from '../../test-utils/htmlTags';
import router, { buildServiceWorkerBody, computeStaticAssetsVersion, renderServiceWorker } from './serviceWorker';
import { canSymlinkFiles } from '../../test-utils/symlinks';

describe('computeStaticAssetsVersion', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-hash-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Writes `content` to `relativePath` under `tempDir`, creating parent directories as needed. */
  function writeFile(relativePath: string, content: string): void {
    const fullPath = path.join(tempDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  it('returns a 16-character hex digest', () => {
    writeFile('app.js', 'console.log(1);');
    expect(computeStaticAssetsVersion(tempDir)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('returns the same hash for identical directory content across calls', () => {
    writeFile('app.js', 'console.log(1);');
    writeFile('style.css', 'body{}');
    expect(computeStaticAssetsVersion(tempDir)).toBe(computeStaticAssetsVersion(tempDir));
  });

  it('changes when a file\'s content changes', () => {
    writeFile('app.js', 'console.log(1);');
    const before = computeStaticAssetsVersion(tempDir);
    writeFile('app.js', 'console.log(2);');
    expect(computeStaticAssetsVersion(tempDir)).not.toBe(before);
  });

  it('changes when a new file is added', () => {
    writeFile('app.js', 'console.log(1);');
    const before = computeStaticAssetsVersion(tempDir);
    writeFile('new-file.js', 'console.log(3);');
    expect(computeStaticAssetsVersion(tempDir)).not.toBe(before);
  });

  it('picks up changes in nested directories (e.g. icons/)', () => {
    writeFile('app.js', 'console.log(1);');
    const before = computeStaticAssetsVersion(tempDir);
    writeFile('icons/BCUK-192.png', 'binarydata');
    expect(computeStaticAssetsVersion(tempDir)).not.toBe(before);
  });

  it('excludes downloads/ from the hash', () => {
    writeFile('app.js', 'console.log(1);');
    const before = computeStaticAssetsVersion(tempDir);
    writeFile('downloads/report.zip', 'binarydata');
    expect(computeStaticAssetsVersion(tempDir)).toBe(before);
  });

  it('excludes service-worker.js itself from the hash', () => {
    writeFile('app.js', 'console.log(1);');
    writeFile('service-worker.js', "const CACHE_VERSION = '__CACHE_VERSION__';");
    const before = computeStaticAssetsVersion(tempDir);
    writeFile('service-worker.js', "const CACHE_VERSION = '__CACHE_VERSION__'; // changed");
    expect(computeStaticAssetsVersion(tempDir)).toBe(before);
  });
});

describe('renderServiceWorker', () => {
  it('substitutes every occurrence of the placeholder', () => {
    const template = "const CACHE_VERSION = 'bcuk-panel-__CACHE_VERSION__'; // __CACHE_VERSION__ again";
    const result = renderServiceWorker(template, 'abc123');
    expect(result).toBe("const CACHE_VERSION = 'bcuk-panel-abc123'; // abc123 again");
    expect(result).not.toContain('__CACHE_VERSION__');
  });

  it('leaves the template unchanged when there is no placeholder', () => {
    const template = 'const x = 1;';
    expect(renderServiceWorker(template, 'abc123')).toBe(template);
  });
});

describe('GET /service-worker.js', () => {
  it('serves the real template with the placeholder substituted, application/javascript content-type, and no-cache', async () => {
    const app = express();
    app.use(router);

    const res = await supertest(app).get('/service-worker.js');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/javascript');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.text).not.toContain('__CACHE_VERSION__');
    expect(res.text).toMatch(/const CACHE_VERSION = 'bcuk-panel-[0-9a-f]{16}';/);
  });

  it('still substitutes the cache version in a worker that also carries the push handlers', async () => {
    const app = express();
    app.use(router);

    const res = await supertest(app).get('/service-worker.js');

    expect(res.text).toContain("addEventListener('push'");
    expect(res.text).toContain("addEventListener('notificationclick'");
    expect(res.text).not.toContain('__CACHE_VERSION__');
  });

  it('serves the same version on repeated requests within the same process', async () => {
    const app = express();
    app.use(router);

    const first = await supertest(app).get('/service-worker.js');
    const second = await supertest(app).get('/service-worker.js');

    expect(first.text).toBe(second.text);
  });
});

describe('STATIC_ASSETS precache list', () => {
  const publicDir = path.join(__dirname, '../../../public');

  /** Removes `/* *\/` and `//` comments but leaves string literals alone, so `'/a.js?v=/*x*\/'` keeps its query string. */
  function stripComments(code: string): string {
    return code.replace(/('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*/g, (_m, literal?: string) => literal ?? '');
  }

  /**
   * Reads the entries of a `STATIC_ASSETS = [...]` array literal. Single-, double- and backtick-quoted
   * strings are read; anything else in the array (a variable, a spread, a template expression) throws,
   * so a list this reader can't understand fails the test instead of being half read.
   */
  function parsePrecacheList(source: string): string[] {
    const block = /const STATIC_ASSETS = \[([\s\S]*?)\];/.exec(source);
    if (!block) {
      throw new Error('STATIC_ASSETS array literal not found in the service worker');
    }
    const body = stripComments(block[1]!).trim().replace(/,$/, '');
    const entries = [...body.matchAll(/\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\$]*)`)\s*(?:,|$)/gy)];
    if (entries.map((m) => m[0]).join('') !== body) {
      throw new Error(`STATIC_ASSETS has an entry that is not a plain string literal: ${body.trim()}`);
    }
    return entries.map((m) => m[1] ?? m[2] ?? m[3]!);
  }

  /** Reads the precache list out of the real worker source. */
  function readPrecacheList(): string[] {
    return parsePrecacheList(fs.readFileSync(path.join(publicDir, 'service-worker.js'), 'utf8'));
  }

  const ORIGIN = 'http://local.invalid';

  /** Maps a same-origin URL path to the file it names under public/, undoing percent-encoding. */
  function publicFileFor(pathname: string): string {
    return path.join(publicDir, decodeURIComponent(pathname));
  }

  /** Tags that can load a resource the drift check does not follow. */
  const UNFOLLOWED_TAGS = new Set(['source', 'video', 'audio', 'track', 'iframe', 'frame', 'embed', 'object', 'use', 'image', 'input']);

  /** Throws for markup that can load a resource the drift check does not follow, so a new form fails the test. */
  function assertSupported(tag: { name: string; attrs: Map<string, string> }): void {
    const loads = ['src', 'data', 'poster', 'href', 'xlink:href', 'srcdoc'].some((attr) => tag.attrs.has(attr));
    const supported = ['script', 'link', 'img'].includes(tag.name);
    if ((UNFOLLOWED_TAGS.has(tag.name) && loads) || tag.attrs.has('imagesrcset') || (!supported && tag.attrs.has('srcset'))) {
      throw new Error(`offline.html uses <${tag.name}> markup the precache drift test does not follow; teach subresourcesOf about it`);
    }
  }

  /** Collects the targets of CSS `url(...)` and string `@import` references. */
  function cssReferences(css: string): string[] {
    return [
      ...[...css.matchAll(/url\(\s*(["']?)([^'")]+)\1\s*\)/gi)].map((m) => m[2]!),
      ...[...css.matchAll(/@import\s+(["'])([^"']+)\1/gi)].map((m) => m[2]!)
    ];
  }

  /**
   * Lists the unique same-origin URLs (path plus query string, since the worker's cache.match ignores nothing)
   * an HTML page loads through script src, link href, img src or CSS url(), and what its linked local stylesheets
   * load in turn (fonts, images, imports), plus every `srcset` candidate. Attributes are read by a real tokeniser
   * (quoting, entities, attribute-like text inside values); relative references resolve against /offline.html, or
   * against their stylesheet. Markup that can load a resource in a way this does not follow (`<source>`, `<video>`,
   * `<iframe>`, `imagesrcset`, SVG `<use>` and the like) throws, so the test fails instead of silently missing it.
   */
  function subresourcesOf(html: string): string[] {
    const found = new Set<string>();
    const visit = (ref: string, base: string): void => {
      const resolved = new URL(ref, base);
      const key = resolved.pathname + resolved.search;
      if (resolved.origin !== ORIGIN || found.has(key)) {
        return;
      }
      found.add(key);
      const file = publicFileFor(resolved.pathname);
      if (resolved.pathname.endsWith('.css') && fs.existsSync(file)) {
        cssReferences(fs.readFileSync(file, 'utf8')).forEach((inner) => visit(inner, resolved.href));
      }
    };
    const page = `${ORIGIN}/offline.html`;
    const tags = startTags(html);
    tags.forEach(assertSupported);
    [
      ...tags.filter((t) => t.name === 'script').map((t) => t.attrs.get('src')),
      ...tags.filter((t) => t.name === 'link').map((t) => t.attrs.get('href')),
      ...tags.filter((t) => t.name === 'img').map((t) => t.attrs.get('src')),
      ...tags.flatMap((t) => srcsetUrls(t.attrs.get('srcset') ?? '')),
      ...cssReferences(html)
    ]
      .filter((ref): ref is string => ref !== undefined && ref !== '')
      .forEach((ref) => visit(ref, page));
    return [...found];
  }

  it('only lists files that exist under public/ (cache.addAll rejects the whole install on any 404)', () => {
    const assets = readPrecacheList();
    expect(assets.length).toBeGreaterThan(0);
    const missing = assets.filter((asset) => !fs.existsSync(publicFileFor(new URL(asset, ORIGIN).pathname)));
    expect(missing).toEqual([]);
  });

  it('is exactly the offline page plus every sub-resource it loads, so it cannot drift from the offline experience', () => {
    const offline = fs.readFileSync(path.join(publicDir, 'offline.html'), 'utf8');
    const expected = ['/offline.html', ...subresourcesOf(offline)].sort();
    expect([...readPrecacheList()].sort()).toEqual(expected);
  });

  it('subresourcesOf spots scripts, stylesheets, images and CSS urls (guards the drift check itself)', () => {
    const html = '<link rel="stylesheet" href="/a.css"><script src="/b.js"></script><img src="/c.png"><style>x{background:url(/d.svg)}</style><a href="/">x</a>';
    expect(subresourcesOf(html).sort()).toEqual(['/a.css', '/b.js', '/c.png', '/d.svg']);
  });

  it('subresourcesOf handles single quotes, relative references and repeated references, and ignores other origins', () => {
    const html = "<script src='/extra.js'></script><script src=\"local.js\"></script><img src=\"/same.png\"><img src=\"/same.png\"><script src=\"https://cdn.example.com/x.js\"></script><img src=\"data:image/png;base64,AAAA\">";
    expect(subresourcesOf(html).sort()).toEqual(['/extra.js', '/local.js', '/same.png']);
  });

  it('subresourcesOf keeps query strings, so /extra.js?v=2 is distinct from the bare /extra.js', () => {
    const html = '<script src="/extra.js?v=2"></script><script src="/extra.js"></script>';
    expect(subresourcesOf(html).sort()).toEqual(['/extra.js', '/extra.js?v=2']);
  });

  it('subresourcesOf finds un-quoted attributes and decodes HTML entities in them', () => {
    const html = '<script src=/extra.js></script><script src="/a.js?v=2&amp;lang=en"></script>';
    expect(subresourcesOf(html).sort()).toEqual(['/a.js?v=2&lang=en', '/extra.js']);
  });

  it('subresourcesOf decodes numeric character references, decimal and hex, in a single pass', () => {
    const html = '<script src="/a.js?v=2&#38;lang=en"></script><script src="/b.js?x=1&#x26;y=2"></script><script src="/c.js?q=&amp;amp;"></script>';
    expect(subresourcesOf(html).sort()).toEqual(['/a.js?v=2&lang=en', '/b.js?x=1&y=2', '/c.js?q=&amp;']);
  });

  it('subresourcesOf matches the src attribute itself, not data-src or similar', () => {
    const html = '<script data-src="/unused.js" src="/actual.js"></script><link data-href="/no.css" href="/yes.css">';
    expect(subresourcesOf(html).sort()).toEqual(['/actual.js', '/yes.css']);
  });

  it('subresourcesOf ignores attribute-like text inside another attribute value', () => {
    const html = `<script data-note="src='/unused.js'" src="/actual.js"></script>`;
    expect(subresourcesOf(html)).toEqual(['/actual.js']);
  });

  it('subresourcesOf collects srcset candidates, and fails loudly on markup it does not follow', () => {
    expect(subresourcesOf('<img src="/a.png" srcset="/a.png 1x, /b.png 2x">').sort()).toEqual(['/a.png', '/b.png']);
    expect(() => subresourcesOf('<picture><source srcset="/a.webp"></picture>')).toThrow(/<source>/);
    expect(() => subresourcesOf('<video src="/v.mp4"></video>')).toThrow(/<video>/);
    expect(() => subresourcesOf('<link rel="preload" as="image" imagesrcset="/a.png 1x" href="/a.png">')).toThrow(/<link>/);
    expect(subresourcesOf('<a href="/other">x</a><form action="/post"></form>')).toEqual([]);
  });

  it('parsePrecacheList reads single-, double- and backtick-quoted entries and comments, and rejects anything else', () => {
    expect(parsePrecacheList("const STATIC_ASSETS = ['/a.js', \"/b.js\", `/c.js`, // note\n  /* more */ '/d.js',\n];")).toEqual(['/a.js', '/b.js', '/c.js', '/d.js']);
    expect(() => parsePrecacheList("const STATIC_ASSETS = ['/a.js', EXTRA];")).toThrow(/plain string literal/);
    expect(() => parsePrecacheList("const STATIC_ASSETS = [...OTHER];")).toThrow(/plain string literal/);
    expect(() => parsePrecacheList(`const STATIC_ASSETS = [\`/a$\{x}.js\`];`)).toThrow(/plain string literal/);
    expect(() => parsePrecacheList('const OTHER = [];')).toThrow(/not found/);
  });

  it('parsePrecacheList keeps comment delimiters that sit inside a quoted URL', () => {
    expect(parsePrecacheList("const STATIC_ASSETS = ['/a.js?v=/*build*/', \"/b.js?v=//x\"]; // end")).toEqual(['/a.js?v=/*build*/', '/b.js?v=//x']);
  });

  it('parsePrecacheList ends a line comment at any JavaScript line terminator, so a bare carriage return does not hide the next entry', () => {
    expect(parsePrecacheList("const STATIC_ASSETS = ['/a.js', // note\r '/b.js'];")).toEqual(['/a.js', '/b.js']);
    expect(parsePrecacheList("const STATIC_ASSETS = ['/a.js', // note\u2028 '/b.js'];")).toEqual(['/a.js', '/b.js']);
  });

  it('subresourcesOf rejects an iframe srcdoc, whose embedded document it does not inspect', () => {
    expect(() => subresourcesOf('<iframe srcdoc="<img src=/hidden.png>"></iframe>')).toThrow(/<iframe>/);
  });

  it('publicFileFor decodes percent-encoded paths, so /my%20file.js maps to public/my file.js', () => {
    expect(publicFileFor('/my%20file.js')).toBe(path.join(publicDir, 'my file.js'));
  });

  it('subresourcesOf follows a linked local stylesheet to the files it loads', () => {
    const real = vi.spyOn(fs, 'existsSync').mockImplementation((file) => String(file).endsWith('t.css'));
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: unknown) =>
      String(file).endsWith('t.css') ? "@font-face{src:url('fonts/f.woff2')} @import 'u.css';" : '') as never);
    try {
      expect(subresourcesOf('<link rel="stylesheet" href="/css/t.css">').sort()).toEqual(['/css/fonts/f.woff2', '/css/t.css', '/css/u.css']);
    } finally {
      real.mockRestore();
      read.mockRestore();
    }
  });

  it('states the intended offline experience in the worker', () => {
    const source = fs.readFileSync(path.join(publicDir, 'service-worker.js'), 'utf8');
    expect(source).toMatch(/Intended offline experience: the offline page ONLY/);
  });
});

describe('path traversal containment', () => {
  let tempDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-security-test-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-security-outside-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  /** Writes `content` to `relativePath` under `tempDir`, creating parent directories as needed. */
  function writeFile(relativePath: string, content: string): void {
    const fullPath = path.join(tempDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  it.skipIf(!canSymlinkFiles())('excludes a symlink that points outside the root directory from the hash', () => {
    const outsideFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'original content');
    writeFile('app.js', 'console.log(1);');
    fs.symlinkSync(outsideFile, path.join(tempDir, 'escape-link.txt'));

    const before = computeStaticAssetsVersion(tempDir);
    fs.writeFileSync(outsideFile, 'changed content');

    // If the symlink were followed and hashed, changing the target's content would change the
    // version. It doesn't, proving the escaping entry was skipped rather than traversed.
    expect(computeStaticAssetsVersion(tempDir)).toBe(before);
  });

  it('does not misflag a legitimate filename that starts with ".."', () => {
    writeFile('..config.js', 'console.log(1);');

    expect(() => computeStaticAssetsVersion(tempDir)).not.toThrow();
    expect(computeStaticAssetsVersion(tempDir)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('allows normal nested directories within the root', () => {
    writeFile('app.js', 'console.log(1);');
    writeFile('nested/deep/file.js', 'console.log(2);');
    writeFile('icons/icon.png', 'data');

    expect(() => computeStaticAssetsVersion(tempDir)).not.toThrow();
    const hash = computeStaticAssetsVersion(tempDir);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('correctly discovers files when the root directory itself is a symlink', () => {
    const actualDir = path.join(outsideDir, 'actual-root');
    fs.mkdirSync(actualDir);
    fs.writeFileSync(path.join(actualDir, 'app.js'), 'console.log(1);');

    const symlinkRoot = path.join(tempDir, 'symlink-root');
    fs.symlinkSync(actualDir, symlinkRoot, 'junction');

    const hash = computeStaticAssetsVersion(symlinkRoot);

    fs.writeFileSync(path.join(actualDir, 'app.js'), 'console.log(2);');
    const newHash = computeStaticAssetsVersion(symlinkRoot);

    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(newHash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).not.toBe(newHash);
  });
});

describe('computeStaticAssetsVersion with a built copy ahead of the repository copy', () => {
  let builtDir: string;
  let repoDir: string;

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-built-test-'));
    builtDir = path.join(root, 'dist-public');
    repoDir = path.join(root, 'public');
    fs.mkdirSync(builtDir);
    fs.mkdirSync(repoDir);
    fs.writeFileSync(path.join(repoDir, 'app.js'), '// comment\nrun();');
    fs.writeFileSync(path.join(repoDir, 'offline.html'), '<p>offline</p>');
    fs.writeFileSync(path.join(builtDir, 'app.js'), 'run();');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(builtDir), { recursive: true, force: true });
  });

  it('hashes the built copy, so a change to it changes the version', () => {
    const before = computeStaticAssetsVersion([builtDir, repoDir]);
    fs.writeFileSync(path.join(builtDir, 'app.js'), 'run(2);');
    expect(computeStaticAssetsVersion([builtDir, repoDir])).not.toBe(before);
  });

  it('ignores the shadowed repository copy of a file the built copy replaces', () => {
    const before = computeStaticAssetsVersion([builtDir, repoDir]);
    fs.writeFileSync(path.join(repoDir, 'app.js'), '// a different comment\nrun();');
    expect(computeStaticAssetsVersion([builtDir, repoDir])).toBe(before);
  });

  it('hashes files only the repository has, such as the offline page', () => {
    const before = computeStaticAssetsVersion([builtDir, repoDir]);
    fs.writeFileSync(path.join(repoDir, 'offline.html'), '<p>changed</p>');
    expect(computeStaticAssetsVersion([builtDir, repoDir])).not.toBe(before);
  });

  it('gives the same version as before for a single directory, whether passed as a string or a list', () => {
    expect(computeStaticAssetsVersion([repoDir])).toBe(computeStaticAssetsVersion(repoDir));
  });

  it('still substitutes the version into a service worker whose comments were stripped', () => {
    expect(renderServiceWorker("const V = '__CACHE_VERSION__';", 'abc')).toBe("const V = 'abc';");
  });
});

describe('buildServiceWorkerBody', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-body-test-'));
    fs.writeFileSync(path.join(dir, 'service-worker.js'), "const V = '__CACHE_VERSION__';");
    fs.writeFileSync(path.join(dir, 'app.js'), 'run();');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('substitutes the content hash of the served files into the template', () => {
    expect(buildServiceWorkerBody([dir])).toBe(`const V = '${computeStaticAssetsVersion([dir])}';`);
  });

  it('reads the template from, and hashes, the built copy ahead of the repository copy', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-repo-test-'));
    try {
      fs.writeFileSync(path.join(repo, 'service-worker.js'), "// repo copy\nconst V = '__CACHE_VERSION__';");
      fs.writeFileSync(path.join(repo, 'app.js'), '// c\nrun();');
      fs.writeFileSync(path.join(dir, 'app.js'), 'run();');
      const body = buildServiceWorkerBody([dir, repo]);
      expect(body).toBe(`const V = '${computeStaticAssetsVersion([dir, repo])}';`);
      expect(body).not.toContain('repo copy');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it.skipIf(!canSymlinkFiles())('serves the unsubstituted template, and logs, when the hash cannot be computed', () => {
    // A symlink whose target is missing makes the directory walk throw
    fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, 'broken-link'));
    expect(buildServiceWorkerBody([dir])).toBe("const V = '__CACHE_VERSION__';");
  });
});
