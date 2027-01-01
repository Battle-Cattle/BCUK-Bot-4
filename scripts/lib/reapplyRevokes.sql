-- Run by scripts/reapply-revokes.sh against the live database just restored from an older dump.
-- `__BEFORE__` is replaced with a database holding the data as it was before the restore. Every
-- statement only takes access away. One transaction: a failure changes nothing.
START TRANSACTION;

-- A restored session row undoes a sign-out, and nothing tells which ones were signed out.
DELETE FROM sessions;
SELECT CONCAT('Web sessions ended (everyone signs in again): ', ROW_COUNT());

-- An app login code cancelled by a sign-out would pass again against the older session generation.
DELETE FROM companion_oauth_codes;
SELECT CONCAT('Pending app logins cancelled: ', ROW_COUNT());

-- Revoked, regenerated (the old secret is back) or deleted since the dump.
UPDATE api_key r
  LEFT JOIN `__BEFORE__`.api_key b ON b.id = r.id AND b.key_hash = r.key_hash AND b.revoked_at IS NULL
   SET r.revoked_at = NOW()
 WHERE r.revoked_at IS NULL AND b.id IS NULL;
SELECT CONCAT('API keys revoked: ', ROW_COUNT());

DELETE r FROM api_key_permission r
  LEFT JOIN `__BEFORE__`.api_key_permission b ON b.api_key_id = r.api_key_id AND b.permission = r.permission
 WHERE b.api_key_id IS NULL;
SELECT CONCAT('API key permissions removed: ', ROW_COUNT());

-- A shorter expiry closes access too: the longer one could bring an expired key back to life. It
-- counts from the last use, so first move that to where the new limit ends at the earlier of the
-- restored and the previous expiry. Its own statement, because a joined UPDATE doesn't promise the
-- order of its assignments.
UPDATE api_key r
  JOIN `__BEFORE__`.api_key b ON b.id = r.id
   SET r.last_used_at = LEAST(r.last_used_at + INTERVAL r.inactivity_days DAY,
                              b.last_used_at + INTERVAL b.inactivity_days DAY) - INTERVAL b.inactivity_days DAY
 WHERE b.inactivity_days < r.inactivity_days;
UPDATE api_key r
  JOIN `__BEFORE__`.api_key b ON b.id = r.id
   SET r.inactivity_days = b.inactivity_days
 WHERE b.inactivity_days < r.inactivity_days;
SELECT CONCAT('API key expiry times shortened: ', ROW_COUNT());

-- A revoke since the dump also retires the secrets made before it, even once approved again.
UPDATE api_guild_approval r
  JOIN `__BEFORE__`.api_guild_approval b ON b.discord_id = r.discord_id AND b.guild_id = r.guild_id
   SET r.last_revoked_at = b.last_revoked_at
 WHERE b.last_revoked_at IS NOT NULL AND (r.last_revoked_at IS NULL OR r.last_revoked_at < b.last_revoked_at);
SELECT CONCAT('API server approvals with a later revoke carried over: ', ROW_COUNT());

UPDATE api_guild_approval r
  LEFT JOIN `__BEFORE__`.api_guild_approval b ON b.discord_id = r.discord_id AND b.guild_id = r.guild_id
   SET r.last_revoked_at = IF(b.discord_id IS NULL, UTC_TIMESTAMP(3), r.last_revoked_at),
       r.status = COALESCE(b.status, 'revoked')
 WHERE (r.status IN ('approved', 'pending')
        AND (b.discord_id IS NULL OR b.status IN ('revoked', 'denied') OR (r.status = 'approved' AND b.status = 'pending')))
    OR (r.status = 'revoked' AND b.status = 'denied');
SELECT CONCAT('API server approvals withdrawn: ', ROW_COUNT());

-- Asked for and refused or revoked since the dump: without the row, the refusal and the retired
-- secrets are forgotten.
INSERT INTO api_guild_approval (discord_id, guild_id, status, requested_at, last_revoked_at)
SELECT b.discord_id, b.guild_id, IF(b.status = 'denied', 'denied', 'revoked'), b.requested_at, b.last_revoked_at
  FROM `__BEFORE__`.api_guild_approval b
  JOIN `user` u ON u.discord_id = b.discord_id
  JOIN guild g ON g.guild_id = b.guild_id
  LEFT JOIN api_guild_approval r ON r.discord_id = b.discord_id AND r.guild_id = b.guild_id
 WHERE r.discord_id IS NULL AND (b.status IN ('revoked', 'denied') OR b.last_revoked_at IS NOT NULL);
