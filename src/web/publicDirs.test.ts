import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockLogger } from '../test-utils/loggerMock';

vi.mock('../shared/logger', () => ({ createLogger: mockLogger }));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveServedPublicDirs } from './publicDirs';
import { STRIP_MANIFEST_FILE, buildManifest, listAssetFiles } from './publicManifest';
import { canSymlinkFiles } from '../test-utils/symlinks';

describe('resolveServedPublicDirs', () => {
  let root: string;
  let warnings: string[];
  const moduleDir = (): string => path.join(root, 'dist/web');
  const builtDir = (): string => path.join(root, 'dist/public');
  const repoDir = (): string => path.join(root, 'public');

  /**
   * Writes a file under the temp tree, creating its folder.
   * @param relative path under the temp root
   * @param content file text
   */
  function put(relative: string, content: string): void {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  /** Makes dist/public hold a copy of every CSS and JS file in public/, with a manifest, as a deploy's strip does. */
  function makeBuiltCopy(): void {
    const files = listAssetFiles(repoDir());
    for (const file of files) put(path.join('dist/public', file), `stripped ${file}`);
    put(path.join('dist/public', STRIP_MANIFEST_FILE), JSON.stringify(buildManifest(repoDir(), files)));
  }

  /**
   * Resolves the served directories for the temp tree.
   * @returns the directories, highest priority first
   */
  function resolve(): string[] {
    return resolveServedPublicDirs(moduleDir(), (message) => warnings.push(message));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-dirs-'));
    warnings = [];
    put('public/app.js', '// c\nrun();');
    put('public/style.css', '/* c */ a { color: red }');
    put('public/offline.html', '<p>offline</p>');
    fs.mkdirSync(moduleDir(), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('serves the built copy first and the repository public/ second when its manifest matches the sources', () => {
    makeBuiltCopy();
    expect(resolve()).toEqual([builtDir(), repoDir()]);
    expect(warnings).toEqual([]);
  });

  it('serves only the repository public/ when running from src/web, where there is no built copy', () => {
    fs.mkdirSync(path.join(root, 'src/web'), { recursive: true });
    expect(resolveServedPublicDirs(path.join(root, 'src/web'))).toEqual([repoDir()]);
  });

  it('goes back to the repository public/ alone once dist/public is deleted (the rollback), without a warning', () => {
    makeBuiltCopy();
    expect(resolve()).toHaveLength(2);
    fs.rmSync(builtDir(), { recursive: true });
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings).toEqual([]);
  });

  it('ignores a built copy whose source was edited after the strip, and says why', () => {
    makeBuiltCopy();
    put('public/app.js', '// edited by hand\nrun(2);');
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/app\.js changed since the strip/);
  });

  it('works without a warning callback, ignoring a stale copy silently', () => {
    makeBuiltCopy();
    put('public/app.js', '// edited by hand\nrun(2);');
    expect(resolveServedPublicDirs(moduleDir())).toEqual([repoDir()]);
  });

  it('ignores a built copy when a source file was added or removed after the strip', () => {
    makeBuiltCopy();
    put('public/extra.js', 'run();');
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings[0]).toMatch(/set of CSS and JS files changed/);
    fs.rmSync(path.join(repoDir(), 'extra.js'));
    expect(resolve()).toEqual([builtDir(), repoDir()]);
  });

  it('ignores a built copy that has no manifest, an unreadable one, or one that is not a map of hashes', () => {
    makeBuiltCopy();
    const manifest = path.join(builtDir(), STRIP_MANIFEST_FILE);
    fs.rmSync(manifest);
    expect(resolve()).toEqual([repoDir()]);
    fs.writeFileSync(manifest, '{not json');
    expect(resolve()).toEqual([repoDir()]);
    fs.writeFileSync(manifest, JSON.stringify({ 'app.js': 5 }));
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings).toHaveLength(3);
    expect(warnings.every((message) => message.includes('no readable manifest'))).toBe(true);
  });

  it('ignores a built copy that is missing one of its files', () => {
    makeBuiltCopy();
    fs.rmSync(path.join(builtDir(), 'style.css'));
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings[0]).toMatch(/style\.css is missing/);
  });

  it.skipIf(!canSymlinkFiles())('falls back to the repository public/, with a warning, when checking the manifest fails, instead of crashing startup', () => {
    makeBuiltCopy();
    // A tracked source that becomes unreadable after the strip (here a dangling symlink in its place) makes hashing it throw
    fs.rmSync(path.join(repoDir(), 'app.js'));
    fs.symlinkSync(path.join(root, 'missing-target.js'), path.join(repoDir(), 'app.js'));
    expect(resolve()).toEqual([repoDir()]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/could not be checked/);
  });

  it('does not track downloads/ or other file types, so changing them does not stale the copy', () => {
    makeBuiltCopy();
    put('public/downloads/tool.js', 'changed();');
    put('public/offline.html', '<p>changed</p>');
    expect(resolve()).toEqual([builtDir(), repoDir()]);
  });

  it('never mistakes a stray src/public for a built copy of the repository checkout', () => {
    expect(fs.existsSync(path.join(__dirname, '../public'))).toBe(false);
  });
});
