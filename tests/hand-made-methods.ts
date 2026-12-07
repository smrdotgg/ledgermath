/**
 * A Runs repository checkout and the files of Derivations of all six
 * Methods, for the data API's tests of what Method ops v1, Method requests
 * v2, Method economics v1 and Method findings v1 add to the tree. Hand-made
 * Runs (tests/hand-made-runs.ts), streams made here; nothing in it was
 * measured.
 *
 * - memory_read on c6i.8xlarge and on m5.large: three Runs each, so economics
 *   v1 prices both and findings v1 names the better value (best_value).
 * - syscall on c6i.8xlarge: nine Runs of one group, the newest three a third
 *   slower than the six before them: findings v1 finds a drift (cloud_drift).
 * - net_rtt on c6i.8xlarge: a Run in November and one in December whose
 *   streams tally two metrics in op_histograms (tcp_rtt, tls_rtt): a Series of
 *   ops v1, of two months.
 * - http_head on c6i.8xlarge: two Runs in November and one in December on
 *   another processor, whose requests end in http_op_ended: a Series of
 *   requests v2, which gains a second group in December, so requests v2's
 *   November points have a group_through. The first November Run, of the
 *   first day's boot, exited 4, a request having failed: requests v2 counts
 *   it, runs v1 does not.
 * - http_get on c6i.8xlarge: one Run, a Series of requests v1.
 * - boots/2026/11/12/<FIRST_BOOT>.json: the summary of the first day's boot,
 *   listing its Runs; prices/2026/11/11/aws.json: the sample price file.
 *
 * With `lateHead`, after those, a Run more of http_head that started on
 * 2026-11-20 on a third processor: a Run that arrives late, after December's,
 * takes the letter B from it, and changes December's through.
 */

import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as economics from "../methods/economics/v1";
import * as findings from "../methods/findings/v1";
import * as ops from "../methods/ops/v1";
import * as probes from "../methods/probes/v1";
import * as requests from "../methods/requests/v1";
import type { DerivationsFile as RequestsFile } from "../methods/requests/v1/output";
import * as requestsV2 from "../methods/requests/v2";
import type { Run, RunEvent, RunExit } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { readPriceDirectory } from "../scripts/derive";
import { FIRST_BOOT } from "./api-fixtures";
import { HandMade, rampRequests, requestRun } from "./hand-made-requests";
import { bootSummaryText } from "./hand-made-runs";
import { SAMPLE_FILE } from "./prices-fixtures";

export interface MethodsFixture {
	runs: string;
	runsV1: RunsFile;
	requests: RequestsFile;
	ops: ops.DerivationsFile;
	requestsV2: requestsV2.DerivationsFile;
	probes: probes.DerivationsFile;
	economics: economics.EconomicsFile;
	findings: findings.FindingsFile;
	/** The Series of each kind. */
	netRtt: string;
	ec2Probe: string;
	head: string;
	get: string;
	syscall: string;
	memoryC6i: string;
	memoryM5: string;
}

const OVERFLOW = 2 ** 48;

/** The bin a time falls in, as an op_histogram writes it: [lower, upper exclusive]. */
function binBounds(ns: number): [number, number] {
	if (ns < 128) return [ns, ns + 1];
	let e = 7;
	while (2 ** (e + 1) <= ns) e++;
	const width = 2 ** (e - 6);
	const lower = Math.floor(ns / width) * width;
	return [lower, lower + width];
}

/** One op_histogram of these times. */
function opHistogram(metric: string, times: readonly number[], t: number, interval?: string): RunEvent {
	const bins = new Map<number, [number, number, number]>();
	let min = Number.POSITIVE_INFINITY;
	let max = 0;
	let sum = 0;
	for (const ns of times) {
		min = Math.min(min, ns);
		max = Math.max(max, ns);
		sum += ns;
		const [lower, upper] = binBounds(ns);
		const found = bins.get(lower);
		if (found === undefined) bins.set(lower, [lower, upper, 1]);
		else found[2]++;
	}
	return {
		event: "op_histogram",
		t,
		metric,
		unit: "ns",
		...(interval === undefined ? {} : { interval }),
		sub_bins: 64,
		count: times.length,
		min_ns: times.length === 0 ? 0 : min,
		max_ns: times.length === 0 ? 0 : max,
		sum_ns: sum,
		overflow: 0,
		overflow_from_ns: OVERFLOW,
		bins: [...bins.values()].sort((a, b) => a[0] - b[0]),
	};
}

