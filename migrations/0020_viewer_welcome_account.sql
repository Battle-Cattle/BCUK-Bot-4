-- Custom welcome messages (#1588): which Twitch account a streamer's welcomes belong to. Disconnecting clears
-- twitch_user_id, so it can't say at the next connect whether the account changed. Connecting a different
-- account deletes the old channel's welcomes. NULL means no account has been connected.
ALTER TABLE streamer
  ADD COLUMN welcome_twitch_user_id VARCHAR(50) NULL AFTER welcome_reward_id;

UPDATE streamer SET welcome_twitch_user_id = twitch_user_id WHERE twitch_user_id IS NOT NULL;
