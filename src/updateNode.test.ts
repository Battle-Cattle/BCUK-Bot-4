import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs scripts/update-node.sh against a copy of the repo, with stub nvm/sudo/systemctl/npm/curl/ss on
// PATH, and checks what it does to the unit, node_modules and the service. The fake Node installs live
// under the test user's home directory, like nvm's, so the installer binds them into the unit.

const REPO_ROOT = path.resolve(__dirname, '..');
/** The home directory with links resolved, or '' when it doesn't exist (so the suite skips). */
function realHome(): string {
  try {
    return fs.realpathSync(os.homedir());
  } catch {
    return '';
  }
}
// Linux with GNU realpath, and a home directory under /home or /root (the installer binds a Node
// install back into the sandbox only from there).
const canRun =
  process.platform === 'linux' &&
  /^\/(home|root)\//.test(`${realHome()}/`) &&
  spawnSync('bash', ['-c', 'realpath -m /nonexistent/realpath-probe'], { stdio: 'ignore' }).status === 0;

const STUBS: Record<string, string> = {
  // `sudo [-n] install -m MODE SRC DEST` keeps SRC for the test; any other command runs as is.
  sudo: `#!/usr/bin/env bash
[ "$1" = -n ] && shift
if [ "$1" = install ]; then cp "$4" "$STATE/$(basename "$5")"; exit 0; fi
exec "$@"
`,
  // The unit's ExecStart is read back from the installed unit, as the real systemctl would show it.
  systemctl: `#!/usr/bin/env bash
echo "$*" >> "$STATE/systemctl.log"
case "$1" in
  show)
    case "$3" in
      ExecStart)
        bin="$(sed -n 's/^ExecStart=\\([^ ]*\\).*/\\1/p' "$STATE/bcuk-bot.service")"
        echo "{ path=$bin ; argv[]=$bin dist/index.js ; ignore_errors=no ; }" ;;
      MainPID) echo 4242 ;;
      NRestarts) echo 0 ;;
    esac ;;
  is-failed) exit 1 ;;
esac
exit 0
`,
  // Records the node it ran under, then lays down a new node_modules with dotenv in it.
  npm: `#!/usr/bin/env bash
echo "$* node=$(command -v node)" >> "$STATE/npm.log"
[ -e "$STATE/npm-fails" ] && exit 1
mkdir node_modules && ln -s "$DOTENV_DIR" node_modules/dotenv
`,
  curl: '#!/usr/bin/env bash\n[ -e "$STATE/unhealthy" ] && exit 22\nexit 0\n',
  ss: '#!/usr/bin/env bash\necho \'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=4242,fd=19))\'\n',
  // The installer refuses to run as root, which a CI container may be.
  id: '#!/usr/bin/env bash\necho botuser\n',
  visudo: '#!/usr/bin/env bash\nexit 0\n',
};

let root: string;
let repo: string;
let state: string;
let oldPrefix: string;
let newPrefix: string;

/** Makes an nvm-style Node install under the home directory: bin/node is a link to the real binary. */
function fakeNodeInstall(): string {
  const prefix = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.update-node-')));
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.symlinkSync(process.execPath, path.join(prefix, 'bin', 'node'));
  return prefix;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-node-')));
  repo = path.join(root, 'repo');
  state = path.join(root, 'state');
  fs.mkdirSync(path.join(repo, 'scripts/lib'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'deploy'));
  fs.mkdirSync(state);
  for (const file of ['scripts/update-node.sh', 'scripts/install-systemd-service.sh', 'scripts/lib/dotenv.sh', 'scripts/envSetting.js', 'deploy/bcuk-bot.service']) {
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(repo, file));
  }
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ engines: { node: '>=1.2.3' } }, null, 2));
  fs.writeFileSync(path.join(repo, '.env'), 'WEB_PORT=3000\n', { mode: 0o600 });
  // The dependencies the previous node installed: a marker shows whether they were put back.
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules/dotenv'), path.join(repo, 'node_modules/dotenv'));
  fs.writeFileSync(path.join(repo, 'node_modules/built-for-old-node'), '');

  const stubs = path.join(root, 'stubs');
  fs.mkdirSync(stubs);
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(stubs, name), body, { mode: 0o755 });

  oldPrefix = fakeNodeInstall();
  newPrefix = fakeNodeInstall();
  // The service is installed on the old node.
  fs.writeFileSync(path.join(state, 'bcuk-bot.service'), `ExecStart=${path.join(oldPrefix, 'bin/node')} dist/index.js\n`);
  // nvm: `install` only records the request, `which` names the new install.
  fs.mkdirSync(path.join(root, 'nvm'));
  fs.writeFileSync(
    path.join(root, 'nvm/nvm.sh'),
    `nvm() {
  case "$1" in
    install) echo "$2" >> "$STATE/nvm-install.log"; [ -e "$STATE/nvm-fails" ] && return 1; return 0 ;;
    which) echo "$NEW_NODE_BIN" ;;
  esac
}
`,
  );
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(oldPrefix, { recursive: true, force: true });
  fs.rmSync(newPrefix, { recursive: true, force: true });
});

