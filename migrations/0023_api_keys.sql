-- API keys with named permissions (#1592): several keys per user, one lookup for the Stream Deck and
-- companion routes, and server approval kept per person. 0024 copies the existing keys across.
--
-- The old tables (streamdeck_api_keys, streamdeck_key_guild_status, companion_app_tokens) are left in
-- place, unused, until #1597.

CREATE TABLE IF NOT EXISTS api_key (
  id                INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  discord_id        BIGINT            NOT NULL,
  name              VARCHAR(100)      NOT NULL,
  key_hash          CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  key_hint          VARCHAR(16)       NULL,
  origin            ENUM('manual','app_login') NOT NULL,
  inactivity_days   SMALLINT UNSIGNED NOT NULL DEFAULT 90,
  created_at        DATETIME          NOT NULL,
  secret_created_at DATETIME(3)       NOT NULL,
  last_used_at      DATETIME          NOT NULL,
  revoked_at        DATETIME          NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_api_key_key_hash (key_hash),
  KEY idx_api_key_discord_id (discord_id),
  CONSTRAINT chk_api_key_inactivity_days CHECK (inactivity_days > 0),
  CONSTRAINT fk_api_key_user FOREIGN KEY (discord_id) REFERENCES `user`(discord_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A permission is VARCHAR, not ENUM, so a new one needs no schema change.
CREATE TABLE IF NOT EXISTS api_key_permission (
  api_key_id INT UNSIGNED NOT NULL,
  permission VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (api_key_id, permission),
  CONSTRAINT fk_api_key_permission_key FOREIGN KEY (api_key_id) REFERENCES api_key(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS api_guild_approval (
  discord_id      BIGINT      NOT NULL,
  guild_id        BIGINT      NOT NULL,
  status          ENUM('pending','approved','revoked','denied') NOT NULL DEFAULT 'pending',
  requested_at    DATETIME    NOT NULL,
  approved_at     DATETIME    NULL,
  approved_by     BIGINT      NULL,
  last_revoked_at DATETIME(3) NULL,
  PRIMARY KEY (discord_id, guild_id),
  CONSTRAINT fk_api_guild_approval_user FOREIGN KEY (discord_id) REFERENCES `user`(discord_id) ON DELETE CASCADE,
  CONSTRAINT fk_api_guild_approval_guild FOREIGN KEY (guild_id) REFERENCES guild(guild_id) ON DELETE CASCADE,
  CONSTRAINT fk_api_guild_approval_approver FOREIGN KEY (approved_by) REFERENCES `user`(discord_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
