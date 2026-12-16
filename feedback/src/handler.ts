/**
 * Pure HTTP handler for the LedgerMath feedback Worker (ADR-0041).
 *
 * Public contract (HTTPS; plain HTTP GET/HEAD / redirects 308 to HTTPS, all other plain HTTP returns 400):
 *   POST /     {"message": "<1..10,000 chars, non-whitespace>"} -> 200 {"status":"accepted"}
 *   GET /      plain-text usage note (200)
 *   HEAD /     same headers as GET /, empty body (200)
 *   OPTIONS /  204 with CORS headers
 *
 * Admin contract (guarded by FeedbackAdminSecret; 404 when unset or empty):
 *   GET /admin/messages?state=new|all&limit=1..200&order=asc|desc&cursor=<opaque>
 *   POST /admin/notified  {"ids": ["..."]}
 */

import {
	FEEDBACK_ADMIN_DEFAULT_LIMIT,
	FEEDBACK_ADMIN_MAX_IDS,
	FEEDBACK_ADMIN_MAX_LIMIT,
	FEEDBACK_DAILY_CAP,
	FEEDBACK_DOCS_URL,
	FEEDBACK_HOST,
	FEEDBACK_MAX_BODY_BYTES,
	FEEDBACK_MAX_MESSAGE_LENGTH,
	FEEDBACK_RATE_LIMIT,
} from "../../infra/feedback/feedback-hosting";
import type { FeedbackRow, FeedbackStore, MessageCursor, MessageOrder, MessageState, RateLimiter } from "./store";

export const FEEDBACK_UNAVAILABLE_MESSAGE = "LedgerMath could not confirm that the feedback was stored. Try again later.";

export const PUBLIC_ALLOWED_METHODS = "POST, GET, HEAD, OPTIONS";

export const MAX_ADMIN_CURSOR_LENGTH = 512;

export const USAGE_NOTE = [
	"LedgerMath feedback endpoint",
	"",
	"Send feedback when you hit a problem with LedgerMath's data API, numbers, or documentation.",
	"",
	"Example:",
	"",
	`  curl -X POST https://${FEEDBACK_HOST}/ \\`,
	"    -H 'Content-Type: application/json' \\",
	`    -d '{"message":"..."}'`,
	"",
	"Limits:",
	`- Body: JSON object with only one key, "message", at most ${FEEDBACK_MAX_BODY_BYTES.toLocaleString("en-US")} bytes.`,
	`- Message: 1 to ${FEEDBACK_MAX_MESSAGE_LENGTH.toLocaleString("en-US")} characters, containing at least one non-whitespace character (characters outside the Basic Multilingual Plane, such as most emoji, count as two).`,
	`- Rate limit: ${FEEDBACK_RATE_LIMIT.requests} POST requests per ${FEEDBACK_RATE_LIMIT.periodSeconds} seconds per address.`,
	`- Daily cap: ${FEEDBACK_DAILY_CAP} stored messages per UTC day.`,
	"",
	"Do not include credentials, personal data or private business data.",
	"",
	`Documentation: ${FEEDBACK_DOCS_URL}`,
	"",
].join("\n");

export interface HandlerOptions {
	store: FeedbackStore;
	rateLimiter?: RateLimiter;
	adminSecret?: string;
	clock?: () => Date;
	idGenerator?: () => string;
	dailyCap?: number;
}

