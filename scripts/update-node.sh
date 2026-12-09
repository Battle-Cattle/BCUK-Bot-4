#!/usr/bin/env bash
# Moves the bot to a newer Node installed with nvm: installs it, reinstalls the dependencies with it,
# points the systemd unit at it, restarts the service and checks the bot comes back. If anything
# fails it puts the previous dependencies and the previous node back. Run it as the user the bot runs
# as (not root), from anywhere in the repo checkout. It asks for sudo where the installer needs it.
#
# Usage: bash scripts/update-node.sh [version]     (or: npm run update-node [-- version])
#   version  what to give `nvm install`: a major (24), a full version (24.24.0), `node` or `lts/*`.
#            Defaults to the major of `engines` in package.json, which installs that major's latest.
#
# Run it for a new Node release, after `git pull` and `npm run deploy` if the release raised `engines`.
# The unit pins the exact node binary, so a new nvm version isn't used until this (or the installer)
# runs. Leave the old nvm version installed until this finishes: a rollback needs it.
set -euo pipefail

SERVICE_NAME="bcuk-bot"
# How long to wait for the restarted bot to answer /healthz, then how long it must stay up after
# that. Same meaning as deploy.sh's, with the same defaults.
HEALTH_TIMEOUT_SECONDS="${UPDATE_NODE_HEALTH_TIMEOUT_SECONDS:-90}"
STABILITY_SECONDS="${UPDATE_NODE_STABILITY_SECONDS:-30}"
# Pause between probes; whole or fractional seconds (the tests shorten it).
POLL_INTERVAL_SECONDS="${UPDATE_NODE_POLL_INTERVAL_SECONDS:-1}"

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$REPO_DIR"

if [ "$(id -un)" = "root" ]; then
    echo "ERROR: run this as the user the bot runs as, not root." >&2
    exit 1
fi
if [ "$#" -gt 1 ]; then
    echo "Usage: bash scripts/update-node.sh [version]" >&2
    exit 1
fi
for setting in "$HEALTH_TIMEOUT_SECONDS" "$STABILITY_SECONDS"; do
    [[ "$setting" =~ ^[0-9]+$ ]] || { echo "ERROR: '$setting' isn't a whole number of seconds." >&2; exit 1; }
