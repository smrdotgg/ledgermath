/**
 * The feedback Worker (feedback/src/*): public contract, admin contract,
 * schema equality with feedback/schema.sql, and real SQLite verification of
 * the D1 store adapter and Worker entrypoint. Runs with plain `bun test`.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	createD1FeedbackStore,
	type D1DatabaseLike,
	type D1PreparedStatementLike,
	type D1ResultLike,
	type SchemaCache,
} from "../feedback/src/d1-store";
import {
	decodeAdminCursor,
	encodeAdminCursor,
	FEEDBACK_UNAVAILABLE_MESSAGE,
	handleFeedbackRequest,
	type HandlerOptions,
	MAX_ADMIN_CURSOR_LENGTH,
	PUBLIC_ALLOWED_METHODS,
	USAGE_NOTE,
} from "../feedback/src/handler";
import { SCHEMA_SQL } from "../feedback/src/schema";
import type {
	AdminFeedbackMessage,
	FeedbackRow,
	FeedbackStore,
	ListMessagesPage,
	ListMessagesQuery,
	RateLimiter,
	StoreWriteResult,
} from "../feedback/src/store";
import { createFeedbackWorker, readAdminSecret } from "../feedback/src/worker";
import { FEEDBACK_DAILY_CAP, FEEDBACK_DOCS_URL, FEEDBACK_MAX_BODY_BYTES, FEEDBACK_MAX_MESSAGE_LENGTH } from "../infra/feedback/feedback-hosting";

const ROOT = join(import.meta.dir, "..");
const BASE_URL = "https://feedback.ledgermath.com";

/** In-memory fake store recording every write row verbatim so tests can inspect columns. */
function makeFakeStore() {
	const writes: FeedbackRow[] = [];
	const rows: Array<Omit<FeedbackRow, "notified_at"> & { notified_at: string | null }> = [];
	const dailyCounts = new Map<string, number>();
	let listCalls = 0;
	let markCalls = 0;

	const compareAsc = (a: { received_at: string; id: string }, b: { received_at: string; id: string }): number => {
		if (a.received_at !== b.received_at) return a.received_at < b.received_at ? -1 : 1;
		if (a.id !== b.id) return a.id < b.id ? -1 : 1;
		return 0;
	};

	const store: FeedbackStore = {
		async writeFeedback(row: FeedbackRow, dailyCap: number): Promise<StoreWriteResult> {
			const count = dailyCounts.get(row.day) ?? 0;
			if (count >= dailyCap) return { status: "cap_reached" };
			dailyCounts.set(row.day, count + 1);
			writes.push({ ...row });
			rows.push({ ...row, notified_at: null });
			return { status: "stored" };
		},
		async listMessages(query: ListMessagesQuery): Promise<ListMessagesPage> {
			listCalls++;
			const stateFiltered = rows.filter((row) => query.state === "all" || row.notified_at === null);
			const total = stateFiltered.length;
			const sorted = [...stateFiltered].sort((a, b) => (query.order === "desc" ? compareAsc(b, a) : compareAsc(a, b)));
			const afterCursor =
				query.cursor === undefined
					? sorted
					: sorted.filter((row) => {
							const cmp = compareAsc(row, query.cursor!);
							return query.order === "desc" ? cmp < 0 : cmp > 0;
						});
			const hasMore = afterCursor.length > query.limit;
			return {
				messages: afterCursor.slice(0, query.limit).map((row) => ({
					id: row.id,
					received_at: row.received_at,
					notified_at: row.notified_at,
					message: row.message,
				})),
				total,
				hasMore,
			};
		},
		async markNotified(ids: readonly string[], notifiedAt: string): Promise<number> {
			markCalls++;
			const set = new Set(ids);
			let marked = 0;
			for (const row of rows) {
				if (set.has(row.id) && row.notified_at === null) {
					row.notified_at = notifiedAt;
					marked++;
				}
			}
			return marked;
		},
	};

	return {
		store,
		writes,
		rows,
		dailyCounts,
		get listCalls() {
			return listCalls;
		},
		get markCalls() {
			return markCalls;
		},
	};
}

function makeFakeRateLimiter(limitPerKey: number) {
	const counts = new Map<string, number>();
	const keys: string[] = [];
	const rateLimiter: RateLimiter = {
		async limit({ key }: { key: string }): Promise<{ success: boolean }> {
			keys.push(key);
			const next = (counts.get(key) ?? 0) + 1;
			counts.set(key, next);
			return { success: next <= limitPerKey };
		},
	};
	return { rateLimiter, counts, keys };
}

function assertPublicHeaders(response: Response): void {
	expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
	expect(response.headers.get("Cache-Control")).toBe("no-store");
}

function assertAdminHeaders(response: Response): void {
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	expect(response.headers.get("Access-Control-Allow-Methods")).toBeNull();
	expect(response.headers.get("Access-Control-Allow-Headers")).toBeNull();
}

/**
 * Real SQLite adapter implementing Cloudflare D1's prepare/bind/first/run/all/batch
 * API, including D1's 100-bound-parameter-per-query limit and SQL statement logging.
 */
function makeSqliteD1(sqlite: Database) {
	const queries: Array<{ sql: string; params: unknown[] }> = [];

	class Statement implements D1PreparedStatementLike {
		readonly sql: string;
		readonly params: unknown[];
		constructor(sql: string, params: unknown[] = []) {
			this.sql = sql;
			this.params = params;
		}
		bind(...values: unknown[]): D1PreparedStatementLike {
			return new Statement(this.sql, values);
		}
		private checkedParams(): unknown[] {
			if (this.params.length > 100) {
				throw new Error(`D1_ERROR: too many SQL variables (${this.params.length} > 100)`);
			}
			return this.params;
		}
		async first<T = Record<string, unknown>>(): Promise<T | null> {
			const params = this.checkedParams();
			queries.push({ sql: this.sql, params });
			const row = sqlite.query(this.sql).get(...(params as never[])) as T | null;
			return row ?? null;
		}
		async run(): Promise<D1ResultLike> {
			const params = this.checkedParams();
			queries.push({ sql: this.sql, params });
			const info = sqlite.query(this.sql).run(...(params as never[]));
			return { success: true, results: [], meta: { changes: info.changes } };
		}
		async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
			const params = this.checkedParams();
			queries.push({ sql: this.sql, params });
			const rows = sqlite.query(this.sql).all(...(params as never[])) as T[];
			return { success: true, results: rows, meta: {} };
		}
	}

	const db: D1DatabaseLike = {
		prepare(query: string): D1PreparedStatementLike {
			return new Statement(query);
		},
		async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
			const results: D1ResultLike<T>[] = [];
			sqlite.run("BEGIN");
			try {
				for (const stmt of statements) {
					const s = stmt as Statement;
					const params = s.params;
					if (params.length > 100) {
						throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
					}
					queries.push({ sql: s.sql, params });
					const trimmed = s.sql.trimStart().toUpperCase();
					if (trimmed.startsWith("SELECT")) {
						const rows = sqlite.query(s.sql).all(...(params as never[])) as T[];
						results.push({ success: true, results: rows, meta: {} });
					} else {
						const info = sqlite.query(s.sql).run(...(params as never[]));
						results.push({ success: true, results: [], meta: { changes: info.changes } });
					}
				}
				sqlite.run("COMMIT");
				return results;
			} catch (error) {
				sqlite.run("ROLLBACK");
				throw error;
			}
		},
	};

	return { db, queries };
}

