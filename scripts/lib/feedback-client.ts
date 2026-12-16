/**
 * Typed HTTP client for the LedgerMath feedback Worker's admin endpoints
 * (ADR-0042). Used by scripts/feedback-digest.ts (in the runs workflow) and
 * scripts/read-feedback.ts (at a maintainer's terminal).
 *
 * Pinned Worker admin contract:
 *   GET  {FEEDBACK_URL}/admin/messages?state=new|all&limit=<1..200, default 50>&order=asc|desc&cursor=<opaque>
 *        Authorization: Bearer <secret>
 *        200 -> {"messages":[{"id":"<uuid>","received_at":"<ISO 8601 UTC>",
 *                "notified_at":null|"<ISO 8601 UTC>","message":"<text>"}],
 *                "total":<count>,"next":null|"<opaque cursor>"}
 *        (a missing "next" key is treated as null for rollout compatibility)
 *   POST {FEEDBACK_URL}/admin/notified
 *        Authorization: Bearer <secret>
 *        body: {"ids":["<uuid>", ...]} (1 to 200 ids)
 *        200 -> {"status":"marked","marked":<n>}
 *   401 -> wrong or missing secret; 404 -> secret not configured on the Worker.
 *
 * Never throws to its caller: every call ends in one of a closed set of tagged
 * outcomes, with a per-request time budget, a response byte cap, strict JSON
 * parsing (scripts/lib/strict-json.ts), redirect: "manual", and verbose: false
 * so Bun never traces the Authorization header even when
 * BUN_CONFIG_VERBOSE_FETCH is set (ADR-0033 decision 4). The secret never
 * appears in an error, a log line or an outcome. Non-https addresses are
 * refused outside loopback (http://127.0.0.1 and http://localhost for tests).
 */

import { parseStrictJson } from "./strict-json";

/** Production feedback Worker address; tests pass a loopback stand-in instead. */
export const DEFAULT_FEEDBACK_URL = "https://feedback.ledgermath.com";
/** The whole request, its answer included, is given up after this. */
export const REQUEST_BUDGET_MS = 15_000;
/** Default page size of GET /admin/messages when no limit is given. */
export const DEFAULT_LIST_LIMIT = 50;
/** Maximum page size of GET /admin/messages and maximum id batch for POST /admin/notified. */
export const MAX_LIST_LIMIT = 200;
/** Maximum byte length of an opaque pagination cursor sent to or returned by GET /admin/messages. */
export const MAX_CURSOR_BYTES = 512;
/**
 * Cap on bytes read for GET /admin/messages: 200 messages of up to 10,000
 * characters can reach several megabytes when UTF-8 or JSON-escaped, while
 * bounding any runaway answer.
 */
export const MAX_LIST_ANSWER_BYTES = 16 * 1024 * 1024;
/** Cap on bytes read for POST /admin/notified, whose answer is under a hundred bytes. */
export const MAX_NOTIFIED_ANSWER_BYTES = 65_536;

/** Environment variable holding the bearer secret for /admin/*. */
export const FEEDBACK_SECRET_VARIABLE = "FEEDBACK_ADMIN_SECRET";
/** Environment variable overriding DEFAULT_FEEDBACK_URL. */
export const FEEDBACK_URL_VARIABLE = "FEEDBACK_URL";

export type FeedbackState = "new" | "all";
export type FeedbackOrder = "asc" | "desc";

export interface FeedbackMessage {
	id: string;
	received_at: string;
	notified_at: string | null;
	message: string;
}

/** Closed set of failure outcomes: data only, never the secret or the Worker's own words. */
export type FeedbackErrorOutcome =
	/** Endpoint address is not https: (or http://127.0.0.1 / http://localhost for tests). */
	| { kind: "bad-url" }
	/** Admin secret is empty or holds characters not allowed in an HTTP Authorization header. */
	| { kind: "bad-secret" }
	/** No whole answer within the request's budget. */
	| { kind: "timeout" }
	/** No answer at all: the connection was refused or broke. */
	| { kind: "no-answer" }
	/** HTTP 401: wrong or missing admin secret. */
	| { kind: "unauthorized" }
	/** HTTP 404: admin secret is not configured on the Worker. */
	| { kind: "not-configured" }
	/** Any HTTP status other than 200, 401 or 404 (redirects are not followed). */
	| { kind: "status"; status: number }
	/** Answer was not strict JSON, did not match the pinned contract, or exceeded the byte cap. */
	| { kind: "malformed" };

export type ListMessagesOutcome =
	| { kind: "ok"; messages: FeedbackMessage[]; total: number; next: string | null }
	| FeedbackErrorOutcome;

