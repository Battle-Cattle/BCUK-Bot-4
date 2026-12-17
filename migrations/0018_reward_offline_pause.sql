-- Pause a streamer's channel point rewards while their stream is offline (#1485, part 2/3 of #1482).
-- pause_rewards_offline is the per-streamer master switch, off by default so deploying this pauses
-- nothing until a streamer turns it on. reward_offline_pause is the bot's ledger of what it paused,
-- written before the Twitch call, so a restart can still unpause a reward the bot paused and never
-- touches one the streamer paused themselves. opted_out is a per-reward exclusion (set by part 3).
-- The table is created first: ALTER ... ADD COLUMN can't be re-run, so if this file stops part way a re-run
-- must still succeed, which it does when only the (re-runnable) CREATE has been applied.
CREATE TABLE IF NOT EXISTS reward_offline_pause (
  streamer_id      INT          NOT NULL,
  twitch_reward_id VARCHAR(255) NOT NULL,
  opted_out        TINYINT(1)   NOT NULL DEFAULT 0,
  paused_by_bot    TINYINT(1)   NOT NULL DEFAULT 0,
  paused_at        TIMESTAMP    NULL,
  PRIMARY KEY (streamer_id, twitch_reward_id),
  CONSTRAINT fk_reward_offline_pause_streamer FOREIGN KEY (streamer_id) REFERENCES streamer(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE streamer
  ADD COLUMN pause_rewards_offline TINYINT(1) NOT NULL DEFAULT 0 AFTER eventsub_token_scopes;
