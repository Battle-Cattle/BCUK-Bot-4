// Run it with `npm run test:scripts -- <this file>`: the default vitest config excludes it, so `npx vitest run <file>` finds no tests.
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
if [ "$1" = install ]; then
  cp "$4" "$STATE/$(basename "$5")"
  # Once the installer has put the new unit in place, make .env unreadable (a directory).
  if [ -e "$STATE/break-env-after-install" ] && grep -q "$NEW_NODE_BIN" "$STATE/bcuk-bot.service"; then rm -f .env; mkdir .env; fi
  exit 0
fi
exec "$@"
`,
  // The unit's ExecStart is read back from the installed unit, as the real systemctl would show it.
  systemctl: `#!/usr/bin/env bash
echo "$*" >> "$STATE/systemctl.log"
case "$1" in
  show)
    case "$3" in
      FragmentPath) echo "$STATE/bcuk-bot.service" ;;
      ExecStart)
        bin="$(sed -n 's/^ExecStart=\\([^ ]*\\).*/\\1/p' "$STATE/bcuk-bot.service")"
        echo "{ path=$bin ; argv[]=$bin dist/index.js ; ignore_errors=no ; }" ;;
      MainPID)
        # 4242, or 4242 once and then 0 (the service stopped cleanly after answering).
        if [ -e "$STATE/mainpid-drops" ]; then
          echo x >> "$STATE/mainpid-calls"
          [ "$(wc -l < "$STATE/mainpid-calls")" -le 1 ] && echo 4242 || echo 0
        else echo 4242; fi ;;
      NRestarts)
        [ -e "$STATE/nrestarts-unreadable" ] && exit 1
        # A restart count that grows on every read, as a crash-looping service's would.
        if [ -e "$STATE/restarts-grow" ]; then echo "$(( $(cat "$STATE/restarts-grow") + 1 ))" > "$STATE/restarts-grow"; cat "$STATE/restarts-grow"; else echo 0; fi ;;
    esac ;;
  is-failed) [ -e "$STATE/failed" ] && exit 0; exit 1 ;;
  restart) [ -e "$STATE/restart-fails" ] && exit 1 ;;
esac
exit 0
`,
  // Records the node it ran under, then lays down a new node_modules with dotenv in it.
  npm: `#!/usr/bin/env bash
echo "$* node=$(command -v node)" >> "$STATE/npm.log"
[ -e "$STATE/npm-fails" ] && exit 1
mkdir node_modules && ln -s "$DOTENV_DIR" node_modules/dotenv
`,
  // Logs the URL it is asked for; fails when the bot is "unhealthy", or after its first answer.
  // Fails to remove node_modules.old when told to (the cleanup after a good update).
  rm: `#!/usr/bin/env bash
if [ -e "$STATE/rm-fails" ] && [[ "$*" == *node_modules.old* ]]; then exit 1; fi
exec /bin/rm "$@"
`,
  curl: `#!/usr/bin/env bash
echo "$*" >> "$STATE/curl.log"
[ -e "$STATE/unhealthy" ] && exit 22
# Healthy on the old node, not on the new one: the unit names which node the service "runs".
if [ -e "$STATE/unhealthy-on-new-node" ] && grep -q "$NEW_NODE_BIN" "$STATE/bcuk-bot.service"; then exit 22; fi
if [ -e "$STATE/dies-after-first-answer" ] && [ "$(wc -l < "$STATE/curl.log")" -gt 1 ]; then exit 22; fi
exit 0
`,
  // The listener's PID is the unit's MainPID (4242) unless a test says another process holds the port.
  ss: `#!/usr/bin/env bash
if [ -e "$STATE/listener-changes" ]; then
  echo x >> "$STATE/ss-calls"
  [ "$(wc -l < "$STATE/ss-calls")" -gt 1 ] && echo 999 > "$STATE/listener-pid"
