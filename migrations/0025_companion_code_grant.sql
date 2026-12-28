-- What the user allowed on the consent page travels with the one-time code, so the key is made from
-- it and the app can't change it at the exchange. Codes live for 60 seconds, so clearing them first
-- costs at most a login in flight during the deploy, and spares the new columns a default.
DELETE FROM companion_oauth_codes;
ALTER TABLE companion_oauth_codes
  ADD COLUMN key_name VARCHAR(100) NOT NULL,
  ADD COLUMN permissions VARCHAR(500) CHARACTER SET ascii COLLATE ascii_bin NOT NULL;
