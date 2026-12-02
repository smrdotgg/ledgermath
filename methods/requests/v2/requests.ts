/**
 * Method requests, version 2: a stream of HTTP operations read request by
 * request. Each sample of a stream whose requests end in http_op_ended or
 * http_op_failed (benchmarks/http_head/README.md, benchmarks/http_put/README.md,
 * and any later benchmark that writes those two events) is one request: its
 * phases from the event timestamps, what its connection was and what it sent,
 * and whether it succeeded or how it failed.
 *
 * Version 1 reads the streams whose requests end in response_ended or
 * request_failed (http_get); this version does not claim them, and version 1
 * goes on deriving them. The two read disjoint Series.
 *
 *   dns         name_resolved − sample_started                  (new connection only)
 *   connect     connection_opened − name_resolved               (new connection only)
 *   tls         connection_secured − connection_opened          (new connection only)
 *   send        request_sent − connection_secured; over a reused connection, request_sent − sample_started
 *   first_byte  first_byte − request_sent
 *   headers     response_headers − first_byte
 *   body        http_op_ended − response_headers                (when http_op_ended gives the body's bytes)
 *   total       sample_ended − sample_started
 *
 * A HEAD response has no body, and its http_op_ended gives no `bytes`: it
 * has no body phase. A PUT's http_op_ended gives `bytes`, the response
 * body's length (0 for most 2xx, an error document for a 412): it has one.
 */

import type { RunEvent } from "../../run";

export const PHASES = ["dns", "connect", "tls", "send", "first_byte", "headers", "body", "total"] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_WORDS: Readonly<Record<Phase, { name: string; interval: string }>> = {
	dns: { name: "name lookup", interval: "name_resolved.t − sample_started.t (new connection only)" },
	connect: { name: "connect (TCP)", interval: "connection_opened.t − name_resolved.t (new connection only)" },
	tls: { name: "TLS handshake", interval: "connection_secured.t − connection_opened.t (new connection only)" },
	send: { name: "send the request", interval: "request_sent.t − connection_secured.t; over a reused connection, request_sent.t − sample_started.t" },
	first_byte: { name: "wait for the first byte", interval: "first_byte.t − request_sent.t" },
	headers: { name: "headers", interval: "response_headers.t − first_byte.t" },
	body: { name: "body", interval: "http_op_ended.t − response_headers.t, when http_op_ended gives bytes, the response body's length (a HEAD response has none)" },
	total: { name: "whole request", interval: "sample_ended.t − sample_started.t" },
};

/**
 * The facts each succeeded request records, of its connection and of
 * itself, which the pooled figures are broken down by. Not its target:
 * a benchmark may write every request to a key of its own (http_put's
 * plain and create-if-absent writes do), and a breakdown by target would
 * then be one per request. The number of distinct targets is counted instead.
 */
export const REQUEST_FACTS = ["address_block", "cipher", "tls_version", "tls_group", "method", "signing", "signing_service", "condition"] as const;
export type RequestFact = (typeof REQUEST_FACTS)[number];

export const REQUEST_FACT_WORDS: Readonly<Record<RequestFact, string>> = {
	address_block:
		"the server's address block: the /16 of the IPv4 address connected to (connection_opened.address), written a.b.0.0/16; any other address whole",
	cipher: "the TLS cipher suite negotiated (connection_secured.cipher)",
	tls_version: "the TLS version negotiated (connection_secured.tls)",
	tls_group: "the key-exchange group negotiated (connection_secured.group)",
	method: "the request's method, as sent (request_sent.method), or (none) when that is not a non-empty string",
	signing:
		"how the request was signed, as sent: request_sent.signing.algorithm; unsigned when the request carries no signing, " +
		"and (no algorithm) when its signing is not an object whose algorithm is a non-empty string",
	signing_service:
		"the service the request was signed for: the third of the four /-separated parts of request_sent.signing.credential_scope " +
		"(s3 for SigV4 to S3, s3express for an S3 Express One Zone session); unsigned when the request carries no signing, " +
		"and (no service) when its credential scope is not four such parts with a non-empty third",
	condition:
		"the request's precondition, as the binary names it in http_op_ended.condition (none for a plain write, if_none_match " +
		"for create-if-absent, if_match for a compare-and-swap); (not given) when that is not a non-empty string",
};

export interface Succeeded {
	phases: Partial<Record<Phase, number>>;
	facts: Record<RequestFact, string>;
	/** request_sent.target, or null when that is not a non-empty string: only the number of distinct ones is kept. */
	target: string | null;
	/** http_op_ended.bytes_sent, when a whole number. */
	bytesSent: number | null;
}

