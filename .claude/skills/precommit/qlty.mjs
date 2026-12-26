// qlty: runs the Qlty CLI's smell checks (file and function complexity, many returns, duplication)
// with this repo's .qlty/qlty.toml, so they show up before the push instead of on the PR, and names
// the file, which Qlty Cloud's "High total complexity" row doesn't (#1488).
//
//   node .claude/skills/precommit/qlty.mjs                    every smell in the working tree
//   node .claude/skills/precommit/qlty.mjs <file> [<file>…]   only those in the named files
//
// precommit prints the same report for the files a branch adds or changes. Advice only: nothing
// fails on a smell.
//
// The CLI is downloaded on first use into ~/.cache/bcuk-bot/, at the version and SHA-256 pinned
// below. To move to a new version, change QLTY_VERSION and copy each checksum from
// <RELEASES>/v<version>/qlty-<target>.tar.xz.sha256. The CLI matched Qlty Cloud's figure where the
// two were compared (#1488), so there is no threshold of our own to calibrate.
//
// It runs on a copy of the tree in a temporary folder, so it can't write into the repository's
// .qlty/ (which would change the tree precommit is about to record).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../../hooks/workflow-state.mjs';

export const QLTY_VERSION = '0.680.0';

const RELEASES = 'https://qlty-releases.s3.amazonaws.com/qlty';

/** The release to fetch for each `<platform>-<arch>`, with the SHA-256 of its archive. */
export const BUILDS = {
  'linux-x64': { target: 'x86_64-unknown-linux-gnu', sha256: 'ca943cabea2a7f8999d74e718ae217b9e9bd63a12f854d44a3765990fbfecf2a' },
  'linux-arm64': { target: 'aarch64-unknown-linux-gnu', sha256: 'b5800e1aa270669c423554afc1512fe0db69c4eb197700aa042da998651cc6bf' },
  'darwin-x64': { target: 'x86_64-apple-darwin', sha256: '76a493fdecd78a6655be80d221d72f0e0225f521d1024be0ba3bab694cc985ec' },
  'darwin-arm64': { target: 'aarch64-apple-darwin', sha256: '6cd3d196f747d6b4dbd02d8a5c19f3be04e8ca1ccb151a6b8912feaf50c9d2db' },
};

/**
 * Says where the pinned CLI is cached.
 * @param home the user's home folder
 * @returns the path of the binary, which may not exist yet
 */
export function qltyPath(home = homedir()) {
  return path.join(home, '.cache', 'bcuk-bot', `qlty-${QLTY_VERSION}`, 'qlty');
}

/**
 * Checks a downloaded archive against its pinned checksum.
 * @param file the archive
 * @param sha256 the expected digest, in hex
 * @throws Error when the digest differs
 */
export function verifyChecksum(file, sha256) {
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (actual !== sha256) throw new Error(`checksum of the downloaded Qlty CLI is ${actual}, expected ${sha256}`);
}

/**
 * Returns the pinned Qlty CLI, downloading it into the cache the first time.
 * @returns the path of the binary
 * @throws Error when there is no build for this platform, or the download or checksum fails
 */
export function ensureQlty() {
  const bin = qltyPath();
  if (existsSync(bin)) return bin;
  const build = BUILDS[`${process.platform}-${process.arch}`];
  if (!build) throw new Error(`no pinned Qlty CLI build for ${process.platform}-${process.arch}`);
  mkdirSync(path.dirname(bin), { recursive: true });
  // In the cache folder, so the final rename stays on one filesystem.
  const work = mkdtempSync(path.join(path.dirname(bin), 'download-'));
  try {
    const name = `qlty-${build.target}`;
    const archive = path.join(work, `${name}.tar.xz`);
    // curl rather than fetch: it honours HTTPS_PROXY, which cloud sessions need.
    execFileSync('curl', ['-fsSL', '--max-time', '180', '-o', archive, `${RELEASES}/v${QLTY_VERSION}/${name}.tar.xz`], { stdio: ['ignore', 'ignore', 'pipe'] });
    verifyChecksum(archive, build.sha256);
    execFileSync('tar', ['-xJf', archive, '-C', work], { stdio: ['ignore', 'ignore', 'pipe'] });
    chmodSync(path.join(work, name, 'qlty'), 0o755);
    renameSync(path.join(work, name, 'qlty'), bin);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return bin;
}

/**
 * Copies the files git tracks or would add into another folder, and makes that a git repository.
 * @param cwd the repository folder
 * @param dest an empty folder
 */
function snapshot(cwd, dest) {
  const listed = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd });
  for (const file of listed.split('\0').filter(Boolean)) {
    const from = path.join(cwd, file);
    // Deleted files are still listed, and a symlink or submodule isn't source to analyse.
    if (!lstatSync(from, { throwIfNoEntry: false })?.isFile()) continue;
    mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    copyFileSync(from, path.join(dest, file));
  }
  git(['init', '-q'], { cwd: dest });
  git(['add', '-A'], { cwd: dest });
}

/**
 * Turns `qlty smells --sarif` output into one entry per finding.
 * @param sarif the command's output
 * @returns each finding's file, line, message and whether it covers the whole file
 */
export function parseSarif(sarif) {
  return JSON.parse(sarif).runs.flatMap((run) => run.results).map((result) => {
    const { artifactLocation, region } = result.locations[0].physicalLocation;
    return { file: artifactLocation.uri, line: region.startLine, message: result.message.text, wholeFile: result.ruleId === 'qlty:file-complexity' };
  });
}

/**
 * Formats findings for the terminal.
 * @param smells entries from parseSarif
 * @returns one line per finding, sorted by file and line
 */
export function formatSmells(smells) {
  return [...smells]
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .map((s) => `  ${s.wholeFile ? s.file : `${s.file}:${s.line}`}: ${s.message}`);
}

/**
 * Runs the smell checks on the working tree.
 * @param cwd the repository folder
 * @param bin the Qlty CLI to run
 * @returns every finding, with repository-relative paths
 */
export function findSmells(cwd, bin = ensureQlty()) {
  const copy = mkdtempSync(path.join(tmpdir(), 'precommit-qlty-'));
  try {
    snapshot(cwd, copy);
    const sarif = execFileSync(bin, ['smells', '--all', '--sarif', '--quiet', '--no-upgrade-check'], {
      cwd: copy, encoding: 'utf8', env: { ...process.env, QLTY_TELEMETRY: 'off' }, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseSarif(sarif);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = git(['rev-parse', '--show-toplevel']);
  const wanted = new Set(process.argv.slice(2).map((f) => path.relative(cwd, path.resolve(f)).split(path.sep).join('/')));
  const lines = formatSmells(findSmells(cwd).filter((s) => !wanted.size || wanted.has(s.file)));
  process.stdout.write(lines.length ? `${lines.join('\n')}\n` : 'No Qlty smells.\n');
}
