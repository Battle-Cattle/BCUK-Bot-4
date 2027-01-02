# Database Schema

This project targets a MySQL 8 database. The bot creates and upgrades the tables below itself: on every start it applies any file in `migrations/` that the `schema_migrations` table doesn't record yet (see `src/db/migrations.ts` and the README's "Database migrations" section). This file documents the resulting schema; a test checks it lists the same tables and columns the migrations produce.

## General Notes

- MySQL version: 8.x
- Character set: `utf8mb4`
- Discord IDs and other snowflake-style IDs should be stored as `BIGINT` in MySQL and treated as strings in application code.
- Boolean-like columns may be returned by `mysql2` as `Buffer` or numeric values depending on server/driver configuration.
- The `sessions` table is created by a migration like every other table; `express-mysql-session` reads and writes it but no longer creates it.

### Verifying and Enforcing `utf8mb4`

Use these statements to verify the current server and database character-set settings:

```sql
SHOW VARIABLES LIKE 'character_set_%';
SELECT @@character_set_database, @@collation_database;
```

When creating a database or table, explicitly set the character set and collation rather than relying on server defaults. For example:

```sql
CREATE DATABASE your_database
    CHARACTER SET = utf8mb4
    COLLATE = utf8mb4_unicode_ci;

CREATE TABLE example_table (
    id INT NOT NULL AUTO_INCREMENT,
    name VARCHAR(255) NOT NULL,
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

If the database already exists and needs to be aligned with `utf8mb4`, update it explicitly:

```sql
ALTER DATABASE your_database
    CHARACTER SET = utf8mb4
    COLLATE = utf8mb4_unicode_ci;
```

Where needed, existing tables can also be converted individually:

```sql
ALTER TABLE example_table
    CONVERT TO CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;
```

## `sfxtrigger`

Stores top-level sound trigger commands.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGINT` PK | Trigger identifier |
| `trigger_command` | `VARCHAR(...)` | Full command string including prefix, e.g. `!clap` |
| `category_id` | `INT` nullable | FK to `sfxcategory.id` |
| `hidden` | `TINYINT(1)` | Listing-only flag; hidden triggers still work |
| `description` | `VARCHAR(...)` nullable | Optional description |

## `sfx`

Stores sound files associated with a trigger.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Sound row identifier |
| `trigger_id` | `BIGINT` | FK to `sfxtrigger.id` |
| `file` | `VARCHAR(...)` | Filename relative to `SFX_FOLDER` |
| `trigger_command` | `VARCHAR(...)` nullable | Legacy column; not used for routing |
| `weight` | `INT` | Weighted-random selection weight, at least `1` (the panel rejects lower values, and `0006_sfx_weight_at_least_one.sql` raised older rows to `1`) |
| `hidden` | `TINYINT(1)` | Listing-only flag; hidden files still play |
| `category_id` | `INT` nullable | FK to `sfxcategory.id` |

## `sfxcategory`

Stores SFX categories.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Category identifier |
| `name` | `VARCHAR(...)` | Display name |

## `guild`

Registry of every Discord server the bot serves, plus per-guild configuration. Populated automatically by the `guildCreate` handler when the bot is added to a server.

| Column | Type | Notes |
| --- | --- | --- |
| `guild_id` | `BIGINT` PK | Discord guild (server) ID |
| `name` | `VARCHAR(255)` | Display name, synced from Discord |
| `voice_channel_id` | `BIGINT` nullable | Default voice channel for this guild (replaces the `DISCORD_VOICE_CHANNEL_ID` env var) |
| `created_at` | `TIMESTAMP` | When the guild was registered |

## `guild_member`

Per-guild access levels. Replaces the single global `user.access_level` column, which `0008_drop_user_access_level.sql` drops. A user with no row in a given guild is treated as access level `0` (User).

| Column | Type | Notes |
| --- | --- | --- |
| `guild_id` | `BIGINT` | FK to `guild.guild_id` `ON DELETE CASCADE` |
| `discord_id` | `BIGINT` | FK to `user.discord_id` `ON DELETE CASCADE` |
| `access_level` | `INT` | `0=USER`, `1=MOD`, `2=MANAGER`, `3=ADMIN` — scoped to this guild |

Expected constraints:

- Composite primary key `(guild_id, discord_id)`.
- Cross-guild super-admin is expressed by `user.is_owner`, not by a `guild_member` row.

## `user`

Stores web/admin users plus Twitch bot participation state.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` PK | Discord numeric user ID |
| `discord_name` | `VARCHAR(...)` nullable | Last synced display name |
| `is_twitch_bot_enabled` | `BIT(1)` or `TINYINT(1)` | Whether the Twitch bot should join this user's Twitch channel |
| `twitch_name` | `VARCHAR(...)` nullable | Twitch channel name; should be unique when non-null |
| `twitchoauth` | `VARCHAR(...)` nullable | Legacy/optional Twitch auth storage |
| `is_owner` | `TINYINT(1)` | Global super-admin flag. Set manually in the DB only; never settable through the web panel |
| `session_generation` | `INT UNSIGNED` default `0` | Web panel session generation. Copied into each session at login; bumping it ("Sign out other sessions", or removing a passkey) ends every session holding an older value |

Expected constraints and behavior:

- `twitch_name` should use a case-insensitive collation so uniqueness is enforced without case sensitivity.
- Blank Twitch names should be stored as `NULL`, not empty strings.

## `stream_group`

Stores configuration for Twitch announcement groups.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Group identifier |
| `guild_id` | `BIGINT` | FK to `guild.guild_id`; the server this group belongs to |
| `name` | `VARCHAR(...)` | Display name |
| `discord_channel` | `BIGINT` | Channel ID for announcements (must belong to `guild_id`) |
| `live_message` | `TEXT` | Go-live message template |
| `new_game_message` | `TEXT` | Game-change message template |
| `multi_twitch` | `BIT(1)` or `TINYINT(1)` | Enables multitwitch URL field in embeds |
| `delete_old_posts` | `BIT(1)` or `TINYINT(1)` | Delete old announcement on game change instead of editing |

## `streamer`

Stores monitored Twitch streamers and their current Discord post state. Each row maps a Discord user to a stream announcement group. The Twitch channel name is read from the linked `user` row (`user.twitch_name`) rather than stored redundantly.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Streamer row identifier |
| `discord_id` | `BIGINT` UNIQUE | FK to `user.discord_id`; one row per user |
| `group_id` | `INT` | FK to `stream_group.id` |
| `discord_message_id` | `VARCHAR(20)` nullable | ID of the last announcement message |
| `discord_channel_id` | `BIGINT` nullable | Channel where the last message was posted |
| `live_game` | `VARCHAR(255)` nullable | Last seen live game |
| `twitch_user_id` | `VARCHAR(50)` nullable | Twitch numeric user ID (used for EventSub) |
| `eventsub_access_token` | `TEXT` nullable | AES-256-GCM encrypted Twitch broadcaster OAuth access token |
| `eventsub_refresh_token` | `TEXT` nullable | AES-256-GCM encrypted refresh token |
| `eventsub_token_expiry` | `BIGINT` nullable | Token expiry as Unix milliseconds |
| `eventsub_token_scopes` | `TEXT` nullable | OAuth scopes Twitch granted on the stored token, space-separated and sorted. `NULL` means not known yet (never "no scopes"); cleared with the token |
| `pause_rewards_offline` | `TINYINT(1)` | Master switch for pausing the streamer's channel point rewards while their stream is offline (`reward_offline_pause`). Defaults to `0`, so nothing is paused until it is turned on |
| `welcome_enabled` | `TINYINT(1)` | Master switch for custom welcome messages (`viewer_welcome_message`). Defaults to `0` |
| `welcome_reward_id` | `VARCHAR(255)` nullable | Twitch reward UUID of the channel point reward that sets a welcome message, kept while welcomes are off; `NULL` when none has been created |
| `welcome_twitch_user_id` | `VARCHAR(50)` nullable | Twitch account the welcomes belong to; unlike `twitch_user_id` it survives a disconnect. Connecting a different account deletes the streamer's welcomes and switches them off. `NULL` when none is recorded yet |

Expected constraints:

- `UNIQUE KEY uq_streamer_discord_id (discord_id)` — enforces one stream group per user.
- `FOREIGN KEY (discord_id) REFERENCES user(discord_id) ON DELETE CASCADE` — removing a user automatically removes their streamer row.
- `FOREIGN KEY (group_id) REFERENCES stream_group(id)` — group must exist.

## `welcome_reward_account`

The welcome message reward of each Twitch account a streamer has had welcomes on. Kept through a disconnect and an account change, so a reward that couldn't be hidden is still known and going back to an account reuses its reward.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` PK | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_user_id` | `VARCHAR(50)` PK | Twitch account the reward is on |
| `reward_id` | `VARCHAR(255)` | Twitch reward UUID |
| `maybe_live` | `TINYINT(1)` | 1 from just before the bot shows the reward until hiding it, or its removal from Twitch, is confirmed. The streamer can also dismiss it. Defaults to `0` |

## `twitch_bot_chat_token`

Single global row (`id` pinned to 1) holding the refreshing OAuth token for the bot's own Twitch chat account — see issue #550. Distinct from `streamer.eventsub_*` above: those are per-streamer broadcaster tokens used for EventSub, one row per streamer; this is one bot-wide credential for the account the chat bot itself logs in as, so it doesn't fit the per-streamer `streamer` table.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `TINYINT` PK | Always `1` — singleton row |
| `twitch_user_id` | `VARCHAR(50)` nullable | Twitch numeric user ID of the connected bot account |
| `access_token` | `TEXT` nullable | AES-256-GCM encrypted OAuth access token |
| `refresh_token` | `TEXT` nullable | AES-256-GCM encrypted refresh token |
| `token_expiry` | `BIGINT` nullable | Token expiry as Unix milliseconds |
| `connection_id` | `BIGINT` | Increments on every save (initial connect or reconnect, same account or not); used as the compare-and-swap key so a write from a superseded in-process auth provider is dropped instead of clobbering a newer connection — see `src/twitch/twitchBot.ts` |
| `attempt_started_at` | `BIGINT` nullable | Unix milliseconds; when the OAuth connect flow that produced the current row was *initiated* (not when its callback completed). Orders two independently-completing OAuth callbacks so the most recently *started* attempt always wins the row, regardless of which callback's network round trip finishes first — see `saveBotChatTokenIfLatestAttempt()` in `src/db/twitchBotAuth.ts` |

Expected constraints:

- `CONSTRAINT chk_twitch_bot_chat_token_singleton CHECK (id = 1)` — enforces exactly one row.

Connected/reconnected via the owner-only `/admin/bot-auth` web flow, not manually.

## `streamer_event_config`

Per-streamer EventSub notification message configuration. Applied once the streamer has connected their Twitch OAuth token.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` PK | FK to `streamer.id` ON DELETE CASCADE |
| `follow_enabled` | `TINYINT(1)` | Whether follow notifications are sent |
| `follow_message` | `VARCHAR(500)` | Message template for follows |
| `sub_enabled` | `TINYINT(1)` | Whether sub/resub/giftsub notifications are sent |
| `sub_message` | `VARCHAR(500)` | New sub message template |
| `resub_message` | `VARCHAR(500)` | Resub message template |
| `giftsub_message` | `VARCHAR(500)` | Gift sub message template |
| `raid_enabled` | `TINYINT(1)` | Whether raid notifications are sent |
| `raid_message` | `VARCHAR(500)` | Raid message template |
| `raid_shoutout_enabled` | `TINYINT(1)` | Whether an automatic `!so`-style shoutout is sent for the raiding channel. Independent of `raid_enabled` — either, both, or neither may be on. |