const NON_WHITESPACE = /\S/u;
const POSITIVE_INT = /^\d+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function encodeBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64Url(encoded: string): Uint8Array | null {
	if (encoded.length === 0 || encoded.length % 4 === 1 || !BASE64URL_RE.test(encoded)) return null;
	const padded = encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
	let binary: string;
	try {
		binary = atob(padded);
	} catch {
		return null;
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	// Reject non-canonical base64url encodings (such as non-zero unused trailing bits).
	if (encodeBase64Url(bytes) !== encoded) return null;
	return bytes;
}

/**
 * Encodes an opaque keyset cursor for GET /admin/messages as unpadded base64url
 * of canonical JSON holding version, state, order, received_at, and id.
 */
export function encodeAdminCursor(payload: {
	state: MessageState;
	order: MessageOrder;
	received_at: string;
	id: string;
}): string {
	const json = JSON.stringify({
		v: 1,
		state: payload.state,
		order: payload.order,
		received_at: payload.received_at,
		id: payload.id,
	});
	return encodeBase64Url(new TextEncoder().encode(json));
}

/**
 * Validates and decodes an opaque keyset cursor. Returns null if malformed,
 * oversized, non-canonical, or mismatched with the requested state or order.
 */
export function decodeAdminCursor(
	raw: string,
	expectedState: MessageState,
	expectedOrder: MessageOrder,
): MessageCursor | null {
	if (raw.length === 0 || raw.length > MAX_ADMIN_CURSOR_LENGTH) return null;
	const bytes = decodeBase64Url(raw);
	if (bytes === null) return null;
	const decoded = decodeJson(bytes);
	if (!decoded.ok || !isPlainObject(decoded.value)) return null;
	const keys = Object.keys(decoded.value).sort();
	if (
		keys.length !== 5 ||
		keys[0] !== "id" ||
		keys[1] !== "order" ||
		keys[2] !== "received_at" ||
		keys[3] !== "state" ||
		keys[4] !== "v"
	) {
		return null;
	}
	if (decoded.value.v !== 1) return null;
	if (decoded.value.state !== expectedState) return null;
	if (decoded.value.order !== expectedOrder) return null;
	const receivedAt = decoded.value.received_at;
	const id = decoded.value.id;
	if (typeof receivedAt !== "string" || receivedAt.length === 0 || receivedAt.length > 64 || CONTROL_CHARS.test(receivedAt)) {
		return null;
	}
	if (typeof id !== "string" || id.length === 0 || id.length > 128 || CONTROL_CHARS.test(id)) {
		return null;
	}
	return { received_at: receivedAt, id };
}

function publicHeaders(extra: Record<string, string> = {}): Headers {
	return new Headers({
		"Access-Control-Allow-Origin": "*",
		"Cache-Control": "no-store",
		...extra,
	});
}

function adminHeaders(extra: Record<string, string> = {}): Headers {
	return new Headers({
		"Cache-Control": "no-store",
		...extra,
	});
}

function publicJson(status: number, body: unknown, extra: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: publicHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra }),
	});
}

function publicError(status: number, tag: string, message: string, extra: Record<string, string> = {}): Response {
	return publicJson(status, { _tag: tag, message }, extra);
}

function adminJson(status: number, body: unknown, extra: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: adminHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra }),
	});
}

function adminError(status: number, tag: string, message: string, extra: Record<string, string> = {}): Response {
	return adminJson(status, { _tag: tag, message }, extra);
}

/**
 * Reads up to `maxBytes` bytes directly from the request stream, ignoring
 * Content-Length so neither a missing nor a falsified header can bypass the cap.
 */
async function readBodyWithLimit(request: Request, maxBytes: number): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "too_large" } | { kind: "read_error" }> {
	if (request.body === null) return { kind: "ok", bytes: new Uint8Array(0) };
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				try {
					await reader.cancel();
				} catch {
					// Ignore cancellation errors after the limit is exceeded.
				}
				return { kind: "too_large" };
			}
			chunks.push(value);
		}
	} catch {
		return { kind: "read_error" };
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { kind: "ok", bytes };
}

