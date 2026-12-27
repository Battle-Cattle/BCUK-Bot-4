-- Copies the existing Stream Deck keys, companion tokens and server approvals into the tables from 0023
-- (#1592), so every key and token that works now keeps working.
--
-- Data only, in one transaction: a failure rolls back all of it, and running it again changes nothing.
--
-- On older installs streamdeck_api_keys.discord_id is VARCHAR(64), and that table has no foreign key to
-- user. Ids are therefore compared as strings: VARCHAR = BIGINT would compare them as doubles, which can
-- match two different snowflakes. A key or approval whose owner has no user row is left behind, as it
-- can't be used today either.
--
-- secret_created_at and last_revoked_at are compared with each other (#1593), so both are written in
-- UTC: local time repeats an hour when clocks go back.

START TRANSACTION;

INSERT INTO api_key (discord_id, name, key_hash, origin, created_at, secret_created_at, last_used_at)
SELECT u.discord_id, 'Stream Deck', LOWER(k.key_hash), 'manual', k.created_at, LEAST(k.created_at, UTC_TIMESTAMP(3)), NOW()
FROM streamdeck_api_keys k
JOIN `user` u ON CAST(u.discord_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin
               = CAST(k.discord_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin
WHERE TRUE
ON DUPLICATE KEY UPDATE key_hash = api_key.key_hash;

INSERT INTO api_key (discord_id, name, key_hash, origin, created_at, secret_created_at, last_used_at)
SELECT t.discord_id, 'Companion app', LOWER(t.key_hash), 'app_login', t.created_at, LEAST(t.created_at, UTC_TIMESTAMP(3)), NOW()
FROM companion_app_tokens t
WHERE t.revoked_at IS NULL
ON DUPLICATE KEY UPDATE key_hash = api_key.key_hash;

-- A Stream Deck key gets every permission except companion.events: what it can do today.
INSERT INTO api_key_permission (api_key_id, permission)
SELECT n.id, p.permission
FROM streamdeck_api_keys k
JOIN api_key n ON n.key_hash = LOWER(k.key_hash)
CROSS JOIN (SELECT 'sfx.play' AS permission UNION ALL SELECT 'voice.control'
  UNION ALL SELECT 'commands.trigger' UNION ALL SELECT 'commands.manage'
  UNION ALL SELECT 'raffle.start' UNION ALL SELECT 'videos.play') p
WHERE TRUE
ON DUPLICATE KEY UPDATE permission = api_key_permission.permission;

INSERT INTO api_key_permission (api_key_id, permission)
SELECT n.id, 'companion.events'
FROM companion_app_tokens t
JOIN api_key n ON n.key_hash = LOWER(t.key_hash)
WHERE t.revoked_at IS NULL
ON DUPLICATE KEY UPDATE permission = api_key_permission.permission;

-- No revoke time was recorded, so a revoked approval is stamped now. Today asking again after a revoke
-- always makes a new key, and this keeps the old secret blocked there once #1593 checks the time.
INSERT INTO api_guild_approval (discord_id, guild_id, status, requested_at, approved_at, approved_by, last_revoked_at)
SELECT u.discord_id, s.guild_id, s.status, s.requested_at, s.approved_at, s.approved_by,
       IF(s.status = 'revoked', UTC_TIMESTAMP(3), NULL)
FROM streamdeck_key_guild_status s
JOIN `user` u ON CAST(u.discord_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin
               = CAST(s.discord_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin
WHERE TRUE
ON DUPLICATE KEY UPDATE status = api_guild_approval.status;

COMMIT;