## `streamer_event_log`

Live activity log for the dashboard's "Recent Events" feed: follows, subs, raids, and channel-point redemptions on a connected Twitch channel. Bounded to roughly the largest range the dashboard displays — `recordStreamerEvent()` prunes each streamer down to their most recent 200 rows on every insert, so this never grows unbounded.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `event_type` | `ENUM('follow','sub','resub','giftsub','raid','redemption','raffle_payout_failed')` | `raffle_payout_failed` is a raffle winner whose points couldn't be added (see `raffle_payout`); dashboard only, never sent to the companion app |
| `display_name` | `VARCHAR(255)` | The acting Twitch viewer's display name |
| `detail` | `VARCHAR(500)` NULL | Short additional context (e.g. raid viewer count, redeemed reward name) |
| `redemption_id` | `VARCHAR(64)` NULL, UNIQUE | Twitch's own redemption id, set only for `redemption` rows. Lets a retried `INSERT` for the same physical redemption (see `handleRedemption`'s dedup pending/handled lifecycle) collide on the unique index instead of creating a duplicate row. `NULL` for the other five event types, which have no equivalent id — a `UNIQUE` index permits any number of `NULL`s |
| `occurred_at` | `DATETIME` | Defaults to `CURRENT_TIMESTAMP` |

## `redemption_handled`

Durable per-redemption progress for `handleRedemption`. The in-memory dedup cache only remembers a redemption for 10 minutes, but EventSub reconciliation can replay redemptions up to `MAX_CURSOR_LAG_MS` (1 hour) back. This table lets a retry or replay skip every effect that already ran, so a redemption's dashboard row and dynamic-pricing increment are applied exactly once. The overlay video and companion notification aren't tracked. `handled_at` is written just before they're sent, so a retry never replays them. Rows are pruned by age (`REDEMPTION_LEDGER_RETENTION_MS`, 6 hours) from the reconciliation tick.

| Column | Type | Notes |
| --- | --- | --- |
| `redemption_id` | `VARCHAR(64)` PK | Twitch's own redemption id |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `dashboard_recorded` | `TINYINT(1)` | 1 once the redemption's `streamer_event_log` row was recorded |
| `pricing_applied` | `TINYINT(1)` | 1 once its dynamic-pricing increment was applied. Written in the same transaction as the `reward_pricing` update (`recordPricingUpdate`), and checked inside the reward's pricing queue, so a retry never applies pricing twice |
| `welcome_verdict` | `ENUM('accepted','refunded')` NULL | What was decided about a welcome message redemption, written before anything acts on it so a retry reaches the same verdict. `NULL` for other rewards |
| `handled_at` | `DATETIME` NULL | Set once every required effect succeeded. The redemption is then skipped entirely |
| `created_at` | `DATETIME` | Defaults to `CURRENT_TIMESTAMP`. The prune key (`idx_redemption_handled_created`) |

## `reward_companion_confirmation`

Channel-point rewards that wait for the streamer's companion app to confirm it ran the reward's actions (toggled per reward on the Channel Points page). A row means "on"; no row means "off". Twitch can only refund a redemption that is still `UNFULFILLED`, of a reward this app created, so turning it on also stops the reward skipping the request queue.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE. Part of the PK |
| `twitch_reward_id` | `VARCHAR(255)` | Twitch reward UUID. Part of the PK |
| `created_at` | `TIMESTAMP` | Defaults to `CURRENT_TIMESTAMP` |

## `reward_offline_pause`

The bot's ledger for pausing channel point rewards while a stream is offline (`src/twitch/rewardOfflinePause.ts`; rows are written only while a streamer has `streamer.pause_rewards_offline` on, but outlive the switch until the rewards are unpaused). A reward is paused with Twitch's `is_paused`, not `is_enabled`, so a reward the streamer disabled is never paused by the bot. A reward the streamer paused themselves is skipped too, unless the bot had already paused it: the next unpause then lifts it. `paused_by_bot` is written before the Twitch call and cleared once the reward is unpaused, so a restart can unpause exactly the rewards the bot paused. A row for a reward with `paused_by_bot = 0` only records the streamer's per-reward opt-out.

Removing, disconnecting or replacing a streamer tries to unpause first. The change goes ahead even if that fails or times out: the bot logs the reward ids still paused, to be unpaused by hand in the Twitch dashboard. Connecting a different Twitch account over a connected one drops the old account's rows, unless the ids still paused couldn't be logged; after a disconnect they stay until a later pass for the new account drops them. Before restoring a backup or dropping this table, unpause what it holds: see "Restoring" in the README.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE. Part of the PK |
| `twitch_reward_id` | `VARCHAR(255)` | Twitch reward UUID. Part of the PK |
| `opted_out` | `TINYINT(1)` | `1` when the streamer excluded this reward from being paused. Defaults to `0` |
| `paused_by_bot` | `TINYINT(1)` | `1` while the bot has this reward paused (or is about to). Defaults to `0` |
| `paused_at` | `TIMESTAMP` nullable | When the bot paused it; `NULL` when it isn't paused |

## `viewer_welcome_message`

The welcome each viewer set with channel points, one per viewer per streamer, posted on their first chat message of a stream while `streamer.welcome_enabled` is on. A redemption replaces the row only when it is newer than the one that set it. Removing a message sets `message` to `NULL` and keeps the row, so a replayed redemption can't restore it and the viewer isn't welcomed twice in a stream.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE. Part of the PK |
| `twitch_user_id` | `VARCHAR(50)` | The viewer's Twitch numeric user ID. Part of the PK |
| `twitch_login` | `VARCHAR(50)` | The viewer's login when they last redeemed |
| `display_name` | `VARCHAR(100)` | The viewer's display name when they last redeemed |
| `message` | `VARCHAR(500)` nullable | The welcome to post; `NULL` once removed |
| `set_redeemed_at_ms` | `BIGINT` | When the redemption that set the row was made, as Unix milliseconds |
| `updated_by` | `ENUM('viewer','streamer')` | Who last changed the message. Defaults to `viewer` |
| `updated_at` | `TIMESTAMP` | When the message was last changed |
| `last_welcomed_stream_started_at` | `DATETIME` nullable | Start time of the last stream the viewer was welcomed on; `NULL` until the first. A claim given back because nothing was sent leaves it one second before that stream's start |
| `welcome_claim_token` | `CHAR(36)` nullable | Random ID of the claim that last took this viewer's welcome; giving a claim back must match it. `NULL` before the first claim and after one is given back |

## `redemption_companion_ack`

