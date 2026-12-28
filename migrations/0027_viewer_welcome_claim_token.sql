-- Which claim holds a viewer's welcome for the stream (#1632), so giving a claim back can't undo a replacement one.
ALTER TABLE viewer_welcome_message
  ADD COLUMN welcome_claim_token CHAR(36) NULL AFTER last_welcomed_stream_started_at;