describe("schema equality", () => {
	test("feedback/schema.sql matches SCHEMA_SQL in feedback/src/schema.ts byte-for-byte", () => {
		const fileSql = readFileSync(join(ROOT, "feedback", "schema.sql"), "utf8");
		expect(fileSql).toBe(SCHEMA_SQL);
	});
});

describe("public endpoints (GET, HEAD, OPTIONS, routing)", () => {
	test("GET / returns 200 text/plain with curl example, limits, data warning, docs link, and CORS + no-store", async () => {
		const { store } = makeFakeStore();
		const res = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method: "GET" }), { store });
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		assertPublicHeaders(res);
		const text = await res.text();
		expect(text).toBe(USAGE_NOTE);
		expect(text).toContain("curl -X POST https://feedback.ledgermath.com/");
		expect(text).toContain("Do not include credentials, personal data or private business data");
		expect(text).toContain(FEEDBACK_DOCS_URL);
		expect(text).toContain("10,000");
		expect(text).toContain("Basic Multilingual Plane");
		expect(text).toContain("emoji");
		expect(text).toContain("POST requests");
		expect(text).toContain("per UTC day");
		expect(text).toContain("65,536");
		expect(text).toContain("500");
	});

	test("HEAD / returns 200 text/plain with empty body and identical public headers", async () => {
		const { store } = makeFakeStore();
		const res = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method: "HEAD" }), { store });
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		assertPublicHeaders(res);
		expect(await res.text()).toBe("");
	});

	test("OPTIONS / returns 204 with CORS preflight headers and no-store", async () => {
		const { store } = makeFakeStore();
		const res = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method: "OPTIONS" }), { store });
		expect(res.status).toBe(204);
		assertPublicHeaders(res);
		expect(res.headers.get("Access-Control-Allow-Methods")).toBe(PUBLIC_ALLOWED_METHODS);
		expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type");
		expect(await res.text()).toBe("");
	});

	test("unsupported methods on / return 405 MethodNotAllowed with Allow header and CORS", async () => {
		const { store } = makeFakeStore();
		for (const method of ["PUT", "DELETE", "PATCH"]) {
			const res = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method }), { store });
			expect(res.status).toBe(405);
			expect(res.headers.get("Allow")).toBe(PUBLIC_ALLOWED_METHODS);
			assertPublicHeaders(res);
			expect(await res.json()).toMatchObject({ _tag: "MethodNotAllowed", message: expect.any(String) });
		}
	});

	test("unknown paths outside /admin/ return 404 NotFound with CORS", async () => {
		const { store } = makeFakeStore();
		for (const path of ["/health", "/feedback", "/v1/feedback", "/admin"]) {
			const res = await handleFeedbackRequest(new Request(`${BASE_URL}${path}`, { method: "GET" }), { store });
			expect(res.status).toBe(404);
			assertPublicHeaders(res);
			expect(await res.json()).toMatchObject({ _tag: "NotFound", message: expect.any(String) });
		}
	});
	test("plain HTTP: GET/HEAD / redirect 308 to https:, all other plain HTTP requests answer 400 without reading body, calling limiter, or touching store", async () => {
		const fake = makeFakeStore();
		const { rateLimiter, keys } = makeFakeRateLimiter(5);

		// GET / and HEAD / (with and without query string) -> 308 with Location on https: and public headers.
		for (const [method, url, expectedLocation] of [
			["GET", "http://feedback.ledgermath.com/", "https://feedback.ledgermath.com/"],
			["HEAD", "http://feedback.ledgermath.com/", "https://feedback.ledgermath.com/"],
			["GET", "http://feedback.ledgermath.com/?from=http", "https://feedback.ledgermath.com/?from=http"],
		] as const) {
			const res = await handleFeedbackRequest(new Request(url, { method }), {
				store: fake.store,
				rateLimiter,
				adminSecret: "admin-secret",
			});
			expect(res.status).toBe(308);
			expect(res.headers.get("Location")).toBe(expectedLocation);
			assertPublicHeaders(res);
			expect(await res.text()).toBe("");
		}

		// POST / over plain HTTP must NOT read body, call limiter, or write to store.
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"message":"plain http"}'));
				controller.close();
			},
		});
		const postReq = new Request("http://feedback.ledgermath.com/", {
			method: "POST",
			headers: { "CF-Connecting-IP": "203.0.113.5" },
			body: stream,
		});
		const postRes = await handleFeedbackRequest(postReq, { store: fake.store, rateLimiter, adminSecret: "admin-secret" });
		expect(postRes.status).toBe(400);
		assertPublicHeaders(postRes);
		expect(await postRes.json()).toEqual({
			_tag: "RequestInvalid",
			message: "Use https://feedback.ledgermath.com/.",
		});
		expect(postReq.bodyUsed).toBe(false);
		expect(stream.locked).toBe(false);

		// OPTIONS /, PUT /, unknown paths, and /admin/* (both with adminSecret set and unset) -> identical 400 RequestInvalid.
		for (const adminSecret of ["admin-secret", undefined, ""]) {
			for (const [method, path] of [
				["OPTIONS", "/"],
				["PUT", "/"],
				["GET", "/unknown"],
				["GET", "/admin/messages"],
				["POST", "/admin/notified"],
				["GET", "/admin/anything"],
			] as const) {
				const res = await handleFeedbackRequest(
					new Request(`http://feedback.ledgermath.com${path}`, {
						method,
						headers: { Authorization: "Bearer admin-secret", "CF-Connecting-IP": "203.0.113.5" },
					}),
					{ store: fake.store, rateLimiter, adminSecret },
				);
				expect({ adminSecret, method, path, status: res.status }).toEqual({ adminSecret, method, path, status: 400 });
				assertPublicHeaders(res);
				expect(await res.json()).toEqual({
					_tag: "RequestInvalid",
					message: "Use https://feedback.ledgermath.com/.",
				});
			}
		}

		expect(keys).toEqual([]);
		expect(fake.writes).toEqual([]);
		expect(fake.listCalls).toBe(0);
		expect(fake.markCalls).toBe(0);
	});
});