One row per redemption of a `reward_companion_confirmation` reward, written by `handleRedemption` as a required effect after the dynamic-pricing increment. It's the ledger that makes the fulfil-or-refund decision happen exactly once. The companion app acknowledges over `POST /api/companion/rewards/ack`: success marks the row `fulfilled` and asks Twitch to mark the redemption `FULFILLED` (a failed call is retried, up to 3 attempts 30s apart; if every attempt fails the row stays `fulfilled`, the viewer is never refunded, and the redemption is left in the streamer's request queue for manual recovery). A failure, no companion app connected, or no acknowledgement within 3 minutes (`REDEMPTION_ACK_TIMEOUT_MS`) claims the row as `refunding`, asks Twitch to mark the redemption `CANCELED`, refunding the viewer, then moves it to `refunded` and takes its increment back off the reward's dynamic price; a transient Twitch error puts a freshly claimed row back to `pending` for a retry (a row recovered from `refunding` stays `refunding`), and a permanent refusal (see `status`) leaves it `refund_failed`: the viewer isn't refunded, though the price increment is still taken back off.

| Column | Type | Notes |
| --- | --- | --- |
| `redemption_id` | `VARCHAR(64)` PK | Twitch's own redemption id; sent as the companion event's `id` |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_reward_id` | `VARCHAR(255)` | Twitch reward UUID |
| `reward_title` | `VARCHAR(255)` | The reward's title when redeemed, for logs and the refund chat notice |
| `user_login` | `VARCHAR(64)` | The viewer's Twitch login |
| `status` | `ENUM('pending','fulfilled','refunded','refund_failed','refunding')` | `pending` while waiting for the companion app. `refunding` from the moment a refund is claimed until Twitch has answered (a crash in between leaves the row here for the startup sweep). `refund_failed` when Twitch refused the refund for good (no usable token, the reward wasn't created by this app, or the redemption is no longer unfulfilled) |
| `refund_reason` | `VARCHAR(64)` nullable | `no_companion`, `companion_error`, `no_ack` or `restart` |
| `error_message` | `VARCHAR(255)` nullable | Error text the companion app reported, or why Twitch refused the refund |
| `redeemed_at_ms` | `BIGINT` | Epoch ms the redemption was handled — a refund removes only the share of its pricing increment that hasn't decayed since |
| `created_at` | `TIMESTAMP` | Defaults to `CURRENT_TIMESTAMP` |
| `resolved_at` | `TIMESTAMP` nullable | When the row reached a final status (`fulfilled`, `refunded` or `refund_failed`); empty while `pending` or `refunding`. The prune key (`idx_redemption_companion_ack_resolved`) |

Expected constraints and behavior:

- A `pending` row is claimed in one transaction (`SELECT … FOR UPDATE`, then the `UPDATE`), so a late acknowledgement and a timeout can't both act and a failed read-back rolls the claim back. A transient Twitch failure puts a freshly claimed row back to `pending` for a retry; a row recovered from `refunding` stays `refunding` and is retried in recovery mode.
- Rows still `pending` at startup are refunded (`restart`); the acknowledgement timers live in memory. A row left `refunding` (a crash between the claim and Twitch's answer) is claimed again by the same sweep, keeping its refund reason; for such a row a Twitch "not found / no longer unfulfilled" answer counts as already refunded, since the first attempt may have reached Twitch; a row that was still `pending` gets `refund_failed` on that answer instead. A transient Twitch error puts a freshly claimed row back to `pending` keeping its refund reason and error text; a row recovered from `refunding` stays `refunding`, so its retry (also a recovery) still counts a 404 as refunded.
- Resolved rows are pruned by age (`REDEMPTION_LEDGER_RETENTION_MS`, 6 hours) from the reconciliation tick; `pending` and `refunding` rows are never pruned.

## `reward_pricing`

Dynamic Channel Point Pricing: per-reward config and demand state. Independent of `overlay_reward` — a reward can have dynamic pricing without overlay videos and vice versa. Optional/opt-in per reward via `enabled`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_reward_id` | `VARCHAR(255)` | Twitch reward UUID; unique per `(streamer_id, twitch_reward_id)` |
| `enabled` | `TINYINT(1)` | Whether dynamic pricing is active for this reward |
| `base_cost` | `INT` | Minimum price |
| `cooldown_seconds` | `INT` | Mirrors the reward's own Twitch global cooldown (or a fallback default when it has none) — kept in sync automatically, not directly editable |
| `max_multiplier` | `DECIMAL(6,3)` | Max price = `base_cost * (1 + max_multiplier)` |
| `curve` | `DECIMAL(5,3)` | Exponent controlling how aggressively price rises with demand |
| `round_to_nearest` | `INT` | Rounds the computed price to the nearest multiple of this many points (`0`, `5`, or `10`); `0` disables rounding |
| `demand` | `DECIMAL(9,6)` | Current demand, in `[0,1]` |
| `demand_updated_at` | `BIGINT` | Epoch ms the `demand` value was last computed as of |
| `last_pushed_cost` | `INT` NULL | Last cost actually pushed to Twitch; used to skip redundant Helix calls |
| `last_redemption_id` | `VARCHAR(64)` NULL | Twitch's own id of the last redemption whose increment was applied to `demand` — the idempotency guard `syncRewardPrice` checks before applying another increment, so a retried redemption (see `handleRedemption`'s dedup pending/handled lifecycle) can't double-apply. Untouched by decay-only ticks. `NULL` until this reward's first redemption-driven sync |
| `twitch_unsupported` | `TINYINT(1)` | Set (and `enabled` forced to 0) when Twitch returns 403 — the reward was created outside this app and can never be managed by it |

## `reward_pricing_settings`

One row per streamer — their own decay half-life and time-to-max-demand multiplier, shared by every one of their `reward_pricing` rows. The redemption increment isn't stored here; it's derived per-reward from the reward's own `cooldown_seconds` plus these two settings.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` PK | FK to `streamer.id` ON DELETE CASCADE |
| `half_life_seconds` | `INT` | Fixed seconds of inactivity for demand to halve — independent of any reward's cooldown |
| `time_to_max_multiplier` | `DECIMAL(6,3)` | Redemptions at a reward's own cooldown frequency reach 100% demand after this many half-lives |

## `reward_pricing_history`

Time-series log of computed price/demand per reward, powering the price history graph on `/channel-points`. Bounded to roughly the largest selectable time range (24h) — `recordPricingHistory()` prunes older rows for the same reward on every insert, so this table never grows unbounded.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `reward_pricing_id` | `INT` | FK to `reward_pricing.id` ON DELETE CASCADE |
| `recorded_at` | `BIGINT` | Epoch ms this point was recorded at |
| `cost` | `INT` | Computed price at `recorded_at` |
| `demand` | `DECIMAL(9,6)` | Demand at `recorded_at`, in `[0,1]` |

## `loyalty_points`

Per-streamer viewer currency: one row per (streamer, Twitch viewer), earned passively by chatting
(and via sub/resub/gift-sub bonuses), spent via `!gamble`. Named `loyalty_points` rather than
`channel_points` to avoid colliding with the unrelated existing Twitch Channel Points
reward-pricing feature (`reward_pricing` / `channelPointsAdmin.ts`).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_username` | `VARCHAR(64)` | Viewer's Twitch login |
| `balance` | `INT` | Current points balance; clamped to `>= 0` by both the app's upsert logic and a `CHECK` constraint |
| `updated_at` | `TIMESTAMP` | |

Expected constraints:

- `UNIQUE KEY uq_loyalty_points (streamer_id, twitch_username)` — one balance row per viewer per streamer.
- `KEY idx_loyalty_points_leaderboard (streamer_id, balance DESC)` — accelerates the `!points leaderboard` / web leaderboard query.

## `raffle_payout`

One row per raffle winner: the ledger that makes each winner's credit happen at most once. A draw writes its winners' rows (one shared `raffle_id`) before crediting anyone; each credit then locks its row and, only if `paid_at` is still `NULL`, adds `amount` to the winner's `loyalty_points` balance and sets `paid_at` in the same transaction. A retry after an ambiguous commit therefore finds the row paid and doesn't credit twice. A failed credit is retried twice (1s, then 3s later), or not at all once shutdown has begun. After the last failed attempt the row is read back with a locking read (`FOR SHARE`, waiting at most 5s), since that attempt may have committed with its reply lost, or still be finishing on the server: a paid row counts as paid. A row still unpaid is a winner chat was told wasn't paid (or, if it couldn't be read, may not have been), and the streamer's dashboard shows a `raffle_payout_failed` event for it.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGINT` PK, auto-increment | |
| `raffle_id` | `CHAR(36)` | UUID of the draw, shared by its winners' rows |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_username` | `VARCHAR(64)` | The winner's Twitch login |
| `amount` | `INT` | Points owed; `CHECK (amount > 0)` |
| `created_at` | `TIMESTAMP` | When the draw recorded the row |
| `paid_at` | `TIMESTAMP` nullable | Set in the same transaction as the credit; `NULL` while unpaid |

Expected constraints:

- `UNIQUE KEY uq_raffle_payout_winner (raffle_id, twitch_username)` — one row per winner per draw.
- `KEY idx_raffle_payout_streamer (streamer_id, created_at)`.

## `loyalty_points_config`

Per-streamer configuration for `loyalty_points` earn rates, and the opt-in switch for the whole
feature. Loyalty Points is off by default: a missing row, or a row with `enabled = 0`, means no
points are earned or spendable on that streamer's channel. A streamer must explicitly save a
config row with `enabled = 1` (via the web panel, which only allows this once the streamer has a
linked Twitch account, the Twitch chat bot enabled, and is already a monitored streamer) before
any viewer activity on their channel starts earning points.

