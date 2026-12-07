-- The OAuth scopes Twitch granted on a streamer's stored broadcaster token (#1333), as the
-- space-separated, sorted list OAuth itself uses. NULL means "not known yet" (a token saved before
-- this column existed, or one Twitch hasn't been asked about), never "no scopes": the bot only
-- asks a streamer to reconnect for a scope this column shows is missing. Cleared with the token.
ALTER TABLE streamer
  ADD COLUMN eventsub_token_scopes TEXT NULL AFTER eventsub_token_expiry;