describe("POST / contract", () => {
	test("accepts valid message only after the store write resolves, and stores ONLY the five columns", async () => {
		const recorded: FeedbackRow[] = [];
		let releaseWrite: (() => void) | undefined;
		let writeStarted = false;
		const store: FeedbackStore = {
			async writeFeedback(row: FeedbackRow): Promise<StoreWriteResult> {
				writeStarted = true;
				recorded.push(row);
				await new Promise<void>((resolve) => {
					releaseWrite = resolve;
				});
				return { status: "stored" };
			},
			async listMessages() {
				return { messages: [], total: 0, hasMore: false };
			},
			async markNotified() {
				return 0;
			},
		};

		const req = new Request(`${BASE_URL}/`, {
			method: "POST",
			headers: {
				"CF-Connecting-IP": "203.0.113.42",
				"User-Agent": "TestAgent/1.0",
				"X-Forwarded-For": "198.51.100.7",
				Referer: "https://example.com/",
				Cookie: "session=secret",
			},
			body: JSON.stringify({ message: "The c8i.2xlarge row is missing." }),
		});

		let settled = false;
		const pending = handleFeedbackRequest(req, {
			store,
			clock: () => new Date("2026-12-16T14:05:09.123Z"),
			idGenerator: () => "11111111-2222-4333-8444-555555555555",
		}).then((res) => {
			settled = true;
			return res;
		});

		// Give the event loop a turn: store write started, response MUST NOT have resolved yet.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(writeStarted).toBe(true);
		expect(settled).toBe(false);

		releaseWrite?.();
		const res = await pending;
		expect(res.status).toBe(200);
		assertPublicHeaders(res);
		expect(await res.json()).toEqual({ status: "accepted" });

		// Assert ONLY the five contract columns were passed to the store, and no header/IP leaked.
		expect(recorded).toHaveLength(1);
		expect(Object.keys(recorded[0]!).sort()).toEqual(["day", "id", "message", "notified_at", "received_at"]);
		expect(recorded[0]).toEqual({
			id: "11111111-2222-4333-8444-555555555555",
			received_at: "2026-12-16T14:05:09.123Z",
			day: "2026-12-16",
			message: "The c8i.2xlarge row is missing.",
			notified_at: null,
		});
		const serialized = JSON.stringify(recorded[0]);
		expect(serialized).not.toContain("203.0.113.42");
		expect(serialized).not.toContain("TestAgent");
		expect(serialized).not.toContain("198.51.100.7");
		expect(serialized).not.toContain("session=secret");
	});

	test("does not require Content-Type header (works with none or text/plain)", async () => {
		const { store, writes } = makeFakeStore();
		for (const headers of [{} as Record<string, string>, { "Content-Type": "text/plain" }, { "Content-Type": "application/octet-stream" }]) {
			const req = new Request(`${BASE_URL}/`, {
				method: "POST",
				headers,
				body: '{"message":"hello without json header"}',
			});
			const res = await handleFeedbackRequest(req, { store });
			expect(res.status).toBe(200);
			assertPublicHeaders(res);
			expect(await res.json()).toEqual({ status: "accepted" });
		}
		expect(writes).toHaveLength(3);
	});

	test("store failure returns 503 FeedbackUnavailable with exact message, never 200", async () => {
		const store: FeedbackStore = {
			async writeFeedback(): Promise<StoreWriteResult> {
				throw new Error("D1 unavailable");
			},
			async listMessages() {
				return { messages: [], total: 0, hasMore: false };
			},
			async markNotified() {
				return 0;
			},
		};
		const res = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: "db down" }) }),
			{ store },
		);
		expect(res.status).toBe(503);
		assertPublicHeaders(res);
		expect(await res.json()).toEqual({
			_tag: "FeedbackUnavailable",
			message: FEEDBACK_UNAVAILABLE_MESSAGE,
		});
	});

	test("rejects invalid JSON, non-object JSON, extra keys, missing message, non-string, whitespace-only, and > 10,000 chars with 400 RequestInvalid", async () => {
		const { store, writes } = makeFakeStore();
		const invalidBodies = [
			"",
			"not json",
			"null",
			"[]",
			'"hello"',
			"123",
			"true",
			"{}",
			'{"message":"ok","extra":1}',
			'{"message":"ok","__proto__":{}}',
			'{"text":"wrong key"}',
			'{"message":123}',
			'{"message":null}',
			'{"message":["a"]}',
			'{"message":{}}',
			'{"message":""}',
			'{"message":"   "}',
			'{"message":"\\n\\t\\r "}',
			JSON.stringify({ message: "\u00A0\u2003\u3000" }),
			JSON.stringify({ message: "a".repeat(FEEDBACK_MAX_MESSAGE_LENGTH + 1) }),
		];

		for (const body of invalidBodies) {
			const res = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method: "POST", body }), { store });
			expect({ body: body.slice(0, 40), status: res.status }).toEqual({ body: body.slice(0, 40), status: 400 });
			assertPublicHeaders(res);
			expect(await res.json()).toMatchObject({ _tag: "RequestInvalid", message: expect.any(String) });
		}

		// Invalid UTF-8 bytes also yield 400 RequestInvalid.
		const badUtf8 = new Request(`${BASE_URL}/`, { method: "POST", body: new Uint8Array([0xff, 0xfe, 0xfd]) });
		const utf8Res = await handleFeedbackRequest(badUtf8, { store });
		expect(utf8Res.status).toBe(400);
		assertPublicHeaders(utf8Res);
		expect(await utf8Res.json()).toMatchObject({ _tag: "RequestInvalid" });

		// Exactly 10,000 characters is accepted.
		const exactMax = new Request(`${BASE_URL}/`, {
			method: "POST",
			body: JSON.stringify({ message: "x".repeat(FEEDBACK_MAX_MESSAGE_LENGTH) }),
		});
		const maxRes = await handleFeedbackRequest(exactMax, { store });
		expect(maxRes.status).toBe(200);
		expect(await maxRes.json()).toEqual({ status: "accepted" });
		expect(writes).toHaveLength(1);
		expect(writes[0]?.message.length).toBe(10_000);
	});

	test("enforces the 65,536-byte streaming body cap without trusting Content-Length", async () => {
		const { store, writes } = makeFakeStore();

		// Build a valid JSON body of exactly 65,536 bytes (using leading spaces before the object).
		const base = '{"message":"ok"}';
		const exact65536 = `${" ".repeat(FEEDBACK_MAX_BODY_BYTES - base.length)}${base}`;
		expect(new TextEncoder().encode(exact65536).byteLength).toBe(65_536);

		// Even with a lying huge Content-Length, an actual 65,536-byte body is accepted.
		const okRes = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, {
				method: "POST",
				headers: { "Content-Length": "99999999" },
				body: exact65536,
			}),
			{ store },
		);
		expect(okRes.status).toBe(200);
		expect(writes).toHaveLength(1);

		// 65,537 bytes streamed in chunks with a lying small Content-Length is cut off with 413 RequestTooLarge.
		let chunksRead = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksRead++;
				if (chunksRead <= 10) {
					controller.enqueue(new Uint8Array(10_000).fill(0x20));
				} else {
					controller.close();
				}
			},
		});
		const tooLargeRes = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, {
				method: "POST",
				headers: { "Content-Length": "10" },
				body: stream,
			}),
			{ store },
		);
		expect(tooLargeRes.status).toBe(413);
		assertPublicHeaders(tooLargeRes);
		expect(await tooLargeRes.json()).toMatchObject({ _tag: "RequestTooLarge", message: expect.any(String) });
		// Stopped reading right after crossing 65,536 bytes (7 chunks = 70,000 bytes, not all 10).
		expect(chunksRead).toBe(7);
		expect(writes).toHaveLength(1);

		// Exactly 65,537 bytes (one byte over) -> 413.
		const oneOver = `${" ".repeat(FEEDBACK_MAX_BODY_BYTES + 1 - base.length)}${base}`;
		expect(new TextEncoder().encode(oneOver).byteLength).toBe(65_537);
		const overRes = await handleFeedbackRequest(new Request(`${BASE_URL}/`, { method: "POST", body: oneOver }), { store });
		expect(overRes.status).toBe(413);
		assertPublicHeaders(overRes);
	});

	test("enforces the per-address rate limit when a limiter and CF-Connecting-IP are present, without storing the address", async () => {
		const { store, writes } = makeFakeStore();
		const { rateLimiter, keys } = makeFakeRateLimiter(5);

		for (let i = 0; i < 5; i++) {
			const res = await handleFeedbackRequest(
				new Request(`${BASE_URL}/`, {
					method: "POST",
					headers: { "CF-Connecting-IP": "198.51.100.10" },
					body: JSON.stringify({ message: `msg ${i}` }),
				}),
				{ store, rateLimiter },
			);
			expect(res.status).toBe(200);
		}

		// 6th request from same IP -> 429 TooManyRequests, nothing written to store.
		const limited = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, {
				method: "POST",
				headers: { "CF-Connecting-IP": "198.51.100.10" },
				body: JSON.stringify({ message: "msg 6" }),
			}),
			{ store, rateLimiter },
		);
		expect(limited.status).toBe(429);
		assertPublicHeaders(limited);
		expect(await limited.json()).toMatchObject({ _tag: "TooManyRequests", message: expect.any(String) });
		expect(writes).toHaveLength(5);
		expect(keys).toEqual(Array(6).fill("198.51.100.10"));

		// Different IP is still allowed.
		const otherIp = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, {
				method: "POST",
				headers: { "CF-Connecting-IP": "198.51.100.11" },
				body: JSON.stringify({ message: "from another IP" }),
			}),
			{ store, rateLimiter },
		);
		expect(otherIp.status).toBe(200);
		expect(writes).toHaveLength(6);
		for (const row of writes) {
			expect(JSON.stringify(row)).not.toContain("198.51.100.");
		}
	});

	test("enforces the 500-per-UTC-day cap and resets on the next UTC day", async () => {
		const { store, writes } = makeFakeStore();
		let now = new Date("2026-12-16T23:59:00.000Z");
		const options: HandlerOptions = { store, clock: () => now };

		for (let i = 0; i < FEEDBACK_DAILY_CAP; i++) {
			const res = await handleFeedbackRequest(
				new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: `m${i}` }) }),
				options,
			);
			expect(res.status).toBe(200);
		}
		expect(writes).toHaveLength(500);

		// 501st on the same UTC day -> 503 FeedbackUnavailable without writing.
		const capped = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: "over cap" }) }),
			options,
		);
		expect(capped.status).toBe(503);
		assertPublicHeaders(capped);
		expect(await capped.json()).toEqual({ _tag: "FeedbackUnavailable", message: FEEDBACK_UNAVAILABLE_MESSAGE });
		expect(writes).toHaveLength(500);

		// Next UTC day -> accepted again.
		now = new Date("2026-12-17T00:00:00.000Z");
		const nextDay = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: "fresh day" }) }),
			options,
		);
		expect(nextDay.status).toBe(200);
		expect(writes).toHaveLength(501);
		expect(writes[500]?.day).toBe("2026-12-17");
	});
});