The four rate columns have no DB-level default: every write sets them, and a streamer without a
row gets the app defaults from `src/shared/loyaltyPointsDefaults.ts`, the only place they're
defined.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` PK | FK to `streamer.id` ON DELETE CASCADE |
| `enabled` | `TINYINT(1)` | Opt-in switch; `0` (the default) means the feature is off for this streamer |
| `points_per_message` | `INT` | Points awarded per chat message, subject to `cooldown_seconds` |
| `cooldown_seconds` | `INT` | Minimum seconds between chat-earn awards for the same viewer; also the length of the separate `!gamble` cooldown (tracked independently, so chatting never blocks a bet) |
| `points_per_sub` | `INT` | Awarded on a sub or resub |
| `points_per_gift_sub` | `INT` | Multiplied by the gift count and awarded to the gifter (not the recipients) |
| `updated_at` | `TIMESTAMP` | |

## `loyalty_points_exclusion`

Per-streamer list of accounts — in practice, chat bots such as a channel's own bot or a chat game
bot — excluded from loyalty points. An excluded account earns nothing on that streamer's channel
(chat messages, subs/resubs and gift subs are all skipped), can't use `!gamble`, and is hidden from both the web and
`!points leaderboard` leaderboards. Its `loyalty_points` row is left untouched, so removing the
exclusion restores its previous balance. Managed from the leaderboard's "Exclude bot" button on the
`/loyalty-points` web page.

| Column | Type | Notes |
| --- | --- | --- |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_username` | `VARCHAR(64)` | Excluded Twitch login, stored lowercased to match `loyalty_points.twitch_username` |
| `created_at` | `TIMESTAMP` | |

Expected constraints:

- `PRIMARY KEY (streamer_id, twitch_username)` — one row per excluded account per streamer.

## `custom_command`

Stores custom text commands managed through the admin panel. This is a **global catalog** shared across all guilds (no `guild_id`); per-guild deviations (disable / output override) live in `guild_command_override`. On Discord, every catalog command is enabled by default in every guild.

| Column | Type | Notes |
| --- | --- | --- |
| `command_id` | `INT UNSIGNED` PK | Command identifier |
| `trigger_string` | `VARCHAR(255)` | Full command token including prefix; application normalizes this to lowercase |
| `output` | `TEXT` | Response text |
| `is_discord_enabled` | `TINYINT(1)` | Whether the command is enabled for Discord-side usage |
| `is_multi_twitch` | `TINYINT(1)` | Whether the command is a multi-Twitch broadcast command: when triggered, its output goes to every channel in the sender's active multi-Twitch group that also has the command. Like any command, it only fires on the channels of streamers it's assigned to (`twitch_user_commands`), so a streamer opts out by unassigning |

Recommended index (run once):

```sql
CREATE INDEX idx_cc_trigger ON custom_command(trigger_string);
```

This index accelerates the per-message trigger lookups that scan `trigger_string` on every incoming chat message.

Expected constraints and behavior:

- `trigger_string` is **not** globally unique by design; the same trigger can exist on different Twitch channels.
- `trigger_string` should be stored as a single token only, including prefix, for example `!hello`.
- The application lowercases `trigger_string` before persistence so it matches runtime command lookup behavior.

Deployment note:

- Do **not** enforce a global UNIQUE constraint on `custom_command.trigger_string`; it would block valid per-channel command reuse.
- **Shared command namespace:** The application treats the union of `custom_command.trigger_string`, `counter.trigger_command`, and `counter.check_command` as a single shared command namespace. The `isAnyCommandTakenAcrossTables()` function in `src/db.ts` validates that new custom commands do not collide with existing counter commands before writing. This check is wrapped in a serialized advisory lock (`runSerializedCommandWrite()`) to prevent race conditions.
- **Channel-scoped uniqueness:** Twitch command conflicts are validated in application logic using command assignments and channel context (including multi-Twitch behavior) rather than a single table-level UNIQUE key.
- If `uq_custom_command_trigger_string` was added previously, drop it to restore channel-scoped behavior:

```sql
ALTER TABLE custom_command
    DROP INDEX uq_custom_command_trigger_string;
```

## `guild_command_override`

Sparse per-guild overlay on the **global** `custom_command` catalog. Every catalog command is enabled on Discord by default; a row here exists only where a guild has deviated.

| Column | Type | Notes |
| --- | --- | --- |
| `guild_id` | `BIGINT` | FK to `guild.guild_id` `ON DELETE CASCADE` |
| `command_id` | `INT UNSIGNED` | FK to `custom_command.command_id` `ON DELETE CASCADE` |
| `is_disabled` | `TINYINT(1)` | When `1`, the command does not fire on Discord in this guild |
| `output` | `TEXT` nullable | Per-guild replacement output; `NULL` means use the catalog `output` |

Resolution for a Discord message in a guild: load the global catalog command, then apply the `(guild_id, command_id)` override if present (`is_disabled = 1` ⇒ no fire; non-null `output` ⇒ replace text). **Twitch routing ignores this table** — Twitch chat has no Discord-guild context.

Expected constraints:

- Composite primary key `(guild_id, command_id)`.
- Both foreign keys use `ON DELETE CASCADE`, so deleting a catalog command or a guild removes its override rows.

## `overlay_video`

Videos a streamer has uploaded for the channel-point video overlay.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `name` | `VARCHAR(255)` | Display name shown in the overlay admin page |
| `filename` | `VARCHAR(255)` | Stored file name, a random UUID plus extension; served without auth, so the name is what keeps it unguessable |
| `created_at` | `TIMESTAMP` | Defaults to `CURRENT_TIMESTAMP` |
| `library_entry_id` | `INT` nullable | FK to `overlay_video_library.id` ON DELETE SET NULL; the public library entry this video was imported from. Provenance only: removing the entry keeps the copy |

Expected behavior:

- Deletes are scoped by `streamer_id`, and `deleteVideo` returns the row's `filename` so the caller can remove the file from disk.
- An imported video is an ordinary row with its own file, like an upload; nothing depends on `library_entry_id`.

## `overlay_video_library`

The public overlay video library: videos streamers have added for every streamer to browse and import as their own `overlay_video` copies. Each entry has its own file in `<videoFolder>/library/`, independent of the contributor's video. Only an Admin removes an entry.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK auto-increment | |
| `name` | `VARCHAR(255)` | Copied from the contributor's `overlay_video.name` when added |
| `filename` | `VARCHAR(255)` | The library's own stored file name, a random UUID plus extension |
| `contributor_streamer_id` | `INT` nullable | FK to `streamer.id` ON DELETE SET NULL; who added it. `NULL` once that streamer row is gone (shown as unknown) |
| `source_video_id` | `INT` nullable | FK to `overlay_video.id` ON DELETE SET NULL; the video it was added from. `NULL` once the contributor deletes that video, and the entry stays |
| `created_at` | `TIMESTAMP` | Defaults to `CURRENT_TIMESTAMP` |

Expected constraints and behavior:

- `UNIQUE KEY uq_overlay_video_library_filename (filename)` and `UNIQUE KEY uq_overlay_video_library_source (source_video_id)`; the latter stops the same video being added twice while it exists.
- Adding checks, in one transaction, that the streamer owns the source video. Removing is not streamer-scoped (the route is Admin only) and returns the row's `filename` for disk cleanup; copies streamers imported are kept.

## `shared_overlay_video`

