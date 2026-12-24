-- Custom welcome messages (#1588): which Twitch account a streamer's welcomes belong to. Disconnecting clears
-- twitch_user_id, so it can't say at the next connect whether the account changed. Connecting a different
-- account deletes the old channel's welcomes. NULL means none recorded yet. 0021 fills it for connected streamers.
ALTER TABLE streamer
  ADD COLUMN welcome_twitch_user_id VARCHAR(50) NULL AFTER welcome_reward_id;