fi
echo "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:((\\"node\\",pid=$(cat "$STATE/listener-pid" 2>/dev/null || echo 4242),fd=19))"
`,
  // The installer refuses to run as root, which a CI container may be.
  id: '#!/usr/bin/env bash\n[ -e "$STATE/as-root" ] && echo root || echo botuser\n',
  visudo: '#!/usr/bin/env bash\n[ -e "$STATE/visudo-fails" ] && exit 1\nexit 0\n',
};

let root = '';
let repo = '';
let state = '';
let oldPrefix = '';
let newPrefix = '';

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
  // A beforeEach that threw part-way leaves some of these unset: remove only what exists, so the real error isn't hidden by an rmSync('') one.
  for (const dir of [root, oldPrefix, newPrefix]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  root = '';
  oldPrefix = '';
  newPrefix = '';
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
    // Once onto the new node, once back onto the old one. The bot never answers here, so the
    // rollback can't claim to have recovered it.
    expect(restartCount()).toBe(2);
    expect(result.stderr).toContain("didn't come back healthy on");
    expect(result.stderr).toContain('did not recover');
  });

  it('says the service is back only when it answers again on the old node', () => {
    fs.writeFileSync(path.join(state, 'unhealthy-on-new-node'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is back on');
    expect(result.stderr).not.toContain('did not recover');
    expect(restartCount()).toBe(2);
  });

  it('restores the unit that was installed, not one regenerated for the old node', () => {
    // The installer refuses an old node once `engines` has moved past it, so rollback can't rerun it:
    // a line it would never write shows the saved copy came back.
    const unitPath = path.join(state, 'bcuk-bot.service');
    const original = `${fs.readFileSync(unitPath, 'utf8')}# edited by hand\n`;
    fs.writeFileSync(unitPath, original);
    fs.writeFileSync(path.join(state, 'unhealthy-on-new-node'), '');
    run();

    expect(fs.readFileSync(unitPath, 'utf8')).toBe(original);
  });

  it('rolls back on a failure nothing handles itself, such as .env becoming unreadable', () => {
    fs.writeFileSync(path.join(state, 'break-env-after-install'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unexpected failure');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'node_modules.old'))).toBe(false);
    expect(restartCount()).toBe(0);
  });

  it('stops before changing anything when nvm cannot install the version', () => {
    fs.writeFileSync(path.join(state, 'nvm-fails'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("couldn't install");
    expect(fs.existsSync(path.join(state, 'npm.log'))).toBe(false);
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it.each(['node_modules.old', 'dist.old'])('refuses when a cut-off deploy left %s behind', (leftover) => {
    fs.mkdirSync(path.join(repo, leftover));
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run deploy');
    expect(fs.existsSync(path.join(state, 'nvm-install.log'))).toBe(false);
  });

  it('rolls back when the bot answers once and then stops answering inside the stability window', () => {
    fs.writeFileSync(path.join(state, 'dies-after-first-answer'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('crashed, restarted or stopped answering');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
    expect(restartCount()).toBe(2);
  });

  it('rolls back when the unit stops being the process that holds the port during the stability window', () => {
    fs.writeFileSync(path.join(state, 'listener-changes'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('crashed, restarted or stopped answering');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('does not take unreadable systemd state for a service that stayed up', () => {
    fs.writeFileSync(path.join(state, 'nrestarts-unreadable'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("couldn't read bcuk-bot's state from systemd");
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('rolls back when the service has no main process right after it answered', () => {
    fs.writeFileSync(path.join(state, 'mainpid-drops'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('stopped right after it answered');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('keeps the new dependencies, and only warns, when the old ones cannot be fully removed', () => {
    fs.writeFileSync(path.join(state, 'rm-fails'), '');
    const result = run();

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("couldn't remove node_modules.old");
    expect(unitNode()).toBe(path.join(newPrefix, 'bin/node'));
    // The new dependencies stay in place and nothing was rolled back.
    expect(fs.existsSync(path.join(repo, 'node_modules/dotenv'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(false);
    expect(restartCount()).toBe(1);
  });

  it('rolls back when the service restarts itself inside the stability window', () => {
    fs.writeFileSync(path.join(state, 'restarts-grow'), '0');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('crashed, restarted or stopped answering');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('does not count another process answering on the port as the bot being up', () => {
    fs.writeFileSync(path.join(state, 'listener-pid'), '999');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("didn't answer");
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('stops waiting and rolls back as soon as systemd reports the service failed', () => {
    fs.writeFileSync(path.join(state, 'unhealthy'), '');
    fs.writeFileSync(path.join(state, 'failed'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('reports bcuk-bot as failed');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
  });

  it('rolls back, without restarting, when the systemd installer fails', () => {
    fs.writeFileSync(path.join(state, 'visudo-fails'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the systemd installer failed');
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(restartCount()).toBe(0);
  });

  it('rolls back when the restart command itself fails', () => {
    fs.writeFileSync(path.join(state, 'restart-fails'), '');
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the restart command failed');
    // The rollback's own restart fails too, and says so.
    expect(result.stderr).toContain('restarting bcuk-bot on');
    expect(result.stderr).toContain('did not recover');
    expect(unitNode()).toBe(path.join(oldPrefix, 'bin/node'));
    expect(fs.existsSync(path.join(repo, 'node_modules/built-for-old-node'))).toBe(true);
  });

  it.each([
    ['0.0.0.0', '4567', 'http://127.0.0.1:4567/healthz'],
    ['::', '4567', 'http://[::1]:4567/healthz'],
    ['10.1.2.3', '3000', 'http://10.1.2.3:3000/healthz'],
    ['', '', 'http://127.0.0.1:3000/healthz'],
  ])('probes the health URL the bot listens on (WEB_HOST=%j, WEB_PORT=%j)', (host, port, url) => {
    fs.writeFileSync(path.join(repo, '.env'), `WEB_HOST=${host}\nWEB_PORT=${port}\n`, { mode: 0o600 });
    expect(run().status).toBe(0);
    expect(fs.readFileSync(path.join(state, 'curl.log'), 'utf8')).toContain(url);
  });

  it('refuses to run as root, and with more than one argument', () => {
    fs.writeFileSync(path.join(state, 'as-root'), '');
    expect(run().stderr).toContain('not root');
    fs.unlinkSync(path.join(state, 'as-root'));
    expect(run(['24', '26']).stderr).toContain('Usage');
    expect(fs.existsSync(path.join(state, 'nvm-install.log'))).toBe(false);
  });

  it('stops when nvm is not installed', () => {
    fs.rmSync(path.join(root, 'nvm/nvm.sh'));
    const result = run();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nvm not found');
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