export type MarkNotifiedOutcome =
	| { kind: "ok"; marked: number }
	| FeedbackErrorOutcome;

export interface ListMessagesOptions {
	state?: FeedbackState;
	limit?: number;
	order?: FeedbackOrder;
	cursor?: string;
}

/** Fixed words for a failure outcome: never the secret, the URL or the Worker's body. */
export function feedbackOutcomeWords(outcome: FeedbackErrorOutcome, budgetMs = REQUEST_BUDGET_MS): string {
	switch (outcome.kind) {
		case "bad-url":
			return "the feedback endpoint URL is not an allowed https address";
		case "bad-secret":
			return "FEEDBACK_ADMIN_SECRET is not valid for an Authorization header";
		case "timeout":
			return `the feedback endpoint gave no whole answer within ${budgetMs / 1_000} s`;
		case "no-answer":
			return "the feedback endpoint could not be reached";
		case "unauthorized":
			return "the feedback endpoint rejected the admin secret (HTTP 401)";
		case "not-configured":
			return "the feedback admin endpoint is not configured (HTTP 404)";
		case "status":
			return `the feedback endpoint answered HTTP ${Number.isInteger(outcome.status) ? outcome.status : "with no valid status"}`;
		case "malformed":
			return "the feedback endpoint's answer was not understood";
	}
}

/**
 * Validates and normalizes the feedback endpoint base URL. Only `https:` is
 * allowed, except `http:` for loopback (`127.0.0.1` or `localhost`) used by
 * the tests' stand-in server. Userinfo, query strings and fragments are
 * refused so nothing extra rides along with the admin bearer secret.
 */
export function validateFeedbackUrl(raw: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return null;
	if (parsed.hostname === "") return null;
	if (parsed.protocol === "https:") {
		// Allowed.
	} else if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
		// Loopback stand-in server for tests.
	} else {
		return null;
	}
	const pathname = parsed.pathname.replace(/\/+$/, "");
	return `${parsed.origin}${pathname}`;
}

/** A bearer secret must be non-empty, have no leading/trailing whitespace and hold no control characters. */
export function isValidFeedbackSecret(secret: string): boolean {
	return secret.length > 0 && secret.trim() === secret && !/[\x00-\x1f\x7f]/.test(secret);
}

/** Interface for the feedback admin calls so tests can use a fake or a stand-in HTTP server. */
export interface FeedbackApi {
	readonly budgetMs: number;
	listMessages(options?: ListMessagesOptions): Promise<ListMessagesOutcome>;
	markNotified(ids: readonly string[]): Promise<MarkNotifiedOutcome>;
}

/** Bun's fetch options: `verbose` decides whether Bun traces the request. */
type Fetch = (url: string, init: RequestInit & { verbose?: boolean }) => Promise<Response>;

export interface FeedbackClientOptions {
	/** DEFAULT_FEEDBACK_URL unless given. */
	baseUrl?: string;
	/** REQUEST_BUDGET_MS unless given (tests give less). */
	budgetMs?: number;
	/** Override the response byte cap for GET /admin/messages (never above MAX_LIST_ANSWER_BYTES). */
	maxListAnswerBytes?: number;
	/** Override the response byte cap for POST /admin/notified (never above MAX_NOTIFIED_ANSWER_BYTES). */
	maxNotifiedAnswerBytes?: number;
	fetcher?: Fetch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidCursor(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		Buffer.byteLength(value, "utf8") <= MAX_CURSOR_BYTES &&
		!/[\x00-\x1f\x7f]/.test(value)
	);
}

