-- Tiltify charity donations (#1760, part 2/12 of #1758): a guild's campaign, the streamers and Discord
-- channels that take part, and the donations received. Nothing creates a campaign yet, so deploying this
-- changes nothing. Times compared with Tiltify's are epoch milliseconds: a DATETIME holds local time, which
-- runs backwards when the clocks go back.
CREATE TABLE IF NOT EXISTS charity_campaign (
  id                  INT           NOT NULL AUTO_INCREMENT,
  guild_id            BIGINT        NOT NULL,
  tiltify_campaign_id VARCHAR(64)   NOT NULL,
  tiltify_kind        ENUM('campaign','team_campaign') NOT NULL,
  name                VARCHAR(255)  NOT NULL,
  url                 VARCHAR(500)  NULL,
  currency            VARCHAR(10)   NOT NULL,
  goal_amount         DECIMAL(12,2) NULL,
  amount_raised       DECIMAL(12,2) NOT NULL DEFAULT 0,
  enabled             TINYINT(1)    NOT NULL DEFAULT 0,
  paused              TINYINT(1)    NOT NULL DEFAULT 0,
  show_donor_name     TINYINT(1)    NOT NULL DEFAULT 1,
  show_donor_message  TINYINT(1)    NOT NULL DEFAULT 0,
  message_template    VARCHAR(500)  NOT NULL DEFAULT '{donor} donated {amount}! Total raised: {total} of {target}',
  sfx_trigger_id      BIGINT        NULL,
  baseline_at_ms      BIGINT        NULL,
  polled_through_ms   BIGINT        NULL,
  last_polled_at      DATETIME      NULL,
  last_poll_error     VARCHAR(500)  NULL,
  created_at          TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_charity_campaign_guild (guild_id),
  CONSTRAINT fk_charity_campaign_guild FOREIGN KEY (guild_id) REFERENCES guild(guild_id) ON DELETE CASCADE,
  CONSTRAINT fk_charity_campaign_sfx FOREIGN KEY (sfx_trigger_id) REFERENCES sfxtrigger(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS charity_campaign_streamer (
  campaign_id INT NOT NULL,
  streamer_id INT NOT NULL,
  PRIMARY KEY (campaign_id, streamer_id),
  CONSTRAINT fk_charity_streamer_campaign FOREIGN KEY (campaign_id) REFERENCES charity_campaign(id) ON DELETE CASCADE,
  CONSTRAINT fk_charity_streamer_streamer FOREIGN KEY (streamer_id) REFERENCES streamer(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS charity_campaign_channel (
  campaign_id        INT    NOT NULL,
  discord_channel_id BIGINT NOT NULL,
  PRIMARY KEY (campaign_id, discord_channel_id),
  CONSTRAINT fk_charity_channel_campaign FOREIGN KEY (campaign_id) REFERENCES charity_campaign(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS charity_donation (
  id                  BIGINT        NOT NULL AUTO_INCREMENT,
  campaign_id         INT           NOT NULL,
  tiltify_donation_id VARCHAR(64)   CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  amount              DECIMAL(12,2) NOT NULL,
  currency            VARCHAR(10)   NOT NULL,
  donor_name          VARCHAR(255)  NULL,
  donor_comment       VARCHAR(1000) NULL,
  completed_at_ms     BIGINT        NOT NULL,
  source              ENUM('history','poll','webhook') NOT NULL,
  announced_at        DATETIME      NULL,
  created_at          TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_charity_donation (campaign_id, tiltify_donation_id),
  KEY idx_charity_donation_pending (campaign_id, announced_at, completed_at_ms),
  CONSTRAINT fk_charity_donation_campaign FOREIGN KEY (campaign_id) REFERENCES charity_campaign(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