/** A stream of `samples` counted samples of 1 ms, then an op_histogram per metric. */
function opsStream(samples: number, metrics: ReadonlyArray<{ metric: string; times: number[]; interval?: string }>): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-11-12T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false });
	events.push({ event: "observed", t: (t += 1000), values: { warmup_reads: 64 } });
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 2_000_000), sample: 0 });
	for (let i = 0; i < samples; i++) {
		events.push({ event: "sample_started", t: (t += 1000), sample: i + 1, warmup: false, repetitions: 1 });
		events.push({ event: "sample_ended", t: (t += 1_000_000), sample: i + 1 });
	}
	for (const { metric, times, interval } of metrics) events.push(opHistogram(metric, times, (t += 1000), interval));
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000aa" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/** A stream of ec2_launch_probe in spot_price mode: warmup + `prices.length` counted samples, with both ec2_probe and op_histogram events. */
function ec2ProbeStream(prices: readonly string[], times: readonly number[]): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-11-12T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false });
	events.push({ event: "observed", t: (t += 1000), values: { mode: "spot_price", target_type: "c6i.8xlarge", target_zone: "us-east-2c" } });
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 2_000_000), sample: 0 });
	events.push({
		event: "ec2_probe",
		t,
		sample: 0,
		mode: "spot_price",
		target_type: "c6i.8xlarge",
		target_zone: "us-east-2c",
		status: "ok",
		capacity_error: false,
		offering_available: true,
		spot_price_usd: prices[0] ?? "0.420000",
		launch_to_running_ns: null,
	});
	prices.forEach((price, i) => {
		const sample = i + 1;
		events.push({ event: "sample_started", t: (t += 1000), sample, warmup: false, repetitions: 1 });
		events.push({ event: "sample_ended", t: (t += times[i] ?? 50_000_000), sample });
		events.push({
			event: "ec2_probe",
			t,
			sample,
			mode: "spot_price",
			target_type: "c6i.8xlarge",
			target_zone: "us-east-2c",
			status: "ok",
			capacity_error: false,
			offering_available: true,
			spot_price_usd: price,
			launch_to_running_ns: null,
		});
	});
	events.push(opHistogram("spot_price_api", times, (t += 1000), "ec2_probe"));
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000bb" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

const HOST = "bucket.s3.us-east-2.amazonaws.com";

/**
 * A stream of HEAD requests over a new connection each, every one a 200 but
 * those `failAt` names, whose wait for the first byte times out: each request's
 * total is `from` + its index × `step`.
 */