function decodeJson(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return { ok: true, value: JSON.parse(text) as unknown };
	} catch {
		return { ok: false };
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBearerToken(header: string | null): string | null {
	if (header === null) return null;
	const space = header.indexOf(" ");
	if (space <= 0) return null;
	if (header.slice(0, space).toLowerCase() !== "bearer") return null;
	const token = header.slice(space + 1);
	return token.length > 0 ? token : null;
}

/**
 * Constant-time string comparison via fixed-length SHA-256 digests so neither
 * character mismatches nor secret length leak through timing.
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	const bytesA = new Uint8Array(hashA);
	const bytesB = new Uint8Array(hashB);
	let diff = 0;
	for (let i = 0; i < bytesA.length; i++) {
		diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
	}
	return diff === 0;
}

async function handlePostFeedback(request: Request, options: HandlerOptions): Promise<Response> {
	const clientIp = request.headers.get("CF-Connecting-IP")?.trim() ?? "";
	if (options.rateLimiter !== undefined && clientIp.length > 0) {
		let allowed = true;
		try {
			const outcome = await options.rateLimiter.limit({ key: clientIp });
			allowed = outcome.success;
		} catch {
			// If the rate-limit binding fails, fall through to the daily cap.
		}
		if (!allowed) {
			return publicError(429, "TooManyRequests", "Rate limit exceeded for this address, which allows at most 5 requests per minute.");
		}
	}

	const body = await readBodyWithLimit(request, FEEDBACK_MAX_BODY_BYTES);
	if (body.kind === "too_large") {
		return publicError(413, "RequestTooLarge", "The request body exceeds the 65,536-byte limit and must be at most 65,536 bytes.");
	}
	if (body.kind === "read_error") {
		return publicError(400, "RequestInvalid", "The request body could not be read, send a JSON object with a single message field.");
	}

	const decoded = decodeJson(body.bytes);
	if (!decoded.ok) {
		return publicError(400, "RequestInvalid", "The request body must be valid JSON containing a single message field.");
	}
	if (!isPlainObject(decoded.value)) {
		return publicError(400, "RequestInvalid", "The request body must be a JSON object containing only a message field.");
	}
	const keys = Object.keys(decoded.value);
	if (keys.length !== 1 || keys[0] !== "message") {
		return publicError(400, "RequestInvalid", "The request body must be a JSON object with only one key, message.");
	}
	const message = decoded.value.message;
	if (typeof message !== "string") {
		return publicError(400, "RequestInvalid", "The message field must be a string of 1 to 10,000 characters.");
	}
	if (message.length === 0 || !NON_WHITESPACE.test(message)) {
		return publicError(400, "RequestInvalid", "The message must contain at least one non-whitespace character.");
	}
	if (message.length > FEEDBACK_MAX_MESSAGE_LENGTH) {
		return publicError(400, "RequestInvalid", "The message exceeds 10,000 characters and must be at most 10,000 characters long.");
	}

	const clock = options.clock ?? (() => new Date());
	const idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
	const dailyCap = options.dailyCap ?? FEEDBACK_DAILY_CAP;
	const receivedAt = clock().toISOString();
	const row: FeedbackRow = {
		id: idGenerator(),
		received_at: receivedAt,
		day: receivedAt.slice(0, 10),
		message,
		notified_at: null,
	};

	try {
		const outcome = await options.store.writeFeedback(row, dailyCap);
		if (outcome.status !== "stored") {
			return publicError(503, "FeedbackUnavailable", FEEDBACK_UNAVAILABLE_MESSAGE);
		}
		return publicJson(200, { status: "accepted" });
	} catch {
		return publicError(503, "FeedbackUnavailable", FEEDBACK_UNAVAILABLE_MESSAGE);
	}
}

async function handleAdminMessages(url: URL, options: HandlerOptions): Promise<Response> {
	const rawState = url.searchParams.get("state") ?? "new";
	if (rawState !== "new" && rawState !== "all") {
		return adminError(400, "RequestInvalid", "The state query parameter must be either new or all.");
	}
	const state: MessageState = rawState;

	const rawOrder = url.searchParams.get("order") ?? "asc";
	if (rawOrder !== "asc" && rawOrder !== "desc") {
		return adminError(400, "RequestInvalid", "The order query parameter must be either asc or desc.");
	}
	const order: MessageOrder = rawOrder;

	const rawLimit = url.searchParams.get("limit");
	let limit = FEEDBACK_ADMIN_DEFAULT_LIMIT;
	if (rawLimit !== null) {
		if (!POSITIVE_INT.test(rawLimit)) {
			return adminError(400, "RequestInvalid", "The limit query parameter must be an integer from 1 to 200.");
		}
		limit = Number(rawLimit);
		if (limit < 1 || limit > FEEDBACK_ADMIN_MAX_LIMIT) {
			return adminError(400, "RequestInvalid", "The limit query parameter must be an integer from 1 to 200.");
		}
	}

	const rawCursor = url.searchParams.get("cursor");
	let cursor: MessageCursor | undefined;
	if (rawCursor !== null) {
		const decoded = decodeAdminCursor(rawCursor, state, order);
		if (decoded === null) {
			return adminError(400, "RequestInvalid", "The cursor query parameter is invalid or does not match the requested state and order.");
		}
		cursor = decoded;
	}

	try {
		const result = await options.store.listMessages({ state, limit, order, cursor });
		const last = result.messages.at(-1);
		const next =
			result.hasMore && last !== undefined
				? encodeAdminCursor({ state, order, received_at: last.received_at, id: last.id })
				: null;
		return adminJson(200, { messages: result.messages, total: result.total, next });
	} catch {
		return adminError(503, "FeedbackUnavailable", "LedgerMath could not read feedback messages from storage. Try again later.");
	}
}

async function handleAdminNotified(request: Request, options: HandlerOptions): Promise<Response> {
	const body = await readBodyWithLimit(request, FEEDBACK_MAX_BODY_BYTES);
	if (body.kind === "too_large") {
		return adminError(413, "RequestTooLarge", "The request body exceeds the 65,536-byte limit and must be at most 65,536 bytes.");
	}
	if (body.kind === "read_error") {
		return adminError(400, "RequestInvalid", "The request body could not be read, send a JSON object with an ids array.");
	}

	const decoded = decodeJson(body.bytes);
	if (!decoded.ok || !isPlainObject(decoded.value)) {
		return adminError(400, "RequestInvalid", "The request body must be a JSON object containing only an ids array.");
	}
	const keys = Object.keys(decoded.value);
	if (keys.length !== 1 || keys[0] !== "ids") {
		return adminError(400, "RequestInvalid", "The request body must be a JSON object with only one key, ids.");
	}
	const rawIds = decoded.value.ids;
	if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > FEEDBACK_ADMIN_MAX_IDS) {
		return adminError(400, "RequestInvalid", "The ids field must be an array of 1 to 200 non-empty string IDs.");
	}
	const ids: string[] = [];
	for (const item of rawIds) {
		if (typeof item !== "string" || item.length === 0) {
			return adminError(400, "RequestInvalid", "Every entry in ids must be a non-empty string.");
		}
		ids.push(item);
	}

	const clock = options.clock ?? (() => new Date());
	try {
		const marked = await options.store.markNotified(ids, clock().toISOString());
		return adminJson(200, { status: "marked", marked });
	} catch {
		return adminError(503, "FeedbackUnavailable", "LedgerMath could not update feedback notification state. Try again later.");
	}
}

async function handleAdmin(request: Request, url: URL, options: HandlerOptions): Promise<Response> {
	const secret = options.adminSecret;
	if (secret === undefined || secret.length === 0) {
		return adminError(404, "NotFound", "The requested path does not exist.");
	}

	const token = extractBearerToken(request.headers.get("Authorization"));
	if (token === null || !(await constantTimeEqual(token, secret))) {
		return adminError(401, "Unauthorized", "Provide a valid bearer token in the Authorization header.", {
			"WWW-Authenticate": "Bearer",
		});
	}

	if (url.pathname === "/admin/messages") {
		if (request.method !== "GET") {
			return adminError(405, "MethodNotAllowed", "Use GET to list feedback messages.", { Allow: "GET" });
		}
		return handleAdminMessages(url, options);
	}

	if (url.pathname === "/admin/notified") {
		if (request.method !== "POST") {
			return adminError(405, "MethodNotAllowed", "Use POST to mark feedback messages as notified.", { Allow: "POST" });
		}
		return handleAdminNotified(request, options);
	}

	return adminError(404, "NotFound", "The requested admin path does not exist.");
}

export async function handleFeedbackRequest(request: Request, options: HandlerOptions): Promise<Response> {
	const url = new URL(request.url);

	// Refuse plain HTTP before routing, rate limiting, reading the body, or touching D1.
	// Checked before /admin/ so plain HTTP reveals nothing about whether /admin/ or FeedbackAdminSecret is configured.
	if (url.protocol === "http:") {
		if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
			const httpsUrl = new URL(url.toString());
			httpsUrl.protocol = "https:";
			return new Response(null, {
				status: 308,
				headers: publicHeaders({ Location: httpsUrl.toString() }),
			});
		}
		return publicError(400, "RequestInvalid", `Use https://${FEEDBACK_HOST}/.`);
	}

	if (url.pathname.startsWith("/admin/")) {
		return handleAdmin(request, url, options);
	}

	if (url.pathname !== "/") {
		return publicError(404, "NotFound", "Send feedback with POST / or read usage instructions with GET /.");
	}

	if (request.method === "OPTIONS") {
		return new Response(null, {
			status: 204,
			headers: publicHeaders({
				"Access-Control-Allow-Methods": PUBLIC_ALLOWED_METHODS,
				"Access-Control-Allow-Headers": "Content-Type",
			}),
		});
	}

	if (request.method === "GET") {
		return new Response(USAGE_NOTE, {
			status: 200,
			headers: publicHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
		});
	}

	if (request.method === "HEAD") {
		return new Response(null, {
			status: 200,
			headers: publicHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
		});
	}

	if (request.method === "POST") {
		return handlePostFeedback(request, options);
	}

	return publicError(405, "MethodNotAllowed", "Use POST to send feedback, or GET, HEAD, or OPTIONS for usage instructions.", {
		Allow: PUBLIC_ALLOWED_METHODS,
	});
}
