#!/usr/bin/env bash
# Takes away again the access that restoring an older dump brought back. See README "Backups".
#
# Usage: bash scripts/reapply-revokes.sh <...-pre-restore.sql.gz>
#   The dump restore-db.sh saved of the live database just before it replaced it.
#
# Loads that dump into <DB_NAME>_before_restore, a temporary database, compares it with the restored
# live database (scripts/lib/reapplyRevokes.sql), then drops it. It only ever removes access, and
# signs everyone out. The bot's service must be stopped. The database user needs CREATE and DROP on
# <DB_NAME>_before_restore.
set -euo pipefail

SERVICE_NAME="bcuk-bot"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"

if [ "$#" -ne 1 ]; then
    echo "Usage: bash scripts/reapply-revokes.sh <...-pre-restore.sql.gz>" >&2
    exit 1
fi
DUMP="$1"
[ -f "$DUMP" ] || { echo "ERROR: $DUMP doesn't exist." >&2; exit 1; }
# Any other dump is as old as the restored data or unrelated to it, and would report nothing to do.
if [[ "$DUMP" != *-pre-restore.sql.gz ]]; then
    echo "ERROR: Give the \"pre-restore\" dump that restore-db.sh saved (a name ending -pre-restore.sql.gz)." >&2
    exit 1
fi

# shellcheck source=lib/dotenv.sh
source "$REPO_DIR/scripts/lib/dotenv.sh"
load_db_settings
require_bot_stopped
# Two runs at once would drop and reload each other's temporary database.
exec 9< "$REPO_DIR/scripts/reapply-revokes.sh"
if ! flock -n 9; then
    echo "ERROR: reapply-revokes.sh is already running. Wait for it to finish." >&2
    exit 1
fi
# restore-db.sh only takes letters, digits and _ in a database name.
BEFORE="${DB_NAME//[^A-Za-z0-9_]/_}_before_restore"

CREDENTIALS="$(write_mysql_credentials)"
# The temporary database holds every stored token, so once created it goes however this script ends,
# a load that fails part way included. A failed drop fails the run.
CREATED=0
cleanup() {
    local status=$?
    if [ "$CREATED" = 1 ] \
        && ! mysql --defaults-extra-file="$CREDENTIALS" -e "DROP DATABASE IF EXISTS \`$BEFORE\`" < /dev/null; then
        echo "ERROR: Couldn't drop '$BEFORE'. It holds a copy of the database: drop it by hand." >&2
        [ "$status" -ne 0 ] || status=1
    fi
    rm -f "$CREDENTIALS"
    exit "$status"
}
trap cleanup EXIT
# Creating it claims the name: a database that was already there is someone's data, not ours to drop.
if ! mysql --defaults-extra-file="$CREDENTIALS" -e "CREATE DATABASE \`$BEFORE\`" < /dev/null; then
    echo "ERROR: Couldn't create '$BEFORE'. If it already exists, check what it holds. One left by a run" >&2
    echo "       that was cut off can be dropped (mysql ... -e 'DROP DATABASE \`$BEFORE\`'), then run this again." >&2
    exit 1
fi
CREATED=1

echo "==> Loading $DUMP into the temporary database '$BEFORE'..."
bash "$REPO_DIR/scripts/restore-db.sh" "$DUMP" "$BEFORE"

echo "==> Removing access from '$DB_NAME' that was taken away since the restored dump..."
sed "s/__BEFORE__/$BEFORE/g" "$REPO_DIR/scripts/lib/reapplyRevokes.sql" \
    | mysql --defaults-extra-file="$CREDENTIALS" -N -B "$DB_NAME"
echo "==> Done. Keys, passkeys and server access created since the restored dump are not brought back."
