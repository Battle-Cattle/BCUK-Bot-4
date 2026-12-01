-- Redemption refunds (#1226): a refund is now claimed as 'refunding' and only moved to 'refunded'
-- (or 'refund_failed') once Twitch has answered, so a crash between the claim and the Twitch call
-- leaves a row the startup sweep still picks up. The new value goes last so the change is
-- metadata-only; the column is restated whole so it keeps NOT NULL and DEFAULT 'pending'.
ALTER TABLE redemption_companion_ack
  MODIFY COLUMN status ENUM('pending','fulfilled','refunded','refund_failed','refunding') NOT NULL DEFAULT 'pending';
