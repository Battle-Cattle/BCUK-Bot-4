#!/usr/bin/env bash
# Restores a dump made by scripts/backup-db.sh. See README "Backups".
#
# Usage: bash scripts/restore-db.sh <dump.sql.gz> [database]
#   database  Where to restore (default: DB_NAME from .env, the live database). Give another name,
#             e.g. bcuk_restore_test, to test a backup without touching the live data; it is
#             created if it doesn't exist.
#
# Restoring over the live database replaces everything in it, so it refuses while the bot's
# service is running (stop it first), asks you to type the database name to confirm, and saves the
# current data with backup-db.sh (label "pre-restore") before changing anything, unless it holds
# nothing to save (no tables, views, routines or events, or it doesn't exist yet). Dumps don't
# hold Event Scheduler events (see backup-db.sh), so one in the target survives the restore. Any
# other target that already has tables or routines (a mistyped name, say) asks for the same
# confirmation, since all of them are dropped first; an empty or new scratch database doesn't ask.
set -euo pipefail

SERVICE_NAME="bcuk-bot"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    echo "Usage: bash scripts/restore-db.sh <dump.sql.gz> [database]" >&2
    exit 1
fi
DUMP="$1"
[ -f "$DUMP" ] || { echo "ERROR: $DUMP doesn't exist." >&2; exit 1; }

# Asks the operator to type the target database's name, and exits without changing anything
# unless they do.
confirm_target() {
    read -r -p "Type the database name to confirm: " CONFIRM
    if [ "$CONFIRM" != "$TARGET" ]; then
        echo "Not confirmed; nothing was changed." >&2
        exit 1
    fi
}

# shellcheck source=lib/dotenv.sh
source "$REPO_DIR/scripts/lib/dotenv.sh"
load_db_settings
TARGET="${2:-$DB_NAME}"
# Used unquoted in SQL below, so only plain identifier characters are allowed.
if ! [[ "$TARGET" =~ ^[A-Za-z0-9_]+$ ]]; then
    echo "ERROR: The database name may only contain letters, digits and _ (got '$TARGET')." >&2
    exit 1
fi
command -v mysql > /dev/null || { echo "ERROR: mysql (the client) is not installed (e.g. apt install mysql-client)." >&2; exit 1; }
gzip -t "$DUMP" || { echo "ERROR: $DUMP is not a complete gzip file." >&2; exit 1; }

CREDENTIALS="$(write_mysql_credentials)"
RESTORE_SOURCE="$DUMP"
PRIVATE_COPY=""
trap 'rm -f "$CREDENTIALS" ${PRIVATE_COPY:+"$PRIVATE_COPY"}' EXIT

# A server with lower_case_table_names set (1 or 2) treats database names that differ only in case
# as one database, so a name like that is the live database, and gets every live-database check
# below. The server decides; a setting that can't be read refuses the restore.
if [ "$TARGET" != "$DB_NAME" ]; then
    if ! LOWER_CASE_NAMES="$(mysql --defaults-extra-file="$CREDENTIALS" -N -B -e "SELECT @@lower_case_table_names" < /dev/null)" \
        || ! [[ "$LOWER_CASE_NAMES" =~ ^[0-9]+$ ]]; then
        echo "ERROR: Couldn't read lower_case_table_names from the server; nothing was changed." >&2
        exit 1
    fi
    if [ "$LOWER_CASE_NAMES" != 0 ] && [ "${TARGET,,}" = "${DB_NAME,,}" ]; then
        echo "==> '$TARGET' is the live database '$DB_NAME' on this server (it ignores the case of names)."
        TARGET="$DB_NAME"
    fi
fi

if [ "$TARGET" = "$DB_NAME" ]; then
    require_bot_stopped
    echo "This replaces everything in the live database '$TARGET' with the contents of:"
    echo "    $DUMP"
    confirm_target
fi

# Prints how many objects (tables, views, routines, events) the target holds; 0 when it doesn't
# exist, since information_schema answers without the database. Events count although dumps leave
# them out, so a database holding only an event is still saved first. Exits if the query fails, as
# that says nothing about whether there's data to save.
count_target_objects() {
    local count
    if ! count="$(mysql --defaults-extra-file="$CREDENTIALS" -N -B -e \
        "SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '$TARGET') + (SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = '$TARGET') + (SELECT COUNT(*) FROM information_schema.events WHERE event_schema = '$TARGET')" < /dev/null)" \
        || ! [[ "$count" =~ ^[0-9]+$ ]]; then
        echo "ERROR: Couldn't check what '$TARGET' holds; nothing was changed." >&2
        exit 1
    fi
    printf '%s' "$count"
}

# Assigned on its own line so a failed check stops the script (set -e) rather than reading as "not 0".
LIVE_OBJECTS=""
PRE_RESTORE_FILE=""
if [ "$TARGET" = "$DB_NAME" ]; then LIVE_OBJECTS="$(count_target_objects)"; fi
if [ "$LIVE_OBJECTS" = 0 ]; then
    # A rebuilt server has no database yet, and mysqldump would fail on it, blocking the restore
    # just when it's needed; with nothing in it there's nothing to save.
    echo "==> '$TARGET' is empty or doesn't exist yet, so there's nothing to save first."
