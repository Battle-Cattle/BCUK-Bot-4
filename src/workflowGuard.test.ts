// Run it with `npm run test:scripts -- <this file>`: the default vitest config excludes it, so `npx vitest run <file>` finds no tests.
// Tests for the main session's workflow hooks: .claude/hooks/workflow-guard.mjs (blocks a commit,
// push or ready-for-review that skipped a required step), .claude/hooks/workflow-state.mjs (the
// markers those steps leave) and .claude/skills/precommit/precommit.mjs (the checks that write
// the precommit marker). Each test drives the real scripts as Claude Code does, through stdin
// and exit codes, against a throwaway git repository with its own origin. The last block covers
// .claude/hooks/agent-guard.mjs, the subagent guard, the same way.
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(ROOT, '.claude/hooks/workflow-guard.mjs');
const STATE = path.join(ROOT, '.claude/hooks/workflow-state.mjs');
const AGENT_GUARD = path.join(ROOT, '.claude/hooks/agent-guard.mjs');
const PRECOMMIT = path.join(ROOT, '.claude/skills/precommit/precommit.mjs');
// The hooks run in Linux cloud sessions and on developers' Unix machines; the fake npm scripts
// and shell quoting below assume a POSIX shell.
const isWindows = process.platform === 'win32';
// A real precommit run starts git and npm many times over, so on a loaded CI runner it outlasts the suite's
// default limit (21s against 15s on #1680). Tests that run one get a limit only a hung process would reach.
const REAL_PRECOMMIT_TIMEOUT_MS = 60_000;

let repo: string;
let origin: string;

/** Runs git in the test repository. */
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Writes a file in the test repository, creating its folder. */
function write(rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), content);
}

/** Commits everything in the test repository, bypassing the hooks (they aren't installed there). */
function commitAll(message: string): void {
  git('add', '-A');
  git('commit', '-qm', message);
}

