-- A one-time login code carries the `user.session_generation` of the session that allowed it, so
-- "sign out other sessions" also stops a login that was being allowed (#1706). Codes live for 60
-- seconds, so clearing them first costs at most a login in flight during the deploy, and spares the
-- new column a default.
DELETE FROM companion_oauth_codes;
ALTER TABLE companion_oauth_codes
  ADD COLUMN session_generation INT UNSIGNED NOT NULL;