done
[[ "$POLL_INTERVAL_SECONDS" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "ERROR: '$POLL_INTERVAL_SECONDS' isn't a number of seconds." >&2; exit 1; }

# Resolved like the installer and deploy.sh do, so the sudoers rule (an absolute path) matches.
SYSTEMCTL_BIN="$(command -v systemctl || true)"
[ -n "$SYSTEMCTL_BIN" ] || { echo "ERROR: systemctl is required (the bot runs as a systemd service)." >&2; exit 1; }
command -v curl > /dev/null || { echo "ERROR: curl is required for the health check." >&2; exit 1; }

NODE_MIN="$(sed -n 's/.*"node": ">=\([0-9.]*\)".*/\1/p' package.json)"
VERSION_SPEC="${1:-${NODE_MIN%%.*}}"
if ! [[ "$VERSION_SPEC" =~ ^([0-9]+(\.[0-9]+){0,2}|node|lts/\*)$ ]]; then
    echo "ERROR: '$VERSION_SPEC' isn't a Node version nvm understands (try 24, 24.24.0, node or lts/*)." >&2
    exit 1
fi

# A deploy that was cut off outright leaves its previous dependencies here; this script uses the
# same name to hold them, so don't overwrite them.
if [ -e node_modules.old ] || [ -e dist.old ]; then
    echo "ERROR: node_modules.old or dist.old exists: a deploy was cut off. Run 'npm run deploy' first (see the README)." >&2
    exit 1
fi

# The node the unit runs now (nvm's own `nvm use` in this shell doesn't change that).
OLD_NODE="$("$SYSTEMCTL_BIN" show -p ExecStart --value "$SERVICE_NAME" | sed -n 's/.*path=\([^ ;]*\).*/\1/p')"
if [ -z "$OLD_NODE" ]; then
    echo "ERROR: $SERVICE_NAME has no ExecStart. Install the service first: bash scripts/install-systemd-service.sh" >&2
    exit 1
fi

# Exits 0 when the node binary $1 meets `engines` (the same comparison deploy.sh makes).
meets_engines() {
    "$1" -e '
        const min = process.argv[1].split(".").map(Number);
        const cur = process.versions.node.split(".").map(Number);
        const i = min.findIndex((part, n) => cur[n] !== part);
        process.exit(i === -1 || cur[i] > min[i] ? 0 : 1);
    ' "$NODE_MIN"
}

# ── nvm ──────────────────────────────────────────────────────────────────────
# A non-interactive shell hasn't loaded nvm, and nvm.sh is written for a shell without `set -eu`.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    echo "ERROR: nvm not found at $NVM_DIR/nvm.sh. Install nvm, or set NVM_DIR to where it is." >&2
    exit 1
fi
set +eu
# shellcheck source=/dev/null
source "$NVM_DIR/nvm.sh" > /dev/null
echo "==> Installing Node $VERSION_SPEC with nvm..."
nvm install "$VERSION_SPEC"
NVM_INSTALL_STATUS=$?
NEW_NODE="$(nvm which "$VERSION_SPEC")"
NVM_WHICH_STATUS=$?
set -eu
if [ "$NVM_INSTALL_STATUS" -ne 0 ] || [ "$NVM_WHICH_STATUS" -ne 0 ] || [ ! -x "$NEW_NODE" ]; then
    echo "ERROR: nvm couldn't install or find Node $VERSION_SPEC." >&2
    exit 1
fi
if ! meets_engines "$NEW_NODE"; then
    echo "ERROR: $NEW_NODE is Node $("$NEW_NODE" -v); the bot needs Node $NODE_MIN or later." >&2
    exit 1
fi
if [ "$NEW_NODE" = "$OLD_NODE" ]; then
    echo "==> $SERVICE_NAME already runs $OLD_NODE (Node $("$NEW_NODE" -v)). Nothing to do."
    exit 0
fi
OLD_VERSION="$("$OLD_NODE" -v 2> /dev/null || echo "unknown version")"
echo "==> Moving $SERVICE_NAME from $OLD_NODE ($OLD_VERSION) to $NEW_NODE ($("$NEW_NODE" -v))"

# ── Rollback ─────────────────────────────────────────────────────────────────
MOVED_NODE_MODULES=0
UNIT_CHANGED=0
RESTARTED=0

# Puts the previous node_modules and unit back, restarts if the service had been restarted, and
# exits 1. $1 is why.
rollback() {
    trap - INT TERM
    set +e
    echo "ERROR: $1" >&2
    echo "==> Rolling back to $OLD_NODE ($OLD_VERSION)..." >&2
    if [ "$MOVED_NODE_MODULES" -eq 1 ]; then
        rm -rf node_modules
        mv node_modules.old node_modules
    fi
    if [ "$UNIT_CHANGED" -eq 1 ]; then
        PATH="$(dirname "$OLD_NODE"):$PATH" bash scripts/install-systemd-service.sh > /dev/null
    fi
    if [ "$RESTARTED" -eq 1 ]; then
        sudo -n "$SYSTEMCTL_BIN" restart "$SERVICE_NAME"
    fi
    echo "ERROR: $SERVICE_NAME is back on $OLD_NODE. Check it with: systemctl status $SERVICE_NAME" >&2
    exit 1
}
trap 'rollback "interrupted"' INT TERM

# The new node first on PATH, so npm and the installer use it, not whichever one the shell had.
PATH="$(dirname "$NEW_NODE"):$PATH"
export PATH

# ── Dependencies ─────────────────────────────────────────────────────────────
# Native addons are built for one Node, so the dependencies are installed again with the new one.
# Production only: the build doesn't change with Node, and this is the tree deploy.sh leaves after
# its prune. node_modules is moved aside rather than deleted so a failure can put it straight back.
echo "==> Reinstalling dependencies with Node $("$NEW_NODE" -v)..."
if [ -d node_modules ]; then
    mv node_modules node_modules.old
    MOVED_NODE_MODULES=1
fi
npm ci --omit=dev --no-audit --no-fund || rollback "npm ci failed under $NEW_NODE (see its output above)"

# ── Unit ─────────────────────────────────────────────────────────────────────
echo "==> Pointing the systemd unit at the new node..."
UNIT_CHANGED=1
INSTALL_LOG="$(mktemp)"
trap 'rm -f "$INSTALL_LOG"' EXIT
if ! bash scripts/install-systemd-service.sh > "$INSTALL_LOG" 2>&1; then
    cat "$INSTALL_LOG" >&2
    rollback "the systemd installer failed (see its output above)"
fi

# ── Restart and health check ─────────────────────────────────────────────────
# Reads WEB_PORT and WEB_HOST from .env as the bot does, with deploy.sh's host handling.
ENV_FILE=.env
# shellcheck source=lib/dotenv.sh
if ! DOTENV_RETURN_ON_FAILURE=1 source scripts/lib/dotenv.sh; then
    rollback "couldn't read .env with the checkout's dotenv (see the error above)"
fi
WEB_PORT_SETTING="$(env_setting WEB_PORT)"; WEB_PORT_SETTING="$(trim "$WEB_PORT_SETTING")"
WEB_PORT="${WEB_PORT_SETTING:-3000}"
WEB_HOST_SETTING="$(env_setting WEB_HOST)"; WEB_HOST_SETTING="$(trim "$WEB_HOST_SETTING")"
WEB_HOST="${WEB_HOST_SETTING:-127.0.0.1}"
case "$WEB_HOST" in
    0.0.0.0) HEALTH_HOST=127.0.0.1 ;;
    ::) HEALTH_HOST='[::1]' ;;
    *:*) HEALTH_HOST="[${WEB_HOST}]" ;;
    *) HEALTH_HOST="$WEB_HOST" ;;