/** Parses and validates GET /admin/messages's 200 JSON body strictly; returns null on any mismatch. */
function parseListMessagesAnswer(
	bytes: Uint8Array,
	limit: number,
): { messages: FeedbackMessage[]; total: number; next: string | null } | null {
	let parsed: unknown;
	try {
		parsed = parseStrictJson(bytes, { exactNumbers: true });
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	if (typeof parsed.total !== "number" || !Number.isSafeInteger(parsed.total) || parsed.total < 0) return null;
	if (!Array.isArray(parsed.messages) || parsed.messages.length > limit || parsed.messages.length > MAX_LIST_LIMIT) return null;
	if (parsed.messages.length > parsed.total) return null;

	// Treat a missing `next` key as null so the client works against the previous Worker during rollout.
	let next: string | null = null;
	if ("next" in parsed) {
		if (parsed.next === null) {
			next = null;
		} else if (isValidCursor(parsed.next)) {
			next = parsed.next;
		} else {
			return null;
		}
	}
	if (parsed.messages.length === 0 && next !== null) return null;

	const messages: FeedbackMessage[] = [];
	const seenIds = new Set<string>();
	for (const item of parsed.messages) {
		if (!isPlainObject(item)) return null;
		if (typeof item.id !== "string" || item.id.length === 0 || item.id.length > 128 || /[\x00-\x1f\x7f]/.test(item.id)) return null;
		if (seenIds.has(item.id)) return null;
		seenIds.add(item.id);
		if (typeof item.received_at !== "string") return null;
		if (item.notified_at !== null && typeof item.notified_at !== "string") return null;
		if (typeof item.message !== "string") return null;
		messages.push({
			id: item.id,
			received_at: item.received_at,
			notified_at: item.notified_at,
			message: item.message,
		});
	}
	return { messages, total: parsed.total, next };
}

/** Parses and validates POST /admin/notified's 200 JSON body strictly; returns null on any mismatch. */
function parseMarkNotifiedAnswer(bytes: Uint8Array): { marked: number } | null {
	let parsed: unknown;
	try {
		parsed = parseStrictJson(bytes, { exactNumbers: true });
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	if (parsed.status !== "marked") return null;
	if (typeof parsed.marked !== "number" || !Number.isSafeInteger(parsed.marked) || parsed.marked < 0) return null;
	return { marked: parsed.marked };
}

/** What reading a response body came to: tagged, so no body can pass for a timeout. */
type BodyRead = { kind: "bytes"; bytes: Uint8Array } | { kind: "timeout" } | { kind: "unreadable" };

/** Marks the reader's deadline in a race with reader.read(): a value no read can give. */
const LATE: unique symbol = Symbol("late");

/**
 * Reads the whole body as bytes for at most `ms` and at most `maxBytes`.
 * Cancels the stream in all exit paths so sockets are never left dangling.
 */
async function readBytes(
	stream: ReadableStream<Uint8Array> | null,
	ms: number,
	maxBytes: number,
	signal: AbortSignal,
): Promise<BodyRead> {
	if (stream === null) return { kind: "bytes", bytes: new Uint8Array(0) };
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<typeof LATE>((resolve) => {
		timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
	});
	try {
		for (;;) {
			const read = await Promise.race([reader.read(), late]);
			if (read === LATE) return { kind: "timeout" };
			if (read.done) break;
			size += read.value.length;
			if (size > maxBytes) return { kind: "unreadable" };
			chunks.push(read.value);
		}
	} catch {
		return signal.aborted ? { kind: "timeout" } : { kind: "unreadable" };
	} finally {
		clearTimeout(timer);
		reader.cancel().catch(() => undefined);
	}
	return { kind: "bytes", bytes: new Uint8Array(Buffer.concat(chunks)) };
}

/** Client for the feedback Worker's /admin/messages and /admin/notified endpoints. Never throws. */
export class FeedbackClient implements FeedbackApi {
	readonly budgetMs: number;
	private readonly baseUrl: string | null;
	private readonly secretValid: boolean;
	private readonly maxListBytes: number;
	private readonly maxNotifiedBytes: number;
	private readonly fetcher: Fetch;

	constructor(
		private readonly secret: string,
		options: FeedbackClientOptions = {},
	) {
		this.baseUrl = validateFeedbackUrl(options.baseUrl ?? DEFAULT_FEEDBACK_URL);
		this.secretValid = isValidFeedbackSecret(secret);
		this.budgetMs =
			options.budgetMs !== undefined && Number.isFinite(options.budgetMs) && options.budgetMs > 0
				? options.budgetMs
				: REQUEST_BUDGET_MS;
		this.maxListBytes =
			options.maxListAnswerBytes !== undefined && Number.isSafeInteger(options.maxListAnswerBytes) && options.maxListAnswerBytes > 0
				? Math.min(options.maxListAnswerBytes, MAX_LIST_ANSWER_BYTES)
				: MAX_LIST_ANSWER_BYTES;
		this.maxNotifiedBytes =
			options.maxNotifiedAnswerBytes !== undefined && Number.isSafeInteger(options.maxNotifiedAnswerBytes) && options.maxNotifiedAnswerBytes > 0
				? Math.min(options.maxNotifiedAnswerBytes, MAX_NOTIFIED_ANSWER_BYTES)
				: MAX_NOTIFIED_ANSWER_BYTES;
		this.fetcher = options.fetcher ?? fetch;
	}

	async listMessages(options: ListMessagesOptions = {}): Promise<ListMessagesOutcome> {
		if (this.baseUrl === null) return { kind: "bad-url" };
		if (!this.secretValid) return { kind: "bad-secret" };
		const state = options.state ?? "new";
		const limit = options.limit ?? DEFAULT_LIST_LIMIT;
		const order = options.order ?? "asc";
		const cursor = options.cursor;
		if (
			(state !== "new" && state !== "all") ||
			(order !== "asc" && order !== "desc") ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > MAX_LIST_LIMIT ||
			(cursor !== undefined && !isValidCursor(cursor))
		) {
			return { kind: "malformed" };
		}
		const params = new URLSearchParams({ state, limit: String(limit), order });
		if (cursor !== undefined) params.set("cursor", cursor);
		const response = await this.request("GET", `${this.baseUrl}/admin/messages?${params.toString()}`, undefined, this.maxListBytes);
		if (response.kind !== "bytes") return response;
		const parsed = parseListMessagesAnswer(response.bytes, limit);
		return parsed === null ? { kind: "malformed" } : { kind: "ok", messages: parsed.messages, total: parsed.total, next: parsed.next };
	}

	async markNotified(ids: readonly string[]): Promise<MarkNotifiedOutcome> {
		if (this.baseUrl === null) return { kind: "bad-url" };
		if (!this.secretValid) return { kind: "bad-secret" };
		if (ids.length < 1 || ids.length > MAX_LIST_LIMIT || ids.some((id) => typeof id !== "string" || id.length === 0)) {
			return { kind: "malformed" };
		}
		const response = await this.request("POST", `${this.baseUrl}/admin/notified`, JSON.stringify({ ids }), this.maxNotifiedBytes);
		if (response.kind !== "bytes") return response;
		const parsed = parseMarkNotifiedAnswer(response.bytes);
		return parsed === null ? { kind: "malformed" } : { kind: "ok", marked: parsed.marked };
	}

	private async request(
		method: "GET" | "POST",
		url: string,
		body: string | undefined,
		maxBytes: number,
	): Promise<{ kind: "bytes"; bytes: Uint8Array } | FeedbackErrorOutcome> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.budgetMs);
		const started = performance.now();
		try {
			let response: Response;
			try {
				response = await this.fetcher(url, {
					method,
					headers: {
						Authorization: `Bearer ${this.secret}`,
						Accept: "application/json",
						...(body === undefined ? {} : { "Content-Type": "application/json" }),
					},
					body,
					signal: controller.signal,
					// Never follow a redirect: it could carry the Authorization header or POST body elsewhere.
					redirect: "manual",
					// Never traced, whatever BUN_CONFIG_VERBOSE_FETCH says: Bun's trace prints the Authorization header to stderr.
					verbose: false,
				});
			} catch {
				// Never keep the error itself: it may name request details.
				return controller.signal.aborted ? { kind: "timeout" } : { kind: "no-answer" };
			}
			if (response.status !== 200) {
				response.body?.cancel().catch(() => undefined);
				if (response.status === 401) return { kind: "unauthorized" };
				if (response.status === 404) return { kind: "not-configured" };
				return { kind: "status", status: response.status };
			}
			const answer = await readBytes(response.body, this.budgetMs - (performance.now() - started), maxBytes, controller.signal);
			if (answer.kind === "timeout") return { kind: "timeout" };
			if (answer.kind === "unreadable") return { kind: "malformed" };
			return { kind: "bytes", bytes: answer.bytes };
		} catch {
			return controller.signal.aborted ? { kind: "timeout" } : { kind: "no-answer" };
		} finally {
			clearTimeout(timer);
		}
	}
}

