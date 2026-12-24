ALTER TABLE redemption_handled ADD COLUMN welcome_verdict ENUM('accepted','refunded') NULL AFTER pricing_applied;