/** Runs the guard as a hook with the given input, returning its exit code and output. */
function hook(mode: 'pre' | 'notify', input: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('node', [GUARD, mode], {
    input: JSON.stringify({ cwd: repo, ...input }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_WORKFLOW_GUARD: '', ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Runs the guard on a Bash command. */
function bash(command: string, env: NodeJS.ProcessEnv = {}) {
  return hook('pre', { tool_name: 'Bash', tool_input: { command } }, env);
}

/** Runs a script from the repository against the test repository. */
function runScript(script: string, ...args: string[]) {
  const result = spawnSync('node', [script, ...args], { cwd: repo, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Runs precommit.mjs with a fake `npx` first on PATH, so its changed-tests and ESLint steps run
 * offline. The fake records each call's arguments to npx.log and exits with `npxExit`.
 */
function runPrecommitWithFakeNpx(npxExit: number, ...args: string[]) {
  return runPrecommitWithFakeNpxIn({}, PRECOMMIT, npxExit, ...args);
}

/** Like runPrecommitWithFakeNpx, running the given copy of precommit.mjs with extra environment variables. */
function runPrecommitWithFakeNpxIn(env: NodeJS.ProcessEnv, script: string, npxExit: number, ...args: string[]) {
  const bin = path.join(path.dirname(repo), 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(path.dirname(repo), 'npx.log');
  fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho "$@" >> "${log}"\nexit ${npxExit}\n`, { mode: 0o755 });
  const result = spawnSync('node', [script, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { status: result.status, stdout: result.stdout, calls };
}

/** Writes a package.json whose typecheck, test and test:scripts scripts exit with the given codes. */
function fakeScripts(typecheck: number, test: number, scripts = 0): void {
  write('package.json', JSON.stringify({
    name: 'fixture',
    scripts: {
      typecheck: `node -e "process.exit(${typecheck})"`,
      test: `node -e "process.exit(${test})"`,
      'test:scripts': `node -e "process.exit(${scripts})"`,
      // A trailing `--` so node takes the coverage flags precommit appends as arguments, not options.
      'test:scripts:coverage': `node -e "process.exit(${scripts})" --`,
    },
  }));
}

/**
 * Leaves the markers a passing precommit leaves for the current tree, without running it: the
 * guard tests only need the marker, and the `precommit.mjs` tests below cover that a real run
 * writes one the guard accepts. A quick pass lets a commit through but not a push.
 */
async function markPrecommitPassed(scope: 'full' | 'quick' = 'full'): Promise<void> {
  const state = (await import(/* @vite-ignore */ pathToFileURL(STATE).href)) as {
    worktreeTree: (cwd: string) => string;
    writeMarker: (cwd: string, name: string, record: Record<string, string>) => void;
  };
  const record = { tree: state.worktreeTree(repo), scope: scope === 'full' ? 'full suite' : 'quick' };
  state.writeMarker(repo, 'precommit', record);
  if (scope === 'full') state.writeMarker(repo, 'verified', record);
}

/** Folder holding the fixture repository and its origin, built once and copied for each test. */
let template: string;

beforeAll(() => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-guard-template-'));
  const originDir = path.join(template, 'origin.git');
  repo = path.join(template, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', originDir]);
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', originDir);
  write('package.json', '{"name":"fixture"}');
  write('notes.md', 'one\n');
  write('src/index.ts', 'export {};\n');
  write('src/feature.ts', 'export const a = 1;\n');
  // The commit and push rules apply only to a repository that holds this script.
  write('.claude/skills/precommit/precommit.mjs', '');
  commitAll('initial');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'feature');
});

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-guard-'));
  origin = path.join(tmp, 'origin.git');
  repo = path.join(tmp, 'repo');
  fs.cpSync(path.join(template, 'origin.git'), origin, { recursive: true });
  fs.cpSync(path.join(template, 'repo'), repo, { recursive: true });
  git('remote', 'set-url', 'origin', origin);
  // An uncommitted package.json change keeps precommit on its full-suite path, which runs these
  // fake scripts; the tests change only files ESLint doesn't check, so no real tool runs here.
  fakeScripts(0, 0);
});

afterEach(() => {
  fs.rmSync(path.dirname(repo), { recursive: true, force: true });
});

describe.skipIf(isWindows)('workflow-guard pre: commits', () => {
  it('lets a Bash command that is not a commit or push through', () => {
    expect(bash('ls -la && git status').status).toBe(0);
  });

  it('blocks a commit when precommit has never passed', () => {
    write('notes.md', 'two\n');
    const result = bash('git add -A && git commit -m "change"');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no precommit run is recorded');
    expect(result.stderr).toContain('precommit.mjs');
  });

  it('allows a commit of exactly the tree precommit checked, staged in the same command', () => {
    write('notes.md', 'two\n');
    expect(runScript(PRECOMMIT).status).toBe(0);
    expect(bash('git add -A && git commit -m "change"').status).toBe(0);
  });

  it('blocks the commit again once a file changes after precommit passed', async () => {
    write('notes.md', 'two\n');
    await markPrecommitPassed();
    write('notes.md', 'three\n');
    const result = bash('git commit -am "change"');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('files changed since precommit last passed');
  });

  it('blocks a commit that shares its command line with something that could change the files', async () => {
    write('notes.md', 'two\n');
    await markPrecommitPassed();
    const result = bash("sed -i 's/two/three/' notes.md && git add -A && git commit -m x");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('in its own Bash call');
    expect(bash('npm run lint; git commit -m x').status).toBe(2);
    expect(bash(`cd ${repo} && git status && git add -A && git commit -m x`).status).toBe(0);
  });

  it('counts a new untracked file as a change', async () => {
    await markPrecommitPassed();
    write('src/new.ts', 'export const b = 1;\n');
    expect(bash('git add -A && git commit -m "add"').status).toBe(2);
  });

  it('ignores "git commit" inside quotes, and git commit-tree', () => {
    expect(bash('grep -rn "git commit" .claude').status).toBe(0);
    expect(bash("echo 'git commit -m x'").status).toBe(0);
    expect(bash('git commit-tree HEAD^{tree} -m x').status).toBe(0);
  });

  it('ignores git commands inside a heredoc body, but not a commit that reads its message from one', () => {
    expect(bash("cat > x.sh <<'EOF'\ngit add -A; git commit -qm i\nEOF\nbash x.sh").status).toBe(0);
    expect(bash('git commit -F - <<EOF\nmessage\nEOF').status).toBe(2);
  });

  it('checks the repository named by git -C', () => {
    const result = hook('pre', { tool_name: 'Bash', tool_input: { command: `git -C ${repo} commit -m x` }, cwd: os.tmpdir() });
    expect(result.status).toBe(2);
  });

  it('checks the repository an earlier cd moves to', () => {
    // A target that is no repository is checked as the session's folder, so it can't be used to skip the check.
    const outside = hook('pre', { tool_name: 'Bash', tool_input: { command: `cd ${os.tmpdir()} && git commit -m x` } });
    expect(outside.status).toBe(2);
    const inside = hook('pre', { tool_name: 'Bash', tool_input: { command: `cd ${repo} && git commit -m x` }, cwd: os.tmpdir() });
    expect(inside.status).toBe(2);
  });

  it.each([
    (dir: string) => `cd "${dir}" && git commit -m x`,
    (dir: string) => `cd '${dir}' && git push`,
    (dir: string) => `git -C "${dir}" commit -m x`,
    (dir: string) => `cd -- "${dir}" && git commit -m x`,
  ])('follows a quoted folder into the repository (#1581): %s', (command) => {
    const result = hook('pre', { tool_name: 'Bash', tool_input: { command: command(repo) }, cwd: os.tmpdir() });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('precommit');
  });

  it('checks the session folder when the cd target is only known at run time (#1581)', () => {
    expect(bash('cd "$REPO" && git commit -m x').status).toBe(2);
    expect(bash('cd "$REPO" && git push').status).toBe(2);
  });

  it('leaves commits and pushes in a repository without the precommit script alone (#1610)', () => {
    const sibling = path.join(path.dirname(repo), 'sibling repo');
    execFileSync('git', ['init', '-q', '-b', 'main', sibling]);
    for (const command of [
      `cd "${sibling}" && git commit -m x`,
      `git -C "${sibling}" push`,
      `cd "${sibling}" && npm test && git commit -am x`,
    ]) {
      expect(bash(command), command).toMatchObject({ status: 0, stderr: '' });
    }
    expect(hook('pre', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: sibling }).status).toBe(0);
  });

  it.each([
    (sib: string, own: string) => `cd "${sib}" && git commit -m a && cd "${own}" && git commit -m b`,
    (sib: string) => `git -C "${sib}" push && git push`,
    (sib: string) => `git -C "${sib}" commit -m a && git commit -m b`,
    (sib: string) => `(cd "${sib}" && git log) && git commit -m x`,
    (sib: string) => `cd "${sib}" && git status && cd - && git commit -m x`,
    (sib: string) => `cd "${sib}" || git commit -m x`,
    (sib: string) => `if false; then cd "${sib}"; fi; git commit -m x`,
    (sib: string) => `echo cd "${sib}" && git commit -m x`,
  ])('is not led past a commit or push here by a sibling on the same line (#1610): %s', (command) => {
    const sibling = path.join(path.dirname(repo), 'sibling');
    execFileSync('git', ['init', '-q', '-b', 'main', sibling]);
    expect(bash(command(sibling, repo)).status).toBe(2);
  });

  it.each([
    (sib: string) => `git -C "${sib}" push 2>&1 | tail -3`,
    (sib: string) => `git -C "${sib}" push || sleep 4`,
    (sib: string) => `cd "${sib}" && npm test | tail && git commit -m x`,
    (sib: string) => `cd "${sib}" && git push -u origin x 2>&1 | tail -3`,
  ])('leaves sibling-only work with a pipe or || alone (#1610): %s', (command) => {
    const sibling = path.join(path.dirname(repo), 'sibling');
    execFileSync('git', ['init', '-q', '-b', 'main', sibling]);
    expect(bash(command(sibling))).toMatchObject({ status: 0, stderr: '' });
  });

  it('still checks a checkout of this project that is missing the precommit script (#1610)', () => {
    fs.rmSync(path.join(repo, '.claude/skills/precommit/precommit.mjs'));
    expect(bash('git commit -m x').status).toBe(2);
    expect(bash('git push').status).toBe(2);
  });

  it('still checks a worktree of this repository (#1610)', () => {
    const tree = path.join(path.dirname(repo), 'worktree');
    git('worktree', 'add', '-q', '-b', 'wt', tree);
    const result = bash(`cd "${tree}" && git commit -m x`);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no precommit run is recorded');
  });

  it.each([
    'git --no-pager commit -m x',
    'git -c user.name=a --no-pager commit -m x',
    'git --git-dir=.git commit -m x',
    'git --git-dir .git commit -m x',
    '/usr/bin/git commit -m x',
    'git -C . --no-pager commit -m x',
    'git --no-pager add -A && git commit -m x',
    'git add -A && /usr/bin/git --no-pager commit -m x',
    'git -p commit -m x',
    'git -P commit -m x',
    'git --exec-path /x commit -m x',
    'git --config-env x commit -m x',
    'git -P -c a=b --exec-path /x commit -m x',
  ])('blocks a commit written as %j (#1425, #1445)', (command) => {
    write('notes.md', 'two\n');
    const result = bash(command);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no precommit run is recorded');
  });

  it('blocks `env git commit`, which shares its line with env (#1425)', () => {
    write('notes.md', 'two\n');
    expect(bash('env git commit -m x').status).toBe(2);
  });

  it('blocks a push written with --no-pager or an absolute git path (#1425)', () => {
    write('src/feature.ts', 'export const a = 2;\n');
    commitAll('feature');
    for (const command of ['git --no-pager push -u origin feature', '/usr/bin/git push -u origin feature', 'git -c a=b --no-pager push']) {
      const result = bash(command);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('no full precommit run is recorded');
    }
  });

  it('still asks for a commit in its own Bash call when something unsafe comes before a --no-pager commit (#1425)', async () => {
    write('notes.md', 'two\n');
    await markPrecommitPassed();
    const result = bash("sed -i 's/two/three/' notes.md && git --no-pager commit -m x");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('in its own Bash call');
    expect(bash('git --no-pager add -A && git --no-pager commit -m x').status).toBe(0);
  });

  it('does not read other uses of the word git as a commit (#1425)', () => {
    for (const command of ['git --no-pager log --oneline', 'git -p log --oneline', 'git -P commit-tree HEAD^{tree} -m x', 'git --exec-path', 'git --no-pager commit-tree HEAD^{tree} -m x', 'grep -rn commit .git src', 'ls /usr/bin/git', 'echo digit commit']) {
      expect(bash(command).status).toBe(0);
    }
  });

  it('does not see a commit written inside bash -c, sh -c or eval: the documented limitation (#1425)', () => {
    // stripQuotes removes quoted text so a quoted "git commit" in a grep pattern isn't read as a command; the price is that a
    // commit run through a shell wrapper isn't seen either (CLAUDE.md: "a commit made inside a script isn't checked").
    write('notes.md', 'two\n');
    for (const command of ['bash -c "git commit -m x"', "sh -c 'git commit -m x'", 'eval "git commit -m x"']) {
      expect(bash(command).status).toBe(0);
    }
  });

  it('lets everything through when CLAUDE_WORKFLOW_GUARD=off', () => {
    expect(bash('git commit -m x', { CLAUDE_WORKFLOW_GUARD: 'off' }).status).toBe(0);
  });

  it('lets the call through when the check itself fails (not a git repository)', () => {
    const result = hook('pre', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: os.tmpdir() });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('workflow-guard skipped its check');
  });
});

describe.skipIf(isWindows)('workflow-guard pre: advisor before push', () => {
  it('allows a push that changes no advisor-sensitive file, after a real full precommit run', () => {
    write('src/feature.ts', 'export const a = 2;\n');
    commitAll('feature');
    // The one push test that runs precommit itself, so the marker it writes is proven to be one the guard accepts.
    expect(runPrecommitWithFakeNpx(0).status).toBe(0);
    expect(bash('git push -u origin feature').status).toBe(0);
  }, REAL_PRECOMMIT_TIMEOUT_MS);

  it('blocks a push when only a --quick precommit passed, or when files changed after the full one', async () => {
    write('src/feature.ts', 'export const a = 2;\n');
    await markPrecommitPassed('quick');
    commitAll('feature');
    const quick = bash('git push -u origin feature');
    expect(quick.status).toBe(2);
    expect(quick.stderr).toContain('no full precommit run is recorded');
    expect(quick.stderr).toContain('without --quick and push once it passes');
    await markPrecommitPassed();
    expect(bash('git push -u origin feature').status).toBe(0);
    write('src/feature.ts', 'export const a = 3;\n');
    commitAll('more');
    const stale = bash('git push');
    expect(stale.status).toBe(2);
    expect(stale.stderr).toContain('files changed since the last full precommit run');
  });

  it.each(['src/index.ts', 'migrations/099_x.sql', 'src/web/middleware.ts', 'src/web/server.ts', 'src/shared/crypto.ts'])(
    'blocks a push that changes %s until the advisor consult is recorded',
    async (file) => {
      write(file, '// changed\n');
      commitAll('sensitive');
      await markPrecommitPassed();
      const blocked = bash('git push -u origin feature');
      expect(blocked.status).toBe(2);
      expect(blocked.stderr).toContain(file);
      expect(blocked.stderr).toContain('record advisor');
      expect(runScript(STATE, 'record', 'advisor').status).toBe(0);
      expect(bash('git push -u origin feature').status).toBe(0);
    },
  );

  it('needs a new consult when the sensitive diff changes after one was recorded', async () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('one');
    runScript(STATE, 'record', 'advisor');
    write('src/index.ts', 'export const x = 2;\n');
    commitAll('two');
    await markPrecommitPassed();
    expect(bash('git push').status).toBe(2);
  });

  it('keeps each branch\'s advisor consult when another branch records its own', async () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('one');
    runScript(STATE, 'record', 'advisor');
    git('checkout', '-q', '-b', 'other', 'main');
    write('src/index.ts', 'export const y = 2;\n');
    commitAll('other');
    runScript(STATE, 'record', 'advisor');
    git('checkout', '-q', 'feature');
    await markPrecommitPassed();
    expect(bash('git push').status).toBe(0);
    expect(runScript(STATE, 'status').stdout).toContain('advisor:    current');
  });

  it('still accepts an advisor marker written before keys were kept in a list, and status reads it', async () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('one');
    runScript(STATE, 'record', 'advisor');
    const dir = path.join(repo, '.git', 'claude-workflow');
    const { key } = JSON.parse(fs.readFileSync(path.join(dir, 'advisor.json'), 'utf8')) as { key: string };
    fs.writeFileSync(path.join(dir, 'advisor.json'), JSON.stringify({ key, files: ['src/index.ts'] }));
    await markPrecommitPassed();
    expect(bash('git push').status).toBe(0);
    expect(runScript(STATE, 'status').stdout).toContain('advisor:    current');
  });

  it('keeps the consult when only non-sensitive files change afterwards', async () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('one');
    runScript(STATE, 'record', 'advisor');
    write('src/feature.ts', 'export const a = 9;\n');
    commitAll('two');
    await markPrecommitPassed();
    expect(bash('git push').status).toBe(0);
  });

  it('blocks a push that shares its command line with a commit, since the hook sees HEAD from before it', async () => {
    await markPrecommitPassed();  // the commit itself would be allowed
    const result = bash('git commit -qm x && git push');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('`git push` in its own Bash call');
    expect(bash('git fetch -q origin main && git push -u origin feature').status).toBe(0);
  });

  it('applies to create_pull_request too, until the consult is recorded', () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('one');
    const blocked = hook('pre', { tool_name: 'mcp__github__create_pull_request', tool_input: { draft: true } });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('record advisor');
    expect(runScript(STATE, 'record', 'advisor').status).toBe(0);
    expect(hook('pre', { tool_name: 'mcp__github__create_pull_request', tool_input: { draft: true } }).status).toBe(0);
  });
});

describe.skipIf(isWindows)('workflow-guard pre: acceptance before leaving draft', () => {
  it('allows creating a draft PR without an acceptance check', () => {
    expect(hook('pre', { tool_name: 'mcp__github__create_pull_request', tool_input: { draft: true } }).status).toBe(0);
  });

  it('blocks a non-draft PR, or marking one ready, until acceptance is recorded for HEAD', () => {
    const create = hook('pre', { tool_name: 'mcp__github__create_pull_request', tool_input: {} });
    expect(create.status).toBe(2);
    expect(create.stderr).toContain('acceptance-checker');
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: false } }).status).toBe(2);

    expect(runScript(STATE, 'record', 'acceptance').status).toBe(0);
    expect(hook('pre', { tool_name: 'mcp__github__create_pull_request', tool_input: {} }).status).toBe(0);
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: false } }).status).toBe(0);
  });

  it('needs a new acceptance check after another commit', () => {
    runScript(STATE, 'record', 'acceptance');
    write('src/feature.ts', 'export const a = 2;\n');
    commitAll('more');
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: false } }).status).toBe(2);
  });

  it('keeps each branch\'s acceptance check when another branch records its own', () => {
    const ready = { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: false } };
    runScript(STATE, 'record', 'acceptance');
    const first = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'other', 'main');
    write('notes.md', 'two\n');
    commitAll('other branch');
    expect(hook('pre', ready).status).toBe(2);
    runScript(STATE, 'record', 'acceptance');
    expect(hook('pre', ready).status).toBe(0);

    git('checkout', '-q', 'feature');
    expect(git('rev-parse', 'HEAD')).toBe(first);
    expect(hook('pre', ready).status).toBe(0);
    expect(runScript(STATE, 'status').stdout).toContain('acceptance: current');
  });

  it('still accepts an acceptance marker written before heads were kept in a list', () => {
    const head = git('rev-parse', 'HEAD');
    const dir = path.join(repo, '.git', 'claude-workflow');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'acceptance.json'), JSON.stringify({ head }));
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: false } }).status).toBe(0);
  });

  it('leaves other PR updates alone', () => {
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { body: 'x' } }).status).toBe(0);
    expect(hook('pre', { tool_name: 'mcp__github__update_pull_request', tool_input: { draft: true } }).status).toBe(0);
  });
});

describe.skipIf(isWindows)('workflow-guard pre: review threads', () => {
  it('blocks resolving a review thread, which the reviewer closes', () => {
    const result = hook('pre', { tool_name: 'mcp__github__resolve_review_thread', tool_input: { threadId: 'PRRT_x' } });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('closed by the reviewer');
  });

  it('leaves replying on a thread alone', () => {
    expect(hook('pre', { tool_name: 'mcp__github__add_reply_to_pull_request_comment', tool_input: { body: 'Fixed in abc' } }).status).toBe(0);
  });
});

describe.skipIf(isWindows)('workflow-guard notify', () => {
  const event = (kind: string) => `<event source="github" kind="${kind}" from="system">{}</event>`;

  it('reminds the session to dispatch pr-triage for PR activity', () => {
    const result = hook('notify', { tool_name: 'ReadNotifications', tool_response: `${event('check_run.completed')}\n${event('issue_comment.created')}` });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(output.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(output.hookSpecificOutput.additionalContext).toContain('check_run.completed, issue_comment.created');
    expect(output.hookSpecificOutput.additionalContext).toContain('pr-triage');
  });

  it('still reminds when a merge notice arrives alongside other PR activity, naming only that activity', () => {
    const result = hook('notify', { tool_name: 'ReadNotifications', tool_response: `${event('pull_request.closed')}\n${event('check_run.completed')}` });
    expect(result.stdout).toContain('(check_run.completed)');
  });

  it('finds events in a structured (JSON-escaped) tool response', () => {
    const result = hook('notify', { tool_name: 'ReadNotifications', tool_response: { text: event('pull_request_review.submitted') } });
    expect(result.stdout).toContain('pull_request_review.submitted');
  });

  const authored = (kind: string, author: string) => `<event source="github" kind="${kind}" from="system" author="${author}">{}</event>`;
  const asSession = (tool_response: string) => hook('notify', { tool_name: 'ReadNotifications', tool_response }, { CLAUDE_GITHUB_USER: 'Me' });

  it('says nothing for a batch of only the session\'s own comments', () => {
    const batch = `${authored('pull_request_review_comment.created', 'me')}\n${authored('issue_comment.created', 'ME')}`;
    const result = asSession(batch);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('says nothing for a bot\'s in-place comment edit', () => {
    const result = asSession(authored('issue_comment.edited', 'coderabbitai[bot]'));
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  const withBody = (kind: string, author: string, body: string) =>
    `<event source="github" kind="${kind}" from="system">{"author":"${author}","comment":"${body}"}</event>`;

  it('says nothing for CodeRabbit\'s skip notices, Qlty\'s no-change comment or a finished check suite', () => {
    const skipped = withBody('issue_comment.created', 'coderabbitai[bot]', '<!-- skip review by coderabbit.ai --> Draft PR not reviewed');
    const pathFiltered = withBody('issue_comment.edited', 'coderabbitai[bot]', 'skip review by coderabbit.ai Review skipped due to path filters');
    const noChange = withBody('issue_comment.created', 'qltysh[bot]', 'This PR will not change total coverage.');
    for (const batch of [skipped, pathFiltered, noChange, event('check_suite.completed'), `${skipped}\n${noChange}\n${event('check_suite.completed')}`]) {
      const result = asSession(batch);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    }
  });

  it('still reminds for a CodeRabbit review or rate limit, a Qlty coverage drop or a third party using the same words', () => {
    const review = withBody('issue_comment.created', 'coderabbitai[bot]', 'Actionable comments posted: 2');
    const rateLimited = withBody('issue_comment.created', 'coderabbitai[bot]', 'rate limited by coderabbit.ai Review limit reached');
    const drop = withBody('issue_comment.created', 'qltysh[bot]', 'Coverage Impact: this PR decreases total coverage');
    const imitation = withBody('issue_comment.created', 'someone', 'skip review by coderabbit.ai will not change total coverage');
    for (const batch of [review, rateLimited, drop, imitation, `${withBody('issue_comment.created', 'qltysh[bot]', 'will not change total coverage')}\n${review}`]) {
      expect(asSession(batch).stdout).toContain('pr-triage');
    }
  });

  it('says nothing for a finding marked addressed or a comment at 100% diff coverage (#1501)', () => {
    const addressed = withBody('pull_request_review_comment.edited', 'coderabbitai[bot]', 'Prompt to fix\\n\\n✅ Addressed in commit abc123');
    const closing = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'Thanks.\\n\\u003c!-- \\u003creview_comment_addressed\\u003e --\\u003e');
    const confirmed = withBody('pull_request_review_comment.edited', 'coderabbitai[bot]', 'Bug.\\n\\n✅ Confirmed as addressed by someone');
    const covered = withBody('issue_comment.created', 'qltysh[bot]', 'This PR will increase total coverage. \\u003ctd\\u003eTotal\\u003c/td\\u003e\\u003ctd\\u003e100.0%');
    expect(asSession(`${addressed}\n${closing}\n${confirmed}\n${covered}`)).toMatchObject({ status: 0, stdout: '', stderr: '' });
    const disputed = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'This is not addressed yet.');
    const short = withBody('issue_comment.created', 'qltysh[bot]', 'Total\\u003c/td\\u003e\\u003ctd\\u003e91.0%');
    const quoted = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'Bug: `includes(\'✅ Addressed in commit \')` matches');
    const fresh = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'Finding\\n✅ Addressed in commit abc');
    const premature = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'The \\u003creview_comment_addressed\\u003e mark was premature.');
    const reply = withBody('pull_request_review_comment.created', 'coderabbitai[bot]', 'The review limit reached state is not handled.');
    const dropped = withBody('issue_comment.created', 'qltysh[bot]', 'Total coverage decreased. Total\\u003c/td\\u003e\\u003ctd\\u003e100.0%');
    for (const batch of [disputed, short, quoted, fresh, premature, reply, dropped]) {
      expect(asSession(batch).stdout, batch).toContain('dispatch the pr-triage');
    }
  });

  it('asks for a wake-up, not pr-triage, when the batch is only a CodeRabbit rate limit (#1501)', () => {
    const limit = withBody('issue_comment.created', 'coderabbitai[bot]', 'Your included review limit is currently reached.');
    const only = asSession(limit).stdout;
    expect(only).toContain('send_later');
    expect(only).not.toContain('dispatch the pr-triage');
    expect(asSession(`${limit}\n${event('check_run.completed')}`).stdout).toContain('dispatch the pr-triage');
  });

  it('reminds for a check suite whose payload carries a failing conclusion, and still skips a passing one (#1399)', () => {
    const suite = (conclusion: string) =>
      `<event source="github" kind="check_suite.completed" from="system">{"head_sha":"abc","pr":"o/r#1","conclusion":"${conclusion}"}</event>`;
    for (const conclusion of ['failure', 'timed_out', 'cancelled', 'action_required', 'stale']) {
      expect(asSession(suite(conclusion)).stdout).toContain('check_suite.completed');
    }
    for (const conclusion of ['success', 'neutral', 'skipped']) expect(asSession(suite(conclusion)).stdout).toBe('');
    // The payload the harness sends today has no conclusion at all.
    expect(asSession(event('check_suite.completed')).stdout).toBe('');
  });

  it('reminds for a bot comment that holds a skip or no-change phrase next to a finding (#1399)', () => {
    const skipPlusReview = withBody('issue_comment.created', 'coderabbitai[bot]', 'skip review by coderabbit.ai ... Actionable comments posted: 2');
    const skipPlusLimit = withBody('issue_comment.created', 'coderabbitai[bot]', 'skip review by coderabbit.ai Review limit reached');
    const skipPlusRisk = withBody('issue_comment.created', 'coderabbitai[bot]', 'skip review by coderabbit.ai Merge Risk: Moderate');
    const noChangePlusDrop = withBody('issue_comment.created', 'qltysh[bot]', 'This PR will not change total coverage, but one file decreases by 4%.');
    for (const batch of [skipPlusReview, skipPlusLimit, skipPlusRisk, noChangePlusDrop]) {
      expect(asSession(batch).stdout).toContain('pr-triage');
    }
  });

  it('matches the skip phrase in the comment body only, not elsewhere in the event text (#1399)', () => {
    const phrase = (author: string, marker: string) =>
      `<event source="github" kind="issue_comment.created" from="system"><!-- ${marker} -->{"author":"${author}","comment":"Actionable comments posted: 1"}</event>`;
    expect(asSession(phrase('coderabbitai[bot]', 'skip review by coderabbit.ai')).stdout).toContain('pr-triage');
    expect(asSession(phrase('qltysh[bot]', 'will not change total coverage')).stdout).toContain('pr-triage');
  });

  it('still skips a skip notice or no-change comment cut short by the harness (#1399)', () => {
    const truncated = '<event source="github" kind="issue_comment.created" from="system">{"author":"coderabbitai[bot]","comment":"<!-- skip review by coderabbit.ai --> Draft PR not reviewed\\n\\n- [ ] Trigger a manual review …[truncated]';
    expect(asSession(truncated).stdout).toBe('');
  });

  it('still reminds when the batch has a review, CI result or third-party comment next to own echoes', () => {
    const own = authored('issue_comment.created', 'me');
    expect(asSession(`${own}\n${event('check_run.completed')}`).stdout).toContain('(check_run.completed)');
    expect(asSession(`${own}\n${authored('pull_request_review.submitted', 'me')}`).stdout).toContain('pull_request_review.submitted');
    expect(asSession(`${own}\n${authored('issue_comment.created', 'someone')}`).stdout).toContain('(issue_comment.created)');
    expect(asSession(authored('issue_comment.created', 'coderabbitai[bot]')).stdout).toContain('pr-triage');
  });

  it('applies the same exemptions when the harness hands over a structured response (#1447)', () => {
    const skipped = withBody('issue_comment.created', 'coderabbitai[bot]', '<!-- skip review by coderabbit.ai --> Draft PR not reviewed');
    const noChange = withBody('issue_comment.created', 'qltysh[bot]', 'This PR will not change total coverage.');
    const review = withBody('issue_comment.created', 'coderabbitai[bot]', 'Actionable comments posted: 2');
    const send = (tool_response: unknown) => hook('notify', { tool_name: 'ReadNotifications', tool_response }, { CLAUDE_GITHUB_USER: 'Me' });
    for (const wrap of [(text: string) => ({ text }), (text: string) => [{ type: 'text', text }], (text: string) => ({ content: [{ type: 'text', text }] })]) {
      expect(send(wrap(skipped)).stdout).toBe('');
      expect(send(wrap(noChange)).stdout).toBe('');
      expect(send(wrap(`${skipped}\n${noChange}`)).stdout).toBe('');
      expect(send(wrap(review)).stdout).toContain('pr-triage');
      expect(send(wrap(`${skipped}\n${review}`)).stdout).toContain('pr-triage');
    }
  });

  it('says nothing for a PR turned back into a draft, and for ready_for_review only once acceptance is recorded on HEAD (#1447)', () => {
    const ready = event('pull_request.ready_for_review');
    expect(asSession(event('pull_request.converted_to_draft')).stdout).toBe('');
    expect(asSession(ready).stdout).toContain('pull_request.ready_for_review');
    expect(runScript(STATE, 'record', 'acceptance').status).toBe(0);
    expect(asSession(ready).stdout).toBe('');
    expect(asSession(`${ready}\n${event('check_run.completed')}`).stdout).toContain('(check_run.completed)');
    write('later.txt', 'x\n');
    commitAll('a later commit');
    expect(asSession(ready).stdout).toContain('pull_request.ready_for_review');
  });

  it('says nothing for a subscription notice or a merged/closed PR alone, or for another tool', () => {
    expect(hook('notify', { tool_name: 'ReadNotifications', tool_response: event('subscription.created') }).stdout).toBe('');
    expect(hook('notify', { tool_name: 'ReadNotifications', tool_response: event('pull_request.closed') }).stdout).toBe('');
    expect(hook('notify', { tool_name: 'Bash', tool_response: event('check_run.completed') }).stdout).toBe('');
  });
});

describe.skipIf(isWindows)('precommit.mjs', { timeout: REAL_PRECOMMIT_TIMEOUT_MS }, () => {
  it('records nothing when files change while the checks run', () => {
    write('package.json', JSON.stringify({
      name: 'fixture',
      scripts: {
        typecheck: 'node -e "0"', test: 'node -e "require(\'fs\').writeFileSync(\'during.txt\', \'x\')"',
        'test:scripts': 'node -e "0"', 'test:scripts:coverage': 'node -e "0" --',
      },
    }));
    const result = runScript(PRECOMMIT);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Files changed while the checks ran');
    expect(runScript(STATE, 'status').stdout).toContain('precommit:  none');
  });

  it('runs only the changed tests, and lints changed scripts, when no shared infrastructure changed', () => {
    commitAll('fixture scripts'); // package.json now matches HEAD, though still differs from main
    git('push', '-q', 'origin', 'HEAD:main'); // so main has it and the branch's diff is only what follows
    write('src/feature.ts', 'export const a = 2;\n');
    const result = runPrecommitWithFakeNpx(0);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('precommit passed (changed tests; 0 skill self-test(s); eslint on 1 file(s))');
    expect(result.calls).toEqual([expect.stringMatching(/^vitest run --changed origin\/main --coverage --coverage\.reporter=lcov --coverage\.reportsDirectory=\S+ --coverage\.thresholds\.lines=0$/), 'eslint src/feature.ts']);
  });

  it.each([['src/shared/x.ts'], ['src/test-utils/x.ts'], ['migrations/100_x.sql'], ['tsconfig.build.json'], ['.claude/hooks/x.mjs'], ['.claude/skills/precommit/x.md']])(
    'runs the full suite when %s changes',
    (file) => {
      commitAll('fixture scripts');
      git('push', '-q', 'origin', 'HEAD:main');
      write(file, '// x\n');
      const result = runPrecommitWithFakeNpx(0);
      expect(result.stdout).toContain('precommit passed (full suite');
      expect(result.calls.some((c) => c.startsWith('vitest'))).toBe(false);
    },
  );

  it('leaves the shell-script tests out of a run that changed nothing they exercise', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 2;\n');
    expect(runPrecommitWithFakeNpx(0).stdout).not.toContain('tests (scripts)');
  });

  it.each([['deploy.sh'], ['deploy/bcuk-bot.service'], ['scripts/backup-db.sh'], ['.claude/settings.json'], ['src/deploy.health.test.ts']])(
    'runs the shell-script tests when %s changes, and fails when they fail',
    (file) => {
      commitAll('fixture scripts');
      git('push', '-q', 'origin', 'HEAD:main');
      write(file, '# x\n');
      const passing = runPrecommitWithFakeNpx(0);
      expect(passing.status).toBe(0);
      expect(passing.stdout).toContain('tests (scripts): npm run test:scripts');
      expect(passing.stdout).toContain('precommit passed (changed tests;');

      fakeScripts(0, 0, 1);
      const failing = runPrecommitWithFakeNpx(0);
      expect(failing.status).toBe(1);
      expect(failing.stdout).toContain('precommit failed (full suite): tests (scripts)');
    },
  );

  it('runs the shell-script tests on a full run, and skips them under --quick', () => {
    expect(runPrecommitWithFakeNpx(0).stdout).toContain('tests (scripts): npm run test:scripts');
    expect(runPrecommitWithFakeNpx(0, '--quick').stdout).not.toContain('tests (scripts)');
  });

  it('runs the self-test of a skill whose folder changed, and fails when it fails', () => {
    write('.claude/skills/demo/selftest.mjs', "import { it } from 'node:test';\nit('passes', () => {});\n");
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('.claude/skills/demo/SKILL.md', 'changed\n');
    const passing = runPrecommitWithFakeNpx(0);
    expect(passing.status).toBe(0);
    expect(passing.stdout).toContain('skill self-tests: node --test .claude/skills/demo/selftest.mjs');
    expect(passing.stdout).toContain('precommit passed (changed tests; 1 skill self-test(s); eslint on 0 file(s))');

    write('.claude/skills/demo/selftest.mjs', "import { it } from 'node:test';\nit('fails', () => { throw new Error('no'); });\n");
    const failing = runPrecommitWithFakeNpx(0);
    expect(failing.status).toBe(1);
    expect(failing.stdout).toContain('precommit failed (changed tests): skill self-tests');
  });

  it('skips a self-test that loads Playwright, with a note, when Playwright can\'t be resolved', () => {
    write('.claude/skills/browser/selftest.mjs', "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('playwright');\n");
    write('.claude/skills/plain/selftest.mjs', "import { it } from 'node:test';\nit('passes', () => {});\n");
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('.claude/skills/browser/SKILL.md', 'changed\n');
    write('.claude/skills/plain/SKILL.md', 'changed\n');
    // Run copies of precommit.mjs and the helpers it imports from a folder outside any node_modules,
    // with no NODE_PATH or HOME global folders, so Playwright can't resolve however this machine has it.
    const tooling = path.join(path.dirname(repo), 'tooling');
    const copy = (rel: string) => {
      fs.mkdirSync(path.dirname(path.join(tooling, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(tooling, rel));
    };
    copy('.claude/skills/precommit/precommit.mjs');
    copy('.claude/skills/precommit/diffCoverage.mjs');
    copy('.claude/skills/precommit/qlty.mjs');
    copy('.claude/skills/precommit/reports.mjs');
    copy('.claude/skills/precommit/selftests.mjs');
    copy('.claude/hooks/workflow-state.mjs');
    const isolated = { NODE_PATH: '', HOME: tooling, USERPROFILE: tooling };
    const result = runPrecommitWithFakeNpxIn(isolated, path.join(tooling, '.claude/skills/precommit/precommit.mjs'), 0);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipping .claude/skills/browser/selftest.mjs: it needs the pre-installed Playwright');
    expect(result.stdout).toContain('skill self-tests: node --test .claude/skills/plain/selftest.mjs');
    expect(result.stdout).toContain('1 skill self-test(s)');
  });

  it('runs no self-test for a skill folder without one', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('.claude/skills/other/SKILL.md', 'new\n');
    const result = runPrecommitWithFakeNpx(0);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('skill self-tests:');
  });

  it('--quick runs only typecheck and ESLint, records a commit-only pass and no verified marker', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 2;\n');
    const result = runPrecommitWithFakeNpx(0, '--quick');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('precommit passed (quick: typecheck and lint only');
    expect(result.calls).toEqual(['eslint src/feature.ts']);
    expect(runScript(STATE, 'status').stdout).toContain('precommit:  current\nverified:   none');
    expect(result.stdout).not.toContain('Added lines no test ran');
    expect(bash('git add -A && git commit -qm quick').status).toBe(0); // a quick pass lets the commit through
  });

  it('records a verified marker for the tree after a full pass, and reports it stale after an edit', () => {
    write('notes.md', 'two\n');
    expect(runScript(PRECOMMIT).status).toBe(0);
    expect(runScript(STATE, 'status').stdout).toContain('verified:   current');
    write('notes.md', 'three\n');
    expect(runScript(STATE, 'status').stdout).toContain('verified:   stale');
  });

  it('lists added source lines that the coverage report shows no test ran, without failing', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 1;\nexport function f() {\n  return 1;\n}\n');
    // A fake vitest that writes an lcov report marking line 3 unrun, in the folder it was told to use.
    const bin = path.join(path.dirname(repo), 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'npx'), [
      '#!/bin/sh',
      'for a in "$@"; do case "$a" in --coverage.reportsDirectory=*) d="$(printf %s "$a" | cut -d= -f2-)";; esac; done',
      `[ -n "$d" ] && printf 'SF:${repo}/src/feature.ts\\nDA:1,1\\nDA:3,0\\nend_of_record\\n' > "$d/lcov.info"`,
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    const result = spawnSync('node', [PRECOMMIT], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('src/feature.ts: 3');
  });

  /**
   * Commits a fixture whose `test:scripts:coverage` script writes an lcov report marking line 3 of
   * src/feature.ts with `scriptHits` hits, in the folder it is told to use, then adds the four-line
   * src/feature.ts the reports describe. Returns a PATH folder with a fake `npx` whose vitest writes
   * a main-suite report marking that line unrun.
   */
  function setUpCoverageFixture(scriptHits: number): string {
    write('package.json', JSON.stringify({
      name: 'fixture',
      scripts: {
        typecheck: 'node -e "0"', test: 'node -e "0"', 'test:scripts': 'node -e "0"', 'test:scripts:coverage': 'sh fake-scripts-coverage.sh',
      },
    }));
    write('fake-scripts-coverage.sh', [
      'for a in "$@"; do case "$a" in --coverage.reportsDirectory=*) d="$(printf %s "$a" | cut -d= -f2-)";; esac; done',
      `printf 'SF:${repo}/src/feature.ts\\nDA:3,${scriptHits}\\nend_of_record\\n' > "$d/lcov.info"`,
    ].join('\n'));
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 1;\nexport function f() {\n  return 1;\n}\n');
    const bin = path.join(path.dirname(repo), 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'npx'), [
      '#!/bin/sh',
      'for a in "$@"; do case "$a" in --coverage.reportsDirectory=*) d="$(printf %s "$a" | cut -d= -f2-)";; esac; done',
      `[ -n "$d" ] && printf 'SF:${repo}/src/feature.ts\\nDA:1,1\\nDA:3,0\\nend_of_record\\n' > "$d/lcov.info"`,
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    return bin;
  }

  /** Runs precommit.mjs with the given folder first on PATH. */
  function runPrecommitWithPath(bin: string) {
    return spawnSync('node', [PRECOMMIT], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` },
    });
  }

  it('does not list an added line that only the shell-script tests ran, once they ran too', () => {
    const bin = setUpCoverageFixture(4);
    write('deploy.sh', '# x\n'); // a change the shell-script tests exercise, so they run
    const result = runPrecommitWithPath(bin);
    expect(result.status).toBe(0);
    // `test:scripts:coverage` already passes --coverage, which vitest rejects a second time.
    expect(result.stdout).toMatch(/tests \(scripts\): npm run test:scripts:coverage -- --coverage\.reporter=lcov --coverage\.reportsDirectory=\S+\n/);
    expect(result.stdout).not.toContain('src/feature.ts: 3');
    expect(result.stdout).not.toContain('Added lines no test ran');
  });

  it('still lists a line neither the main suite nor the shell-script tests ran', () => {
    const bin = setUpCoverageFixture(0);
    write('deploy.sh', '# x\n');
    const result = runPrecommitWithPath(bin);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('src/feature.ts: 3');
    expect(result.stdout).not.toContain('did not run in this pass');
  });

  it('says the shell-script tests did not run when it lists lines they might have covered', () => {
    const bin = setUpCoverageFixture(4); // would cover line 3, but the shell-script tests aren't triggered
    const result = runPrecommitWithPath(bin);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('tests (scripts)');
    expect(result.stdout).toContain('src/feature.ts: 3');
    expect(result.stdout).toContain('the shell-script tests did not run in this pass');
  });

  it('runs the full suite with --full even when nothing shared changed', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('notes.md', 'two\n');
    expect(runPrecommitWithFakeNpx(0, '--full').stdout).toContain('precommit passed (full suite');
  });

  it('writes the coverage report outside the working tree, and passes the flags through a vitest `test` script', () => {
    write('package.json', JSON.stringify({
      name: 'fixture',
      scripts: { typecheck: 'node -e "0"', test: 'vitest run', 'test:scripts': 'node -e "0"', 'test:scripts:coverage': 'node -e "0" --' },
    }));
    commitAll('vitest test script');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 2;\n');
    // `npm test` runs the script `vitest run`, found on PATH: a fake one records its arguments.
    const bin = path.join(path.dirname(repo), 'bin');
    const log = path.join(path.dirname(repo), 'vitest.log');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'vitest'), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
    expect(runPrecommitWithFakeNpx(0, '--full').status).toBe(0);
    const dir = /--coverage\.reportsDirectory=(\S+)/.exec(fs.readFileSync(log, 'utf8'))?.[1];
    expect(dir).toBeDefined();
    expect(path.relative(repo, dir ?? '').startsWith('..')).toBe(true);
  });

  it('fails and records nothing when ESLint fails', () => {
    commitAll('fixture scripts');
    git('push', '-q', 'origin', 'HEAD:main');
    write('src/feature.ts', 'export const a = 2;\n');
    const result = runPrecommitWithFakeNpx(1);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('precommit failed (changed tests): tests (changed), eslint');
  });

  it('records nothing and exits 1 when a check fails', () => {
    fakeScripts(0, 1);
    const result = runScript(PRECOMMIT);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('precommit failed (full suite): tests (full)');
    expect(runScript(STATE, 'status').stdout).toContain('precommit:  none');
  });

  it('runs the full suite when shared infrastructure (package.json) changed, and records the tree', () => {
    const result = runScript(PRECOMMIT);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('precommit passed (full suite');
    expect(runScript(STATE, 'status').stdout).toContain('precommit:  current');
  });

  it('reports every failing check, not just the first', () => {
    fakeScripts(1, 1);
    expect(runScript(PRECOMMIT).stdout).toContain('typecheck, tests (full)');
  });
});

describe.skipIf(isWindows)('gh api pull request rules (#1496)', () => {
  const ready = [
    'gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review',
    "gh api --method=POST 'repos/o/r/pulls/5/ccr/ready_for_review'",
    'gh api -XPATCH repos/o/r/pulls/5 -F draft=false',
    'gh api repos/o/r/pulls -f title=x -f head=b -f base=main',
    'gh api -X POST repos/o/r/pulls --input body.json',
    'echo ok && GH_TOKEN=x /usr/bin/gh api \\\n -X POST "repos/o/r/pulls/5/ccr/ready_for_review"',
  ];

  it('blocks leaving draft until acceptance is recorded on HEAD', () => {
    for (const command of ready) expect(bash(command).stderr, command).toContain('acceptance-checker');
    expect(runScript(STATE, 'record', 'acceptance').status).toBe(0);
    for (const command of ready) expect(bash(command).status, command).toBe(0);
  });

  it('is not put off by redirections, joined flags, substitutions, heredocs or a cd', () => {
    for (const command of [
      'gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review>/dev/null',
      'gh api -X POST 2>/dev/null repos/o/r/pulls/5/ccr/ready_for_review',
      'gh api 2>&1 -X POST repos/o/r/pulls/5/ccr/ready_for_review',
      'gh api >o -X POST repos/o/r/pulls',
      'gh api -iXPOST repos/o/r/pulls/5/ccr/ready_for_review',
      'gh api -iX POST repos/o/r/pulls/5/ccr/ready_for_review',
      'gh api -X POST repos/o/r/pulls/$(cat n)/ccr/ready_for_review',
      'gh api -X POST "repos/o/r/pulls/$(cat /tmp/n)/ccr/ready_for_review"',
      'url="$(gh api -X POST repos/o/r/pulls -f title=x --jq .html_url)"',
      "cat <<'EOF' | gh api -X POST repos/o/r/pulls --input -\n{}\nEOF",
      "gh api --input - <<'EOF' -X POST repos/o/r/pulls\n{}\nEOF",
      'cd /tmp && gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review',
      'cd "/nowhere" && gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review',
      "gh api repos/o/r/x -f body=$'It\\'s fixed' && gh api -X POST repos/o/r/pulls",
      'gh api --field=body="a\nb" repos/o/r/pulls',
      'gh api -X POST repos/o/r/pulls -F draft=true -F draft=false',
      "gh api -X PATCH repos/o/r/pulls/5 --input - <<< '{\"draft\":false}'",
      'gh api -X POST repos/o/r/pulls --input body.json -F draft=true',
      'gh api -iH "Accept: x" -X POST repos/o/r/pulls/5/ccr/ready_for_review',
      'x="$(echo "$(echo "don\'t")")"; gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review',
      "cat > /tmp/f <<'END-X'\nIt's\nEND-X\ngh api -X POST repos/o/r/pulls",
      "cat > /tmp/f <<\\EOF\nIt's\nEOF\ngh api -X POST repos/o/r/pulls",
      'cd "/nowhere" && git push; gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review',
    ]) {
      expect(bash(command).stderr, command).toContain('acceptance-checker');
    }
    for (const command of [
      'gh api -X POST repos/o/r/pulls -f title=x -f body=$(cat f) -F draft=true',
      'gh api -X POST repos/o/r/pulls -f body="$(jq -r ".b | .c" f)" -F draft=true',
      'gh api -X POST repos/o/r/pulls 2>&1 -F draft=true',
      "gh api -X POST repos/o/r/pulls -f body=$'Don\\'t (x)' -F draft=true",
    ]) {
      expect(bash(command).status, command).toBe(0);
    }
  });

  it('checks the rest of a heredoc opening line for a git push too', () => {
    expect(bash("cat <<'EOF' && git push\nx\nEOF").status).toBe(2);
  });

  it('lets a draft PR, reads and text that only mentions the calls through', () => {
    for (const command of [
      'gh api -X POST repos/o/r/pulls -f title=x -F draft=true',
      'gh api repos/o/r/pulls',
      "gh api -X GET repos/o/r/pulls -f state=open --jq '.[].number'",
      'gh api -X POST repos/o/r/pulls/5/comments/9/replies -f body="gh api -X POST repos/o/r/pulls/5/ccr/ready_for_review"',
      'grep "gh api -X POST repos/o/r/pulls" CLAUDE.md # gh api -X POST repos/o/r/pulls',
      "cat > /tmp/x <<'EOF'\ngh api -X POST repos/o/r/pulls/5/ccr/ready_for_review\nEOF",
      'gh api -X PATCH repos/o/r/pulls/5 -f title=x',
    ]) {
      expect(bash(command).status, command).toBe(0);
    }
  });

  it('always blocks resolving a review thread', () => {
    expect(runScript(STATE, 'record', 'acceptance').status).toBe(0);
    const result = bash('gh api -X POST repos/o/r/pulls/5/ccr/comments/123/resolve');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('review threads are closed by the reviewer');
  });

  it('asks for the advisor before opening even a draft PR that changes a sensitive file', () => {
    write('src/index.ts', 'export const x = 1;\n');
    commitAll('startup change');
    expect(bash('gh api -X POST repos/o/r/pulls -f draft=true').stderr).toContain('advisor');
  });
});

describe('.claude/settings.json hook wiring', () => {
  type HookEntry = { matcher: string; hooks: { command: string }[] };
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8')) as { hooks: Record<string, HookEntry[]> };
  /** The guard entry for one hook event, found by the script its command runs. */
  const guardEntry = (event: string) => settings.hooks[event]?.find((h) => h.hooks.some((c) => c.command.includes('workflow-guard.mjs')));

  it('routes Bash and the PR tools to the guard\'s pre mode, and nothing else', () => {
    const entry = guardEntry('PreToolUse');
    const matcher = new RegExp(`^(?:${entry?.matcher ?? '(?!)'})$`);
    for (const tool of ['Bash', 'mcp__github__create_pull_request', 'mcp__github__update_pull_request', 'mcp__github__resolve_review_thread']) {
      expect(matcher.test(tool)).toBe(true);
    }
    for (const tool of ['Edit', 'Write', 'mcp__github__add_reply_to_pull_request_comment', 'ReadNotifications']) {
      expect(matcher.test(tool)).toBe(false);
    }
    expect(entry?.hooks[0]?.command).toMatch(/workflow-guard\.mjs" pre$/);
  });

  it('routes ReadNotifications to the guard\'s notify mode', () => {
    const entry = guardEntry('PostToolUse');
    expect(entry?.matcher).toBe('ReadNotifications');
    expect(entry?.hooks[0]?.command).toMatch(/workflow-guard\.mjs" notify$/);
  });
});

describe.skipIf(isWindows)('workflow-state.mjs', () => {
  it('reports what each marker covers', () => {
    expect(runScript(STATE, 'status').stdout).toBe('precommit:  none\nverified:   none\nadvisor:    not needed\nacceptance: none\n');
  });

  it('records nothing for advisor when no sensitive file changed', () => {
    expect(runScript(STATE, 'record', 'advisor').stdout).toContain('nothing to record');
  });

  it('rejects an unknown marker or command', () => {
    expect(runScript(STATE, 'record', 'precommit').status).toBe(1);
    expect(runScript(STATE, 'bogus').status).toBe(1);
  });
});

describe('precommit path rules for the shell-script tests', () => {
  /** Reads the two path regexes precommit.mjs uses to decide which tests a change needs. */
  async function pathRules(): Promise<{ full: RegExp; scripts: RegExp }> {
    const mod = (await import(/* @vite-ignore */ pathToFileURL(PRECOMMIT).href)) as { FULL_SUITE_PATHS: RegExp; SCRIPT_TEST_PATHS: RegExp };
    return { full: mod.FULL_SUITE_PATHS, scripts: mod.SCRIPT_TEST_PATHS };
  }

  /** Picks the files that neither precommit path rule selects, so editing only one of them would skip test:scripts. */
  function unselectedFiles(files: string[], full: RegExp, scripts: RegExp): string[] {
    return files.filter((f) => !full.test(f) && !scripts.test(f));
  }

  /** Lists the repository files each SCRIPT_TESTS pattern in vitest.config.mts matches. */
  async function scriptTestFiles(): Promise<{ patterns: string[]; files: string[] }> {
    const { SCRIPT_TESTS } = (await import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, 'vitest.config.mts')).href)) as { SCRIPT_TESTS: string[] };
    const files = SCRIPT_TESTS.flatMap((pattern) => fs.globSync(pattern, { cwd: ROOT }).map((f) => f.split(path.sep).join('/')));
    return { patterns: SCRIPT_TESTS, files };
  }

  it('selects every shell-script test file, so editing one alone runs test:scripts', async () => {
    const { full, scripts } = await pathRules();
    const { patterns, files } = await scriptTestFiles();
    expect(files.length).toBeGreaterThanOrEqual(patterns.length);
    expect(unselectedFiles(files, full, scripts), 'add these to SCRIPT_TEST_PATHS in .claude/skills/precommit/precommit.mjs').toEqual([]);
  });

  it('flags a script test file that neither path rule selects', async () => {
    const { full, scripts } = await pathRules();
    expect(unselectedFiles(['src/workflowGuard.test.ts', 'src/newScript.test.ts'], full, scripts)).toEqual(['src/newScript.test.ts']);
  });
});

/** Runs agent-guard in auto mode as the settings.json hook does, with the call's tool and agent. */
function agentGuard(agentType: string | undefined, toolName: string, toolInput: Record<string, unknown>, scratchpadDir?: string) {
  const input = {
    tool_name: toolName,
    tool_input: toolInput,
    ...(agentType ? { agent_id: 'a1', agent_type: agentType } : {}),
    ...(scratchpadDir ? { scratchpad_dir: scratchpadDir } : {}),
  };
  const result = spawnSync('node', [AGENT_GUARD, 'auto'], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT } });
  return { status: result.status, stderr: result.stderr };
}

describe.skipIf(isWindows)('agent-guard auto mode (the settings.json hook that scopes subagents)', () => {
  const bashCall = (agent: string | undefined, command: string) => agentGuard(agent, 'Bash', { command });

  it('lets the main session and unscoped agents do anything', () => {
    expect(bashCall(undefined, 'git checkout main').status).toBe(0);
    expect(bashCall('general-purpose', 'git checkout main').status).toBe(0);
    expect(agentGuard(undefined, 'Edit', { file_path: 'migrations/001_x.sql' }).status).toBe(0);
  });

  it.each(['acceptance-checker', 'advisor', 'issue-gardener', 'pr-triage', 'coverage-filler', 'lint-docs-fixer'])(
    'blocks %s from changing git state, like the case where a checker left a detached HEAD (#1400)',
    (agent) => {
      const result = bashCall(agent, 'git checkout -q 26a287e 2>&1 | tail -1; git status -sb');
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('changes git state');
    },
  );

  it('blocks installs, in-place edits and redirects into the project, and allows read-only commands', () => {
    expect(bashCall('advisor', 'npm install left-pad').status).toBe(2);
    expect(bashCall('advisor', 'sed -i s/a/b/ src/x.ts').status).toBe(2);
    expect(bashCall('advisor', 'echo x > src/x.ts').status).toBe(2);
    expect(bashCall('advisor', 'git diff origin/main...HEAD | head; git show abc:src/x.ts; echo hi > /tmp/out').status).toBe(0);
  });

  it('allows read-only gh api calls and blocks every other gh use', () => {
    expect(bashCall('acceptance-checker', 'gh api repos/Battle-Cattle/BCUK-Bot-4/issues/1393 --jq .body').status).toBe(0);
    expect(bashCall('pr-triage', 'gh api -X GET search/issues -f q="repo:a/b is:issue x" --jq .total_count').status).toBe(0);
    expect(bashCall('pr-triage', 'gh api repos/a/b/pulls/1 --jq .title && gh api -X GET search/issues -f q=x').status).toBe(0);
    for (const command of [
      'gh issue view 1393',
      'gh pr merge 1',
      'gh api -X POST repos/a/b/issues -f title=x',
      'gh api -X PUT repos/a/b/pulls/1/merge',
      'gh api repos/a/b/issues -f title=x',
      'gh api repos/a/b/issues --input body.json',
      'gh api repos/a/b/issues/1 --method=PATCH',
    ]) {
      expect(bashCall('issue-gardener', command).status, command).toBe(2);
    }
  });

  it.each([
    'git -c core.editor=true checkout abc',
    'git --no-pager checkout abc',
    'git -C /x -c a=b switch y',
    'git --git-dir=.git --work-tree=. reset --hard',
    'git -c "a=b" checkout abc',
    'git -ccore.editor=true checkout abc',
    'git -Cx checkout main',
    'cd /x && git --no-pager -c a=b stash',
    'git stash push -m x',
    'git worktree add ../w',
  ])('blocks %s (a global option before the git subcommand)', (command) => {
    expect(bashCall('acceptance-checker', command).status).toBe(2);
  });

  it.each([
    'git branch newb', 'git branch -D old', 'git branch -m a b', 'git branch --set-upstream-to=origin/x', 'git pull', 'git pull --rebase',
    'git remote add x https://example.com/r.git', 'git remote set-url origin y', 'git config user.name x', 'git config --unset user.name',
    'git update-ref refs/heads/x abc', 'git symbolic-ref HEAD refs/heads/x', 'git read-tree abc', 'git reflog expire --all', 'git gc', 'git prune',
    'git tag v1', 'git init', 'git clone x y', 'git submodule update', 'git filter-branch', 'git notes add -m x', 'git hash-object -w f',
  ])('blocks %s (a git writer outside the read-only list, #1405)', (command) => {
    const result = bashCall('acceptance-checker', command);
    expect(result.status, command).toBe(2);
    expect(result.stderr).toContain('changes git state');
  });

  it('does not read a .git path, or the word after a newline, as a git subcommand', () => {
    for (const command of ['grep -r foo .git src', 'ls .git\nfoo', 'ls -a ./.git extra', 'cat src/.git/HEAD', 'git config user.name', 'git var GIT_AUTHOR_IDENT']) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
    expect(bashCall('acceptance-checker', '/usr/bin/git checkout x').status).toBe(2);
    expect(bashCall('acceptance-checker', 'git config user.name x').status).toBe(2);
  });

  it('keeps the agent files free of hooks: frontmatter, so agent-guard in settings.json stays the one enforcement (#1407)', () => {
    const dir = path.join(ROOT, '.claude/agents');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(dir, file), 'utf8'))?.[1] ?? '';
      expect(frontmatter, file).not.toMatch(/^hooks:/m);
      expect(frontmatter, `${file} has frontmatter`).not.toBe('');
    }
  });

  it('allows the read-only forms of the git verbs that can also write', () => {
    for (const command of [
      'git branch', 'git branch -a', 'git branch -vv', 'git branch --show-current', 'git branch --contains abc', 'git branch --list main', 'git branch -r | head',
      'git remote -v', 'git remote show origin', 'git remote get-url origin', 'git config --get user.name', 'git config --list',
      'git reflog', 'git reflog show HEAD', 'git symbolic-ref HEAD', 'git symbolic-ref --short HEAD', 'git tag -l', 'git tag --list "v*"', 'git tag',
      'git ls-remote origin', 'git rev-parse HEAD', 'git merge-base main HEAD', 'git blame src/x.ts', 'git cat-file -p abc',
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
  });

  it.each([
    'bash -c "git checkout x"', "sh -c 'git checkout x'", 'zsh -lc "git reset --hard"', 'bash -e -c "x"', 'eval "git checkout x"', 'cd /x && eval "$CMD"',
  ])('blocks the shell wrapper %s, whose payload no other rule can read (#1405)', (command) => {
    const result = bashCall('pr-triage', command);
    expect(result.status, command).toBe(2);
    expect(result.stderr).toContain('shell wrapper');
  });

  it('does not take a quoted mention of a wrapper, or a script run, for a wrapper', () => {
    for (const command of ['grep -n "bash -c" .claude/hooks/agent-guard.mjs', 'echo "eval is blocked"', 'bash --version', 'git log --grep="bash -c"']) {
      expect(bashCall('pr-triage', command).status, command).toBe(0);
    }
  });

  it('lets a subagent redirect into the scratchpad directory and /tmp, and says why a variable path is refused (#1406)', () => {
    const scratch = '/tmp/claude-0/s/abc123/scratchpad';
    const write = (command: string, dir: string | undefined = scratch) => agentGuard('advisor', 'Bash', { command }, dir);
    expect(write(`cat > ${scratch}/notes.md <<'EOF'\nx\nEOF`).status).toBe(0);
    expect(write(`echo x >> ${scratch}/log.txt`).status).toBe(0);
    expect(write('echo x > /home/user/scratch/notes.md', '/home/user/scratch').status).toBe(0);
    const variable = write('echo x > $S/notes.md');
    expect(variable.status).toBe(2);
    expect(variable.stderr).toContain('$S/notes.md');
    expect(variable.stderr).toContain('variable');
    expect(write('echo x > src/x.ts').status).toBe(2);
    expect(write('echo x > /home/user/other/x.ts', '/home/user/scratch').status).toBe(2);
    expect(write('echo x > /home/user/scratch/../../project/x.ts', '/home/user/scratch').status).toBe(2);
    expect(write('echo x > /home/user/scratchpad-evil/x.ts', '/home/user/scratch').status).toBe(2);
    expect(write('echo x > /tmp/../etc/x').status).toBe(2);
  });

  it.each([
    'git diff --output=src/x.ts', 'git diff --output src/x.ts origin/main', 'git log --output=notes.md -3', 'git show --output=x abc',
    'git --no-pager diff --stat --output=/home/user/p/x.txt', 'git diff-tree --output=x HEAD', 'git stash show -p --output=x', 'git range-diff --output=x a b',
    'cd /x && git diff origin/main...HEAD --output=y', "git diff --output='src/x.ts'",
  ])('blocks %j, because --output writes a file the redirect rule never sees (#1435)', (command) => {
    const result = bashCall('acceptance-checker', command);
    expect(result.status, command).toBe(2);
    expect(result.stderr).toContain('--output');
  });

  it('still allows diff, log and show without --output, and options that only look like it (#1435)', () => {
    for (const command of [
      'git diff', 'git log --oneline -5', 'git show abc', 'git diff --stat origin/main...HEAD', 'git diff --output-indicator-new=+ HEAD~1',
      'git log -- output.txt', 'git diff HEAD -- docs/--outputs', 'git log --grep=output', 'git diff > /tmp/d.txt',
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
  });

  it.each([
    ['git diff --ext-diff HEAD~1', '--ext-diff'], ['git log -p --textconv', '--textconv'], ['git cat-file --textconv HEAD:a.png', '--textconv'],
    ['git fsck --lost-found', '--lost-found'], ['git merge-tree --write-tree a b', '--write-tree'], ['git show --textconv abc:x.bin', '--textconv'],
  ])('blocks %j, which runs a program or writes under .git (#1461)', (command, flag) => {
    const result = bashCall('acceptance-checker', command);
    expect(result.status, command).toBe(2);
    expect(result.stderr).toContain(flag);
  });

  it('still allows the opposite switches and plain forms of those commands (#1461)', () => {
    for (const command of ['git diff --no-ext-diff HEAD~1', 'git log -p --no-textconv', 'git fsck', 'git merge-tree a b c', 'git diff --textconv-x']) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
  });

  it('accepts a quoted or variable-held flag, an accepted limit of the guard (#1460)', () => {
    // stripQuotes empties a fully quoted token and the guard does not expand variables; the header of agent-guard.mjs says why.
    for (const command of ['git diff "--output=src/x.ts"', "git diff '--output=x'", 'O=--output=x; git diff $O', 'git log "--textconv"']) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
    // A quote inside the value is still seen, and the verb rules fail closed on a quoted argument.
    for (const command of ["git diff --output='src/x.ts'", 'git branch "-D" x', 'git stash "drop"']) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
  });

  it('ignores a heredoc body that is only text, but still checks where it is written (#1464)', () => {
    const scratch = '/tmp/claude-0/s/abc123/scratchpad';
    const scratchCall = (command: string) => agentGuard('acceptance-checker', 'Bash', { command }, scratch);
    // Notes holding git-command text, a relative redirect and a $VAR redirect are data, not commands.
    for (const command of [
      `cat > ${scratch}/notes.md <<'EOF'\ngit commit -m x\necho hi > out.txt\nO=1; echo x > $O\nEOF`,
      `cat > /tmp/script.sh <<'EOF'\ngit push origin main\nEOF\nnode /tmp/script.sh --version`,
      "cat <<'EOT'\nnpm install left-pad\nEOT",
    ]) {
      expect(scratchCall(command).status, command).toBe(0);
    }
    // The command line around the heredoc is still read: a project path, a variable, git and a non-/tmp tee are refused.
    for (const command of ["cat > notes.md <<'EOF'\nx\nEOF", "cat > $OUT <<'EOF'\nx\nEOF", "git commit -F - <<'EOF'\nmsg\nEOF", "tee notes.md <<'EOF'\nx\nEOF"]) {
      expect(scratchCall(command).status, command).toBe(2);
    }
    // Text after the closing line is a command again, and so is text before the heredoc.
    expect(scratchCall("cat > /tmp/x <<'EOF'\nnotes\nEOF\ngit push origin main").status).toBe(2);
    expect(scratchCall("git push origin main <<'EOF'\nnotes\nEOF").status).toBe(2);
  });

  it('keeps scanning a heredoc body bash expands, and an opening line that continues on the next line (#1464)', () => {
    // An unquoted tag lets bash run $(…), backticks and ${…:-$(…)} in the body, so only a quoted tag is text.
    for (const command of [
      'cat <<EOF\n$(git push origin main)\nEOF',
      'cat <<EOF\n`git push origin main`\nEOF',
      String.raw`cat <<EOF
${'$'}{X:-$(git push origin main)}
EOF`,
      'cat <<-EOF\n$(npm install x)\nEOF',
      'cat <<\\EOF\n$(git push origin main)\nEOF',
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
    // A backslash at the end of the opening line makes the next line part of the command, not the body.
    for (const command of [
      "cat <<'EOF' \\\n| sh\ngit push origin main\nEOF",
      "cat <<'EOF' \\\n; git push origin main\nx\nEOF",
      "cat <<'EOF' \\\n> /home/user/BCUK-Bot-4/x\nx\nEOF",
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
    // A backslash at the end of the line BEFORE the heredoc line joins the two: `bash -s cat <<'EOF'` runs the body.
    for (const command of ["bash -s \\\ncat <<'EOF'\ngit push origin main\nEOF", "sh -s \\\n  tee <<'EOF'\ngit push origin main\nEOF"]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
    // A CR or a space after the backslash does not continue the line, so the body behind it is still only text.
    for (const command of ["bash \\\r\ncat <<'EOF'\ngit push origin main\nEOF", "bash \\ \ncat <<'EOF'\ngit push origin main\nEOF"]) {
      expect(bashCall('acceptance-checker', command).status, JSON.stringify(command)).toBe(0);
    }
    // `sort --compress-program` pipes the body to that program, so it is scanned however the option is written.
    for (const option of ['--compress-program=bash', '--co=bash', '"--compress-program=bash"']) {
      for (const command of [`sort -S 1b ${option} <<'EOF'\ngit push origin main\nEOF`, `sort <<'EOF' ${option}\ngit push origin main\nEOF`]) {
        expect(bashCall('acceptance-checker', command).status, command).toBe(2);
      }
    }
    // The same body behind a quoted tag is still only text.
    expect(bashCall('acceptance-checker', "cat > /tmp/x <<'EOF'\n$(git push origin main)\nEOF").status).toBe(0);
  });

  it('still scans a heredoc body that anything but a text consumer reads (#1464)', () => {
    for (const command of [
      "bash <<'EOF'\ngit push origin main\nEOF",
      "sh -s <<EOF\nrm -rf /tmp/x\nEOF",
      "python3 - <<'PY'\nimport os\n# git push origin main\nPY",
      "node <<'JS'\nrequire('child_process')\n// npm install x\nJS",
      "ssh host <<'EOF'\nnpm install x\nEOF",
      // A path before the runner, an env wrapper, and interpreters no list would think to name.
      "/bin/bash <<'EOF'\ngit push origin main\nEOF",
      "/usr/bin/env python3 - <<'EOF'\nimport os\ngit push origin main\nEOF",
      "fish <<'EOF'\ngit push origin main\nEOF",
      "awk -f - <<'EOF'\ngit push origin main\nEOF",
      "npx tsx <<'EOF'\nconsole.log(1)\n// npm install x\nEOF",
      "mysql <<'EOF'\nselect 1;\n-- git push origin main\nEOF",
      // A text consumer piped or chained into something else: the body may run.
      "cat <<'EOF' | sh\ngit push origin main\nEOF",
      "cat <<'EOF' |\ngit push origin main\nEOF\nsh",
      "echo go; sh <<'EOF'\ngit push origin main\nEOF",
      "cat <<'EOF' > /tmp/x && sh /tmp/x\ngit push origin main\nEOF",
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
  });

  it('does not let a << inside quotes, or a here-string, hide the commands after it (#1464)', () => {
    for (const command of [
      "echo '<<EOF'\ngit push origin main\nEOF",
      'echo "<<EOF"\ngit push origin main\nEOF',
      'cat <<<"git push origin main"\ngit push origin main',
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(2);
    }
  });

  it('accepts a script written from a heredoc and run later, an accepted limit of the guard (#1464)', () => {
    // The body is text when it is written; the guard doesn't follow it into the file. The header of agent-guard.mjs says so.
    expect(bashCall('acceptance-checker', "cat > /tmp/a.sh <<'EOF'\ngit push origin main\nEOF\nsh /tmp/a.sh").status).toBe(0);
  });

  it('lets tee write into /tmp and the scratchpad like >, and refuses it anywhere else (#1461)', () => {
    const scratch = '/tmp/claude-0/s/abc123/scratchpad';
    const run = (command: string, dir: string | undefined = scratch) => agentGuard('advisor', 'Bash', { command }, dir);
    for (const command of [
      'git diff | tee /tmp/d.txt', 'git log | tee -a /tmp/a.txt /tmp/b.txt', `git log | tee ${scratch}/log.txt`, 'echo x | tee /dev/null', 'git log | tee -a /tmp/x | head',
    ]) {
      expect(run(command).status, command).toBe(0);
    }
    for (const command of ['git log | tee src/x.ts', 'git log | tee /tmp/ok.txt src/x.ts', 'git log | tee -a notes.md', 'git log | tee $S/x', 'git log | tee /tmp/../etc/x']) {
      expect(run(command).status, command).toBe(2);
    }
    expect(run('git log | tee src/x.ts').stderr).toContain('tee');
  });

  it('allows read-only git commands, including with global options', () => {
    for (const command of [
      'git --no-pager log -3', 'git -c color.ui=never diff origin/main...HEAD', 'git -C /x status -sb', 'git -Cx status', 'git -ccolor.ui=never diff', 'git branch -a',
      'git fetch -q origin main', 'git log --grep=checkout', 'git stash list', 'git stash show -p', 'git worktree list', 'git show abc:src/x.ts',
    ]) {
      expect(bashCall('acceptance-checker', command).status, command).toBe(0);
    }
  });

  it.each([
    'gh api repos/a/b/issues -X post',
    'gh api repos/a/b/issues -XPOST',
    'gh api repos/a/b/issues -X DELETE',
    'gh api repos/a/b/issues --method POST',
    'gh api repos/a/b/issues --method "POST"',
    'gh api repos/a/b/issues -X $METHOD',
    'gh api repos/a/b/issues -fa=b',
    'gh api repos/a/b/issues -Fa=@file',
    'gh api repos/a/b/issues --field a=b',
    'gh api repos/a/b/issues --raw-field a=b',
    'gh api -X GET repos/a/b/issues -X POST',
    'gh api repos/a/b/issues -f a=b -X GET --method POST',
    'gh api repos/o/r/issues -f title=x && gh api -X GET repos/o/r',
    'gh api -X POST repos/o/r/issues -f title=x; gh api -X GET repos/o/r',
    'gh api -X GET repos/o/r | gh api repos/o/r/issues --input body.json',
    'git log && gh issue close 1',
    'command gh issue close 1',
    'echo 1 | xargs gh issue close',
    '/usr/bin/gh issue close 1',
    'gh -R a/b issue close 1',
    'gh api graphql -f query=x',
  ])('blocks %s', (command) => {
    expect(bashCall('issue-gardener', command).status).toBe(2);
  });

  it('keeps coverage-filler to *.test.ts files and lint-docs-fixer out of config, CI and silencers', () => {
    expect(agentGuard('coverage-filler', 'Edit', { file_path: 'src/web/x.test.ts' }).status).toBe(0);
    expect(agentGuard('coverage-filler', 'Edit', { file_path: 'src/web/x.ts' }).status).toBe(2);
    expect(agentGuard('lint-docs-fixer', 'Edit', { file_path: 'src/web/x.ts', new_string: '/** Doc. */' }).status).toBe(0);
    expect(agentGuard('lint-docs-fixer', 'Edit', { file_path: 'migrations/001_x.sql' }).status).toBe(2);
    expect(agentGuard('lint-docs-fixer', 'Edit', { file_path: 'src/x.ts', new_string: '// eslint-disable-next-line' }).status).toBe(2);
    expect(agentGuard('acceptance-checker', 'Edit', { file_path: 'src/x.ts' }).status).toBe(0);
  });

  it('is wired in settings.json for Bash and file edits', () => {
    const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8')) as {
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    const entry = settings.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.includes('agent-guard.mjs" auto')));
    expect(entry?.matcher.split('|')).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'MultiEdit']));
  });
});
