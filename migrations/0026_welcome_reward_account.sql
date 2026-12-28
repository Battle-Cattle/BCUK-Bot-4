-- The welcome reward of each Twitch account a streamer has connected (#1630). maybe_live means the bot showed the
-- reward and hasn't confirmed hiding it since. It outlives a disconnect and an account change, so the panel can say
-- a reward is still live and connecting that account again can hide or reuse it.
-- Both statements can be re-run.
CREATE TABLE IF NOT EXISTS welcome_reward_account (
  streamer_id    INT          NOT NULL,
  twitch_user_id VARCHAR(50)  NOT NULL,
  reward_id      VARCHAR(255) NOT NULL,
  maybe_live     TINYINT(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (streamer_id, twitch_user_id),
  CONSTRAINT fk_welcome_reward_account_streamer FOREIGN KEY (streamer_id) REFERENCES streamer(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every existing reward counts as possibly live, welcomes on or off: switching them off saved first and hid the
-- reward after, so a hide that failed left no trace. A warning that isn't needed can be dismissed.
INSERT IGNORE INTO welcome_reward_account (streamer_id, twitch_user_id, reward_id, maybe_live)
  SELECT id, welcome_twitch_user_id, welcome_reward_id, 1
  FROM streamer WHERE welcome_reward_id IS NOT NULL AND welcome_twitch_user_id IS NOT NULL;
