-- Web Push subscriptions for owner alerts (#1251, part 2/7). One row per browser the owner has
-- subscribed; the bot sends an owner alert to each row's endpoint alongside the Discord DM.
-- endpoint_hash is the SHA-256 (hex) of endpoint: a utf8mb4 VARCHAR(2048) is too long to carry a
-- unique index, so the hash is what is unique, and what the routes and the sender look rows up by.
-- vapid_key_id identifies the VAPID public key the browser subscribed under, so a rotated key can
-- tell which rows to skip (they can't receive anything until the browser subscribes again).
CREATE TABLE IF NOT EXISTS push_subscription (
  id               BIGINT        NOT NULL AUTO_INCREMENT,
  discord_id       BIGINT        NOT NULL,
  endpoint         VARCHAR(2048) NOT NULL,
  endpoint_hash    CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  p256dh           VARCHAR(255)  NOT NULL,
  auth             VARCHAR(255)  NOT NULL,
  vapid_key_id     CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_agent_label VARCHAR(100)  NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_success_at  DATETIME      NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_push_subscription_endpoint_hash (endpoint_hash),
  KEY idx_push_subscription_discord_id (discord_id),
  FOREIGN KEY (discord_id) REFERENCES `user`(discord_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