export interface Failure {
	/**
	 * http_op_failed.phase (dns, connect, tls, send, first_byte, headers, body);
	 * "response" for a complete response whose status is not 2xx; "record" for
	 * a request one of whose lines the binary withheld (line_withheld).
	 */
	phase: string;
	/** http_op_failed.error; status_<code> for a status that is not 2xx; line_withheld[_<event>]. */
	kind: string;
}

export interface ReadRequests {
	succeeded: Succeeded[];
	failed: Failure[];
	/** Each counted request's complete response, by its status, 2xx and not: status → count. */
	statuses: Map<number, number>;
	warmupFailure: Failure | null;
	setupsFailed: Failure[];
	problems: string[];
}

/** a.b.0.0/16 for an IPv4 address, any other address as it is. */
export function addressBlock(address: string): string {
	const match = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
	return match === null ? address : `${match[1]}.${match[2]}.0.0/16`;
}

/** The events a request of this version ends in. */
export const ENDED = "http_op_ended";
export const FAILED = "http_op_failed";

/**
 * Whether a stream's samples are this version's requests: it holds an
 * http_op_ended or an http_op_failed carrying a whole-number `request`. A
 * stream of response_ended and request_failed (version 1's) is not.
 */
export function holdsHttpOps(events: readonly RunEvent[]): boolean {
	return events.some((event) => (event.event === ENDED || event.event === FAILED) && Number.isInteger(event.request));
}

interface Connection {
	address: string | null;
	tls: string | null;
	cipher: string | null;
	group: string | null;
	closed: boolean;
}

const WORD = /^[a-z][a-z0-9_]*$/;
const NEW_CONNECTION = ["name_resolved", "connection_opened", "connection_secured", "request_sent", "first_byte", "response_headers", ENDED];
const REUSED_CONNECTION = ["request_sent", "first_byte", "response_headers", ENDED];

/**
 * Where a request that failed must have got to, by its http_op_failed.phase,
 * as the binaries write it (benchmarks/harness/c/lm_s3_common.c's setup
 * failures, and each binary's exchange): the last event before
 * http_op_failed, or "" for none, over a new connection and over a reused one.
 * A HEAD response with bytes after its headers fails in phase headers after
 * response_headers; a PUT's response that breaks off fails in phase body
 * after it.
 */
const LAST_BEFORE_FAILURE: Readonly<Record<string, { new: readonly string[]; reused: readonly string[] }>> = {
	dns: { new: ["", "name_resolved"], reused: [] },
	connect: { new: ["connection_opened"], reused: [] },
	tls: { new: ["connection_opened"], reused: [] },
	send: { new: ["connection_secured"], reused: [""] },
	first_byte: { new: ["request_sent"], reused: ["request_sent"] },
	headers: { new: ["first_byte", "response_headers"], reused: ["first_byte", "response_headers"] },
	body: { new: ["response_headers"], reused: ["response_headers"] },
};

const isPrefix = (names: readonly string[], of: readonly string[]): boolean => names.length <= of.length && names.every((name, i) => name === of[i]);
const ASIDE = new Set(["certificate"]);
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const whole = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The service of a credential scope date/region/service/aws4_request, or null. */
function scopeService(scope: unknown): string | null {
	if (typeof scope !== "string") return null;
	const parts = scope.split("/");
	return parts.length === 4 && parts[2] !== "" ? (parts[2] as string) : null;
}

/**
 * Reads the requests of a stream that obeys the contract's order (no problem
 * from the schema or the order rules, which the caller has checked). Each
 * sample is one request, and every event in it that names a request names
 * the sample's own number.
 *
 * - It failed when it holds an http_op_failed: that must be its last event,
 *   at sample_ended's t, and the events before it the start of a new
 *   connection's sequence or a reused one's, up to where its phase says the
 *   request got (LAST_BEFORE_FAILURE), on one connection; or when its
 *   response is complete and its status (http_op_ended.status) is not 2xx; or
 *   when one of its lines was withheld. No failed request is timed.
 * - It succeeded when its response is complete and its status is 2xx.
 * - A complete response, 2xx or not, must have its events in order:
 *   name_resolved, connection_opened, connection_secured, request_sent,
 *   first_byte, response_headers, http_op_ended (a new connection, the three
 *   first on one connection), or the last four (a reused one, opened and
 *   secured before the sample and not closed since), every phase at least 0,
 *   and sample_ended at http_op_ended's t.
 *
 * Anything else is a problem: the Run breaks the contract and is in no figure.
 */