describe("admin endpoints (/admin/*)", () => {
	test("unset or empty FeedbackAdminSecret returns 404 for every /admin/ path with no-store and no CORS", async () => {
		const { store } = makeFakeStore();
		for (const adminSecret of [undefined, ""]) {
			for (const [method, path] of [
				["GET", "/admin/messages"],
				["POST", "/admin/notified"],
				["GET", "/admin/anything"],
			] as const) {
				const res = await handleFeedbackRequest(
					new Request(`${BASE_URL}${path}`, {
						method,
						headers: { Authorization: "Bearer anything" },
						...(method === "POST" ? { body: '{"ids":["1"]}' } : {}),
					}),
					{ store, adminSecret },
				);
				expect(res.status).toBe(404);
				assertAdminHeaders(res);
				expect(await res.json()).toMatchObject({ _tag: "NotFound" });
			}
		}
	});

	test("missing or wrong bearer secret returns 401 Unauthorized with no-store and no CORS", async () => {
		const { store } = makeFakeStore();
		const secret = "s3cr3t-admin-token-value";
		const badHeaders: Array<Record<string, string>> = [
			{},
			{ Authorization: "" },
			{ Authorization: "Bearer" },
			{ Authorization: "Bearer " },
			{ Authorization: `Basic ${secret}` },
			{ Authorization: "Bearer wrong-token" },
			{ Authorization: "Bearer s3cr3t-admin-token-valuX" }, // same length, 1 char off
			{ Authorization: `Bearer  ${secret}` }, // extra space before token
			{ Authorization: `Bearer ${secret}x` }, // extra trailing char
		];
		for (const headers of badHeaders) {
			const res = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages`, { method: "GET", headers }), {
				store,
				adminSecret: secret,
			});
			expect(res.status).toBe(401);
			assertAdminHeaders(res);
			expect(await res.json()).toMatchObject({ _tag: "Unauthorized" });
		}
	});

	test("GET /admin/messages lists ordered messages with state=new|all, limit, total, and no CORS", async () => {
		const { store } = makeFakeStore();
		const secret = "admin-secret-123";
		const auth = { Authorization: `Bearer ${secret}` };

		// Insert messages out of order, including ties on received_at to verify secondary sort by id.
		await store.writeFeedback({ id: "b-id", received_at: "2026-12-16T10:00:00.000Z", day: "2026-12-16", message: "second", notified_at: null }, 500);
		await store.writeFeedback({ id: "a-id", received_at: "2026-12-16T10:00:00.000Z", day: "2026-12-16", message: "first", notified_at: null }, 500);
		await store.writeFeedback({ id: "c-id", received_at: "2026-12-16T11:00:00.000Z", day: "2026-12-16", message: "third", notified_at: null }, 500);
		await store.markNotified(["a-id"], "2026-12-16T12:00:00.000Z");

		// Default state=new, limit=50, order=asc.
		const newRes = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages`, { headers: auth }), { store, adminSecret: secret });
		expect(newRes.status).toBe(200);
		assertAdminHeaders(newRes);
		expect(await newRes.json()).toEqual({
			messages: [
				{ id: "b-id", received_at: "2026-12-16T10:00:00.000Z", notified_at: null, message: "second" },
				{ id: "c-id", received_at: "2026-12-16T11:00:00.000Z", notified_at: null, message: "third" },
			],
			total: 2,
			next: null,
		});

		// state=all&limit=2: total ignores limit and reflects all 3 rows; order defaults to asc, next cursor is returned.
		const allRes = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages?state=all&limit=2`, { headers: auth }), {
			store,
			adminSecret: secret,
		});
		expect(allRes.status).toBe(200);
		assertAdminHeaders(allRes);
		const body = (await allRes.json()) as { messages: AdminFeedbackMessage[]; total: number; next: string | null };
		expect(body.messages).toEqual([
			{ id: "a-id", received_at: "2026-12-16T10:00:00.000Z", notified_at: "2026-12-16T12:00:00.000Z", message: "first" },
			{ id: "b-id", received_at: "2026-12-16T10:00:00.000Z", notified_at: null, message: "second" },
		]);
		expect(body.total).toBe(3);
		expect(typeof body.next).toBe("string");
		// Ensure `day` is not included in admin message objects.
		expect(Object.keys(body.messages[0]!).sort()).toEqual(["id", "message", "notified_at", "received_at"]);

		// Follow cursor to get the final row and next: null.
		const page2Res = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/messages?state=all&limit=2&cursor=${encodeURIComponent(body.next!)}`, { headers: auth }),
			{ store, adminSecret: secret },
		);
		expect(page2Res.status).toBe(200);
		expect(await page2Res.json()).toEqual({
			messages: [{ id: "c-id", received_at: "2026-12-16T11:00:00.000Z", notified_at: null, message: "third" }],
			total: 3,
			next: null,
		});

		// order=desc sorts by received_at DESC then id DESC (ties broken descending).
		const descPage1Res = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/messages?state=all&limit=2&order=desc`, { headers: auth }),
			{ store, adminSecret: secret },
		);
		expect(descPage1Res.status).toBe(200);
		const descPage1 = (await descPage1Res.json()) as { messages: AdminFeedbackMessage[]; total: number; next: string | null };
		expect(descPage1.messages.map((m) => m.id)).toEqual(["c-id", "b-id"]);
		expect(descPage1.total).toBe(3);
		expect(typeof descPage1.next).toBe("string");

		const descPage2Res = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/messages?state=all&limit=2&order=desc&cursor=${encodeURIComponent(descPage1.next!)}`, {
				headers: auth,
			}),
			{ store, adminSecret: secret },
		);
		expect(descPage2Res.status).toBe(200);
		expect(await descPage2Res.json()).toEqual({
			messages: [{ id: "a-id", received_at: "2026-12-16T10:00:00.000Z", notified_at: "2026-12-16T12:00:00.000Z", message: "first" }],
			total: 3,
			next: null,
		});

		// Invalid query parameters and malformed/mismatched cursors -> 400 RequestInvalid without touching store.
		const ascCursor = body.next!;
		const descCursor = descPage1.next!;
		const badJsonCursor = Buffer.from(JSON.stringify({ v: 1, state: "all", order: "asc", received_at: "2026-12-16T10:00:00.000Z", id: "b-id", extra: 1 })).toString("base64url");
		const wrongVersionCursor = Buffer.from(JSON.stringify({ v: 2, state: "all", order: "asc", received_at: "2026-12-16T10:00:00.000Z", id: "b-id" })).toString("base64url");
		const ctrlCharCursor = Buffer.from(JSON.stringify({ v: 1, state: "all", order: "asc", received_at: "2026-12-16T10:00:00.000Z", id: "bad\x1bid" })).toString("base64url");
		const oversizedCursor = "A".repeat(MAX_ADMIN_CURSOR_LENGTH + 1);
		// Non-canonical trailing bits: "YQ" encodes "a"; "YR" has non-zero unused low bits.
		expect(decodeAdminCursor("YR", "all", "asc")).toBeNull();
		expect(encodeAdminCursor({ state: "all", order: "asc", received_at: "2026-12-16T10:00:00.000Z", id: "b-id" })).toBe(ascCursor);

		for (const qs of [
			"?state=old",
			"?limit=0",
			"?limit=201",
			"?limit=-5",
			"?limit=10abc",
			"?limit=1.5",
			"?limit=",
			"?order=newest",
			"?order=ASC",
			"?order=",
			"?cursor=",
			"?cursor=not-valid-base64!",
			`?cursor=${ascCursor}=`, // padded base64url refused
			`?state=all&order=desc&cursor=${encodeURIComponent(ascCursor)}`, // order mismatch
			`?state=all&order=asc&cursor=${encodeURIComponent(descCursor)}`, // order mismatch
			`?state=new&order=asc&cursor=${encodeURIComponent(ascCursor)}`, // state mismatch
			`?state=all&order=asc&cursor=${encodeURIComponent(badJsonCursor)}`,
			`?state=all&order=asc&cursor=${encodeURIComponent(wrongVersionCursor)}`,
			`?state=all&order=asc&cursor=${encodeURIComponent(ctrlCharCursor)}`,
			`?state=all&order=asc&cursor=${encodeURIComponent(oversizedCursor)}`,
		]) {
			const bad = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages${qs}`, { headers: auth }), {
				store,
				adminSecret: secret,
			});
			expect({ qs: qs.slice(0, 50), status: bad.status }).toEqual({ qs: qs.slice(0, 50), status: 400 });
			assertAdminHeaders(bad);
			expect(await bad.json()).toMatchObject({ _tag: "RequestInvalid" });
		}
	});

	test("POST /admin/notified marks only NULL rows, ignores already-marked and unknown IDs, validates input", async () => {
		const { store } = makeFakeStore();
		const secret = "admin-secret-123";
		const auth = { Authorization: `Bearer ${secret}` };

		await store.writeFeedback({ id: "id-1", received_at: "2026-12-16T08:00:00.000Z", day: "2026-12-16", message: "one", notified_at: null }, 500);
		await store.writeFeedback({ id: "id-2", received_at: "2026-12-16T09:00:00.000Z", day: "2026-12-16", message: "two", notified_at: null }, 500);

		const firstMark = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/notified`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({ ids: ["id-1", "unknown-id"] }),
			}),
			{ store, adminSecret: secret, clock: () => new Date("2026-12-16T15:00:00.000Z") },
		);
		expect(firstMark.status).toBe(200);
		assertAdminHeaders(firstMark);
		expect(await firstMark.json()).toEqual({ status: "marked", marked: 1 });

		// Marking id-1 again MUST NOT overwrite its notified_at or count it as marked.
		const secondMark = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/notified`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({ ids: ["id-1", "id-2"] }),
			}),
			{ store, adminSecret: secret, clock: () => new Date("2026-12-16T16:00:00.000Z") },
		);
		expect(secondMark.status).toBe(200);
		expect(await secondMark.json()).toEqual({ status: "marked", marked: 1 });

		const all = await store.listMessages({ state: "all", limit: 50, order: "asc" });
		expect(all.messages).toEqual([
			{ id: "id-1", received_at: "2026-12-16T08:00:00.000Z", notified_at: "2026-12-16T15:00:00.000Z", message: "one" },
			{ id: "id-2", received_at: "2026-12-16T09:00:00.000Z", notified_at: "2026-12-16T16:00:00.000Z", message: "two" },
		]);

		// Invalid payloads -> 400.
		for (const body of [
			"not json",
			"{}",
			'{"ids":[]}',
			'{"ids":[""]}',
			'{"ids":[123]}',
			'{"ids":["a"],"extra":true}',
			JSON.stringify({ ids: Array.from({ length: 201 }, (_, i) => `id-${i}`) }),
		]) {
			const res = await handleFeedbackRequest(
				new Request(`${BASE_URL}/admin/notified`, { method: "POST", headers: auth, body }),
				{ store, adminSecret: secret },
			);
			expect(res.status).toBe(400);
			assertAdminHeaders(res);
		}
	});

	test("admin method mismatches and unknown admin paths return 405/404 with no-store and no CORS", async () => {
		const { store } = makeFakeStore();
		const secret = "admin-secret-123";
		const auth = { Authorization: `Bearer ${secret}` };

		const wrongMessages = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages`, { method: "POST", headers: auth }), {
			store,
			adminSecret: secret,
		});
		expect(wrongMessages.status).toBe(405);
		expect(wrongMessages.headers.get("Allow")).toBe("GET");
		assertAdminHeaders(wrongMessages);

		const wrongNotified = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/notified`, { method: "GET", headers: auth }), {
			store,
			adminSecret: secret,
		});
		expect(wrongNotified.status).toBe(405);
		expect(wrongNotified.headers.get("Allow")).toBe("POST");
		assertAdminHeaders(wrongNotified);

		const missing = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/nope`, { method: "GET", headers: auth }), {
			store,
			adminSecret: secret,
		});
		expect(missing.status).toBe(404);
		assertAdminHeaders(missing);
	});
});

