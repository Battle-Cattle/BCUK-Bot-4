// pages: which views to render with ui-check for a change to public/*.js scripts.
//
//   node .claude/skills/ui-check/pages.mjs [public/a.js public/b.js …]
//
// With no arguments it takes the public/*.js files the branch changes against origin/main. It
// follows each view's `include()` partials to find the views that load every script, then prints a
// minimal set of views that covers all of them and, for each, a fixture to pass to render.mjs.
// A script only a partial loads is found through every view that includes that partial.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Removes EJS comments (`<%# … %>`), which EJS drops when it renders.
 * @param ejs - View or partial source
 * @returns The source without its EJS comments
 */
function stripEjsComments(ejs) {
  return ejs.replace(/<%#[\s\S]*?%>/g, '');
}

/**
 * Collects the scripts a view loads, following its `include('...')` partials relative to the
 * including template.
 * @param views - View and partial source keyed by name relative to `views/`, without extension
 * @param name - The view to start from
 * @param seen - Templates already visited, to stop include cycles
 * @returns Script file names loaded by the view
 */
export function scriptsLoadedBy(views, name, seen = new Set()) {
  const text = views.get(name);
  if (text === undefined || seen.has(name)) return [];
  seen.add(name);
  const source = stripEjsComments(text);
  const out = [...source.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']\/([\w.-]+\.js)(?=[?#"'\s]|<%)/g)].map((m) => m[1]);
  for (const m of source.matchAll(/include\(\s*'([^']+)'/g)) {
    out.push(...scriptsLoadedBy(views, path.posix.normalize(path.posix.join(path.posix.dirname(name), m[1])), seen));
  }
  return out;
}

/**
 * Picks views that together load every given script, greedily taking the view that covers the most
 * scripts still uncovered. Partials aren't pages, so only top-level views are candidates.
 * @param scripts - Script file names (without `public/`) to cover
 * @param views - View and partial source keyed by name, without extension
 * @param preferred - Views that already have a fixture, taken first on a tie
 * @returns The chosen views with the scripts each one covers, and scripts no view loads
 */
export function pickViews(scripts, views, preferred = new Set()) {
  const loads = new Map();
  for (const name of views.keys()) {
    if (name.startsWith('partials/')) continue;
    const loaded = new Set(scriptsLoadedBy(views, name));
    const hits = scripts.filter((s) => loaded.has(s));
    if (hits.length) loads.set(name, hits);
  }
  const left = new Set(scripts.filter((s) => [...loads.values()].some((h) => h.includes(s))));
  const unloaded = scripts.filter((s) => !left.has(s));
  const chosen = [];
  while (left.size) {
    const [view, hits] = [...loads].sort((a, b) => b[1].filter((s) => left.has(s)).length - a[1].filter((s) => left.has(s)).length || Number(preferred.has(b[0])) - Number(preferred.has(a[0])) || a[0].localeCompare(b[0]))[0];
    const covers = hits.filter((s) => left.has(s));
    covers.forEach((s) => left.delete(s));
    chosen.push({ view, scripts: covers });
  }
  return { chosen, unloaded };
}

/**
 * Finds a fixture for each view: the shortest-named fixture file whose `view` is that view.
 * @param fixturesDir - Folder of ui-check fixtures
 * @returns Map from view name to fixture file name
 */
export function fixtureByView(fixturesDir) {
  const out = new Map();
  for (const file of readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    const view = JSON.parse(readFileSync(path.join(fixturesDir, file), 'utf8')).view;
    if (typeof view === 'string' && !out.has(view)) out.set(view, file);
  }
  return out;
}

/**
 * Formats the picked views as the lines to print.
 * @param picked - The result of `pickViews`
 * @param fixtures - Map from view name to fixture file name
 * @returns Report lines naming each view, its scripts and the render command or a missing-fixture note
 */
export function formatPages({ chosen, unloaded }, fixtures) {
  const lines = chosen.map(({ view, scripts }) => {
    const fixture = fixtures.get(view);
    const run = fixture ? `node .claude/skills/ui-check/render.mjs .claude/skills/ui-check/fixtures/${fixture}` : `no fixture yet: add fixtures/${view}.json`;
    return `${view}: covers ${scripts.join(', ')}\n  ${run}`;
  });
  if (unloaded.length) lines.push(`No view loads: ${unloaded.join(', ')}`);
  return lines;
}

/**
 * Reads every `.ejs` file under a folder into a map keyed by name without extension.
 * @param dir - The `views/` folder
 * @returns Template source keyed by posix path relative to `dir`
 */
function readViews(dir) {
  const out = new Map();
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.ejs')) out.set(path.relative(dir, path.join(d, e.name)).slice(0, -4).split(path.sep).join('/'), readFileSync(path.join(d, e.name), 'utf8'));
    }
  };
  walk(dir);
  return out;
}

/**
 * Lists the public/*.js files the branch changes against origin/main.
 * @param root - The repository folder
 * @returns Script file names without the `public/` prefix
 */
function changedScripts(root) {
  const base = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const tracked = execFileSync('git', ['diff', '--name-only', '--diff-filter=d', base], { cwd: root, encoding: 'utf8' });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  return [...new Set(`${tracked}\n${untracked}`.split('\n'))].map((f) => /^public\/([\w.-]+\.js)$/.exec(f)?.[1]).filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '../../..');
  const given = process.argv.slice(2).map((f) => f.replace(/^public\//, ''));
  const scripts = given.length ? given : changedScripts(root);
  if (!scripts.length) {
    process.stdout.write('No changed public/*.js scripts.\n');
  } else {
    const fixtures = fixtureByView(path.join(here, 'fixtures'));
    process.stdout.write(`${formatPages(pickViews(scripts, readViews(path.join(root, 'views')), new Set(fixtures.keys())), fixtures).join('\n')}\n`);
  }
}
