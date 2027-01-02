# BCUK Bot 4

[![Maintainability](https://qlty.sh/gh/Battle-Cattle/projects/BCUK-Bot-4/maintainability.svg)](https://qlty.sh/gh/Battle-Cattle/projects/BCUK-Bot-4)
[![Code Coverage](https://qlty.sh/gh/Battle-Cattle/projects/BCUK-Bot-4/coverage.svg)](https://qlty.sh/gh/Battle-Cattle/projects/BCUK-Bot-4)
![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/Battle-Cattle/BCUK-Bot-4?utm_source=oss&utm_medium=github&utm_campaign=Battle-Cattle%2FBCUK-Bot-4&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

A multi-platform community bot connecting Twitch and Discord. Features custom commands, soundboard effects, counters, viewer loyalty points (chat-earn, sub bonuses, `!gamble`, `!raffle`), and a web control panel.

## Requirements

- **Node.js 24.22.3 or later**, matching `engines` in `package.json` and CI. `.npmrc` sets `engine-strict=true`, so `npm install`/`npm ci` (and so `deploy.sh`) stop on an older Node. Use the npm 11 that Node 24 ships with: npm 10 has failed `npm ci` on this lockfile with a spurious `Missing: <pkg> from lock file` error (it handles the `overrides` entries differently), so check `npm -v` if you installed npm separately.
- **MySQL 8.0.19 or later.** Upserts use the `INSERT … VALUES (…) AS new_row` row-alias form, which older versions reject. For a fresh install, create an empty `utf8mb4` database: the bot creates the tables on first start (see [Database migrations](#database-migrations)). `DATABASE-SCHEMA.md` documents each table.
- A `.env` file with credentials for each platform. Copy `.env.example` and fill it in; it lists every setting the bot reads.

> **Dev environment note:** The `.env` file is the single source of truth for local configuration. dotenv only fills variables that are not already set in the environment — it does **not** override them. If you have any of the bot's variables exported in your shell profile (e.g. `~/.bashrc`, `~/.zshrc`), un-export or remove those entries so the `.env` values are used instead.

## Usage

```bash
npm install
npm run dev      # development
npm run build    # compile TypeScript
npm start        # production
```

## Adding the bot to a Discord server

In the Discord developer portal, open the application's **Bot** tab and turn **Public Bot** off, so only you can invite the bot. With it on, anyone who has the client ID can add the bot to a server they own.

The bot also doesn't trust the invite on its own. When it joins a server for the first time, it gives that server's owner Admin access to the panel only if the server's ID is in `DISCORD_AUTO_PROVISION_GUILD_IDS` (comma-separated, empty by default). Any other server is recorded but ignored: nobody gets access, the bot doesn't answer commands there, and you (the bot owner) get a DM. To start serving it, pick it in the panel's server switcher and add its first member on the Users page. This matters because some catalogs (custom commands, timers, SFX, the shared video overlay) are shared by every server, so a panel Admin in any server can change what the bot does on every stream.

## Running the bot

In production the bot runs as a systemd service, `bcuk-bot`. systemd restarts it 10 seconds after a crash and starts it on boot. It never stops retrying, so the bot comes back by itself after a database or network outage. Repeated failures back off to one attempt every 5 minutes (on systemd 254+), so a long outage doesn't hammer the Discord and Twitch logins.

One-time setup, run on the server as the user the bot should run as (not root), in the checkout after `npm ci` (the installer reads `.env` with the checkout's own dotenv):

```bash
npm ci
bash scripts/install-systemd-service.sh
```

This installs and enables the unit from `deploy/bcuk-bot.service`, filled in with your user, this checkout's path and your `node`. It also adds a sudoers rule allowing that user to run `systemctl restart bcuk-bot` and nothing else. It doesn't start the service: stop any copy still running elsewhere first (for example in an old `screen` session), then run `sudo systemctl start bcuk-bot`.

The unit is sandboxed (`ProtectSystem=strict`, `ProtectHome=tmpfs`, `NoNewPrivileges` and friends; see `deploy/bcuk-bot.service`). Every home directory is hidden from the bot, so it can't read the account's other files (SSH keys, credentials, other projects). Only the checkout and the `node` binary it runs (just that file, not the folder it's in) are put back, read-only. It can only write to `logs/`, the three upload folders (`OVERLAY_FOLDER`, `ALERT_ASSETS_FOLDER`, `SFX_FOLDER`), `UPLOAD_INCOMING_FOLDER` (where chunked uploads are assembled), and its own private `/tmp` and `/var/tmp` (`PrivateTmp`, emptied when the service stops). The installer reads those folders from `.env` (set them there, not in a systemd drop-in, which the installer can't see), creates them, and writes them into the unit's `BindPaths`. Re-run it after changing any of them, after moving the checkout or switching to a different Node install, or the bot will fail to start or fail its writes there. Anything the bot needs from a home directory must be inside the checkout: a symlink from it to elsewhere in a home directory won't resolve. `systemd-analyze security bcuk-bot` shows what the sandbox covers.

It also drops every Linux capability, allows only the system calls and socket types (IPv4, IPv6, Unix) an ordinary service needs, hides other processes and devices, and creates files private to the bot's user (`UMask=0077`). Each of these is its own line in the unit, so if one breaks something on your host you can turn just that one off with a drop-in, without waiting for a release: `sudo systemctl edit bcuk-bot`, then for example `[Service]` and `UMask=0022` (or `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`), then restart. `journalctl -u bcuk-bot | grep -E 'EPERM|EACCES|SIGSYS'` shows what the sandbox refused. Keep `.env` readable only by the bot's user (`chmod 600 .env`): it holds the database password and every credential. The installer and `deploy.sh` warn when it isn't, but don't change it.

`deploy.sh` never rewrites the installed unit, so a change to `deploy/bcuk-bot.service` reaches the server only when the installer runs again. That includes the sandboxing above: an install made before it keeps running unsandboxed until you re-run the installer. After deploying a release that changes the unit, run `bash scripts/install-systemd-service.sh` again as the bot's user, then `sudo systemctl restart bcuk-bot`.

The unit keeps running the `node` it was installed with, so installing a newer Node (with nvm, say) changes nothing for the bot until the unit is pointed at it. `bash scripts/update-node.sh [version]` (or `npm run update-node`) does that in one step, as the bot's user: it runs `nvm install` (the major from `engines` by default, or the version you give: `24`, `24.24.0`, `lts/*`), reinstalls the production dependencies under the new Node (native addons are built per Node), re-runs the systemd installer so the unit names it, restarts the service and waits for `/healthz` and for the bot to stay up, like `deploy.sh`. If any of that fails it puts the previous dependencies, unit and service back. Run it as the bot's user, not root (it refuses root). It needs nvm (`NVM_DIR`, default `~/.nvm`), `curl` and `ss`, and leaves the old nvm version installed: remove it with `nvm uninstall` once the script reports the bot is up. It stops without changing anything if the service already runs that node, or if a cut-off deploy left `node_modules.old/` or `dist.old/` behind (run `npm run deploy` first). `deploy.sh` checks that the service's `node` meets `engines` in `package.json` and stops before installing anything if it doesn't; when a release raises `engines`, run the update script, then deploy.

`bash deploy.sh` (or `npm run deploy`) then:

1. Pulls the latest code.
2. Builds and tests it.
3. Swaps the new build in, keeping the previous one (and, if the dependencies changed, the previous `node_modules`) beside it.
4. Backs up the database (see [Backups](#backups)).
5. Restarts the service.
6. Waits up to 90 seconds for `GET /healthz` on the web panel to answer from the service's own process, then 30 more to check it stays up: the same process, no restarts, still answering. It probes once a second; `DEPLOY_POLL_INTERVAL_SECONDS`, `DEPLOY_HEALTH_TIMEOUT_SECONDS` and `DEPLOY_STABILITY_SECONDS` change the interval and the two waits (whole or decimal seconds, e.g. `0.3`; the tests shorten them; the interval can't be below `0.01`). The deploy needs bash 5 or later, which supplies the clock it times these with.

If any step fails, the deploy rolls back: the previous code, build and dependencies go back in place and, if the service had already restarted, it restarts onto the previous build and checks that comes up. It then prints a report, also saved to `logs/last-deploy-failure.log`: what failed, the command, both commits, the service status and its log since the restart, and whether the rolled-back bot is healthy. A failed rollback says so in capitals: the bot is down.

A deploy cut off outright (a power cut, or `kill -9`) gets no rollback, and can leave the previous build or dependencies only in `dist.old/` or `node_modules.old/`. The next deploy checks for that before deleting anything: it moves a `.old` copy back when the folder it came from is missing, or incomplete while the copy is complete (no `dist/index.js`, or no `node_modules/.package-lock.json`, which npm writes once an install finishes).

One case doesn't roll back automatically: a failed restart in a deploy that brings new database migrations (or whose migration state the deploy can't read). By then the new build has usually run them. The previous build refuses to start against a database that records migrations it doesn't know, and a migration that failed part way leaves its earlier statements applied without recording it, which the deploy can't detect. So the deploy leaves the new build in place and prints the commands to go back by hand, starting with restoring the backup it took just before the restart and then [taking back what was revoked since](#revokes-after-a-restore), along with what `schema_migrations` records and whether a migration is still running. Fixing forward is usually quicker.

The backup is required when a deploy adds migrations; otherwise a failed backup only warns. The health check needs `curl` and `ss` (from iproute2); the backup needs `mysqldump`, and the migration check `mysql` (both from `mysql-client`).

Day to day:

```bash
systemctl status bcuk-bot        # running?
journalctl -u bcuk-bot -f        # follow the logs (the bot also writes logs/ as before)
sudo systemctl restart bcuk-bot  # manual restart
```

### Debug logging

The bot writes `logs/combined-YYYY-MM-DD.log` (at `LOG_LEVEL`, info by default in production) and `logs/error-YYYY-MM-DD.log`. Debug lines go to their own file, `logs/debug-YYYY-MM-DD.log`, and only while debug logging is switched on. It switches itself off after a set time, at most 72 hours, and a restart in the meantime keeps it on. Two ways to turn it on:

- **Health page:** `/admin/health` (owner only). Pick 1, 6, 24 or 72 hours and press **Turn on**. It takes effect immediately, with no restart. The page shows when it ends and has a **Turn off now** button.
- **With a deploy:** `npm run deploy debug` turns it on for 24 hours from the restart; `npm run deploy debug 6` for 6.

While it's on, the debug file holds info, warning and error lines as well, so it reads on its own. Debug files are deleted after 3 days, whether or not debug logging is on.

## Database migrations

The bot keeps the schema up to date itself. On every start, after checking it can reach the database and before anything else, it applies each file in `migrations/` that the `schema_migrations` table doesn't record yet, in order, and records it. A named lock stops two processes migrating at once. If a migration fails, the bot logs which one and exits, so a deploy fails its health check instead of running against a half-upgraded schema.

`migrations/0001_baseline.sql` is the full schema from when this was introduced. An empty database runs it. A database that already had the tables but no `schema_migrations` table records it as applied without running it, after checking every baseline table is there.

A database that has some tables but not every one the baseline creates is a partial schema: the bot refuses to start against it rather than adopt it. Don't run `0001_baseline.sql` against one either: its `CREATE TABLE IF NOT EXISTS` statements skip tables that already exist in an older shape, which hides the gap instead of fixing it.

To change the schema:

1. Add `migrations/NNNN_short_description.sql`, numbered one past the highest existing file (four digits, lowercase and underscores).
2. Update `DATABASE-SCHEMA.md` to match. A test replays the migrations and checks the doc lists the same tables and columns; spell column changes as `ADD COLUMN`/`DROP COLUMN`/`RENAME COLUMN`/`CHANGE COLUMN` so it can follow them.
3. Never edit or rename a migration once it has been applied anywhere: startup fails if an applied file's checksum changes. Fix mistakes with a new migration.

MySQL commits each DDL statement on its own, so a migration that fails part-way can't be rolled back, and systemd will keep retrying it on restart. Prefer one change per file, and make statements safe to re-run where you can: `CREATE TABLE IF NOT EXISTS` works, but MySQL has no `ADD COLUMN IF NOT EXISTS`, so check `information_schema` in a prepared statement when it matters. To recover a migration that failed, stop the service, finish or undo the failed file's changes by hand, fix the file (it isn't recorded until it succeeds), and start again.

**A migration that ran but wasn't recorded.** If the process stops (a crash, `kill -9`, a power cut) after a migration's `ALTER TABLE` but before it is recorded, the next start runs the file again and fails on what already exists, such as `Migration <version> failed: Duplicate column name '...'`. Nothing needs restoring:

1. `sudo systemctl stop bcuk-bot`
2. Compare `migrations/<version>.sql` with the database (`SHOW CREATE TABLE <table>`), and run by hand each statement that hasn't taken effect. A statement already applied stays as it is.
3. Record the file as applied, with its checksum (SHA-256 of the file with LF line endings), from the checkout:

   ```bash
   sed 's/\r$//' migrations/<version>.sql | sha256sum
   mysql -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p <DB_NAME> -e "INSERT INTO schema_migrations (version, checksum) VALUES ('<version>', '<checksum>')"
   ```

4. `sudo systemctl start bcuk-bot`. Don't edit the file: the recorded checksum has to match it.

### Database tests

`npm test` mocks the database. `npm run test:db` runs the `*.db.test.ts` files against a real MySQL instead, for what only MySQL shows: foreign-key `ON DELETE` actions, unique indexes, and every migration applying cleanly to an empty database. CI runs it on every push. To run it locally, start the throwaway server in `docker-compose.test-db.yml` (MySQL 8.4.11, as in production, held in memory on port 3307):

```bash
docker compose -f docker-compose.test-db.yml up -d --wait
TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3307 TEST_DB_USER=root TEST_DB_PASSWORD=test npm run test:db
docker compose -f docker-compose.test-db.yml down
```

The suite reads only the `TEST_DB_*` variables, never the bot's `DB_*` ones, and fails straight away if they aren't set. Every database it creates is named `bcuk_test_*`, and each run drops those first, so don't point it at a server whose databases you want to keep under that name. Each Vitest worker migrates its own database once through the bot's migration runner and reuses it for its later files, and every table is emptied after each test. A file that recreates its database has it dropped when the file ends, so the worker's next file migrates a fresh one. Use `getPool()` from `src/db/pool.ts` in these tests: it is the bot's real pool, with BIGINT columns as strings like production.

## Deployment

The web panel serves uploaded files straight from disk: overlay videos from `OVERLAY_FOLDER`, alert images and sounds from `ALERT_ASSETS_FOLDER`, and sounds from `SFX_FOLDER`. The bot checks every served path stays inside its folder, following symlinks, but the check can't be atomic with the file read. So:

- Make these folders owned and writable **only** by the user the bot runs as (e.g. `d="$(realpath <folder>)" && chown -R bot:bot "$d" && chmod -R go-w "$d"`: use the real path, since `-R` doesn't follow a symlinked folder named on the command line, and check `realpath <folder>` prints the directory you expect first, since the recursive commands change everything under it). Anyone else who can write there could plant a symlink to a file outside the folder and race the check. The bot logs a warning and DMs the owner at startup when one of these folders is group- or world-writable or owned by another user. It checks the folder itself, not its parents or subfolders, and doesn't run on Windows.
- Don't point them at a shared or world-writable location (e.g. `/tmp`), and don't nest one inside a directory other users can write to.
- Keep them outside the repo checkout and away from `.env` and other secrets.
- The same applies to `UPLOAD_INCOMING_FOLDER`, where SFX and alert uploads are assembled before they're checked (overlay videos use `OVERLAY_FOLDER/.incoming`).

### Web panel sessions

A web panel login lasts 24 hours from the last time a page of the panel was loaded or the user acted in it (any non-GET request with a valid CSRF token, such as a toggle or SFX control; a request with a missing or wrong token doesn't renew), and never more than 7 days from login; after that the user logs in again. Only those renew it: the dashboard's background refreshes, polling and live connections (GETs) don't, so a tab left open still logs out a day after it was last used. A tab or installed app resumed from memory sends no page load, so when it becomes visible again the panel sends a small renewal request. A renewal happens at most once every 5 minutes. Browsers that don't send `Sec-Fetch-Mode` headers can't renew through page loads, but their non-GET actions still renew; if they make none, their sessions end 24 hours after login, as before.

A user can end every other session of theirs with **Sign out other sessions** on User Settings; the browser that pressed it stays signed in, under a new session cookie. Removing a passkey does the same, since it may have been used to sign in elsewhere. The other sessions are ended on their next request (`user.session_generation`, copied into each session at login).

### Uploads and reverse proxies

Every web panel upload is sent as a chunked, resumable upload: the page sends the file in 8 MB pieces, each its own short request, and re-sends a piece that fails from the last one the server confirmed. A reverse proxy in front of the panel therefore only needs a request body limit above one piece (say 10 MB, e.g. nginx `client_max_body_size 10m;`), whatever the largest file is. Each piece is a short request, but completing a MOV overlay upload waits for its conversion to WebM, which can take up to `OVERLAY_TRANSCODE_TIMEOUT_MINUTES` (30 by default), longer if other conversions are queued, so give the proxy a read timeout comfortably above that for the panel (nginx: e.g. `proxy_read_timeout 3600s;`; its default is 60 seconds). The page sends smaller pieces after a piece fails, so slow connections still get through within Node's default 5-minute request timeout. Each user can have one upload in progress per upload area at a time, and each area holds a limited number of unfinished uploads across all users (3 for overlay videos); an upload with no new piece for an hour is abandoned and its pieces are removed. Starting a different file while one is unfinished asks whether to cancel the unfinished one.

Overlay video files that no database row refers to are removed at startup and then once a day. They're left behind by a restart, or a failed file removal, between a video's file and its database row being written or deleted. A stored video in a streamer's folder with no `overlay_video` row for that streamer, in `library/` with no library entry, or in `shared/` with no shared overlay video, is removed once it's over about 2.5 hours old (an hour plus three MOV conversion timeouts) and no upload, publish or import is still writing it. The rest of `OVERLAY_FOLDER` (`.incoming/`, conversion files in progress, symlinks) is left alone, and if the database can't be reached the run removes nothing. Each removal is logged. The sweep goes by whichever database the bot is connected to, so start the bot only against the database that goes with the folder: see "Restoring" under Backups.

Stored overlay video is capped, so uploads can't fill the disk. Each streamer's own videos may add up to `OVERLAY_MAX_TOTAL_MB_PER_STREAMER` (1024 MB by default): their uploads as stored (a MOV counts as the WebM it was converted to, not the size uploaded) plus videos they added from the public library, each counted in full even though the copy is usually a hard link that takes no extra disk space. The public library's own files may add up to `OVERLAY_LIBRARY_MAX_TOTAL_MB` (10240 MB by default), and adding a video to it doesn't count against the contributor's total. Over a cap, the upload, import or publish is refused until the streamer deletes videos (or, for the library, an Admin removes entries). The totals are added up from the videos listed in the database, not the folder's size on disk, so a streamer's total is always the videos their settings page shows. The number of streamers times the per-streamer cap, plus the library cap, is therefore the most the listed videos can add up to, not the most the overlay volume can hold: leave headroom on top for uploads in progress (up to 3 at `OVERLAY_MAX_FILE_MB` each; a value above 4095 is lowered to 4095 at startup with a warning, because a stored video's size must fit 4 GiB), MOV conversions (the upload and its WebM side by side until it finishes), and any files left behind with no database row.

The caps only limit what the bot stores. The bot also checks the free space on the volume holding `OVERLAY_FOLDER` every 5 minutes, and DMs the owner a `disk is down` alert when it drops below `DISK_FREE_ALERT_MB` (1024 MB by default), for example because logs, the database or backups on the same volume grew. Like the other owner alerts it's sent once when the space runs low (repeated every 30 minutes while it stays low) and once when it recovers, and the `!health` command and the health page show the latest reading. If the check itself can't run (say `OVERLAY_FOLDER` doesn't exist yet because nothing has been uploaded), it's logged once as a warning and no alert is sent.

### Backups

`bash scripts/backup-db.sh [label]` dumps the database (`mysqldump --single-transaction`, which doesn't lock the running bot out) to a gzipped file in `BACKUP_DIR` (default `~/bcuk-bot-backups`) and deletes the oldest beyond `BACKUP_KEEP` (default 14). `deploy.sh` runs it with the label `pre-deploy` before every restart. Every dump of the database counts towards `BACKUP_KEEP`, whatever its label (nightly, `pre-deploy`, `pre-restore`), so a run of deploys can push older nightly dumps out sooner than the cron schedule suggests: raise `BACKUP_KEEP` if you deploy often, or copy the dumps you want to keep elsewhere. Dumps hold the tables, views, stored routines and triggers, but not Event Scheduler events: the bot doesn't use them, and dumping them needs the `EVENT` privilege, so add any you create yourself again after a restore. For a nightly backup too, add a cron entry for the bot's user (`crontab -e`):

```
17 4 * * * cd /path/to/BCUK-Bot-4 && bash scripts/backup-db.sh nightly > /dev/null
```

Treat dumps as secrets: they hold every stored OAuth token, encrypted with `EVENTSUB_TOKEN_SECRET`, and the directory and files are created readable by the bot's user only. Back up separately, and somewhere other than this server:

- **`.env`**, above all `EVENTSUB_TOKEN_SECRET` (without it, restored tokens can't be decrypted and every streamer has to reconnect) and `SESSION_SECRET`.
- **The upload folders** (`OVERLAY_FOLDER`, `ALERT_ASSETS_FOLDER`, `SFX_FOLDER`), which the database rows point at, e.g. `tar czf uploads-$(date +%F).tar.gz <folders>`.
- **The dumps themselves**: a copy on the same disk doesn't survive losing the disk.

**Before a restore over the live database or a rollback, unpause what the offline reward pause holds** (a test restore into a scratch database needs none of this). The `reward_offline_pause` table is the only record of which channel point rewards the bot paused, so restoring an older dump (or dropping the table) while some are paused leaves them paused on Twitch for good. While the bot is still running:

1. Note which streamers have the switch on (`SELECT id FROM streamer WHERE pause_rewards_offline = 1;`), then turn it off for them (`UPDATE streamer SET pause_rewards_offline = 0;`).
2. Wait a few minutes, until `SELECT streamer_id, twitch_reward_id FROM reward_offline_pause WHERE paused_by_bot = 1;` returns no rows.
3. Stop the service and run the second query again, since a pause can land while you wait: ask the streamers of any rows left to unpause those rewards. Then restore. If you don't restore after all, turn the switches back on.
4. After restoring, and before starting the service, run the second query on the restored data. Those rewards are unpaused the next time their streamer goes live, even if the streamer has since paused one themselves, so check with them first: for each reward they say they paused themselves, run `UPDATE reward_offline_pause SET paused_by_bot = 0 WHERE streamer_id = <id> AND twitch_reward_id = '<reward id>';`, which keeps any opt-out.

If rows stay (a streamer who is disconnected or whose connection Twitch revoked can't be unpaused) or the bot can't run, list the rows with the second query and ask those streamers to unpause the rewards in their Twitch dashboard. If the database is down and the query can't run, a restored dump may miss newer pauses, so ask every streamer who had the switch on to check their rewards there.

**Before rolling back to a build without the "Show on public page" box**, take the public counters down (`UPDATE counter SET is_public = 0;`): the flag stays in the database, and that build may still publish it with no way to turn it off in the panel.

**Also check welcome rewards** before a restore over the live database or a rollback. An older build or dump loses track of which channel point rewards for welcome messages are still redeemable. List them with `SELECT streamer_id, twitch_user_id, reward_id FROM welcome_reward_account WHERE maybe_live = 1;` and ask those streamers to disable “Set your welcome message” in their Twitch dashboard and to review any pending redemptions of it.

**Restoring.** `bash scripts/restore-db.sh <dump.sql.gz>` replaces the live database. On a rebuilt server, run `npm ci` in the checkout first: the script reads `.env` with the checkout's own dotenv. It refuses while the service is running and asks you to type the database name to confirm. Before it changes anything it saves the current data as a `pre-restore` dump (and stops if that fails; a database that is empty or doesn't exist yet, as on a rebuilt server, has nothing to save and skips this); it prints the file's path, which you can restore the same way to undo it:

```bash
sudo systemctl stop bcuk-bot
bash scripts/restore-db.sh ~/bcuk-bot-backups/<file>.sql.gz
bash scripts/reapply-revokes.sh ~/bcuk-bot-backups/<file>-pre-restore.sql.gz   # see below
sudo systemctl start bcuk-bot
```

#### Revokes after a restore

A dump holds access as it was when it was taken, so restoring it undoes every revoke and sign-out made since, including ones made between a deploy's backup and its restart. **Before starting the service**, run `bash scripts/reapply-revokes.sh <file>` with the `pre-restore` dump the restore just saved (it prints the command). It loads that dump into a temporary database, `<DB_NAME>_before_restore` (the bot's MySQL user needs all privileges on it. As a MySQL admin, ``GRANT ALL ON `<DB_NAME>_before_restore`.* TO '<user>'@'<host>'``, writing each `_` in the database name as `\_`, since an unescaped one matches any character), and then, in the restored live database:

- signs every web session out;
- revokes API keys that were revoked, regenerated or deleted since, and removes permissions taken off a key;
- withdraws server approvals for keys, and removes server memberships, higher access levels and the bot owner flag;
- removes deleted passkeys and push notification subscriptions;
- takes every counter off the public counters page (tick the ones to publish again afterwards);
- turns the bot off for channels it was turned off for, and disconnects streamers who disconnected Twitch or connected a different account.

It only takes access away, prints how much it changed, and drops the temporary database. It refuses to start if a database of that name already exists (one left by a run that was cut off holds a copy of the live database: drop it), and fails if it can't drop its own. Don't restore again while it runs. Keys, passkeys and access granted since the restored dump are lost with the restore and have to be made again.

- It doesn't put back other settings changed since the dump: a removed streamer is monitored again, a changed Twitch name is the old one, chat command restrictions revert, and a replaced bot chat account returns. Check these on the Admin pages.
- A "Couldn't drop" error after `==> Done` means the access was removed and only the temporary copy is left: drop it by hand.
- If it stops with an SQL error before that (a dump from a much older schema, say), nothing was changed: run `mysql ... -e 'DELETE FROM sessions; DELETE FROM companion_oauth_codes; UPDATE counter SET is_public = 0'` (the last statement fails harmlessly on a dump from before counters could be public) and review keys, approvals and access by hand before people use them.
- Run `restore-db.sh` more than once, and only the **first** `pre-restore` file holds the data from before. Copy it out of the backup directory until this has run: later backups, the nightly one included, prune old dumps.
- **Don't run it** if you restored because rows were lost or damaged (a bad migration emptied a table, say): it would take that access away again. Check revokes by hand instead: make every counter private (`UPDATE counter SET is_public = 0`), ask who revoked a key or signed out recently, and check the Admin pages before reopening access.
- If there was no `pre-restore` dump (the database was empty or gone), there is nothing to compare with: run `mysql ... -e 'DELETE FROM sessions; DELETE FROM companion_oauth_codes; UPDATE counter SET is_public = 0'`, then review keys, approvals and access on the Admin pages before people use them.

Restore the upload folders from the same point in time as the dump. Once the bot starts, it removes any overlay video file that the restored database has no row for, such as one uploaded after the dump was taken, so copy aside anything you want to keep before starting it.

**Test a backup** now and then by restoring it into a scratch database, which leaves the live one alone: `bash scripts/restore-db.sh <file> bcuk_restore_test`. If that database already has tables (a name reused or mistyped), it asks you to type the name first, since restoring drops them all. Then check it looks right, logging in as the bot's database user (`DB_HOST`, `DB_PORT` and `DB_USER` in `.env`, with 3306 for an unset port; `-p` asks for `DB_PASSWORD`): `mysql -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p bcuk_restore_test -e 'SELECT COUNT(*) FROM user; SELECT version FROM schema_migrations'`. Drop it afterwards the same way: `mysql -h <DB_HOST> -P <DB_PORT> -u <DB_USER> -p -e 'DROP DATABASE bcuk_restore_test'`. The bot's MySQL user needs the `CREATE` and `DROP` privileges on that database. On a server that ignores the case of database names (`lower_case_table_names` set), a name differing from `DB_NAME` only in case is the live database, and gets the live checks.

The backup and restore scripts, `deploy.sh` and the systemd installer read `.env` with the bot's own dotenv (`scripts/envSetting.js`, called from `scripts/lib/dotenv.sh`), so they always read a setting exactly as the bot does. That needs `node` and the checkout's `node_modules` (or, mid-deploy, `node_modules.old`): run `npm ci` before them on a rebuilt server, or they stop and say so. They use `$NODE_BIN` if set, else the `node` on `PATH`, else the one the `bcuk-bot` service runs, which covers the nightly cron job above, whose `PATH` usually lacks a `node` installed with nvm. The backup and restore scripts, and `deploy.sh`'s migration check, read the database settings from `.env`. If a `DB_` setting is also exported in your shell with a different value, they stop: a bot started from that shell would use the exported value, since dotenv doesn't override exported variables.

The web panel must only be reachable through the reverse proxy. It trusts exactly one `X-Forwarded-For` hop (`trust proxy: 1`, for Caddy), so a client that can reach `WEB_PORT` directly can set that header itself, pick its own `req.ip` and get round the IP-keyed rate limiters. The panel binds to `WEB_HOST`, which defaults to `127.0.0.1`; if Caddy runs on another host or in a container, set `WEB_HOST` to the private interface it connects through, and keep `WEB_PORT` firewalled from the internet either way.

Caddy's `encode` compresses the panel's responses with gzip: rendered pages, the CSS and JS, and the live-event streams (`text/event-stream`). Measured in production on 2026-11-20 (Caddy v2.11.7): `/style.css` went from 52,284 to 14,197 bytes and `/privacy` from 9,253 to 3,337 bytes. Conditional requests still work: the app's static files already carry a weak ETag (`express.static` sends one), Caddy keeps a weak ETag as it is (it adds an encoding suffix to a strong one), and a request with `If-None-Match` still gets `304`. The app does no compression of its own. The streams (the dashboard status and Recent Events streams, the OBS overlays, channel points pricing and the companion app) are compressed and flushed as each event is written, and the panel and the overlays rely on that: a proxy that buffered them would leave the dashboard and OBS overlays stale without any error. If events ever arrive late after a Caddy upgrade or config change, stop compressing the streams by giving `encode` an explicit `match` of the page and asset types, which leaves the savings on pages and assets unchanged. The list below covers every text type the panel serves, SVG icons included; the panel serves no WebAssembly or fonts, so those lose nothing, but add a line for any other type you want compressed, because an explicit `match` replaces Caddy's longer default list:

```
encode gzip {
    match {
        header Content-Type text/html*
        header Content-Type text/css*
        header Content-Type text/javascript*
        header Content-Type application/javascript*
        header Content-Type application/json*
        header Content-Type image/svg+xml*
    }
}
```

When a client goes over one of the panel's rate limits, the bot logs it as an error (in `logs/error-*.log` and on the owner Health page), naming the limiter (`pre-session`, `general`, `session`, `streamdeck`, `auth` or `streamdeck-auth-failure`), the IP, account or hashed key it counted, and the path. It's logged once per client per window, not on every blocked request. A `pre-session` or `general` entry for many users at once, or for the proxy's own address, means the IP limits are catching people who share an address, or `trust proxy` doesn't match your proxy setup.

### Rotating EVENTSUB_TOKEN_SECRET

`EVENTSUB_TOKEN_SECRET` encrypts every stored Twitch OAuth token (the streamers' EventSub tokens and the chat bot's own). While both the new and the previous key are configured, a token is read with the new key and falls back to the previous one, so the key can be changed without anyone reconnecting:

1. Generate a new key: `openssl rand -hex 32`.
2. In `.env`, move the current value to `EVENTSUB_TOKEN_SECRET_PREVIOUS` and put the new one in `EVENTSUB_TOKEN_SECRET`.
3. Make sure no other copy of the bot is running against the database (an old `screen` session, say): one still on the previous key would keep writing tokens under it after this pass. Then restart the bot. On startup it re-encrypts every stored token under the new key and logs `Every stored token is under the active key; EVENTSUB_TOKEN_SECRET_PREVIOUS can now be removed`. Until then, tokens under the previous key keep working.
4. Remove `EVENTSUB_TOKEN_SECRET_PREVIOUS` from `.env` and restart again.

Database backups taken before the rotation (including the `pre-deploy` and nightly dumps) still hold tokens encrypted under the previous key. To restore one later without those streamers (and the bot account) having to reconnect, keep the previous key somewhere separate and safe, and set it as `EVENTSUB_TOKEN_SECRET_PREVIOUS` again when you restore. If you rotated because that key was leaked, keeping it is your call: without it, those accounts reconnect after such a restore, and nothing else is lost.

If startup warns that some token rows changed during re-encryption, restart once more before step 4; don't remove the previous key until the "can now be removed" line appears. If it warns that some tokens can't be decrypted with any configured key, those were written under a key that is no longer in `.env`; the affected streamers (or the bot account, via `/admin/bot-auth`) must reconnect. Never put a key or a decrypted token in a log, an issue or a chat.

Stored tokens keep the same `enc:` format whichever key wrote them, and outside a rotation startup leaves them untouched, so a deploy can always be rolled back without breaking tokens.

During a rotation, avoid rolling back to a build from before `EVENTSUB_TOKEN_SECRET_PREVIOUS` existed. Such a build reads tokens only with `EVENTSUB_TOKEN_SECRET`, so any token not yet re-encrypted under the new key stops working until this build runs again (the previous key is still in `.env`, so nothing is lost). Finish the rotation, up to the "can now be removed" line, before deploying such a build.

### Web Push owner alerts

Owner alerts (the `🔴 … is down` / `✅ … recovered` messages, the startup and shutdown notices) are normally sent as a Discord DM. With Web Push configured they are also sent to the owner's subscribed browsers, so you still hear about an outage when Discord is the thing that's down. Push is on only when `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are all set in `.env`; otherwise nothing changes.

1. Generate a key pair once: `npx web-push generate-vapid-keys`. Put the two keys in `.env` with `VAPID_SUBJECT=mailto:you@example.com`, then restart the bot. Configuring VAPID alone doesn't subscribe any browser: the owner opts in on each one, with **Turn on notifications** on the panel's Health page.
2. Down, recovered and startup alerts go to Discord and push together. The push goes out at once and doesn't wait for Discord, but only the Discord DM counts as delivery: if the DM fails, the bot still retries it and still sends the catch-up report, whatever the push did. The shutdown notice waits for both channels, but only up to the 5 seconds `shutdown()` allows it, so a push that is still pending after that may not arrive before the process exits. A restart's "shutting down" and "back online" pair normally arrives on each channel.
3. A subscription the push service reports as gone (404/410) is dropped from sending at once and its deletion starts right away; if the delete fails, it stays queued and is retried on a later send. A push that fails for another reason is logged, without the endpoint URL, and doesn't affect the Discord DM.
4. On iPhone and iPad, a web push only arrives if the panel has been added to the Home Screen (Share, then Add to Home Screen) and opened from there.

**Rotating the VAPID keys.** Every existing subscription is tied to the public key it was created under, so after a rotation nothing is delivered until the owner subscribes again from each browser. Generate the new pair, replace all three values (or just the keys), restart, then re-subscribe from the Health page in each browser.

### Charity donations (Tiltify)

Set `TILTIFY_CLIENT_ID` and `TILTIFY_CLIENT_SECRET` in `.env` (from an application in the Tiltify developer dashboard) and restart. The bot then reads each enabled campaign once a minute. Without both, the feature is off. Setting up a campaign and announcing donations are still to come (#1758).

### SFX file format

Any format ffmpeg reads will play, but each play of most formats starts an ffmpeg process to decode and re-encode it, which adds a short delay before the sound is heard. A file that's already **48kHz stereo Opus in an `.ogg`, `.opus` or `.webm` file** goes to Discord as it is, with no ffmpeg step, so it starts fastest. To convert one (any other kind of `.ogg`, such as Vorbis or mono Opus, still plays through ffmpeg):

```bash
ffmpeg -i airhorn.mp3 -c:a libopus -b:a 96k -ar 48000 -ac 2 airhorn.ogg
```

A converted file is a new filename, so re-upload it on the SFX page (or update the `sfx.file` row) and remove the old one.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md). Please don't open a public issue for one.

## Licence

No licence: all rights reserved. The code is public to read, but no permission is granted to copy, modify or redistribute it.