describe("D1FeedbackStore on real SQLite and Worker entrypoint", () => {
	test("initializes schema once per cache, recovers after transient init error, enforces daily cap with 1 read and 0 writes when full, and chunks 200 notified IDs under D1's 100-param limit", async () => {
		const sqlite = new Database(":memory:");
		const { db, queries } = makeSqliteD1(sqlite);

		// First attempt fails schema init; cache must clear so the retry succeeds.
		let failOnce = true;
		const flakyDb: D1DatabaseLike = {
			prepare: (sql) => db.prepare(sql),
			async batch(stmts) {
				if (failOnce) {
					failOnce = false;
					throw new Error("transient D1 init failure");
				}
				return db.batch(stmts);
			},
		};
		const cache: SchemaCache = { ready: null };
		const store = createD1FeedbackStore(flakyDb, cache);

		await expect(
			store.writeFeedback({ id: "0", received_at: "2026-12-16T00:00:00.000Z", day: "2026-12-16", message: "first", notified_at: null }, 3),
		).rejects.toThrow("transient D1 init failure");
		expect(cache.ready).toBeNull();

		// Now write 3 rows (cap = 3): schema DDL runs once on the first succeeding call, never again.
		for (let i = 1; i <= 3; i++) {
			const res = await store.writeFeedback(
				{ id: `id-${i}`, received_at: `2026-12-16T00:00:0${i}.000Z`, day: "2026-12-16", message: `msg ${i}`, notified_at: null },
				3,
			);
			expect(res).toEqual({ status: "stored" });
		}
		const ddlCount = queries.filter((q) => q.sql.startsWith("CREATE ")).length;
		expect(ddlCount).toBe(4); // 2 tables + 2 indexes, applied once.

		// Table schema has ONLY the five expected columns.
		const columns = sqlite.query("PRAGMA table_info(feedback)").all() as Array<{ name: string }>;
		expect(columns.map((c) => c.name)).toEqual(["id", "received_at", "day", "message", "notified_at"]);

		// 4th write hits the cap: MUST execute ONLY 1 SELECT on feedback_daily_counts and 0 INSERT/UPDATE statements.
		const beforeFlood = queries.length;
		const refused = await store.writeFeedback(
			{ id: "id-4", received_at: "2026-12-16T00:00:04.000Z", day: "2026-12-16", message: "msg 4", notified_at: null },
			3,
		);
		expect(refused).toEqual({ status: "cap_reached" });
		const floodQueries = queries.slice(beforeFlood);
		expect(floodQueries).toHaveLength(1);
		expect(floodQueries[0]?.sql).toBe("SELECT count FROM feedback_daily_counts WHERE day = ?1");
		expect(floodQueries[0]?.params).toEqual(["2026-12-16"]);

		// Insert 200 more rows on a fresh UTC day and mark all 200 notified in one call (proving <= 100 params/query).
		const twoHundredIds: string[] = [];
		for (let i = 0; i < 200; i++) {
			const id = `bulk-${String(i).padStart(3, "0")}`;
			twoHundredIds.push(id);
			const res = await store.writeFeedback(
				{ id, received_at: `2026-12-17T00:00:${String(Math.floor(i / 4)).padStart(2, "0")}.${String((i % 4) * 200).padStart(3, "0")}Z`, day: "2026-12-17", message: `bulk ${i}`, notified_at: null },
				500,
			);
			expect(res).toEqual({ status: "stored" });
		}
		const listed = await store.listMessages({ state: "new", limit: 50, order: "asc" });
		expect(listed.messages).toHaveLength(50);
		expect(listed.total).toBe(203);
		expect(listed.hasMore).toBe(true);

		const markedFirst = await store.markNotified(twoHundredIds, "2026-12-17T01:00:00.000Z");
		expect(markedFirst).toBe(200);
		const markedAgain = await store.markNotified(twoHundredIds, "2026-12-17T02:00:00.000Z");
		expect(markedAgain).toBe(0);

		const remaining = await store.listMessages({ state: "new", limit: 50, order: "asc" });
		expect(remaining.total).toBe(3);
		expect(remaining.hasMore).toBe(false);
		expect(remaining.messages.map((m) => m.id)).toEqual(["id-1", "id-2", "id-3"]);

		sqlite.close();
	});

	test("transient insert failure releases its claimed daily slot so recovery still accepts up to cap ([503, 200, 200, 200, 503] at cap 3)", async () => {
		const sqlite = new Database(":memory:");
		const { db } = makeSqliteD1(sqlite);

		let failNextInsert = true;
		const flakyInsertDb: D1DatabaseLike = {
			batch: (stmts) => db.batch(stmts),
			prepare(sql: string): D1PreparedStatementLike {
				const inner = db.prepare(sql);
				if (!sql.startsWith("INSERT INTO feedback ")) return inner;
				const wrap = (stmt: D1PreparedStatementLike): D1PreparedStatementLike => ({
					bind: (...values) => wrap(stmt.bind(...values)),
					first: () => stmt.first(),
					all: () => stmt.all(),
					async run() {
						if (failNextInsert) {
							failNextInsert = false;
							throw new Error("transient D1 insert error");
						}
						return stmt.run();
					},
				});
				return wrap(inner);
			},
		};

		const store = createD1FeedbackStore(flakyInsertDb, { ready: null });
		let tick = 0;
		const options: HandlerOptions = {
			store,
			dailyCap: 3,
			clock: () => new Date(Date.parse("2026-12-16T12:00:00.000Z") + tick++ * 1000),
		};

		const statuses: number[] = [];
		for (let i = 0; i < 5; i++) {
			const res = await handleFeedbackRequest(
				new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: `msg ${i}` }) }),
				options,
			);
			statuses.push(res.status);
		}
		expect(statuses).toEqual([503, 200, 200, 200, 503]);

		const listed = await store.listMessages({ state: "all", limit: 50, order: "asc" });
		expect(listed.total).toBe(3);
		expect(listed.hasMore).toBe(false);
		expect(listed.messages.map((m) => m.message)).toEqual(["msg 1", "msg 2", "msg 3"]);
		const counter = sqlite.query("SELECT count FROM feedback_daily_counts WHERE day = ?1").get("2026-12-16") as { count: number };
		expect(counter.count).toBe(3);

		sqlite.close();
	});

	test("when both the insert and best-effort slot decrement fail, the slot stays consumed and the endpoint still answers 503", async () => {
		const sqlite = new Database(":memory:");
		const { db } = makeSqliteD1(sqlite);

		let failInsert = true;
		let failDecrement = true;
		const failingRollbackDb: D1DatabaseLike = {
			batch: (stmts) => db.batch(stmts),
			prepare(sql: string): D1PreparedStatementLike {
				const inner = db.prepare(sql);
				const isInsert = sql.startsWith("INSERT INTO feedback ");
				const isDecrement = sql.startsWith("UPDATE feedback_daily_counts SET count = count - 1");
				if (!isInsert && !isDecrement) return inner;
				const wrap = (stmt: D1PreparedStatementLike): D1PreparedStatementLike => ({
					bind: (...values) => wrap(stmt.bind(...values)),
					first: () => stmt.first(),
					all: () => stmt.all(),
					async run() {
						if (isInsert && failInsert) {
							failInsert = false;
							throw new Error("D1 insert failed");
						}
						if (isDecrement && failDecrement) {
							failDecrement = false;
							throw new Error("D1 decrement failed");
						}
						return stmt.run();
					},
				});
				return wrap(inner);
			},
		};

		const store = createD1FeedbackStore(failingRollbackDb, { ready: null });
		let tick = 0;
		const options: HandlerOptions = {
			store,
			dailyCap: 3,
			clock: () => new Date(Date.parse("2026-12-16T12:00:00.000Z") + tick++ * 1000),
		};

		// First write fails insert AND fails decrement -> 503, counter stays 1, 0 rows stored.
		const first = await handleFeedbackRequest(
			new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: "lost" }) }),
			options,
		);
		expect(first.status).toBe(503);
		expect(await first.json()).toEqual({ _tag: "FeedbackUnavailable", message: FEEDBACK_UNAVAILABLE_MESSAGE });
		const afterFirst = sqlite.query("SELECT count FROM feedback_daily_counts WHERE day = ?1").get("2026-12-16") as { count: number };
		expect(afterFirst.count).toBe(1);
		expect((await store.listMessages({ state: "all", limit: 50, order: "asc" })).total).toBe(0);

		// Two remaining slots at cap 3 succeed; the fourth hits the cap (safe side).
		const rest: number[] = [];
		for (let i = 1; i <= 3; i++) {
			const res = await handleFeedbackRequest(
				new Request(`${BASE_URL}/`, { method: "POST", body: JSON.stringify({ message: `ok ${i}` }) }),
				options,
			);
			rest.push(res.status);
		}
		expect(rest).toEqual([200, 200, 503]);

		sqlite.close();
	});

	test("worker entrypoint binds FeedbackDb, FeedbackRateLimit, and SST_RESOURCE_FeedbackAdminSecret end-to-end", async () => {
		expect(readAdminSecret(undefined)).toBeUndefined();
		expect(readAdminSecret("")).toBeUndefined();
		expect(readAdminSecret('{"value":""}')).toBeUndefined();
		expect(readAdminSecret("not json")).toBeUndefined();
		expect(readAdminSecret('{"value":"top-secret"}')).toBe("top-secret");

		const sqlite = new Database(":memory:");
		const { db } = makeSqliteD1(sqlite);
		const { rateLimiter } = makeFakeRateLimiter(5);
		const worker = createFeedbackWorker();
		const env = {
			FeedbackDb: db,
			FeedbackRateLimit: rateLimiter,
			SST_RESOURCE_FeedbackAdminSecret: JSON.stringify({ value: "worker-secret" }),
		};

		const postRes = await worker.fetch(
			new Request(`${BASE_URL}/`, {
				method: "POST",
				headers: { "CF-Connecting-IP": "203.0.113.99" },
				body: JSON.stringify({ message: "hello from worker test" }),
			}),
			env,
		);
		expect(postRes.status).toBe(200);
		expect(await postRes.json()).toEqual({ status: "accepted" });

		const listRes = await worker.fetch(
			new Request(`${BASE_URL}/admin/messages`, {
				headers: { Authorization: "Bearer worker-secret" },
			}),
			env,
		);
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as { messages: AdminFeedbackMessage[]; total: number };
		expect(listed.total).toBe(1);
		expect(listed.messages[0]?.message).toBe("hello from worker test");
		expect(listed.messages[0]?.notified_at).toBeNull();

		// With empty placeholder secret (as before `sst secret set`), /admin/ returns 404.
		const unconfiguredRes = await worker.fetch(
			new Request(`${BASE_URL}/admin/messages`, {
				headers: { Authorization: "Bearer worker-secret" },
			}),
			{ ...env, SST_RESOURCE_FeedbackAdminSecret: JSON.stringify({ value: "" }) },
		);
		expect(unconfiguredRes.status).toBe(404);

		sqlite.close();
	});

	test("D1 keyset pagination covers all four state/order combinations past 200 rows, resists mid-page inserts, and uses indexes without temp sorts", async () => {
		const sqlite = new Database(":memory:");
		const { db, queries } = makeSqliteD1(sqlite);
		const store = createD1FeedbackStore(db, { ready: null });
		const secret = "pager-secret";
		const auth = { Authorization: `Bearer ${secret}` };

		// Insert 215 rows (including ties on received_at every 5 rows), marking even rows notified.
		const expectedAllAsc: string[] = [];
		const expectedNewAsc: string[] = [];
		const toMark: string[] = [];
		for (let i = 0; i < 215; i++) {
			const group = Math.floor(i / 5);
			const id = `msg-${String(i).padStart(4, "0")}`;
			const receivedAt = `2026-12-17T00:${String(Math.floor(group / 60)).padStart(2, "0")}:${String(group % 60).padStart(2, "0")}.000Z`;
			await store.writeFeedback({ id, received_at: receivedAt, day: "2026-12-17", message: `body ${i}`, notified_at: null }, 500);
			expectedAllAsc.push(id);
			if (i % 2 === 0) toMark.push(id);
			else expectedNewAsc.push(id);
		}
		await store.markNotified(toMark, "2026-12-17T05:00:00.000Z");

		const pageAll = async (state: "new" | "all", order: "asc" | "desc", limit: number) => {
			const ids: string[] = [];
			let cursor: string | null = null;
			let pages = 0;
			for (;;) {
				const params = new URLSearchParams({ state, order, limit: String(limit) });
				if (cursor !== null) params.set("cursor", cursor);
				const res = await handleFeedbackRequest(new Request(`${BASE_URL}/admin/messages?${params.toString()}`, { headers: auth }), {
					store,
					adminSecret: secret,
				});
				expect(res.status).toBe(200);
				const page = (await res.json()) as { messages: AdminFeedbackMessage[]; total: number; next: string | null };
				expect(page.total).toBe(state === "all" ? 215 : expectedNewAsc.length);
				ids.push(...page.messages.map((m) => m.id));
				pages++;
				if (page.next === null) break;
				cursor = page.next;
			}
			return { ids, pages };
		};

		const allAsc = await pageAll("all", "asc", 60);
		expect(allAsc.ids).toEqual(expectedAllAsc);
		expect(allAsc.pages).toBe(4);

		const allDesc = await pageAll("all", "desc", 60);
		expect(allDesc.ids).toEqual([...expectedAllAsc].reverse());
		expect(allDesc.pages).toBe(4);

		const newAsc = await pageAll("new", "asc", 40);
		expect(newAsc.ids).toEqual(expectedNewAsc);
		expect(newAsc.pages).toBe(3);

		const newDesc = await pageAll("new", "desc", 40);
		expect(newDesc.ids).toEqual([...expectedNewAsc].reverse());
		expect(newDesc.pages).toBe(3);

		// Inserting a newer row while paging desc does NOT duplicate or shift the next page.
		const firstDescRes = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/messages?state=all&order=desc&limit=5`, { headers: auth }),
			{ store, adminSecret: secret },
		);
		const firstDesc = (await firstDescRes.json()) as { messages: AdminFeedbackMessage[]; total: number; next: string | null };
		expect(firstDesc.messages.map((m) => m.id)).toEqual(["msg-0214", "msg-0213", "msg-0212", "msg-0211", "msg-0210"]);
		expect(firstDesc.next).not.toBeNull();

		await store.writeFeedback(
			{ id: "msg-9999", received_at: "2026-12-17T23:59:59.000Z", day: "2026-12-17", message: "arrived mid-page", notified_at: null },
			500,
		);
		const secondDescRes = await handleFeedbackRequest(
			new Request(`${BASE_URL}/admin/messages?state=all&order=desc&limit=5&cursor=${encodeURIComponent(firstDesc.next!)}`, {
				headers: auth,
			}),
			{ store, adminSecret: secret },
		);
		const secondDesc = (await secondDescRes.json()) as { messages: AdminFeedbackMessage[]; total: number; next: string | null };
		expect(secondDesc.messages.map((m) => m.id)).toEqual(["msg-0209", "msg-0208", "msg-0207", "msg-0206", "msg-0205"]);
		expect(secondDesc.total).toBe(216);

		// Verify no OFFSET was ever used and every list query uses the expected index with no TEMP B-TREE.
		const listQueries = queries.filter((q) => q.sql.startsWith("SELECT id, received_at, notified_at, message FROM feedback"));
		expect(listQueries.length).toBeGreaterThanOrEqual(8);
		for (const q of listQueries) {
			expect(q.sql.toUpperCase()).not.toContain("OFFSET");
			const plan = sqlite.query(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.params as never[])) as Array<{ detail: string }>;
			const details = plan.map((row) => row.detail).join(" | ");
			expect(details).not.toContain("TEMP B-TREE");
			if (q.sql.includes("notified_at IS NULL")) {
				expect(details).toContain("USING INDEX idx_feedback_notified_received");
			} else {
				expect(details).toContain("USING INDEX idx_feedback_received");
			}
		}

		sqlite.close();
	});
});
