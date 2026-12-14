-- Per-guild settings for the Twitch !clip command (#1277, part 3/3 of #1274). Sparse: a guild with
-- no row gets today's behaviour (enabled, open to everyone, no Discord post), so deploying this
-- changes nothing until a manager saves the card on the Streams page. A streamer belongs to exactly
-- one guild (streamer.group_id -> stream_group.guild_id), so the setting applies to every streamer
-- of the guild. discord_channel_id NULL means created clips are not posted to Discord.
CREATE TABLE IF NOT EXISTS guild_clip_config (
  guild_id           BIGINT  NOT NULL,
  enabled            TINYINT(1) NOT NULL DEFAULT 1,
  min_role           ENUM('everyone', 'subscriber', 'moderator') NOT NULL DEFAULT 'everyone',
  discord_channel_id BIGINT  NULL,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (guild_id),
  CONSTRAINT fk_guild_clip_config_guild FOREIGN KEY (guild_id) REFERENCES guild(guild_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
