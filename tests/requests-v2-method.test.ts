// Method requests v2: the Series whose requests end in http_op_ended or http_op_failed
// (http_head, http_put). Every stream here is made by hand, shaped as benchmarks/http_head
// and benchmarks/http_put write their events (through benchmarks/harness/c/lm_s3_common.c),
// trimmed to the fields a reader needs; nothing in them was measured.

import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { OPS_RECORD_KEY } from "../methods/ops/v1/record";
import { PROBES_RECORD_KEY } from "../methods/probes/v1/record";
import { codeDigest, memoryRecords, SCHEMA_FILES } from "../methods/records";
import * as requestsV1 from "../methods/requests/v1";
import { exactStats, TALLY_PRECISION, tallyOf, tallyStats } from "../methods/requests/v1/numbers";
import { REQUESTS_RECORD_KEY } from "../methods/requests/v1/record";
import * as requests from "../methods/requests/v2";
import { REQUESTS_V2_RECORD, REQUESTS_V2_RECORD_KEY, type RequestsV2Record, reduceRequestsV2 } from "../methods/requests/v2/record";
import type { RunEvent, RunExit } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import { RUNS_RECORD_KEY } from "../methods/runs/v1/record";
import { HandMade, rampRequests, requestRun } from "./hand-made-requests";

setDefaultTimeout(120_000);

const ROOT = `${import.meta.dir}/..`;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Phases {
	dns: number;
	connect: number;
	tls: number;
	send: number;
	first_byte: number;
	headers: number;
	/** A PUT's response body; a HEAD's http_op_ended comes END_GAP after its headers, and gives no bytes. */
	body: number;
}

const DEFAULT: Phases = { dns: 200_000, connect: 900_000, tls: 2_200_000, send: 10_000, first_byte: 25_000_000, headers: 8_000, body: 12_000 };
/** The clock read after a HEAD's header block, before http_op_ended: no body. */
const END_GAP = 150;

interface Op {
	phases?: Partial<Phases>;
	/** A complete response with this status (200 by default). */
	status?: number;
	/** The request fails in this phase, with http_op_failed; headers after response_headers when afterHeaders (a HEAD's surplus bytes). */
	fail?: { phase: "dns" | "connect" | "tls" | "send" | "first_byte" | "headers" | "body"; error: string; afterHeaders?: boolean };
	/** Overrides the body bytes http_op_ended gives (a HEAD gives none). */
	bodyBytes?: number;
	/** Members set on this request's http_op_ended, to break it. */
	ended?: Record<string, unknown>;
	/** response_headers.status, when it is to differ from http_op_ended's. */
	headersStatus?: number;
}

interface HttpStream {
	method: "HEAD" | "PUT";
	connection: "new" | "reused";
	auth?: "sigv4" | "s3express" | "none";
	condition?: "none" | "if_none_match" | "if_match";
	objectBytes?: number;
	/** HEAD: request k goes to <key>/<k % keyPool>; 0 or absent: every request to one key. */
	keyPool?: number;
	ops: Op[];
	warmup?: Op;
	/** A reused connection's setup that fails outside any sample, before the first. */
	setupFailure?: { phase: string; error: string };
	/** Over a reused connection, the server closes it after this many requests. */
	requestsPerConnection?: number;
	/** Changes the events once made, to break them where no Op can. */
	transform?: (events: RunEvent[]) => void;
}

const HOST = "bucket.s3.us-east-2.amazonaws.com";

