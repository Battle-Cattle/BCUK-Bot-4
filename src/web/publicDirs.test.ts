import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveServedPublicDirs } from './publicDirs';

describe('resolveServedPublicDirs', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-dirs-'));
    fs.mkdirSync(path.join(root, 'public'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('serves the built copy first and the repository public/ second when running from dist/web', () => {
    // root/dist/web is the module dir, root/dist/public the built copy and root/public the repository's
    fs.mkdirSync(path.join(root, 'dist/web'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist/public'));
    expect(resolveServedPublicDirs(path.join(root, 'dist/web'))).toEqual([
      path.join(root, 'dist/public'),
      path.join(root, 'public'),
    ]);
  });

  it('serves only the repository public/ when running from src/web, where there is no built copy', () => {
    fs.mkdirSync(path.join(root, 'src/web'), { recursive: true });
    expect(resolveServedPublicDirs(path.join(root, 'src/web'))).toEqual([path.join(root, 'public')]);
  });

  it('goes back to the repository public/ alone once dist/public is deleted (the rollback)', () => {
    fs.mkdirSync(path.join(root, 'dist/web'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist/public'));
    expect(resolveServedPublicDirs(path.join(root, 'dist/web'))).toHaveLength(2);
    fs.rmSync(path.join(root, 'dist/public'), { recursive: true });
    expect(resolveServedPublicDirs(path.join(root, 'dist/web'))).toEqual([path.join(root, 'public')]);
  });

  it('never mistakes a stray src/public for a built copy of the repository checkout', () => {
    expect(fs.existsSync(path.join(__dirname, '../public'))).toBe(false);
  });
});
