/**
 * D1 schema statements applied once per Worker isolate before the first query.
 * Held byte-for-byte equal to feedback/schema.sql by tests/feedback-worker.test.ts.
 */

export const SCHEMA_STATEMENTS = [
	[
		"CREATE TABLE IF NOT EXISTS feedback (",
		"\tid TEXT PRIMARY KEY,",
		"\treceived_at TEXT NOT NULL,",
		"\tday TEXT NOT NULL,",
		"\tmessage TEXT NOT NULL,",
		"\tnotified_at TEXT",
		")",
	].join("\n"),
	[
		"CREATE INDEX IF NOT EXISTS idx_feedback_notified_received",
		"\tON feedback (notified_at, received_at, id)",
	].join("\n"),
	[
		"CREATE INDEX IF NOT EXISTS idx_feedback_received",
		"\tON feedback (received_at, id)",
	].join("\n"),
	[
		"CREATE TABLE IF NOT EXISTS feedback_daily_counts (",
		"\tday TEXT PRIMARY KEY,",
		"\tcount INTEGER NOT NULL CHECK (count >= 0)",
		")",
	].join("\n"),
] as const;

/** Exact SQL matching feedback/schema.sql. */
export const SCHEMA_SQL = `${SCHEMA_STATEMENTS.map((statement) => `${statement};`).join("\n\n")}\n`;