function httpStream(spec: HttpStream): string {
	const events: RunEvent[] = [];
	let t = 1_000_000_000;
	const push = (event: string, fields: Record<string, unknown> = {}): void => {
		events.push({ event, t, ...fields });
	};
	const auth = spec.auth ?? "sigv4";
	const objectBytes = spec.objectBytes ?? 4096;
	const condition = spec.condition ?? "none";
	push("started", { schema: "ledgermath.events/1", wall_utc: "2026-12-01T21:35:46.378999800Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 22.5, quick: false });
	t += 8_000_000;
	push("observed", { values: { tls_library: "AWS-LC 5.14.0", resolver: "172.31.0.2:53", ...(spec.method === "PUT" ? { condition, run_nonce: "00ff00ff00ff00ff" } : {}) } });
	let connection = -1;
	let open = false;
	let used = 0;
	const setup = (request: number | null, address: string, phases: Phases, failAt: string | null): boolean => {
		const withRequest = request === null ? {} : { request };
		t += phases.dns;
		push("name_resolved", { ...withRequest, server: "172.31.0.2:53", name: HOST, reply_bytes: 80, rcode: 0, truncated: false, answers: [`${HOST}. 5 A ${address}`], address, cpu_ns: 9000 });
		connection++;
		t += phases.connect;
		if (failAt === "connect") {
			push("connection_opened", { connection, ...withRequest, address, port: 443, cpu_ns: 3000 });
			return false;
		}
		push("connection_opened", { connection, ...withRequest, address, port: 443, nodelay: true, local: "192.0.2.10:50000", cpu_ns: 3000 });
		t += phases.tls;
		if (failAt === "tls") return false;
		push("connection_secured", { connection, tls: "TLSv1.3", cipher: "TLS_AES_128_GCM_SHA256", group: "X25519MLKEM768", peer_signature: "ecdsa_secp256r1_sha256", alpn: "http/1.1", hello_retry: false, resumed: false, verify: "ok", peer_chain_sha256: ["ffb529f1"], cpu_ns: 400_000 });
		if (connection === 0) push("certificate", { sha256: "ffb529f1", der_base64: "MIIB" });
		used = 0;
		return true;
	};
	const signing = (): Record<string, unknown> =>
		auth === "none" ? {} : { signing: { algorithm: "AWS4-HMAC-SHA256", credential_scope: `20261201/us-east-2/${auth === "s3express" ? "s3express" : "s3"}/aws4_request`, signed_headers: "host;x-amz-content-sha256;x-amz-date" } };
	const target = (sample: number): string =>
		spec.method === "PUT"
			? condition === "if_match"
				? "/scratch/http_put/v1/00ff00ff00ff00ff/cas"
				: `/scratch/http_put/v1/00ff00ff00ff00ff/${sample}`
			: spec.keyPool
				? `/http_get/v1/4096/${String(sample % spec.keyPool).padStart(4, "0")}`
				: "/http_get/v1/4096";
	const putFields = spec.method === "PUT" ? { condition } : {};
	const closeConnection = (reason: string): void => {
		t += 50_000;
		push("connection_closed", { connection, reason, requests: used, sessions_received: 1, session_tickets_received: 1 });
		open = false;
	};

	if (spec.connection === "reused") {
		if (spec.setupFailure !== undefined) {
			t += 300_000;
			push("connection_failed", { phase: spec.setupFailure.phase, error: spec.setupFailure.error, detail: "made by hand" });
		}
		open = setup(null, "3.5.133.225", DEFAULT, null);
	}
	const all = [{ op: spec.warmup ?? {}, warmup: true }, ...spec.ops.map((op) => ({ op, warmup: false }))];
	for (const [sample, { op, warmup }] of all.entries()) {
		const phases: Phases = { ...DEFAULT, ...op.phases };
		t += 200_000_000;
		if (spec.connection === "reused" && (!open || (spec.requestsPerConnection !== undefined && used >= spec.requestsPerConnection))) {
			if (open) closeConnection("server_requested");
			t += 1_000_000;
			open = setup(null, "52.219.100.1", DEFAULT, null);
			t += 1_000_000;
		}
		push("sample_started", { sample, warmup, repetitions: 1 });
		const fail = op.fail;
		const failed = (sentBytes: boolean): void => {
			push("http_op_failed", { request: sample, phase: fail?.phase, error: fail?.error, detail: "made by hand", method: spec.method, ...putFields, ...(spec.method === "PUT" ? { bytes_sent: sentBytes ? objectBytes : 0 } : {}), bytes_received: 0 });
			push("sample_ended", { sample });
			if (spec.connection === "new" ? connection >= 0 && open : true) closeConnection("failed");
		};
		if (spec.connection === "new") {
			if (fail?.phase === "dns") {
				t += phases.dns;
				failed(false);
				continue;
			}
			open = setup(sample, "3.5.133.225", phases, fail?.phase === "connect" || fail?.phase === "tls" ? fail.phase : null);
			if (!open) {
				open = true; // a connection opened, though not secured, is closed after the sample
				failed(false);
				continue;
			}
		}
		if (fail?.phase === "send") {
			t += phases.send;
			failed(false);
			continue;
		}
		t += phases.send;
		push("request_sent", { request: sample, connection, method: spec.method, target: target(sample), request_bytes: spec.method === "PUT" ? 900 + objectBytes : 700, headers: [["Host", HOST]], ...signing(), cpu_ns: 20_000 });
		used++;
		if (fail?.phase === "first_byte") {
			t += phases.first_byte;
			failed(true);
			continue;
		}
		t += phases.first_byte;
		push("first_byte", { request: sample, cpu_ns: 14_000 });
		if (fail?.phase === "headers" && !fail.afterHeaders) {
			t += phases.headers;
			failed(true);
			continue;
		}
		t += phases.headers;
		const status = op.status ?? 200;
		push("response_headers", { request: sample, status_line: `HTTP/1.1 ${op.headersStatus ?? status} X`, status: op.headersStatus ?? status, headers: [["Content-Length", "0"]], cpu_ns: 5000 });
		if (fail?.phase === "headers" || fail?.phase === "body") {
			t += fail.phase === "body" ? phases.body : 100;
			failed(true);
			continue;
		}
		const ok = status >= 200 && status <= 299;
		if (spec.method === "HEAD") {
			t += END_GAP;
			push("http_op_ended", { request: sample, method: "HEAD", status, content_length: 4096, etag: '"72f8"', cpu_ns: 900, ...(op.bodyBytes === undefined ? {} : { bytes: op.bodyBytes }), ...op.ended });
		} else {
			t += phases.body;
			push("http_op_ended", {
				request: sample,
				method: "PUT",
				condition,
				status,
				bytes_sent: objectBytes,
				...(ok ? { etag: `"e${sample}"` } : {}),
				bytes: op.bodyBytes ?? (ok ? 0 : 300),
				cpu_ns: 900,
				...(ok ? {} : { error_fields: { Code: "PreconditionFailed" }, error_elements: ["Error", "Code"] }),
				...op.ended,
			});
		}
		push("sample_ended", { sample });
		if (spec.connection === "new") closeConnection("done");
	}
	if (open) closeConnection("end_of_run");
	t += 100_000;
	push("observed", { values: { requests_made: all.length, requests_not_made: 0 } });
	t += 5_000;
	push("verified", { checksum: "0xbaa446f9e944ecf5" });
	t += 10_000;
	push("finished");
	spec.transform?.(events);
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

const S3_SERVICE = {
	name: "s3_scratch",
	inputs: { endpoint: `https://${HOST}`, region: "us-east-2" },
	secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"],
};

function httpRun(made: HandMade, options: { startedAt: string; stream: HttpStream; exit?: RunExit; samples?: number; extraParams?: Record<string, string | number> }) {
	const { stream } = options;
	const benchmark = stream.method === "HEAD" ? "http_head" : "http_put";
	const common = { connection: stream.connection, gap_mean_ms: 10, budget_seconds: 60, timeout_ms: 5000, auth: stream.auth ?? "sigv4" };
	const params =
		stream.method === "HEAD"
			? { key: "http_get/v1/4096", ...(stream.keyPool ? { key_pool_size: stream.keyPool } : {}), ...common, ...options.extraParams }
			: { object_bytes: stream.objectBytes ?? 4096, key_prefix: "scratch/http_put/v1", condition: stream.condition ?? "none", ...common, ...options.extraParams };
	return made.run({
		startedAt: options.startedAt,
		benchmark,
		binary: benchmark,
		params,
		samples: options.samples ?? stream.ops.length,
		networkSections: true,
		service: S3_SERVICE,
		...(options.exit === undefined ? {} : { exit: options.exit }),
		stdout: httpStream(stream),
	});
}

/** n requests whose total times are from, from + step, …, set by first_byte. */
function rampOps(n: number, method: "HEAD" | "PUT", connection: "new" | "reused", from = 30_000_000, step = 100_000): Op[] {
	const tail = method === "HEAD" ? END_GAP : DEFAULT.body;
	const fixed = (connection === "new" ? DEFAULT.dns + DEFAULT.connect + DEFAULT.tls : 0) + DEFAULT.send + DEFAULT.headers + tail;
	return Array.from({ length: n }, (_, i) => ({ phases: { first_byte: from + i * step - fixed } }));
}

const totals = (n: number, from = 30_000_000, step = 100_000): number[] => Array.from({ length: n }, (_, i) => from + i * step);

async function derived(made: HandMade): Promise<requests.DerivationsFile> {
	return requests.derive(made.files, await requests.gather(made.files, made.fetch));
}

function seriesOf(file: requests.DerivationsFile, benchmark: string, where: (s: requests.SeriesDerivation) => boolean = () => true): requests.SeriesDerivation {
	const found = file.derivations.filter((d) => d.series.benchmark === benchmark && where(d));
	expect(found.length).toBe(1);
	return found[0] as requests.SeriesDerivation;
}

const factOf = (pool: requests.Pool, fact: string): Array<{ value: string; requests: number }> | undefined => pool.facts.find((f) => f.fact === fact)?.values;

describe("Method requests v2 over Runs", () => {
	test("http_head over a new connection: no body phase, each Run's figures exactly, pooled from the tallies, its facts and statuses", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(30, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-02T10:00:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(30, "HEAD", "new", 31_000_000) } });
		const file = await derived(made);
		expect(file.method).toEqual({ name: "requests", version: 2 });
		const s = seriesOf(file, "http_head");
		const [first, second] = s.points;
		expect(first?.counted).toBe(true);
		expect(Object.keys(first?.phases ?? {})).toEqual(["dns", "connect", "tls", "send", "first_byte", "headers", "total"]);
		expect(first?.phases.total).toEqual(exactStats(totals(30)));
		expect(first?.phases.dns).toEqual(exactStats(Array.from({ length: 30 }, () => DEFAULT.dns)));
		expect(second?.phases.total?.min).toBe(31_000_000);
		expect(first?.statuses).toEqual([{ status: 200, count: 30 }]);
		expect([first?.succeeded, first?.failed, first?.targets, first?.bytes_sent]).toEqual([30, 0, 1, null]);
		const pooled = s.pool.phases.total as requests.PooledPhase;
		expect(pooled.count).toBe(60);
		const all = [...totals(30), ...totals(30, 31_000_000)];
		const { histogram, ...stats } = pooled;
		expect(stats).toEqual(tallyStats(tallyOf(all)));
		expect(histogram).toEqual(tallyOf(all).bins);
		const exact = exactStats(all);
		for (const name of ["p50", "p90", "p95"] as const) expect(Math.abs((pooled[name] as number) / (exact[name] as number) - 1)).toBeLessThanOrEqual(TALLY_PRECISION);
		expect(s.pool.statuses).toEqual([{ status: 200, count: 60 }]);
		expect(factOf(s.pool, "method")).toEqual([{ value: "HEAD", requests: 60 }]);
		expect(factOf(s.pool, "signing")).toEqual([{ value: "AWS4-HMAC-SHA256", requests: 60 }]);
		expect(factOf(s.pool, "signing_service")).toEqual([{ value: "s3", requests: 60 }]);
		expect(factOf(s.pool, "condition")).toEqual([{ value: "(not given)", requests: 60 }]);
		expect(factOf(s.pool, "address_block")).toEqual([{ value: "3.5.0.0/16", requests: 60 }]);
		expect(s.pool.facts.map((f) => f.fact)).not.toContain("target");
		expect(first?.through?.runs).toBe(1);
		expect(second?.through?.statuses).toEqual([{ status: 200, count: 60 }]);
		expect(s.recorded.services).toEqual([{ name: "s3_scratch", inputs: S3_SERVICE.inputs, runs: 2 }]);
	});

	test("http_head over a reused connection: only send, first byte, headers and total; a key pool's distinct targets are counted, never broken down", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "reused", keyPool: 4, requestsPerConnection: 7, ops: rampOps(20, "HEAD", "reused") } });
		const s = seriesOf(await derived(made), "http_head");
		const [point] = s.points;
		expect(point?.counted).toBe(true);
		expect(Object.keys(point?.phases ?? {})).toEqual(["send", "first_byte", "headers", "total"]);
		expect(point?.phases.total).toEqual(exactStats(totals(20)));
		expect(point?.targets).toBe(4);
		expect(s.pool.by.map((b) => b.fact)).toEqual(["address_block"]); // the reopened connection's other address
	});

	test("http_put: a body phase, the bytes sent, a key per request; plain and create-if-absent writes are each a Series with its condition", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "PUT", connection: "new", condition: "none", objectBytes: 65536, ops: rampOps(25, "PUT", "new") } });
		httpRun(made, { startedAt: "2026-12-01T11:00:00Z", stream: { method: "PUT", connection: "reused", condition: "if_none_match", ops: rampOps(25, "PUT", "reused") } });
		const file = await derived(made);
		const plain = seriesOf(file, "http_put", (s) => s.series.params.condition === "none");
		const create = seriesOf(file, "http_put", (s) => s.series.params.condition === "if_none_match");
		const [p] = plain.points;
		expect(Object.keys(p?.phases ?? {})).toEqual(["dns", "connect", "tls", "send", "first_byte", "headers", "body", "total"]);
		expect(p?.phases.body).toEqual(exactStats(Array.from({ length: 25 }, () => DEFAULT.body)));
		expect(p?.phases.total).toEqual(exactStats(totals(25)));
		expect([p?.bytes_sent, p?.targets]).toEqual([25 * 65536, 25]);
		expect(plain.pool.bytes_sent).toBe(25 * 65536);
		expect(factOf(plain.pool, "condition")).toEqual([{ value: "none", requests: 25 }]);
		expect(factOf(plain.pool, "method")).toEqual([{ value: "PUT", requests: 25 }]);
		expect(Object.keys(create.points[0]?.phases ?? {})).toEqual(["send", "first_byte", "headers", "body", "total"]);
		expect(factOf(create.pool, "condition")).toEqual([{ value: "if_none_match", requests: 25 }]);
	});

	test("http_put if_match, a compare-and-swap: a 412 is a failure in phase response, counted by status beside the 2xx, never timed; the Run exits 4 and counts", async () => {
		const made = new HandMade();
		const ops: Op[] = [...rampOps(18, "PUT", "reused"), { status: 412 }, { status: 412 }];
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", exit: { code: 4 }, stream: { method: "PUT", connection: "reused", condition: "if_match", ops } });
		httpRun(made, { startedAt: "2026-12-02T10:00:00Z", stream: { method: "PUT", connection: "reused", condition: "if_match", ops: rampOps(20, "PUT", "reused") } });
		const s = seriesOf(await derived(made), "http_put");
		const [cas, clean] = s.points;
		expect([cas?.counted, cas?.exit_code, cas?.counted_requests, cas?.succeeded, cas?.failed]).toEqual([true, 4, 20, 18, 2]);
		expect(cas?.statuses).toEqual([
			{ status: 200, count: 18 },
			{ status: 412, count: 2 },
		]);
		expect(cas?.failures).toEqual([{ phase: "response", kind: "status_412", count: 2 }]);
		expect(cas?.phases.total?.count).toBe(18);
		expect(cas?.targets).toBe(1);
		expect(clean?.counted).toBe(true);
		expect(s.pool.statuses).toEqual([
			{ status: 200, count: 38 },
			{ status: 412, count: 2 },
		]);
		expect(s.pool.failures).toEqual([{ phase: "response", kind: "status_412", count: 2 }]);
		expect([s.pool.requests, s.pool.failed]).toEqual([38, 2]);
		expect(factOf(s.pool, "condition")).toEqual([{ value: "if_match", requests: 38 }]);
		// Method runs v1 keeps the exit 4 out: it counts only exit 0.
		const v1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		expect(v1.derivations[0]?.points[0]?.failure).toBe("exit code 4");
	});

	test("how a request was signed: SigV4 to S3, an S3 Express One Zone session, or not at all", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "new", auth: "s3express", ops: rampOps(5, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-01T10:01:00Z", stream: { method: "PUT", connection: "new", auth: "s3express", ops: rampOps(5, "PUT", "new") } });
		httpRun(made, { startedAt: "2026-12-01T10:02:00Z", stream: { method: "HEAD", connection: "new", auth: "none", ops: rampOps(5, "HEAD", "new") } });
		const file = await derived(made);
		const head = seriesOf(file, "http_head", (s) => s.series.params.auth === "s3express");
		expect(factOf(head.pool, "signing_service")).toEqual([{ value: "s3express", requests: 5 }]);
		expect(factOf(head.pool, "signing")).toEqual([{ value: "AWS4-HMAC-SHA256", requests: 5 }]);
		expect(factOf(seriesOf(file, "http_put").pool, "signing_service")).toEqual([{ value: "s3express", requests: 5 }]);
		const unsigned = seriesOf(file, "http_head", (s) => s.series.params.auth === "none");
		expect(factOf(unsigned.pool, "signing")).toEqual([{ value: "unsigned", requests: 5 }]);
		expect(factOf(unsigned.pool, "signing_service")).toEqual([{ value: "unsigned", requests: 5 }]);
	});

	test("an exit 4 counts: a request may fail in each phase, over a new connection or a reused one, counted by phase and error and in no time", async () => {
		const made = new HandMade();
		const newOps: Op[] = [
			...rampOps(10, "HEAD", "new"),
			{ fail: { phase: "dns", error: "timeout" } },
			{ fail: { phase: "connect", error: "refused" } },
			{ fail: { phase: "tls", error: "alert" } },
			{ fail: { phase: "send", error: "reset" } },
			{ fail: { phase: "first_byte", error: "timeout" } },
			{ fail: { phase: "headers", error: "eof" } },
			{ fail: { phase: "headers", error: "protocol", afterHeaders: true } },
			{ status: 403 },
		];
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", exit: { code: 4 }, stream: { method: "HEAD", connection: "new", ops: newOps, warmup: { status: 503 } } });
		const reusedOps: Op[] = [
			...rampOps(10, "PUT", "reused"),
			{ fail: { phase: "send", error: "reset" } },
			{ fail: { phase: "first_byte", error: "timeout" } },
			{ fail: { phase: "headers", error: "protocol" } },
			{ fail: { phase: "body", error: "eof" } },
		];
		httpRun(made, { startedAt: "2026-12-01T11:00:00Z", exit: { code: 4 }, stream: { method: "PUT", connection: "reused", ops: reusedOps, setupFailure: { phase: "tls", error: "reset" } } });
		const file = await derived(made);
		const head = seriesOf(file, "http_head").points[0] as requests.Point;
		expect(head.counted).toBe(true);
		expect([head.counted_requests, head.succeeded, head.failed]).toEqual([18, 10, 8]);
		expect(head.failures).toEqual([
			{ phase: "connect", kind: "refused", count: 1 },
			{ phase: "dns", kind: "timeout", count: 1 },
			{ phase: "first_byte", kind: "timeout", count: 1 },
			{ phase: "headers", kind: "eof", count: 1 },
			{ phase: "headers", kind: "protocol", count: 1 },
			{ phase: "response", kind: "status_403", count: 1 },
			{ phase: "send", kind: "reset", count: 1 },
			{ phase: "tls", kind: "alert", count: 1 },
		]);
		expect(head.statuses).toEqual([
			{ status: 200, count: 10 },
			{ status: 403, count: 1 },
		]);
		expect(head.warmup_failure).toEqual({ phase: "response", kind: "status_503" });
		expect(head.phases.total).toEqual(exactStats(totals(10)));
		const put = seriesOf(file, "http_put").points[0] as requests.Point;
		expect(put.counted).toBe(true);
		expect([put.succeeded, put.failed]).toEqual([10, 4]);
		expect(put.failures.map((f) => `${f.phase} ${f.kind}`)).toEqual(["body eof", "first_byte timeout", "headers protocol", "send reset"]);
		expect(put.setups_failed).toEqual([{ phase: "tls", kind: "reset", count: 1 }]);
		expect(put.bytes_sent).toBe(10 * 4096);
	});

	test("an exit 0 with a failed request, a Run cut short, one killed, and a request that breaks the order are shown, with why, in no figure", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "new", ops: [...rampOps(5, "HEAD", "new"), { status: 404 }] } });
		httpRun(made, { startedAt: "2026-12-01T10:01:00Z", exit: { code: 4 }, samples: 10, stream: { method: "HEAD", connection: "new", ops: rampOps(6, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-01T10:02:00Z", exit: { signal: 9, timeout_seconds: 600 }, stream: { method: "HEAD", connection: "new", ops: rampOps(6, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-01T10:03:00Z", stream: { method: "HEAD", connection: "new", ops: [...rampOps(5, "HEAD", "new"), { status: 200, headersStatus: 204 }] } });
		httpRun(made, { startedAt: "2026-12-01T10:04:00Z", stream: { method: "HEAD", connection: "new", ops: [...rampOps(5, "HEAD", "new"), { bodyBytes: 0 }] } });
		httpRun(made, { startedAt: "2026-12-01T10:05:00Z", stream: { method: "PUT", connection: "new", ops: [...rampOps(5, "PUT", "new"), { bodyBytes: -1 }] } });
		const file = await derived(made);
		const [exit0, short, killed, statuses, mixed] = seriesOf(file, "http_head").points;
		expect(exit0?.failure).toBe("exit code 0, which says every request succeeded, but 1 counted request failed");
		expect(short?.failure).toBe("expected 10 counted samples, found 6: the Run was cut short");
		expect(killed?.failure).toBe("killed by signal 9 (the runner's 600 s timeout)");
		expect(statuses?.failure).toBe("sample 6: response_headers.status 204 is not http_op_ended.status 200");
		expect(mixed?.failure).toContain("do not all have the same phases (5 with dns, connect, tls, send, first_byte, headers, total; 1 with dns, connect, tls, send, first_byte, headers, body, total)");
		expect(seriesOf(file, "http_put").points[0]?.failure).toBe("sample 6: http_op_ended.bytes is -1, not a whole number of at least 0");
		expect(seriesOf(file, "http_head").pool.runs).toBe(0);
	});

	test("a HEAD whose http_op_ended comes before its response_headers is refused: with no body phase to go below 0, the end is held to the headers by name", async () => {
		/** The last request's http_op_ended, and sample_ended with it, `before` ns before its response_headers. */
		const endEarly =
			(before: number) =>
			(events: RunEvent[]): void => {
				const last = (name: string): RunEvent => events.filter((event) => event.event === name).at(-1) as RunEvent;
				const headers = last("response_headers").t;
				last("http_op_ended").t = headers - before;
				last("sample_ended").t = headers - before;
			};
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(5, "HEAD", "new"), transform: endEarly(1) } });
		httpRun(made, { startedAt: "2026-12-01T10:01:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(5, "HEAD", "new"), transform: endEarly(0) } });
		const [early, atHeaders] = seriesOf(await derived(made), "http_head").points;
		expect(early?.counted).toBe(false);
		expect(early?.failure).toMatch(/^sample 5: http_op_ended \(t [0-9]+\) is before response_headers \(t [0-9]+\)$/);
		// Ending at the headers' own t is no break: a HEAD's response may end where its headers do.
		expect(atHeaders?.counted).toBe(true);
		const record = reduceRequestsV2(bytes(httpStream({ method: "HEAD", connection: "new", ops: rampOps(5, "HEAD", "new"), transform: endEarly(1) })));
		expect(record.problems.length).toBe(1);
		expect(REQUESTS_V2_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_V2_RECORD.toJson(record))))).toEqual(record);
	});

	test("version 2 never claims a Series whose requests end in response_ended (http_get's), which version 1 goes on deriving; nor does version 1 claim version 2's", async () => {
		const made = new HandMade();
		requestRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { connection: "new", requests: rampRequests(20) } });
		httpRun(made, { startedAt: "2026-12-01T10:01:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(5, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-01T10:02:00Z", stream: { method: "PUT", connection: "new", ops: rampOps(5, "PUT", "new") } });
		const v2 = await derived(made);
		expect(v2.derivations.map((d) => d.series.benchmark)).toEqual(["http_head", "http_put"]);
		const v1 = requestsV1.derive(made.files, await requestsV1.gather(made.files, made.fetch));
		expect(v1.derivations.map((d) => d.series.benchmark)).toEqual(["http_get"]);
		// An http_get stream reduced by version 2 holds none of its requests.
		const get = made.files.find((file) => (file.record as { benchmark: string }).benchmark === "http_get")?.record as { stdout: string };
		expect(reduceRequestsV2(made.blobs.get(get.stdout) as Uint8Array).holds_requests).toBe(false);
	});

	test("all five production reducer keys match main (7b76a4e), and no file outside a reducer's graph enters its digest", () => {
		// Pinned to prevent accidental cache invalidation (see #77): any edit to a file inside a
		// reducer's transitive import graph changes its key and forces every Run stream to be
		// re-fetched and re-reduced at the next publish. Keep published prose outside reducer graphs.
		expect(RUNS_RECORD_KEY).toBe("runs-v1-3bfb35e17cecc82c");
		expect(REQUESTS_RECORD_KEY).toBe("requests-v1-abbff53a02dbfaf3");
		expect(OPS_RECORD_KEY).toBe("ops-v1-842c9d974e3c7f3b");
		expect(REQUESTS_V2_RECORD_KEY).toBe("requests-v2-15307ba8e41d6313");
		expect(PROBES_RECORD_KEY).toBe("probes-v1-168c7c703eccc01c");
		for (const entry of ["methods/runs/v1/record.ts", "methods/requests/v1/record.ts"]) {
			const { files } = codeDigest([`${ROOT}/${entry}`], SCHEMA_FILES);
			expect(files.filter((file) => file.startsWith("methods/ops/") || file.startsWith("methods/requests/v2/"))).toEqual([]);
		}
		expect(codeDigest([`${ROOT}/methods/requests/v2/record.ts`], SCHEMA_FILES).files).toEqual([
			"methods/records.ts",
			"methods/requests/v1/numbers.ts",
			"methods/requests/v2/record.ts",
			"methods/requests/v2/requests.ts",
			"methods/run.ts",
			"methods/runs/v1/facts.ts",
			"methods/runs/v1/numbers.ts",
			"methods/runs/v1/stream.ts",
			"schemas/events.schema.json",
			"schemas/run.schema.json",
		]);
	});
});