esac
HEALTH_URL="http://${HEALTH_HOST}:${WEB_PORT}/healthz"

# Prints the PIDs listening on WEB_PORT, one per line (nothing if none, or if ss can't see them).
port_listener_pids() {
    { ss -Hltnp "sport = :${WEB_PORT}" 2>/dev/null || true; } | { grep -o 'pid=[0-9]*' || true; } | cut -d= -f2 | sort -u
}

# Succeeds when /healthz answers and the unit's own process is the one listening: something else on
# the port, such as an old instance left in screen, would answer while the new one crash-loops.
healthy() {
    local main_pid
    curl -fsS --noproxy '*' --max-time 2 "$HEALTH_URL" > /dev/null 2>&1 || return 1
    main_pid="$("$SYSTEMCTL_BIN" show -p MainPID --value "$SERVICE_NAME")"
    [ "${main_pid:-0}" != "0" ] && port_listener_pids | grep -qx "$main_pid"
}

echo "==> Restarting $SERVICE_NAME..."
RESTARTED=1
sudo -n "$SYSTEMCTL_BIN" restart "$SERVICE_NAME" || rollback "the restart command failed"

echo "==> Waiting up to ${HEALTH_TIMEOUT_SECONDS}s for $HEALTH_URL, then ${STABILITY_SECONDS}s to check it stays up..."
deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
until healthy; do
    if "$SYSTEMCTL_BIN" is-failed --quiet "$SERVICE_NAME"; then
        rollback "systemd reports $SERVICE_NAME as failed"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
        rollback "$SERVICE_NAME didn't answer $HEALTH_URL within ${HEALTH_TIMEOUT_SECONDS}s as the unit's own process"
    fi
    sleep "$POLL_INTERVAL_SECONDS"
done

main_pid="$("$SYSTEMCTL_BIN" show -p MainPID --value "$SERVICE_NAME")"
restarts="$("$SYSTEMCTL_BIN" show -p NRestarts --value "$SERVICE_NAME")"
deadline=$((SECONDS + STABILITY_SECONDS))
while [ "$SECONDS" -lt "$deadline" ]; do
    sleep "$POLL_INTERVAL_SECONDS"
    if [ "$("$SYSTEMCTL_BIN" show -p MainPID --value "$SERVICE_NAME")" != "$main_pid" ] \
        || [ "$("$SYSTEMCTL_BIN" show -p NRestarts --value "$SERVICE_NAME")" != "$restarts" ] \
        || ! curl -fsS --noproxy '*' --max-time 2 "$HEALTH_URL" > /dev/null 2>&1; then
        rollback "$SERVICE_NAME came up but crashed, restarted or stopped answering within ${STABILITY_SECONDS}s"
    fi
done

trap - INT TERM
rm -rf node_modules.old
echo "==> $SERVICE_NAME is up on $NEW_NODE (Node $("$NEW_NODE" -v))."
echo "    The previous node ($OLD_NODE, $OLD_VERSION) is no longer used. If it was an nvm version,"
echo "    remove it with: nvm uninstall ${OLD_VERSION#v}"