Videos for the shared video overlay (#917): one list for every streamer who has added the shared overlay as a browser source. Managed by Manager+. Files live in `<OVERLAY_FOLDER>/shared/`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK auto-increment | |
| `name` | `VARCHAR(255)` | Display name |
| `filename` | `VARCHAR(255)` | Stored file name, new for every upload and never reused, so a URL always means the same file |
| `content_sha256` | `CHAR(64)`, `ascii_bin`, nullable | Lowercase hex SHA-256 of the stored WebM after transcoding (#1158). `NULL` means unknown: rows from before the column existed stay `NULL` until the back-fill (#1160) records them |
| `size_bytes` | `INT UNSIGNED` nullable | Byte size of that same file (at most 4294967295, just under 4 GiB; not a BIGINT, so mysql2 returns a number). `NULL` means unknown, as for `content_sha256` |
| `uploaded_by` | `BIGINT` nullable | FK to `user.discord_id` ON DELETE SET NULL; provenance only |
| `enabled` | `BOOLEAN` | Defaults to true; only enabled videos are offered to overlays and the Stream Deck |
| `created_at` | `TIMESTAMP` | Defaults to `CURRENT_TIMESTAMP` |

Expected constraints:

- `UNIQUE KEY uq_shared_overlay_video_filename (filename)`. Removing returns the row's `filename` for disk cleanup.

## `overlay_reward`

A streamer's Twitch channel-point rewards that trigger overlay videos. Independent of `reward_pricing`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `twitch_reward_id` | `VARCHAR(255)` | Twitch's reward ID |

Expected constraints:

- `UNIQUE KEY uq_reward (streamer_id, twitch_reward_id)`.

## `overlay_reward_video`

Join table assigning videos to an overlay reward. A reward can have several videos, and one is picked at random by `weight` when it is redeemed (same pattern as SFX).

| Column | Type | Notes |
| --- | --- | --- |
| `reward_id` | `INT` | FK to `overlay_reward.id` ON DELETE CASCADE |
| `video_id` | `INT` | FK to `overlay_video.id` ON DELETE CASCADE |
| `weight` | `INT` | Relative pick weight; defaults to 1, and the app clamps it to at least 1 |

Expected constraints and behavior:

- `PRIMARY KEY (reward_id, video_id)`.
- Saving a reward's videos replaces all its rows in one transaction, and only accepts video IDs owned by the same streamer.

## `alert_config`

Per-streamer, per-event-type configuration for the customisable alerts overlay (a browser-source SSE overlay separate from the existing channel-point video overlay).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `event_type` | `ENUM('follow','sub','resub','giftsub','raid')` | Which Twitch EventSub event this row configures |
| `enabled` | `TINYINT(1)` | Whether the browser-source alert fires for this event type |
| `message_template` | `VARCHAR(500)` | On-screen text template; supports the same `{placeholder}` syntax (via `fillTemplate`) as the existing chat-message templates in `streamer_event_config` |
| `image_filename` | `VARCHAR(255)` nullable | Uploaded image/GIF filename, relative to `ALERT_ASSETS_FOLDER/<streamer_id>/` |
| `sound_filename` | `VARCHAR(255)` nullable | Uploaded sound filename, relative to `ALERT_ASSETS_FOLDER/<streamer_id>/` |
| `duration_ms` | `INT` | How long the alert stays on screen before being dismissed |
| `text_animation` | `ENUM('none','wave','pulse','glitch','shake','rainbow','flicker','tilt','bounce-in','typewriter')` | On-screen text animation style applied to the message |

Expected constraints:

- `UNIQUE KEY uq_alert_config (streamer_id, event_type)` — one row per streamer per event type.
- Independent of `streamer_event_config` (Twitch chat messages) and `overlay_reward`/`overlay_video` (channel-point video overlay) — a streamer may enable an alert for an event type without enabling the corresponding chat message, or vice versa.

## `advanced_command`

A streamer's own "advanced command". Unlike `custom_command`, it belongs to one streamer, is never shared or assigned, and is managed by that streamer on the `/advanced-commands` page. A viewer fires it from Twitch chat by its trigger, paying loyalty points; the streamer fires it free from their Stream Deck. When it fires it can post a chat reply, play an overlay video, show an alerts-overlay alert, and send an `advanced_command` event to the streamer's companion app.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `name` | `VARCHAR(64)` | Display name; companion-app mappings match on it |
| `trigger_string` | `VARCHAR(255)` nullable | Full prefixed chat trigger (e.g. `!hydrate`), lowercased; `NULL` makes the command Stream Deck only |
| `is_enabled` | `TINYINT(1)` | Disabled commands fire from neither chat nor the Stream Deck |
| `response` | `TEXT` nullable | Optional chat reply; `{user}`, `{args}`, `{arg}`, `{cost}` and `{balance}` placeholders (via `fillTemplate`) |
| `point_cost` | `INT` | Base loyalty-point cost; `0` is free |
| `price_step` | `INT` | Added to the cost for each use earlier in the same stream; `0` keeps the price fixed |
| `max_cost` | `INT` nullable | Upper bound on the escalating cost; `NULL` is unbounded |
| `global_cooldown_seconds` | `INT` | Channel-wide cooldown between chat uses; `0` disables it |
| `user_cooldown_seconds` | `INT` | Per-viewer cooldown between chat uses; `0` disables it |
| `min_role` | `ENUM('everyone','subscriber','vip','moderator')` | Lowest chat role allowed to use it; the broadcaster always can |
| `live_only` | `TINYINT(1)` | When `1`, chat uses are refused while the channel is offline |
| `max_uses_per_stream` | `INT` nullable | Cap on chat uses per stream; `NULL` is unlimited |
| `max_uses_per_user_per_stream` | `INT` nullable | Cap on one viewer's chat uses per stream; `NULL` is unlimited |
| `companion_enabled` | `TINYINT(1)` | When `1`, each use is pushed to the companion app, which must acknowledge it or the viewer is refunded |
| `created_at` | `TIMESTAMP` | |
| `updated_at` | `TIMESTAMP` | `ON UPDATE CURRENT_TIMESTAMP` |

Expected constraints and behavior:

- `UNIQUE KEY uq_advanced_command_name (streamer_id, name)` and `UNIQUE KEY uq_advanced_command_trigger (streamer_id, trigger_string)`.
- Named `CHECK`s keep the costs, cooldowns and caps non-negative (caps positive when set) and `max_cost >= point_cost`.
- Triggers share the command namespace: a trigger can't be a built-in command, and custom command, counter and advanced command triggers can't collide (see `commandWriteGuard.ts`).
- Stream Deck triggers skip the cost, cooldowns, role, live-only and caps.

## `advanced_command_param`

Key/value parameters sent in an advanced command's companion event (`parameters`), so one companion-app action can be driven by different values per command.

| Column | Type | Notes |
| --- | --- | --- |
| `command_id` | `INT` | FK to `advanced_command.id` ON DELETE CASCADE |
| `param_key` | `VARCHAR(32)` | Parameter name; letters, digits, `_` and `-` |
| `param_value` | `VARCHAR(255)` | Parameter value |

Expected constraints and behavior:

- `PRIMARY KEY (command_id, param_key)`.
- The app allows at most 10 parameters per command and replaces them all in one transaction when saving.

## `advanced_command_video`

Overlay videos an advanced command plays in the video-overlay browser source. One is picked at random by `weight` per use, the same as `overlay_reward_video`.

| Column | Type | Notes |
| --- | --- | --- |
| `command_id` | `INT` | FK to `advanced_command.id` ON DELETE CASCADE |
| `video_id` | `INT` | FK to `overlay_video.id` ON DELETE CASCADE |
| `weight` | `INT` | Relative pick weight; defaults to 1, and the app clamps it to at least 1 |

Expected constraints and behavior:

- `PRIMARY KEY (command_id, video_id)`.
- Saving replaces all a command's rows in one transaction, and only accepts video IDs owned by the same streamer.

## `advanced_command_alert`

Optional alerts-overlay alert an advanced command shows. Same fields and asset folder as `alert_config`; no row means no alert.

| Column | Type | Notes |
| --- | --- | --- |
| `command_id` | `INT` PK | FK to `advanced_command.id` ON DELETE CASCADE |
| `message_template` | `VARCHAR(500)` | On-screen text; same placeholders as the command's chat `response` |
| `image_filename` | `VARCHAR(255)` nullable | Uploaded image/GIF filename, relative to `ALERT_ASSETS_FOLDER/<streamer_id>/` |
| `sound_filename` | `VARCHAR(255)` nullable | Uploaded sound filename, relative to `ALERT_ASSETS_FOLDER/<streamer_id>/` |
| `duration_ms` | `INT` | How long the alert stays on screen; `CHECK (duration_ms > 0)` |
| `text_animation` | `ENUM('none','wave','pulse','glitch','shake','rainbow','flicker','tilt','bounce-in','typewriter')` | On-screen text animation style |

## `advanced_command_usage`

One row per advanced command use. It's the streamer's usage log, the count behind per-stream caps and escalating prices, and the ledger that makes companion refunds happen exactly once.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGINT` PK, auto-increment | |
| `event_id` | `CHAR(36)` | UUID sent as the companion event's `id`; the companion app acknowledges by it |
| `command_id` | `INT` nullable | FK to `advanced_command.id` ON DELETE SET NULL, so the log outlives the command |
| `streamer_id` | `INT` | FK to `streamer.id` ON DELETE CASCADE |
| `command_name` | `VARCHAR(64)` | The command's name when it was used |
| `source` | `ENUM('chat','streamdeck')` | Where the use came from |
| `twitch_username` | `VARCHAR(64)` nullable | The viewer's Twitch login; `NULL` for Stream Deck uses |
| `points_spent` | `INT` | Points debited; `0` for free and Stream Deck uses |
| `stream_started_at` | `DATETIME` nullable | Start time of the live stream the use happened in; `NULL` when offline |
| `status` | `ENUM('pending','succeeded','refunded','no_ack_needed')` | `pending` while waiting for the companion app's acknowledgement |
| `refund_reason` | `VARCHAR(64)` nullable | `no_companion`, `companion_error`, `no_ack` or `restart` |
| `error_message` | `VARCHAR(255)` nullable | Error text the companion app reported, if any |
| `triggered_at` | `TIMESTAMP` | |
| `resolved_at` | `TIMESTAMP` nullable | When the status left `pending` |

Expected constraints and behavior:

- `UNIQUE KEY uq_advanced_command_usage_event (event_id)`.
- A `pending` row moves to `succeeded` or `refunded` with a conditional `UPDATE … WHERE status = 'pending'`, so a late acknowledgement and a timeout can't both refund.
- Rows still `pending` at startup are refunded (`restart`); the acknowledgement timers live in memory.

## `timer_command`

Twitch-only auto-posted chat messages ("timer commands" — one message per row; a rotation is achieved by creating several timers), managed like `custom_command`: a global catalog assigned to Twitch-linked Discord users via `timer_command_streamer`, rather than owned by a single streamer. Config-only: the scheduler's live-status/chat-activity firing state lives in memory, keyed per (timer, assigned channel) pair (`timerCommandScheduler.ts`), not in this table, so a restart just restarts each one's countdown rather than replaying fires missed while the bot was down.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK, auto-increment | |
| `name` | `VARCHAR(255)` | Admin-facing label only, never posted to chat |
| `message` | `VARCHAR(500)` | The chat message posted on each fire |
| `interval_seconds` | `INT` | Minimum time between fires; `CHECK (interval_seconds >= 60)` |
| `min_messages` | `INT` | Minimum chat lines seen since the timer's last fire, in addition to the interval; `0` disables this gate; `CHECK (min_messages >= 0)` |
| `require_live` | `TINYINT(1)` | When `1`, the timer only fires while the assigned channel is live |
| `enabled` | `TINYINT(1)` | Whether the scheduler considers this timer at all |

Firing logic (see `timerCommandScheduler.ts`): on a 15s tick, each of a timer's assigned channels is evaluated independently — it fires once its own interval has elapsed **and** (if `require_live`) that channel is live **and** at least `min_messages` chat lines have been seen on that channel since its last fire. A newly-seen (timer, channel) pair (first tick after creation/assignment or bot restart) seeds its clock and chat-line baseline without firing, so restarts don't cause a burst of immediate posts. When several assigned channels are merged into one Twitch Shared Chat session, a shared cooldown across that session's timers prevents flooding the merged chat — see the "Shared Chat group cooldown" section of `timerCommandScheduler.ts`.

## `timer_command_streamer`

Join table mapping timer commands to the Discord users (Twitch streamers) they're assigned to. Mirrors `twitch_user_commands`.

| Column | Type | Notes |
| --- | --- | --- |
| `timer_id` | `INT` | FK to `timer_command.id` ON DELETE CASCADE |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE |

Expected constraints:

- `PRIMARY KEY (timer_id, discord_id)` — a user can only be assigned to a given timer once.

## `api_key`

API keys for the Stream Deck plugin and the companion apps. A user can have up to 25 unrevoked keys, made on the API Keys page or by an app login. What a key may do is in `api_key_permission`; which servers its owner may use it in is in `api_guild_approval`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT UNSIGNED` PK AUTO_INCREMENT | Key identifier |
| `discord_id` | `BIGINT` | Key owner; FK to `user.discord_id` ON DELETE CASCADE |
| `name` | `VARCHAR(100)` | Name the owner gave it, not unique. For an app login, the app and device names shown on the consent page, such as `Stream Deck (Desk PC)`; `Companion app` when the app names itself nothing |
| `key_hash` | `CHAR(64)` ASCII | Hex SHA-256 hash of the plaintext key; unique. New keys start `bcuk_`, and the prefix is hashed with the rest |
| `key_hint` | `VARCHAR(16)` nullable | Last four characters of the plaintext, for telling keys apart; `NULL` for keys copied from the old tables |
| `origin` | `ENUM('manual','app_login')` | Made on the web panel, or by an app's login |
| `inactivity_days` | `SMALLINT UNSIGNED` | Days without use before the key expires; default 90, must be above 0 |
| `created_at` | `DATETIME` | When the key was created |
| `secret_created_at` | `DATETIME(3)` | When the current secret was made, in UTC (compared with `api_guild_approval.last_revoked_at`) |
| `last_used_at` | `DATETIME` | Last activity: an authenticated request or an open companion event stream (written at most once an hour), or when the secret was made or the key was turned back on |
| `revoked_at` | `DATETIME` nullable | When the key was revoked; `NULL` while active |

Expected constraints and behavior:

- `UNIQUE KEY uq_api_key_key_hash (key_hash)` and `idx_api_key_discord_id (discord_id)`.
- A key is expired once `last_used_at + inactivity_days` has passed (`src/db/apiKeyExpiry.ts`); no column records it. It is refused with `key_expired`, stays listed and counts toward the 25, until its owner turns it back on or regenerates it. It can't be edited while expired.
- Keys revoked, or expired, for over a year are deleted hourly (`src/web/apiKeyMaintenance.ts`), with their permissions.
- A lookup (`findActiveKeyByHash` in `src/db/apiKeys.ts`) only matches an unrevoked key whose owner still belongs to a guild or is the bot owner, and re-verifies the hash with a timing-safe comparison.
- Each route requires one permission: Stream Deck routes one of the seven other than `companion.events`, companion routes `companion.events`. `GET /api/key` takes any key.
- A key is refused in a server when its `secret_created_at` is not later than that server's `api_guild_approval.last_revoked_at` for its owner, even after re-approval, until the secret is replaced.
- Creating, editing, regenerating and revoking all keys lock the owner's `user` row first, so two requests can't pass the limit together or both replace one secret. Revoking one key is a single `UPDATE`.
- Each app login makes a new `app_login` key with the permissions allowed on the consent page and revokes nothing. An app logging out revokes the key it calls with.
- `0024_port_api_keys.sql` copied the keys from `streamdeck_api_keys` and the unrevoked tokens from `companion_app_tokens`.

## `api_key_permission`

One row per permission a key holds.

| Column | Type | Notes |
| --- | --- | --- |
| `api_key_id` | `INT UNSIGNED` | FK to `api_key.id` ON DELETE CASCADE |
| `permission` | `VARCHAR(50)` ASCII | `sfx.play`, `voice.control`, `commands.trigger`, `commands.manage`, `raffle.start`, `videos.play`, `companion.events` or `clips.create` (`src/shared/apiPermissions.ts`); unknown values are ignored |

Expected constraints and behavior:

- `PRIMARY KEY (api_key_id, permission)`.

## `api_guild_approval`

A user's approval to use their keys in a server: pending in one, approved in another and revoked or denied in a third. It is per person, not per key.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE |
| `guild_id` | `BIGINT` | FK to `guild.guild_id` ON DELETE CASCADE |
| `status` | `ENUM('pending','approved','revoked','denied')` | Defaults to `pending` |
| `requested_at` | `DATETIME` | When access to this guild was requested |
| `approved_at` | `DATETIME` nullable | When approved |
| `approved_by` | `BIGINT` nullable | Approver's `discord_id`; FK to `user.discord_id` ON DELETE SET NULL |
| `last_revoked_at` | `DATETIME(3)` nullable | When access was last taken away, in UTC; kept when access is requested again. Approvals already revoked when copied carry the migration time |

Expected constraints and behavior:

- `PRIMARY KEY (discord_id, guild_id)`.
- A request only changes a missing or `revoked` row: a `denied` user can't re-queue themselves, and asking again never downgrades an approval (`src/db/streamdeckKeys.ts`).
- Only an `approved` row can be revoked.
- An `approved` row alone doesn't grant access: lookups also require the owner to still be a `guild_member` of that guild (or `user.is_owner`), because removing a member doesn't revoke their approvals.

## `streamdeck_api_keys`

**Unused since `0024_port_api_keys.sql`; #1597 drops it.** See `api_key`.

Per-user Streamdeck API keys as they were before `api_key`: one per user.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` PK | Key owner (one key per user) |
| `key_hash` | `VARCHAR(64)` | Hex SHA-256 hash of the plaintext key |
| `created_at` | `DATETIME` | When the key was issued or last regenerated |

## `streamdeck_key_guild_status`

**Unused since `0024_port_api_keys.sql`; #1597 drops it.** See `api_guild_approval`. On older deployments `discord_id` is `VARCHAR(64)`.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` | FK to `streamdeck_api_keys.discord_id` ON DELETE CASCADE |
| `guild_id` | `BIGINT` | FK to `guild.guild_id` ON DELETE CASCADE |
| `status` | `ENUM('pending','approved','revoked','denied')` | Defaults to `pending` |
| `requested_at` | `DATETIME` | When access to this guild was requested |
| `approved_at` | `DATETIME` nullable | When approved |
| `approved_by` | `BIGINT` nullable | Approver's `discord_id`; FK to `user.discord_id` ON DELETE SET NULL |

Expected constraints:

- `PRIMARY KEY (discord_id, guild_id)`.

## `twitch_user_commands`

Join table mapping users to custom commands.

| Column | Type | Notes |
| --- | --- | --- |
| `command_id` | `INT UNSIGNED` | FK to `custom_command.command_id` ON DELETE CASCADE |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE |

Expected constraints and behavior:

- Composite primary key or unique constraint on `command_id, discord_id`.
- Foreign key from `command_id` to `custom_command.command_id`.
- Foreign key from `discord_id` to `user.discord_id`.
- Both foreign keys use `ON DELETE CASCADE`, so deleting a command or user removes its mapping rows.

## `counter`

Stores counter command definitions and values managed through the admin panel.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Counter row identifier |
| `guild_id` | `BIGINT` | FK to `guild.guild_id`; counters are per-guild |
| `trigger_command` | `VARCHAR(...)` | Full command token used for increment actions (including prefix) |
| `check_command` | `VARCHAR(...)` | Full command token used for read/check actions |
| `message` | `TEXT` | Read/check reply template; `%d` placeholder is used for current value |
| `increment_message` | `TEXT` | Increment reply template; `%d` placeholder is used for incremented value |
| `reset_yearly` | `BIT(1)` or `TINYINT(1)` | Whether yearly archival should reset `current_value` |
| `current_value` | `INT` | Current live value |
| `is_public` | `TINYINT(1)` | Default `0`. When `1`, the counter's name, value and yearly history are shown to anyone on `/counters-list/<guild id>`. It grants access, so `scripts/lib/reapplyRevokes.sql` takes it away again after a restore |
| `value2020`-`value2025` | `INT` nullable | Existing yearly archive columns; the counter scheduler adds each later `valueYYYY` column (`INT NULL`) itself before archiving that year, so the bot's DB user needs `ALTER` on `counter` |

Expected constraints and behavior:

- `trigger_command` and `check_command` should be unique **per guild** (the same counter command may exist in different guilds).
- Both command columns should store single-token commands including any prefix.
- The admin panel (CRUD and manual reset of `current_value`) and runtime chat-command matching/increment are both guild-scoped by `guild_id`.

Per-guild uniqueness: `0001_baseline.sql` creates `uq_counter_guild_trigger UNIQUE (guild_id, trigger_command)` and `uq_counter_guild_check UNIQUE (guild_id, check_command)`, plus the indexes `idx_counter_trigger` and `idx_counter_check`, which speed up the per-message lookup that scans both command columns.

**Cross-column collisions:** the UNIQUE constraints don't stop one row's `trigger_command` matching another row's `check_command`, or either matching a `custom_command.trigger_string`, though the application treats all three as one command namespace. `isAnyCommandTakenAcrossTables()` (`src/db.ts`) closes that gap: it runs inside `runSerializedCommandWrite()`, under MySQL named locks, and checks all three columns before every counter or custom-command write.

## `counter_archive_run`

Persistent marker for the yearly counter archive/reset (`archiveAndResetYearlyCounters` in `src/db/counterArchive.ts`, driven hourly by `src/commands/counterScheduler.ts`).

| Column | Type | Notes |
| --- | --- | --- |
| `archive_year` | `SMALLINT UNSIGNED` PK | Calendar year whose `value<year>` archive + `current_value` reset has run |
| `archived_at` | `DATETIME` | When the archive ran; defaults to `CURRENT_TIMESTAMP` |

Behavior:

- The archive claims its year with `INSERT IGNORE` in the **same transaction** as the archive `UPDATE`; if the row already exists the `UPDATE` is skipped. A failed `UPDATE` rolls the marker back, so the next tick retries.
- This makes the archive idempotent, so the scheduler attempts the previous year's archive on every tick (not only on 1 January) and catches up after downtime spanning the year boundary.
- **Seeded with the previous calendar year** (`INSERT IGNORE ... VALUES (YEAR(CURDATE()) - 1)`) by the baseline migration, so deploying mid-year doesn't immediately re-archive/reset last year (which would zero this year's progress). Delete that row by hand only if last year's archive was genuinely missed and should run now.
- Before the transaction, the archive adds the year's `value<year>` column to `counter` if it's missing (DDL implicitly commits, so it can't run inside the transaction). A concurrent add is tolerated.
- If the table is missing, or the column can't be added (e.g. the DB user lacks `ALTER`), each tick logs an error and records a failed `counter` scheduler run instead of archiving.

## `companion_app_tokens`

**Unused since `0024_port_api_keys.sql`; #1597 drops it.** See `api_key`.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` PK | Token owner; FK to `user.discord_id` ON DELETE CASCADE |
| `key_hash` | `VARCHAR(64)` | SHA-256 hash of the plaintext token; unique |
| `created_at` | `DATETIME` | When the current token was issued |
| `revoked_at` | `DATETIME` nullable | When the token was revoked; `NULL` while active |

Expected constraints:

- `UNIQUE KEY uq_companion_app_tokens_key_hash (key_hash)`.

## `companion_oauth_codes`

Short-lived, single-use authorization codes for the companion app's loopback OAuth login flow (exchanged for an `api_key` row).

| Column | Type | Notes |
| --- | --- | --- |
| `code_hash` | `VARCHAR(64)` PK | SHA-256 hash of the plaintext code |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE; the user the code resolves to once consumed |
| `expires_at` | `DATETIME` | Computed DB-side as `NOW() + 60 seconds` at creation, so it stays consistent with the consuming query even if the app and DB clocks drift |
| `used_at` | `DATETIME` nullable | Set when the code is consumed; `NULL` while still redeemable |
| `code_challenge` | `VARCHAR(64)` nullable | PKCE S256 challenge (base64url SHA-256 of the app's `code_verifier`) sent to `/companion/login`; when set, the code only exchanges with the matching verifier. `NULL` only on codes issued before `/companion/login` required PKCE (they expire after 60 seconds) |
| `key_name` | `VARCHAR(100)` | Name of the key the exchange makes: the app name and device name shown on the consent page (added by `0025_companion_code_grant.sql`) |
| `permissions` | `VARCHAR(500)` ASCII | Space-separated permissions the user allowed; the key gets exactly these (added by `0025_companion_code_grant.sql`) |
| `session_generation` | `INT UNSIGNED` | `user.session_generation` of the session that allowed the login. The exchange makes no key once the user's has moved on ("sign out other sessions"), read under the lock on the user row (added by `0028_companion_code_session_generation.sql`) |

Expected constraints and behavior:

- Consuming a code (`consumeCodeOnConnection` in `src/db/companionOAuthCodes.ts`) is a single `UPDATE ... WHERE used_at IS NULL AND expires_at > NOW()`, so concurrent redemption attempts of the same code cannot both succeed.
- `exchangeCodeForToken()` marks the code used and creates the key in one DB transaction, so a failure creating the key (including the 25-key limit) rolls back the "used" mark instead of permanently burning the code.
- The consuming `UPDATE` also requires `(code_challenge IS NULL AND <no verifier presented>) OR code_challenge = <S256 of the presented verifier>`, so a code issued with a PKCE challenge can't be exchanged without its verifier, and one issued without a challenge can't be exchanged with a verifier (added by `0005_companion_oauth_pkce.sql`).

## `webauthn_credentials`

Passkeys (WebAuthn credentials) for fingerprint / face / device-PIN sign-in to the web panel. A user adds one from User Settings after signing in with Discord; afterwards the login page's passkey button signs them in directly.

| Column | Type | Notes |
| --- | --- | --- |
| `credential_id` | `VARCHAR(512)` PK, `ascii_bin` | base64url credential ID from the authenticator; binary collation because IDs are case-sensitive |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE; the passkey's owner |
| `user_handle` | `VARCHAR(128)`, `ascii_bin` | base64url WebAuthn user handle: random 32 bytes chosen at a user's first registration and reused for their later passkeys. Sign-in checks the assertion's `userHandle` against it. Stored (not derived from an app secret) so secret rotation never invalidates passkeys |
| `public_key` | `VARBINARY(1024)` | COSE-encoded credential public key |
| `sign_count` | `INT UNSIGNED` | WebAuthn signature counter (32-bit by spec, so read as a plain number); updated on each sign-in |
| `transports` | `VARCHAR(255)` nullable | Comma-separated transport hints (`internal`, `hybrid`, ...) |
| `device_label` | `VARCHAR(100)` | User-chosen name shown in User Settings |
| `created_at` | `DATETIME` | Defaults to `CURRENT_TIMESTAMP` |
| `last_used_at` | `DATETIME` nullable | Last successful sign-in with this passkey |

Expected constraints and behavior:

- `KEY idx_webauthn_credentials_discord_id (discord_id)` for the per-user listing on the settings page.
- Deleting a passkey (`deletePasskey` in `src/db/webauthnCredentials.ts`) is scoped by `discord_id`, so a user can only remove their own.
- A passkey never bypasses the whitelist: sign-in re-checks the `user` row and guild access exactly like the Discord OAuth callback, so removing a user (which cascades here) or all their guild memberships locks them out.

## `webauthn_challenges`

Outstanding WebAuthn (passkey) challenges, one row per issued challenge.

| Column | Type | Notes |
| --- | --- | --- |
| `challenge` | `VARCHAR(128)` PK, `ascii_bin` | base64url challenge from the generated registration/authentication options |
| `purpose` | `ENUM('register','login')` | The ceremony it was issued for; a login challenge can't complete a registration or vice versa |
| `expires_at` | `DATETIME` | Computed DB-side as `NOW() + 5 minutes` at creation |

Expected constraints and behavior:

- The challenge is also kept on the session, binding it to the browser that requested it; this table is what makes it single-use. `consumeWebauthnChallenge` (`src/db/webauthnChallenges.ts`) is one `DELETE ... WHERE challenge = ? AND purpose = ? AND expires_at > NOW()`, so of two concurrent verifications with the same challenge exactly one gets `affectedRows = 1`.
- `saveWebauthnChallenge` prunes expired rows before each insert, so abandoned challenges don't accumulate (issuing is rate-limited by `authLimiter`).

## `passkey_enrollment_codes`

One-time confirmation codes the bot DMs to a user before they can add a passkey, proving they control the Discord account and not just a web session.

| Column | Type | Notes |
| --- | --- | --- |
| `discord_id` | `BIGINT` PK | FK to `user.discord_id` ON DELETE CASCADE; one outstanding code per user |
| `code_hash` | `CHAR(64)`, `ascii_bin` | SHA-256 hex digest of the 6-digit code; the code itself is never stored |
| `attempts` | `TINYINT UNSIGNED` | Guesses spent on this code |
| `sent_at` | `DATETIME` | When the code was issued (DB-side `NOW()`); drives the resend cooldown |
| `expires_at` | `DATETIME` | DB-side `NOW() + 5 minutes` |

Expected constraints and behavior:

- `savePasskeyEnrollmentCode` (`src/db/passkeyEnrollmentCodes.ts`) prunes expired rows, replaces the user's code only if it is older than the 60-second resend cooldown, then does a plain `INSERT`; the primary key makes a concurrent second send fail as a duplicate, so the cooldown holds.
- `consumePasskeyEnrollmentCode` first spends an attempt with `UPDATE ... SET attempts = attempts + 1 WHERE discord_id = ? AND expires_at > NOW() AND attempts < 5`, and only then compares, with a `DELETE ... WHERE discord_id = ? AND code_hash = ?` that consumes a matching code. Concurrent guesses therefore can't exceed 5 per code.
- If the DM carrying a code can't be delivered, `deletePasskeyEnrollmentCode` removes that code by `discord_id` **and** `code_hash`, so a late cleanup never deletes a newer code issued to the same user.

## `push_subscription`

Web Push subscriptions for owner alerts: one row per browser the bot owner has subscribed. The owner-alert sender posts each alert to every row's `endpoint`, in addition to the Discord DM, so an alert still reaches the owner while Discord is down. Created by `0014_push_subscription.sql`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGINT` PK, auto-increment | Surrogate key |
| `discord_id` | `BIGINT` | FK to `user.discord_id` ON DELETE CASCADE; the user the browser subscribed as |
| `endpoint` | `VARCHAR(2048)` | The browser vendor's push-service URL for this subscription |
| `endpoint_hash` | `CHAR(64)`, `ascii_bin` | SHA-256 (lowercase hex) of `endpoint`; unique. A utf8mb4 `VARCHAR(2048)` is too long for a unique index, so the hash is the identity |
| `p256dh` | `VARCHAR(255)` | The subscription's public key (base64url), used to encrypt the payload |
| `auth` | `VARCHAR(255)` | The subscription's auth secret (base64url) |
| `vapid_key_id` | `CHAR(16)`, `ascii_bin` | Hash of the VAPID public key the browser subscribed under. After a key rotation, rows with another id can't receive pushes until the browser subscribes again |
| `user_agent_label` | `VARCHAR(100)` nullable | Short label for the browser, shown in the opt-in UI |
| `created_at` | `DATETIME` | Defaults to `CURRENT_TIMESTAMP`; unchanged when the same browser re-subscribes |
| `last_success_at` | `DATETIME` nullable | When a push service last accepted a push for this endpoint (written at most once every 5 minutes); `NULL` until one has |

Expected constraints and behavior:

- `UNIQUE KEY uq_push_subscription_endpoint_hash (endpoint_hash)` and `KEY idx_push_subscription_discord_id (discord_id)`.
- Subscribing is an upsert on `endpoint_hash` (`upsertPushSubscription` in `src/db/pushSubscriptions.ts`): the same browser subscribing again replaces its keys, and if it subscribes as a different user the row moves to that user. `last_success_at` is cleared when the keys, VAPID key or user change.
- The sender only reads the owner's rows (`listOwnerPushSubscriptions`: a join on `user.is_owner = 1`), so a user who stops being the owner stops receiving pushes without their rows being deleted.
- Rows are not encrypted at rest: the endpoint is useless without the VAPID private key, which stays in the environment.

## `guild_clip_config`

Per-guild settings for the Twitch `!clip` command. Sparse: a guild with no row gets today's behaviour (`!clip` enabled, open to everyone, no Discord post), so nothing changes until a manager saves the clip card on the Streams page. A streamer belongs to exactly one guild (`streamer.group_id` → `stream_group.guild_id`), so the settings apply to every streamer of the guild. Created by `0016_guild_clip_config.sql`.

| Column | Type | Notes |
| --- | --- | --- |
| `guild_id` | `BIGINT` PK | FK to `guild.guild_id` ON DELETE CASCADE |
| `enabled` | `TINYINT(1)` | `1` (the default) lets `!clip` run; `0` makes it do nothing in this guild's channels |
| `min_role` | `ENUM('everyone','subscriber','moderator')` | Lowest chat role that may use `!clip`; the broadcaster always may. Defaults to `everyone` |
| `discord_channel_id` | `BIGINT` nullable | Text channel each created clip link is posted to, as plain text with no mentions; `NULL` (the default) posts nothing |
| `updated_at` | `TIMESTAMP` | Set on every change |

## `charity_campaign`

A guild's Tiltify campaign and how the bot treats its donations. One row per guild: connecting a different campaign keeps the settings, switches the row off and deletes the old donations. Created by `0030_charity_campaign.sql`. Times compared with Tiltify's are Unix milliseconds.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `INT` PK | Auto-increment |
| `guild_id` | `BIGINT` | FK to `guild.guild_id` ON DELETE CASCADE. Unique |
| `tiltify_campaign_id` | `VARCHAR(64)` | Tiltify's id |
| `tiltify_kind` | `ENUM('campaign','team_campaign')` | Which Tiltify resource the id belongs to |
| `name` | `VARCHAR(255)` | Campaign name |
| `url` | `VARCHAR(500)` nullable | Campaign page |
| `currency` | `VARCHAR(10)` | Currency code of the total |
| `goal_amount` | `DECIMAL(12,2)` nullable | Target |
| `amount_raised` | `DECIMAL(12,2)` | Tiltify's total, including supporting campaigns. Defaults to `0` |
| `enabled` | `TINYINT(1)` | Whether the campaign is polled. Defaults to `0` |
| `paused` | `TINYINT(1)` | Holds announcements (part 4). Defaults to `0` |
| `show_donor_name` | `TINYINT(1)` | Defaults to `1` |
| `show_donor_message` | `TINYINT(1)` | Defaults to `0` |
| `message_template` | `VARCHAR(500)` | Announcement wording |
| `sfx_trigger_id` | `BIGINT` nullable | FK to `sfxtrigger.id` ON DELETE SET NULL |
| `baseline_at_ms` | `BIGINT` nullable | When it was last switched on; earlier donations are history. `NULL` until first enabled |
| `polled_through_ms` | `BIGINT` nullable | Start of the last poll that read every page |
| `last_polled_at` | `DATETIME` nullable | When a poll last succeeded |
| `last_poll_error` | `VARCHAR(500)` nullable | Why the latest poll failed; cleared by a success |
| `created_at` | `TIMESTAMP` | |
| `updated_at` | `TIMESTAMP` | Set on every change |

## `charity_campaign_streamer`

The streamers taking part in a campaign.

| Column | Type | Notes |
| --- | --- | --- |
| `campaign_id` | `INT` PK | FK to `charity_campaign.id` ON DELETE CASCADE |
| `streamer_id` | `INT` PK | FK to `streamer.id` ON DELETE CASCADE |

## `charity_campaign_channel`

The Discord channels a campaign's donations are announced in.

| Column | Type | Notes |
| --- | --- | --- |
| `campaign_id` | `INT` PK | FK to `charity_campaign.id` ON DELETE CASCADE |
| `discord_channel_id` | `BIGINT` PK | Text channel |

## `charity_donation`

Donations received for a campaign, kept until the campaign is replaced. Removing the bot from a server keeps the `guild` row, so it keeps these too.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `BIGINT` PK | Auto-increment |
| `campaign_id` | `INT` | FK to `charity_campaign.id` ON DELETE CASCADE |
| `tiltify_donation_id` | `VARCHAR(64)` | Tiltify's id (`ascii_bin`). Unique per campaign |
| `amount` | `DECIMAL(12,2)` | |
| `currency` | `VARCHAR(10)` | |
| `donor_name` | `VARCHAR(255)` nullable | |
| `donor_comment` | `VARCHAR(1000)` nullable | The donor's message |
| `completed_at_ms` | `BIGINT` | When Tiltify completed it |
| `source` | `ENUM('history','poll','webhook')` | `history` is older than the baseline and never announced |
| `announced_at` | `DATETIME` nullable | When it was claimed for announcing; `NULL` while waiting |
| `created_at` | `TIMESTAMP` | |

## `schema_migrations`

Which files in `migrations/` have been applied. Created and maintained by the migration runner (`src/db/migrations.ts`), not by a migration. Never edit it by hand except to recover from a failed migration (see the README).

| Column | Type | Notes |
| --- | --- | --- |
| `version` | `VARCHAR(255)` PK | Migration file name without `.sql`, e.g. `0001_baseline` |
| `checksum` | `CHAR(64)` | SHA-256 of the file when it was applied; startup fails if the file has changed since |
| `applied_at` | `DATETIME` | When it was applied (or adopted, for the baseline on a pre-existing database) |

## `sessions`

Web panel session data, read and written by `express-mysql-session` (the store behind `express-session`). Created by `migrations/0007_sessions_table.sql` with the store's own schema; the store clears expired rows itself.

| Column | Type | Notes |
| --- | --- | --- |
| `session_id` | `VARCHAR(128)` PK | Session ID (`utf8mb4_bin`) |
| `expires` | `INT UNSIGNED` | Expiry as a Unix timestamp in seconds |
| `data` | `MEDIUMTEXT` NULL | JSON-serialised session (`utf8mb4_bin`) |
