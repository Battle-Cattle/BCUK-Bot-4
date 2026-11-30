import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '../..');

/**
 * Lists every file under a directory (recursively) whose name ends with one of the given extensions.
 * @param dir absolute path of the directory to scan
 * @param extensions file name endings to keep, e.g. `.ejs`
 * @returns absolute paths of the matching files
 */
function listFiles(dir: string, extensions: string[]): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(full, extensions);
    return extensions.some((ext) => entry.name.endsWith(ext)) ? [full] : [];
  });
}

/**
 * Finds every HTML comment opener (`<!--`) in a file, as `path:line`.
 * `<!DOCTYPE` is not a comment and doesn't match.
 * @param file absolute path of the file to scan
 * @returns one `relative/path:line` entry per HTML comment opener
 */
function htmlCommentsIn(file: string): string[] {
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line, i) =>
    line.includes('<!--') ? [`${path.relative(ROOT, file)}:${i + 1}`] : []);
}

describe('pages served to the browser carry no HTML comments', () => {
  it('has no <!-- comment in any view or partial (use <%# ... %>, which is dropped when the view renders)', () => {
    const files = listFiles(path.join(ROOT, 'views'), ['.ejs']);
    expect(files.length).toBeGreaterThan(30);
    expect(files.flatMap(htmlCommentsIn)).toEqual([]);
  });

  it('has no <!-- comment in a static page under public/', () => {
    const files = listFiles(path.join(ROOT, 'public'), ['.html']);
    expect(files.length).toBeGreaterThan(0);
    expect(files.flatMap(htmlCommentsIn)).toEqual([]);
  });
});
