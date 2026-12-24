-- Records the account of streamers already connected (#1588), so their next change of account counts as one.
-- Kept apart from 0020 so it can be re-run.
UPDATE streamer SET welcome_twitch_user_id = twitch_user_id
  WHERE welcome_twitch_user_id IS NULL AND twitch_user_id IS NOT NULL;