elif [ "$TARGET" = "$DB_NAME" ]; then
    # Tables are dropped before the import, and an import can still fail (a dump that is valid
    # gzip but not valid SQL), so save what's there first; a failed backup stops here, unchanged.
    # backup-db.sh prunes the oldest dumps, which could include $DUMP itself, so the import reads
    # a private copy taken beforehand.
    PRIVATE_COPY="$(umask 077 && mktemp)"
    cp "$DUMP" "$PRIVATE_COPY"
    RESTORE_SOURCE="$PRIVATE_COPY"
    echo "==> Saving the current contents of '$TARGET' first..."
    if ! PRE_RESTORE_OUTPUT="$(bash "$REPO_DIR/scripts/backup-db.sh" pre-restore)"; then
        echo "ERROR: Couldn't back up '$TARGET' before restoring; nothing was changed." >&2
        exit 1
    fi
    PRE_RESTORE_FILE="$(printf '%s\n' "$PRE_RESTORE_OUTPUT" | tail -n 1)"
    echo "==> Saved the current data to $PRE_RESTORE_FILE"
    echo "    (restore that file the same way to undo this restore)."
fi

# The query-only calls read nothing from stdin, which stays free for the confirmation prompt.
mysql --defaults-extra-file="$CREDENTIALS" -e "CREATE DATABASE IF NOT EXISTS \`$TARGET\`" < /dev/null
# The dump only drops and recreates the tables it contains, so a table created after the backup (by a
# later migration, say) would otherwise survive with newer data and leave the result unlike the dump.
# Drop every table and view first; foreign-key checks are off so the order doesn't matter. Stored
# procedures and functions go too, for the same reason: the dump recreates the ones it holds, but
# can't remove one added since. Event Scheduler events stay (dumps leave them out; see
# backup-db.sh). A backtick inside a name is doubled, as MySQL's quoting needs, and --raw keeps
# -B from escaping a tab, newline or backslash in one (which would drop a different name). Routines
# are dropped first: dropping one needs ALTER ROUTINE, so if this user lacks it the restore stops
# there, before any table is gone.
DROPS="$(mysql --defaults-extra-file="$CREDENTIALS" -N -B --raw "$TARGET" -e \
    "SELECT stmt FROM (
       SELECT 0 AS step, CONCAT('DROP ', routine_type, ' IF EXISTS \`', REPLACE(routine_name, '\`', '\`\`'), '\`;') AS stmt FROM information_schema.routines WHERE routine_schema = DATABASE()
       UNION ALL SELECT 1, CONCAT(IF(table_type = 'VIEW', 'DROP VIEW IF EXISTS \`', 'DROP TABLE IF EXISTS \`'), REPLACE(table_name, '\`', '\`\`'), '\`;') FROM information_schema.tables WHERE table_schema = DATABASE()
     ) AS drops ORDER BY step" < /dev/null)"
if [ -n "$DROPS" ]; then
    # The live database was confirmed above. Any other target is normally an empty scratch
    # database, so existing objects mean a reused or mistyped name: confirm before dropping them.
    if [ "$TARGET" != "$DB_NAME" ]; then
        echo "'$TARGET' already has tables, views or routines; restoring drops all of them first."
        confirm_target
    fi
    echo "==> Clearing the existing tables, views and routines in '$TARGET'..."
    printf 'SET FOREIGN_KEY_CHECKS=0;\n%s\n' "$DROPS" | mysql --defaults-extra-file="$CREDENTIALS" "$TARGET"
fi
echo "==> Restoring into '$TARGET'..."
gzip -dc "$RESTORE_SOURCE" | mysql --defaults-extra-file="$CREDENTIALS" "$TARGET"
echo "==> Restored $DUMP into '$TARGET'."
# The older data brings back what was revoked since it was dumped. A "pre-restore" dump is restored
# either to undo a restore straight away, when the saved data is the older of the two, or later on,
# when it isn't: only the operator knows which, so say both.
if [ -n "$PRE_RESTORE_FILE" ]; then
    if [[ "$DUMP" == *-pre-restore.sql.gz ]]; then
        echo "==> If this only undoes a restore, and the bot hasn't run since that one, there's nothing more to do."
        echo "    If the bot has run since $DUMP was saved, run this before starting $SERVICE_NAME."
        echo "    After an undo it also removes keys, memberships and passkeys that the undone restore had"
        echo "    lost; to keep those, check revokes by hand instead."
    else
        echo "==> Before starting $SERVICE_NAME, take back the access removed since that dump was made:"
    fi
    printf '        bash scripts/reapply-revokes.sh %q\n' "$PRE_RESTORE_FILE"
    echo "    If you restored more than once without running it, give the FIRST restore's pre-restore"
    echo "    file instead. Copy that file somewhere safe: later backups can prune it."
fi
