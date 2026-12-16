CREATE TABLE IF NOT EXISTS feedback (
	id TEXT PRIMARY KEY,
	received_at TEXT NOT NULL,
	day TEXT NOT NULL,
	message TEXT NOT NULL,
	notified_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_feedback_notified_received
	ON feedback (notified_at, received_at, id);

CREATE INDEX IF NOT EXISTS idx_feedback_received
	ON feedback (received_at, id);

CREATE TABLE IF NOT EXISTS feedback_daily_counts (
	day TEXT PRIMARY KEY,
	count INTEGER NOT NULL CHECK (count >= 0)
);
