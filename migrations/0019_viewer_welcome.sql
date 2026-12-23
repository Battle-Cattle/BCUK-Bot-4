-- Custom welcome messages (#1514, part 1/6 of #1513): the message a viewer set with channel points, posted
-- on their first chat message of each stream. welcome_enabled is off by default and nothing reads these
-- tables yet, so deploying this changes nothing.
-- A removed message is set to NULL and its row kept, so a redemption replayed later can't bring it back and
-- the viewer can't be welcomed twice in one stream. The redemption time is epoch milliseconds: a DATETIME
-- holds local time, which runs backwards when the clocks go back.
-- The table is created first: ALTER ... ADD COLUMN can't be re-run, so if this file stops part way a re-run
-- must still succeed, which it does when only the (re-runnable) CREATE has been applied.
CREATE TABLE IF NOT EXISTS viewer_welcome_message (
  streamer_id                    INT          NOT NULL,
  twitch_user_id                 VARCHAR(50)  NOT NULL,
  twitch_login                   VARCHAR(50)  NOT NULL,
  display_name                   VARCHAR(100) NOT NULL,
  message                        VARCHAR(500) NULL,
  set_redeemed_at_ms             BIGINT       NOT NULL,
  updated_by                     ENUM('viewer','streamer') NOT NULL DEFAULT 'viewer',
  updated_at                     TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_welcomed_stream_started_at DATETIME    NULL,
  PRIMARY KEY (streamer_id, twitch_user_id),
  CONSTRAINT fk_viewer_welcome_message_streamer FOREIGN KEY (streamer_id) REFERENCES streamer(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE streamer
  ADD COLUMN welcome_enabled   TINYINT(1)   NOT NULL DEFAULT 0 AFTER pause_rewards_offline,
  ADD COLUMN welcome_reward_id VARCHAR(255) NULL AFTER welcome_enabled;