function headStream(n: number, from: number, step: number, failAt: readonly number[] = []): string {
	const events: RunEvent[] = [];
	let t = 1_000_000_000;
	const push = (event: string, fields: Record<string, unknown> = {}): void => {
		events.push({ event, t, ...fields });
	};
	push("started", { schema: "ledgermath.events/1", wall_utc: "2026-12-01T21:35:46.378999800Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 22.5, quick: false });
	t += 8_000_000;
	push("observed", { values: { tls_library: "AWS-LC 5.14.0", resolver: "172.31.0.2:53" } });
	const fixed = { dns: 200_000, connect: 900_000, tls: 2_200_000, send: 10_000, headers: 8_000, end: 150 };
	for (let sample = 0; sample <= n; sample++) {
		const warmup = sample === 0;
		const total = from + Math.max(sample - 1, 0) * step;
		t += 200_000_000;
		push("sample_started", { sample, warmup, repetitions: 1 });
		t += fixed.dns;
		push("name_resolved", { request: sample, server: "172.31.0.2:53", name: HOST, reply_bytes: 80, rcode: 0, truncated: false, answers: [`${HOST}. 5 A 3.5.133.225`], address: "3.5.133.225", cpu_ns: 9000 });
		t += fixed.connect;
		push("connection_opened", { connection: sample, request: sample, address: "3.5.133.225", port: 443, nodelay: true, local: "192.0.2.10:50000", cpu_ns: 3000 });
		t += fixed.tls;
		push("connection_secured", { connection: sample, tls: "TLSv1.3", cipher: "TLS_AES_128_GCM_SHA256", group: "X25519MLKEM768", peer_signature: "ecdsa_secp256r1_sha256", alpn: "http/1.1", hello_retry: false, resumed: false, verify: "ok", peer_chain_sha256: ["ffb529f1"], cpu_ns: 400_000 });
		if (sample === 0) push("certificate", { sha256: "ffb529f1", der_base64: "MIIB" });
		t += fixed.send;
		push("request_sent", {
			request: sample,
			connection: sample,
			method: "HEAD",
			target: "/http_get/v1/4096",
			request_bytes: 700,
			headers: [["Host", HOST]],
			signing: { algorithm: "AWS4-HMAC-SHA256", credential_scope: "20261201/us-east-2/s3/aws4_request", signed_headers: "host;x-amz-content-sha256;x-amz-date" },
			cpu_ns: 20_000,
		});
		const firstByte = total - fixed.dns - fixed.connect - fixed.tls - fixed.send - fixed.headers - fixed.end;
		t += firstByte;
		if (failAt.includes(sample)) {
			push("http_op_failed", { request: sample, phase: "first_byte", error: "timeout", detail: "made by hand", method: "HEAD", bytes_received: 0 });
			push("sample_ended", { sample });
			t += 50_000;
			push("connection_closed", { connection: sample, reason: "failed", requests: 1, sessions_received: 1, session_tickets_received: 1 });
			continue;
		}
		push("first_byte", { request: sample, cpu_ns: 14_000 });
		t += fixed.headers;
		push("response_headers", { request: sample, status_line: "HTTP/1.1 200 OK", status: 200, headers: [["Content-Length", "4096"]], cpu_ns: 5000 });
		t += fixed.end;
		push("http_op_ended", { request: sample, method: "HEAD", status: 200, content_length: 4096, etag: '"72f8"', cpu_ns: 900 });
		push("sample_ended", { sample });
		t += 50_000;
		push("connection_closed", { connection: sample, reason: "done", requests: 1, sessions_received: 1, session_tickets_received: 1 });
	}
	t += 100_000;
	push("observed", { values: { requests_made: n + 1, requests_not_made: 0 } });
	t += 5_000;
	push("verified", { checksum: "0xbaa446f9e944ecf5" });
	t += 10_000;
	push("finished");
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

const S3_SCRATCH = { name: "s3_fixtures", inputs: { endpoint: `https://${HOST}`, region: "us-east-2" }, secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"] };

function headRun(made: HandMade, options: { startedAt: string; n: number; from: number; step: number; failAt?: number[]; exit?: RunExit; processor?: string; boot?: string }): Run {
	return made.run({
		startedAt: options.startedAt,
		benchmark: "http_head",
		binary: "http_head",
		params: { key: "http_get/v1/4096", connection: "new", gap_mean_ms: 10, budget_seconds: 60, timeout_ms: 5000, auth: "sigv4" },
		samples: options.n,
		networkSections: true,
		service: S3_SCRATCH,
		...(options.exit === undefined ? {} : { exit: options.exit }),
		...(options.processor === undefined ? {} : { processor: options.processor }),
		...(options.boot === undefined ? {} : { boot: options.boot }),
		stdout: headStream(options.n, options.from, options.step, options.failAt),
	});
}

/** n deterministic times from `from`, spread over `spread` ns. */
function spreadTimes(n: number, from: number, spread: number, seed: number): number[] {
	let state = seed >>> 0;
	return Array.from({ length: n }, () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return from + Math.floor((state / 2 ** 32) * spread);
	});
}

/** The fixture's Runs and their blobs, made by hand: what makeMethodsFixture derives, and what tests of the scripts write out (HandMade.writeTo). */
export function methodsRuns(options: { lateHead?: boolean } = {}): HandMade {
	const made = new HandMade();
	const samples = (ns: number): number[] => [ns, ns + 1000, ns + 2000];
	for (const [i, day] of ["12", "13", "14"].entries()) {
		made.run({ startedAt: `2026-11-${day}T04:12:00Z`, samplesNs: samples(7e6 + i * 10_000), ...(i === 0 ? { boot: FIRST_BOOT } : {}) });
		made.run({ startedAt: `2026-11-${day}T04:22:00Z`, instanceType: "m5.large", samplesNs: samples(2.1e7 + i * 10_000) });
	}
	const syscall = [94_000, 95_000, 94_500, 95_500, 94_200, 95_200, 126_000, 127_000, 126_500];
	syscall.forEach((ns, i) => {
		made.run({ startedAt: `2026-11-${String(12 + i).padStart(2, "0")}T04:13:00Z`, benchmark: "syscall", binary: "syscall", params: { call: "getpid" }, samplesNs: [ns, ns, ns], bytesPerRepetition: null, ...(i === 0 ? { boot: FIRST_BOOT } : {}) });
	});
	const netRtt = (startedAt: string, seed: number, boot?: string): Run =>
		made.run({
			startedAt,
			benchmark: "net_rtt",
			binary: "net_rtt",
			params: { scope: "same_az" },
			samples: 3,
			...(boot === undefined ? {} : { boot }),
			stdout: opsStream(3, [
				{ metric: "tcp_rtt", times: spreadTimes(200, 40_000, 20_000, seed), interval: "connect to the peer's answer" },
				{ metric: "tls_rtt", times: spreadTimes(200, 90_000, 30_000, seed + 1) },
			]),
		});
	netRtt("2026-11-12T04:14:00Z", 7, FIRST_BOOT);
	netRtt("2026-12-01T04:14:00Z", 11);
	const ec2Probe = (startedAt: string, prices: readonly string[], seed: number): Run =>
		made.run({
			startedAt,
			benchmark: "ec2_launch_probe",
			binary: "ec2_launch_probe",
			instanceType: "m5.large",
			params: { mode: "spot_price", target_type: "c6i.8xlarge", target_zone: "us-east-2c" },
			samples: prices.length,
			stdout: ec2ProbeStream(prices, spreadTimes(prices.length, 40_000_000, 10_000_000, seed)),
		});
	ec2Probe("2026-11-12T04:16:00Z", ["0.410000", "0.415000", "0.420000"], 13);
	ec2Probe("2026-12-01T04:16:00Z", ["0.425000", "0.430000", "0.435000"], 17);
	headRun(made, { startedAt: "2026-11-12T04:15:00Z", n: 12, from: 30_000_000, step: 100_000, failAt: [5], exit: { code: 4 }, boot: FIRST_BOOT });
	headRun(made, { startedAt: "2026-11-13T04:15:00Z", n: 12, from: 31_000_000, step: 100_000 });
	headRun(made, { startedAt: "2026-12-01T04:15:00Z", n: 12, from: 29_000_000, step: 100_000, processor: "Intel(R) Xeon(R) Platinum 8259CL" });
	requestRun(made, { startedAt: "2026-11-12T22:20:00Z", boot: FIRST_BOOT, stream: { connection: "new", requests: rampRequests(4, 20_000_000, 50_000) } });
	if (options.lateHead) headRun(made, { startedAt: "2026-11-20T04:15:00Z", n: 12, from: 28_000_000, step: 100_000, processor: "AMD EPYC 7R13 Processor" });
	return made;
}

export async function makeMethodsFixture(options: { lateHead?: boolean } = {}): Promise<MethodsFixture> {
	const made = methodsRuns(options);
	const files = [...made.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const runs = mkdtempSync(join(tmpdir(), "api-methods-runs-"));
	const put = (path: string, text: string): void => {
		mkdirSync(dirname(join(runs, path)), { recursive: true });
		writeFileSync(join(runs, path), text);
	};
	for (const file of made.files) put(file.path, `${JSON.stringify(file.record, null, 2)}\n`);
	put(
		`boots/2026/11/12/${FIRST_BOOT}.json`,
		bootSummaryText({
			boot: FIRST_BOOT,
			startedAt: "2026-11-12T04:11:00.000000000Z",
			endedAt: "2026-11-12T22:21:00.000000000Z",
			runs: made.files.map((file) => file.record as Run).filter((record) => record.boot === FIRST_BOOT),
		}),
	);
	mkdirSync(join(runs, "prices", "2026", "11", "11"), { recursive: true });
	copyFileSync(SAMPLE_FILE, join(runs, "prices", "2026", "11", "11", "aws.json"));

	// Each file as a reader of it has it: parsed from the bytes its Method writes.
	const runsV1 = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as RunsFile;
	const requestsV1 = JSON.parse(requests.serialize(requests.derive(files, await requests.gather(files, made.fetch)))) as RequestsFile;
	const opsFile = JSON.parse(ops.serialize(ops.derive(files, await ops.gather(files, made.fetch)))) as ops.DerivationsFile;
	const requestsV2File = JSON.parse(requestsV2.serialize(requestsV2.derive(files, await requestsV2.gather(files, made.fetch)))) as requestsV2.DerivationsFile;
	const probesFile = JSON.parse(probes.serialize(probes.derive(files, await probes.gather(files, made.fetch)))) as probes.DerivationsFile;
	const others = [requestsV1, opsFile, requestsV2File, probesFile];
	const economicsFile = JSON.parse(
		economics.serialize(economics.derive({ runs: runsV1, prices: readPriceDirectory(join(runs, "prices")), evidence: await economics.gather(files, runsV1, made.fetch), others })),
	) as economics.EconomicsFile;
	const findingsFile = JSON.parse(findings.serialize(findings.derive({ runs: runsV1, economics: economicsFile, others }))) as findings.FindingsFile;

	const id = (where: (series: RunsFile["derivations"][number]["series"]) => boolean): string => {
		const found = runsV1.derivations.find((derivation) => where(derivation.series));
		if (found === undefined) throw new Error("no such Series");
		return found.series.id;
	};
	return {
		runs,
		runsV1,
		requests: requestsV1,
		ops: opsFile,
		requestsV2: requestsV2File,
		probes: probesFile,
		economics: economicsFile,
		findings: findingsFile,
		netRtt: id((series) => series.benchmark === "net_rtt"),
		ec2Probe: id((series) => series.benchmark === "ec2_launch_probe"),
		head: id((series) => series.benchmark === "http_head"),
		get: id((series) => series.benchmark === "http_get"),
		syscall: id((series) => series.benchmark === "syscall"),
		memoryC6i: id((series) => series.benchmark === "memory_read" && series.target.instance_type === "c6i.8xlarge"),
		memoryM5: id((series) => series.benchmark === "memory_read" && series.target.instance_type === "m5.large"),
	};
}