/** Whether the feedback client can make requests, from the environment. */
export type FeedbackSetup =
	| { kind: "ready"; client: FeedbackClient }
	/** FEEDBACK_ADMIN_SECRET is unset or empty. */
	| { kind: "absent" }
	/** FEEDBACK_ADMIN_SECRET holds characters not allowed in an Authorization header. */
	| { kind: "bad-secret" }
	/** FEEDBACK_URL (or the explicit baseUrl) is not an allowed https: or loopback http: address. */
	| { kind: "bad-url" };

/** Builds a FeedbackClient from FEEDBACK_ADMIN_SECRET and optional FEEDBACK_URL in `env`. */
export function feedbackFromEnvironment(
	env: Record<string, string | undefined>,
	options: FeedbackClientOptions = {},
): FeedbackSetup {
	const secret = env[FEEDBACK_SECRET_VARIABLE] ?? "";
	if (secret === "") return { kind: "absent" };
	if (!isValidFeedbackSecret(secret)) return { kind: "bad-secret" };
	const rawUrl = options.baseUrl !== undefined ? options.baseUrl : env[FEEDBACK_URL_VARIABLE] || DEFAULT_FEEDBACK_URL;
	const validated = validateFeedbackUrl(rawUrl);
	if (validated === null) return { kind: "bad-url" };
	return { kind: "ready", client: new FeedbackClient(secret, { ...options, baseUrl: validated }) };
}
