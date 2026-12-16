/**
 * Cloudflare D1 implementation of FeedbackStore.
 *
 * Ensures the schema once per isolate (cached promise in `schemaCache`, cleared
 * on error so a transient D1 failure never poisons the isolate).
 *
 * Enforces the daily cap with a per-day counter row in `feedback_daily_counts`:
 * once the day reaches `dailyCap`, every refused request does a single primary-key
 * read (`SELECT count ...`) and zero writes, rather than a `COUNT(*)` scan.
 * When under the cap, an atomic conditional upsert claims a slot before inserting
 * into `feedback`, preventing concurrent bursts from exceeding the cap.
 */

import { SCHEMA_STATEMENTS } from "./schema";
import type {
	AdminFeedbackMessage,
	FeedbackRow,
	FeedbackStore,
	ListMessagesPage,
	ListMessagesQuery,
	StoreWriteResult,
} from "./store";

export interface D1MetaLike {
	changes?: number;
}

export interface D1ResultLike<T = Record<string, unknown>> {
	success: boolean;
	results: T[];
	meta: D1MetaLike;
}

export interface D1PreparedStatementLike {
	bind(...values: unknown[]): D1PreparedStatementLike;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	run(): Promise<D1ResultLike>;
	all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

export interface D1DatabaseLike {
	prepare(query: string): D1PreparedStatementLike;
	batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

/** Holds the per-isolate schema initialization promise. */
export interface SchemaCache {
	ready: Promise<void> | null;
}

/**
 * Cloudflare D1 allows at most 100 bound parameters per SQL statement.
 * POST /admin/notified accepts up to 200 IDs, so updates are chunked to at most
 * 90 IDs (+ 1 timestamp = 91 parameters) per statement inside a single batch.
 */
const MAX_IDS_PER_UPDATE = 90;

export function createD1FeedbackStore(db: D1DatabaseLike, schemaCache: SchemaCache = { ready: null }): FeedbackStore {
	async function applySchema(): Promise<void> {
		const results = await db.batch(SCHEMA_STATEMENTS.map((statement) => db.prepare(statement)));
		for (const result of results) {
			if (!result.success) throw new Error("D1 schema initialization failed");
		}
	}

	function ensureSchema(): Promise<void> {
		if (schemaCache.ready === null) {
			schemaCache.ready = applySchema().catch((error: unknown) => {
				schemaCache.ready = null;
				throw error;
			});
		}
		return schemaCache.ready;
	}

	return {
		async writeFeedback(row: FeedbackRow, dailyCap: number): Promise<StoreWriteResult> {
			if (dailyCap <= 0) return { status: "cap_reached" };
			await ensureSchema();

			// Fast path under flood: one primary-key row read and zero writes once capped.
			const existing = await db
				.prepare("SELECT count FROM feedback_daily_counts WHERE day = ?1")
				.bind(row.day)
				.first<{ count: number }>();
			if (existing !== null && existing.count >= dailyCap) {
				return { status: "cap_reached" };
			}

			// Atomically claim one slot for `row.day` only while count < dailyCap.
			const claim = await db
				.prepare(
					"INSERT INTO feedback_daily_counts (day, count) VALUES (?1, 1) " +
						"ON CONFLICT(day) DO UPDATE SET count = count + 1 WHERE feedback_daily_counts.count < ?2",
				)
				.bind(row.day, dailyCap)
				.run();
			if (!claim.success) throw new Error("D1 daily counter update failed");
			if ((claim.meta.changes ?? 0) !== 1) {
				return { status: "cap_reached" };
			}

			// Store only the five contract columns and nothing else.
			try {
				const inserted = await db
					.prepare("INSERT INTO feedback (id, received_at, day, message, notified_at) VALUES (?1, ?2, ?3, ?4, NULL)")
					.bind(row.id, row.received_at, row.day, row.message)
					.run();
				if (!inserted.success) throw new Error("D1 feedback insert failed");
			} catch (insertError) {
				// Best-effort release of the claimed daily slot, clamped above zero.
				// If the decrement itself fails, the slot stays consumed: that errs on
				// the safe side of enforcing the daily cap and is acceptable.
				try {
					await db
						.prepare("UPDATE feedback_daily_counts SET count = count - 1 WHERE day = ?1 AND count > 0")
						.bind(row.day)
						.run();
				} catch {
					// Leave the slot consumed and rethrow the original insert error.
				}
				throw insertError;
			}

			return { status: "stored" };
		},

		async listMessages(query: ListMessagesQuery): Promise<ListMessagesPage> {
			await ensureSchema();
			const direction = query.order === "desc" ? "DESC" : "ASC";
			const comparator = query.order === "desc" ? "<" : ">";
			const conditions: string[] = [];
			const listParams: unknown[] = [];
			if (query.state === "new") {
				conditions.push("notified_at IS NULL");
			}
			if (query.cursor !== undefined) {
				conditions.push(`(received_at, id) ${comparator} (?1, ?2)`);
				listParams.push(query.cursor.received_at, query.cursor.id);
			}
			const listWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")} ` : "";
			const limitParam = listParams.length + 1;
			listParams.push(query.limit + 1);

			const listStmt = db
				.prepare(
					`SELECT id, received_at, notified_at, message FROM feedback ${listWhere}ORDER BY received_at ${direction}, id ${direction} LIMIT ?${limitParam}`,
				)
				.bind(...listParams);
			const countStmt = db.prepare(
				query.state === "new" ? "SELECT COUNT(*) AS total FROM feedback WHERE notified_at IS NULL" : "SELECT COUNT(*) AS total FROM feedback",
			);

			const [listResult, countResult] = await db.batch([listStmt, countStmt]);
			if (!listResult?.success || !countResult?.success) {
				throw new Error("D1 feedback query failed");
			}

			const hasMore = listResult.results.length > query.limit;
			const pageRows = hasMore ? listResult.results.slice(0, query.limit) : listResult.results;
			const messages: AdminFeedbackMessage[] = pageRows.map((record) => ({
				id: String(record.id),
				received_at: String(record.received_at),
				notified_at: record.notified_at === null || record.notified_at === undefined ? null : String(record.notified_at),
				message: String(record.message),
			}));
			const totalRow = countResult.results[0] as { total?: unknown } | undefined;
			const total = Number(totalRow?.total ?? 0);
			return { messages, total, hasMore };
		},

		async markNotified(ids: readonly string[], notifiedAt: string): Promise<number> {
			const unique = [...new Set(ids)];
			if (unique.length === 0) return 0;
			await ensureSchema();

			const statements: D1PreparedStatementLike[] = [];
			for (let offset = 0; offset < unique.length; offset += MAX_IDS_PER_UPDATE) {
				const chunk = unique.slice(offset, offset + MAX_IDS_PER_UPDATE);
				const placeholders = chunk.map((_, index) => `?${index + 2}`).join(", ");
				statements.push(
					db
						.prepare(`UPDATE feedback SET notified_at = ?1 WHERE notified_at IS NULL AND id IN (${placeholders})`)
						.bind(notifiedAt, ...chunk),
				);
			}

			const results = await db.batch(statements);
			let marked = 0;
			for (const result of results) {
				if (!result.success) throw new Error("D1 feedback notification update failed");
				marked += result.meta.changes ?? 0;
			}
			return marked;
		},
	};
}