export function readRequests(events: readonly RunEvent[]): ReadRequests {
	const result: ReadRequests = { succeeded: [], failed: [], statuses: new Map(), warmupFailure: null, setupsFailed: [], problems: [] };
	const connections = new Map<number, Connection>();
	let open: { start: RunEvent; inside: RunEvent[] } | null = null;

	const connectionOf = (id: unknown): Connection => {
		if (!Number.isInteger(id)) return { address: null, tls: null, cipher: null, group: null, closed: false };
		let found = connections.get(id as number);
		if (found === undefined) {
			found = { address: null, tls: null, cipher: null, group: null, closed: false };
			connections.set(id as number, found);
		}
		return found;
	};
	const note = (event: RunEvent): void => {
		if (event.event === "connection_opened") {
			const connection = connectionOf(event.connection);
			connection.address = text(event.address);
			connection.closed = false;
		} else if (event.event === "connection_secured") {
			const connection = connectionOf(event.connection);
			connection.tls = text(event.tls);
			connection.cipher = text(event.cipher);
			connection.group = text(event.group);
		} else if (event.event === "connection_closed") connectionOf(event.connection).closed = true;
	};

	const failure = (where: string, phase: unknown, kind: unknown): Failure | null => {
		if (typeof phase !== "string" || !WORD.test(phase) || typeof kind !== "string" || !WORD.test(kind)) {
			result.problems.push(`${where}: phase and error must be words of a-z, 0-9 and _, got ${JSON.stringify(phase)} and ${JSON.stringify(kind)}`);
			return null;
		}
		return { phase, kind };
	};

	const close = (start: RunEvent, inside: RunEvent[], end: RunEvent): void => {
		const sample = start.sample as number;
		const warmup = start.warmup === true;
		const where = `sample ${sample}`;
		const problem = (words: string): void => {
			result.problems.push(`${where}: ${words}`);
		};
		const sequence = inside.filter((event) => !ASIDE.has(event.event) && !(event.event === "line_withheld" && typeof event.withheld_event === "string" && ASIDE.has(event.withheld_event)));
		const keep = (outcome: Failure | null): void => {
			if (outcome === null) return;
			if (warmup) result.warmupFailure ??= outcome;
			else result.failed.push(outcome);
		};
		const stranger = inside.find((event) => "request" in event && event.request !== sample);
		if (stranger !== undefined) return problem(`${stranger.event} names request ${JSON.stringify(stranger.request)}, not the sample's ${sample}`);
		const withheld = sequence.find((event) => event.event === "line_withheld");
		if (withheld !== undefined) {
			const kind = typeof withheld.withheld_event === "string" && WORD.test(withheld.withheld_event) ? `line_withheld_${withheld.withheld_event}` : "line_withheld";
			keep({ phase: "record", kind });
			return;
		}
		const names = sequence.map((event) => event.event);
		const at = (name: string): RunEvent | undefined => sequence.find((event) => event.event === name);
		const connectionFor = (isNew: boolean): Connection | "unsent" | null => {
			const opened = at("connection_opened");
			const secured = at("connection_secured");
			const sent = at("request_sent");
			if (isNew && secured !== undefined && opened?.connection !== secured.connection) {
				problem("the connection opened and the connection secured are not one connection");
				return null;
			}
			if (sent === undefined) return "unsent";
			if (isNew && sent.connection !== opened?.connection) {
				problem("the request was sent on another connection than the one the sample opened");
				return null;
			}
			const connection = Number.isInteger(sent.connection) ? connections.get(sent.connection as number) : undefined;
			if (connection === undefined || connection.address === null || connection.cipher === null || connection.tls === null || connection.group === null) {
				problem(`request_sent names connection ${JSON.stringify(sent.connection)}, which no connection_opened and connection_secured before it describe`);
				return null;
			}
			if (connection.closed) {
				problem(`request_sent names connection ${JSON.stringify(sent.connection)}, which a connection_closed before it closed`);
				return null;
			}
			return connection;
		};

		const failedAt = names.indexOf(FAILED);
		if (failedAt >= 0) {
			const failed = sequence[failedAt] as RunEvent;
			if (failedAt !== names.length - 1) return problem(`${FAILED} is not the request's last event`);
			if (failed.t !== end.t) return problem(`sample_ended is not at ${FAILED}'s t`);
			const outcome = failure(`${where}: ${FAILED}`, failed.phase, failed.error);
			if (outcome === null) return;
			const before = names.slice(0, failedAt);
			const last = before.at(-1) ?? "";
			const expected = Object.hasOwn(LAST_BEFORE_FAILURE, outcome.phase) ? LAST_BEFORE_FAILURE[outcome.phase] : undefined;
			if (expected === undefined) return problem(`${FAILED}'s phase ${JSON.stringify(outcome.phase)} is none of ${Object.keys(LAST_BEFORE_FAILURE).join(", ")}`);
			const asNew = isPrefix(before, NEW_CONNECTION.slice(0, -1)) && expected.new.includes(last);
			const asReused = isPrefix(before, REUSED_CONNECTION.slice(0, -1)) && expected.reused.includes(last);
			if (!asNew && !asReused) {
				return problem(
					`a request that failed in phase ${outcome.phase} after ${before.length === 0 ? "no event" : before.join(", ")}: that is not where a new connection's (${NEW_CONNECTION.join(", ")}) or a reused one's (${REUSED_CONNECTION.join(", ")}) request fails in that phase`,
				);
			}
			if (connectionFor(asNew) === null) return;
			keep(outcome);
			return;
		}

		const isNew = names.length === NEW_CONNECTION.length && names.every((name, i) => name === NEW_CONNECTION[i]);
		const isReused = names.length === REUSED_CONNECTION.length && names.every((name, i) => name === REUSED_CONNECTION[i]);
		if (!isNew && !isReused) {
			return problem(
				`a request that neither failed (${FAILED}) nor has a complete response's events in order: ${names.length === 0 ? "none" : names.join(", ")}, neither a new connection's (${NEW_CONNECTION.join(", ")}) nor a reused one's (${REUSED_CONNECTION.join(", ")})`,
			);
		}
		const connection = connectionFor(isNew);
		if (connection === null || connection === "unsent") return;
		const sent = at("request_sent") as RunEvent;
		const headers = at("response_headers") as RunEvent;
		const ended = at(ENDED) as RunEvent;
		if (ended.t !== end.t) return problem(`sample_ended is not at ${ENDED}'s t`);
		const phases: Partial<Record<Phase, number>> = {};
		const span = (phase: Phase, from: RunEvent, to: RunEvent): void => {
			phases[phase] = to.t - from.t;
		};
		if (isNew) {
			span("dns", start, at("name_resolved") as RunEvent);
			span("connect", at("name_resolved") as RunEvent, at("connection_opened") as RunEvent);
			span("tls", at("connection_opened") as RunEvent, at("connection_secured") as RunEvent);
			span("send", at("connection_secured") as RunEvent, sent);
		} else span("send", start, sent);
		span("first_byte", sent, at("first_byte") as RunEvent);
		span("headers", at("first_byte") as RunEvent, headers);
		if (ended.bytes !== undefined) {
			if (whole(ended.bytes) === null) return problem(`${ENDED}.bytes is ${JSON.stringify(ended.bytes)}, not a whole number of at least 0`);
			span("body", headers, ended);
		}
		span("total", start, end);
		const negative = PHASES.filter((phase) => (phases[phase] ?? 0) < 0);
		if (negative.length > 0) return problem(`${negative.join(", ")} ${negative.length === 1 ? "is" : "are"} less than 0`);
		// With no body (a HEAD) no phase spans response_headers to the end, so it is held there by name.
		if (ended.t < headers.t) return problem(`${ENDED} (t ${ended.t}) is before response_headers (t ${headers.t})`);
		const status = ended.status;
		if (!Number.isInteger(status) || (status as number) < 100 || (status as number) > 999) return problem(`${ENDED}.status is ${JSON.stringify(status)}, not a three-digit whole number`);
		if (headers.status !== undefined && headers.status !== status) return problem(`response_headers.status ${JSON.stringify(headers.status)} is not ${ENDED}.status ${status as number}`);
		if (!warmup) result.statuses.set(status as number, (result.statuses.get(status as number) ?? 0) + 1);
		if ((status as number) < 200 || (status as number) > 299) {
			keep({ phase: "response", kind: `status_${status as number}` });
			return;
		}
		if (warmup) return;
		const signing: unknown = sent.signing;
		const signed = typeof signing === "object" && signing !== null ? (signing as { algorithm?: unknown; credential_scope?: unknown }) : null;
		result.succeeded.push({
			phases,
			facts: {
				address_block: addressBlock(connection.address as string),
				cipher: connection.cipher as string,
				tls_version: connection.tls as string,
				tls_group: connection.group as string,
				method: text(sent.method) ?? "(none)",
				signing: signing === undefined ? "unsigned" : (text(signed?.algorithm) ?? "(no algorithm)"),
				signing_service: signing === undefined ? "unsigned" : (scopeService(signed?.credential_scope) ?? "(no service)"),
				condition: text(ended.condition) ?? "(not given)",
			},
			target: text(sent.target),
			bytesSent: whole(ended.bytes_sent),
		});
	};

	for (const event of events) {
		if (event.event === "sample_started") {
			open = { start: event, inside: [] };
			continue;
		}
		if (event.event === "sample_ended") {
			if (open !== null) close(open.start, open.inside, event);
			open = null;
			continue;
		}
		note(event);
		if (open !== null) open.inside.push(event);
		else if (event.event === "connection_failed") {
			const outcome = failure("connection_failed", event.phase, event.error);
			if (outcome !== null) result.setupsFailed.push(outcome);
		}
	}
	return result;
}
