-- Whether a counter's value and history are shown on the public counters page (#1741). Off for
-- every existing counter: publishing is opt-in.
ALTER TABLE counter ADD COLUMN is_public TINYINT(1) NOT NULL DEFAULT 0;
