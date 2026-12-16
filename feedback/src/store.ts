/**
 * Minimal storage and rate-limit interfaces for the feedback Worker.
 * Keeps the request handler pure so tests run under plain `bun test` with a
 * fake store and fake rate limiter, with no Cloudflare test runtime needed.
 */

/** The exact five columns stored in the `feedback` table, and nothing else. */
export interface FeedbackRow {
	id: string;
	/** ISO 8601 UTC timestamp with milliseconds (Date.prototype.toISOString). */
	received_at: string;
	/** UTC date YYYY-MM-DD derived from received_at. */
	day: string;
	message: string;
	notified_at: null;
}

/** Shape returned for each item of GET /admin/messages. */
export interface AdminFeedbackMessage {
	id: string;
	received_at: string;
	notified_at: string | null;
	message: string;
}

export type MessageState = "new" | "all";

export type StoreWriteResult = { status: "stored" } | { status: "cap_reached" };

export interface FeedbackStore {
	writeFeedback(row: FeedbackRow, dailyCap: number): Promise<StoreWriteResult>;
	listMessages(state: MessageState, limit: number): Promise<{ messages: AdminFeedbackMessage[]; total: number }>;
	markNotified(ids: readonly string[], notifiedAt: string): Promise<number>;
}

/** Matches Cloudflare Workers Rate Limiting binding (`env.FeedbackRateLimit`). */
export interface RateLimiter {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}