SELECT CONCAT('API server refusals and revokes restored: ', ROW_COUNT());

DELETE r FROM guild_member r
  LEFT JOIN `__BEFORE__`.guild_member b ON b.guild_id = r.guild_id AND b.discord_id = r.discord_id
 WHERE b.discord_id IS NULL;
SELECT CONCAT('Server memberships removed: ', ROW_COUNT());

UPDATE guild_member r
  JOIN `__BEFORE__`.guild_member b ON b.guild_id = r.guild_id AND b.discord_id = r.discord_id
   SET r.access_level = b.access_level
 WHERE b.access_level < r.access_level;
SELECT CONCAT('Access levels lowered: ', ROW_COUNT());

UPDATE `user` r
  LEFT JOIN `__BEFORE__`.`user` b ON b.discord_id = r.discord_id
   SET r.is_owner = 0
 WHERE r.is_owner = 1 AND COALESCE(b.is_owner, 0) = 0;
SELECT CONCAT('Bot owners removed: ', ROW_COUNT());

DELETE r FROM webauthn_credentials r
  LEFT JOIN `__BEFORE__`.webauthn_credentials b ON b.credential_id = r.credential_id AND b.discord_id = r.discord_id
 WHERE b.credential_id IS NULL;
SELECT CONCAT('Passkeys removed: ', ROW_COUNT());

DELETE r FROM push_subscription r
  LEFT JOIN `__BEFORE__`.push_subscription b ON b.endpoint_hash = r.endpoint_hash AND b.discord_id = r.discord_id
 WHERE b.endpoint_hash IS NULL;
SELECT CONCAT('Push notification subscriptions removed: ', ROW_COUNT());

UPDATE `user` r
  JOIN `__BEFORE__`.`user` b ON b.discord_id = r.discord_id
   SET r.is_twitch_bot_enabled = 0
 WHERE r.is_twitch_bot_enabled = 1 AND b.is_twitch_bot_enabled = 0;
SELECT CONCAT('Twitch channels the bot was turned off for: ', ROW_COUNT());

-- A streamer who disconnected Twitch, or connected a different account, since the dump.
UPDATE streamer r
  LEFT JOIN `__BEFORE__`.streamer b ON b.id = r.id AND b.discord_id = r.discord_id
   SET r.twitch_user_id = NULL, r.eventsub_access_token = NULL, r.eventsub_refresh_token = NULL,
       r.eventsub_token_expiry = NULL, r.eventsub_token_scopes = NULL
 WHERE r.eventsub_refresh_token IS NOT NULL
   AND (b.eventsub_refresh_token IS NULL OR NOT (b.twitch_user_id <=> r.twitch_user_id));
SELECT CONCAT('Twitch connections removed: ', ROW_COUNT());

-- A counter made private since is published again. A restored dump from before the column existed
-- has nothing to take away (the migration adds it as private). If only the data from before the
-- restore lacks it, nothing says which were private, so every counter is unpublished.
SET @unpublish = (
  SELECT CASE
    WHEN COALESCE(SUM(TABLE_SCHEMA = DATABASE()), 0) = 0 THEN 'DO 0'
    WHEN SUM(TABLE_SCHEMA = '__BEFORE__') = 0 THEN 'UPDATE counter SET is_public = 0 WHERE is_public = 1'
    ELSE 'UPDATE counter r
            LEFT JOIN `__BEFORE__`.counter b ON b.id = r.id AND b.guild_id <=> r.guild_id AND b.is_public = 1
             SET r.is_public = 0
           WHERE r.is_public = 1 AND b.id IS NULL'
    END
    FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA IN (DATABASE(), '__BEFORE__') AND TABLE_NAME = 'counter' AND COLUMN_NAME = 'is_public');
PREPARE unpublish FROM @unpublish;
EXECUTE unpublish;
SELECT CONCAT('Counters taken off the public page: ', ROW_COUNT());
DEALLOCATE PREPARE unpublish;

COMMIT;