describe("the reduced record of a Run's stream, kept between runs", () => {
	const streams = (): Record<string, string> => ({
		head: httpStream({ method: "HEAD", connection: "new", ops: rampOps(12, "HEAD", "new") }),
		cas: httpStream({ method: "PUT", connection: "reused", condition: "if_match", ops: [...rampOps(8, "PUT", "reused"), { status: 412 }, { fail: { phase: "body", error: "eof" } }] }),
		allFailed: httpStream({ method: "HEAD", connection: "new", ops: [{ fail: { phase: "dns", error: "timeout" } }, { status: 500 }] }),
		broken: httpStream({ method: "HEAD", connection: "new", ops: [...rampOps(3, "HEAD", "new"), { status: 200, headersStatus: 201 }] }),
		none: `${JSON.stringify({ event: "started", t: 1 })}\n`,
	});

	test("every record reads back from its kept form exactly as it was made", () => {
		for (const [name, text] of Object.entries(streams())) {
			const record = reduceRequestsV2(bytes(text));
			const back = REQUESTS_V2_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_V2_RECORD.toJson(record))));
			expect({ name, back }).toEqual({ name, back: record });
		}
		const cas = reduceRequestsV2(bytes(streams().cas as string));
		expect(cas.statuses).toEqual([
			{ status: 200, count: 8 },
			{ status: 412, count: 1 },
		]);
		expect(cas.failures).toEqual([
			{ phase: "body", kind: "eof", count: 1 },
			{ phase: "response", kind: "status_412", count: 1 },
		]);
	});

	test("a kept record that does not hold together is never used", () => {
		const record = reduceRequestsV2(bytes(streams().cas as string));
		const json = (): RequestsV2Record => JSON.parse(JSON.stringify(REQUESTS_V2_RECORD.toJson(record)));
		const tampered: Array<[string, (r: RequestsV2Record) => void]> = [
			["a 2xx count", (r) => ((r.statuses[0] as { count: number }).count += 1)],
			["a 412 without its failure", (r) => ((r.statuses[1] as { count: number }).count += 1)],
			["the statuses' order", (r) => r.statuses.reverse()],
			["a status of two digits", (r) => ((r.statuses[1] as { status: number }).status = 41)],
			["a failure in phase response with no status", (r) => r.failures.push({ phase: "response", kind: "status_500", count: 1 })],
			["more targets than requests", (r) => (r.targets = 9)],
			["bytes sent not whole", (r) => (r.bytes_sent = 1.5)],
			["a phase's count", (r) => ((r.phases.total?.stats as { count: number }).count += 1)],
			["a fact unknown", (r) => ((r.by as Record<string, unknown>).target = [])],
			["statuses missing", (r) => delete (r as unknown as Record<string, unknown>).statuses],
		];
		for (const [name, change] of tampered) {
			const value = json();
			change(value);
			expect({ name, read: REQUESTS_V2_RECORD.fromJson(value) }).toEqual({ name, read: null });
		}
		expect(REQUESTS_V2_RECORD.fromJson(json())).toEqual(record);
		const failedOnly = reduceRequestsV2(bytes(streams().allFailed as string));
		expect([failedOnly.succeeded, failedOnly.bytes_sent, failedOnly.targets]).toEqual([0, null, 0]);
		const withBytes = JSON.parse(JSON.stringify(failedOnly)) as RequestsV2Record;
		withBytes.bytes_sent = 10;
		expect(REQUESTS_V2_RECORD.fromJson(withBytes)).toBeNull();
	});

	test("no stream makes the reducer throw, whatever value a field of a request's events holds: each Run is counted or failed with why, its record reads back", () => {
		const weird: unknown[] = [null, true, -1, 1.5, 2 ** 60, "", "constructor", [], {}];
		const fields = ["request", "connection", "status", "bytes", "bytes_sent", "condition", "method", "target", "signing", "phase", "error"];
		const names = ["request_sent", "response_headers", "http_op_ended", "http_op_failed"];
		const base = httpStream({ method: "PUT", connection: "new", ops: [...rampOps(3, "PUT", "new"), { fail: { phase: "first_byte", error: "timeout" } }] });
		const lines = base.trimEnd().split("\n");
		for (const name of names) {
			for (const field of fields) {
				for (const value of weird) {
					const changed = lines.map((line) => {
						const event = JSON.parse(line) as Record<string, unknown>;
						return event.event === name ? JSON.stringify({ ...event, [field]: value }) : line;
					});
					const record = reduceRequestsV2(bytes(`${changed.join("\n")}\n`));
					expect(REQUESTS_V2_RECORD.fromJson(JSON.parse(JSON.stringify(REQUESTS_V2_RECORD.toJson(record))))).toEqual(record);
				}
			}
		}
	});

	test("the Derivations are the same bytes with no records, while making them, and from them alone, fetching no stream; and whatever order the files come in", async () => {
		const made = new HandMade();
		httpRun(made, { startedAt: "2026-12-01T10:00:00Z", stream: { method: "HEAD", connection: "new", ops: rampOps(12, "HEAD", "new") } });
		httpRun(made, { startedAt: "2026-12-02T10:00:00Z", exit: { code: 4 }, stream: { method: "HEAD", connection: "new", ops: [...rampOps(10, "HEAD", "new"), { fail: { phase: "tls", error: "alert" } }] } });
		httpRun(made, { startedAt: "2026-12-01T11:00:00Z", exit: { code: 4 }, stream: { method: "PUT", connection: "reused", condition: "if_match", ops: [...rampOps(8, "PUT", "reused"), { status: 412 }] } });
		requestRun(made, { startedAt: "2026-12-01T12:00:00Z", stream: { connection: "new", requests: rampRequests(5) } });
		const none = requests.serialize(await derived(made));
		const store = memoryRecords();
		const making = await requests.gather(made.files, made.fetch, { records: store });
		expect(making.counts).toEqual({ fetched: 4, kept: 0 });
		expect(requests.serialize(requests.derive(made.files, making))).toBe(none);
		const refuse = async (): Promise<Uint8Array | null> => {
			throw new Error("a stream was fetched although its record is kept");
		};
		const kept = await requests.gather(made.files, made.fetch, { records: store, fetchStream: refuse });
		expect(kept.counts).toEqual({ fetched: 0, kept: 4 });
		expect(requests.serialize(requests.derive(made.files, kept))).toBe(none);
		const reversed = [...made.files].reverse();
		expect(requests.serialize(requests.derive(reversed, await requests.gather(reversed, made.fetch)))).toBe(none);
		expect([...store.texts.keys()].every((key) => key.startsWith(`${REQUESTS_V2_RECORD_KEY}/sha256:`))).toBe(true);
	});
});