/** Runs the script (with `args`) with the stubs on PATH, quick health timings and the new node as nvm's. */
function run(args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('bash', [path.join(repo, 'scripts/update-node.sh'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      STATE: state,
      NVM_DIR: path.join(root, 'nvm'),
      NEW_NODE_BIN: path.join(newPrefix, 'bin/node'),
      DOTENV_DIR: path.join(REPO_ROOT, 'node_modules/dotenv'),
      UPDATE_NODE_HEALTH_TIMEOUT_SECONDS: '2',
      UPDATE_NODE_STABILITY_SECONDS: '1',
      UPDATE_NODE_POLL_INTERVAL_SECONDS: '0.1',
      PATH: `${path.join(root, 'stubs')}:${process.env.PATH ?? ''}`,
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The node the installed unit runs. */
function unitNode(): string | undefined {
  return /^ExecStart=(\S+)/m.exec(fs.readFileSync(path.join(state, 'bcuk-bot.service'), 'utf8'))?.[1];
}

/** How many times the service was restarted. */
function restartCount(): number {
  const log = fs.existsSync(path.join(state, 'systemctl.log')) ? fs.readFileSync(path.join(state, 'systemctl.log'), 'utf8') : '';
  return log.split('\n').filter((line) => line.startsWith('restart ')).length;
}

describe.skipIf(!canRun)('update-node.sh', () => {
  it('installs the node, reinstalls production dependencies under it, repoints the unit and restarts once', () => {
    const result = run();

    expect(result.status).toBe(0);
    // The major of `engines` is what nvm is asked for.
    expect(fs.readFileSync(path.join(state, 'nvm-install.log'), 'utf8').trim()).toBe('1');
    expect(fs.readFileSync(path.join(state, 'npm.log'), 'utf8')).toContain(`ci --omit=dev --no-audit --no-fund node=${path.join(newPrefix, 'bin/node')}`);
    expect(unitNode()).toBe(path.join(newPrefix, 'bin/node'));
    expect(restartCount()).toBe(1);
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'node_modules.old'))).toBe(false);
    expect(result.stdout).toContain('is up on');
    expect(result.stdout).toContain('nvm uninstall');
  });

  it('passes a version argument to nvm', () => {
    expect(run(['24.24.0']).status).toBe(0);
    expect(fs.readFileSync(path.join(state, 'nvm-install.log'), 'utf8').trim()).toBe('24.24.0');
  });

  it('does nothing when the service already runs that node', () => {
    fs.writeFileSync(path.join(state, 'bcuk-bot.service'), `ExecStart=${path.join(newPrefix, 'bin/node')} dist/index.js\n`);
    const result = run();

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Nothing to do');
    expect(fs.existsSync(path.join(state, 'npm.log'))).toBe(false);
    expect(restartCount()).toBe(0);
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
  });

  it('puts the previous dependencies back, and leaves the unit and service alone, when npm ci fails', () => {
    fs.writeFileSync(path.join(state, 'npm-fails'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm ci failed');
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'node_modules.old'))).toBe(false);
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(restartCount()).toBe(0);
  });

  it('rolls the unit, dependencies and service back to the old node when the bot does not come up healthy', () => {
    fs.writeFileSync(path.join(state, 'unhealthy'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("didn't answer");
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'node_modules.old'))).toBe(false);
    // Once onto the new node, once back onto the old one.
    expect(restartCount()).toBe(2);
  });

  it('stops before changing anything when nvm cannot install the version', () => {
    fs.writeFileSync(path.join(state, 'nvm-fails'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("couldn't install");
    expect(fs.existsSync(path.join(state, 'npm.log'))).toBe(false);
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('refuses when a cut-off deploy left node_modules.old behind', () => {
    fs.mkdirSync(path.join(repo, 'node_modules.old'));
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run deploy');
    expect(fs.existsSync(path.join(state, 'nvm-install.log'))).toBe(false);
  });

  it('refuses a version nvm would not understand, and a node older than engines', () => {
    const bad = run(['24; echo hi']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("isn't a Node version");

    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ engines: { node: '>=999.0.0' } }, null, 2));
    const old = run(['24']);
    expect(old.status).toBe(1);
    expect(old.stderr).toContain('needs Node 999.0.0 or later');
    expect(fs.existsSync(path.join(state, 'npm.log'))).toBe(false);
  });
});
