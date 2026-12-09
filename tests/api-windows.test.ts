/**
 * End-to-end tests for layout 4:
 * - Two-dimensional sliding-window × Group stratification across all 6 Methods
 *   (runs_v1, ops_v1, requests_v1, requests_v2, probes_v1, economics_v1) with
 *   exact `--records` histogram & probe pooling.
 * - Multi-Group + non-contiguous A -> B -> A rollback stratification.
 * - Empty 1d / 7d windows (runs: 0, groups: [], by_group: {}, economics_v1
 *   covered: false with reason and null figures) beside populated 30d / 365d.
 * - Compact window catalog files v1/windows/{1d,7d,30d,365d}.json with dated
 *   findings_v2 overlap filtering (historical spike in 30d/365d only; permanent
 *   cloud_step across all 4 windows).
 * - v1/findings-v2.json alongside intact v1/findings.json and derivations.findings_v1.
 * - v1/index.json windows links (verified sha256 & bytes) and findings.url ->
 *   v1/findings-v2.json (with v1_url/v1_schema_url -> v1/findings.json).
 * - CloudFront edge routing (isServedKey & REQUEST_FUNCTION_CODE), checkApi,
 *   and site readTree / fetchTree compatibility.
 */

import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { API_DOMAIN, isServedKey, REQUEST_FUNCTION_CODE } from "../infra/runs/public-blobs";
import * as economics from "../methods/economics/v1";
import * as findingsV1 from "../methods/findings/v1";
import * as findingsV2 from "../methods/findings/v2";
import * as ops from "../methods/ops/v1";
import * as probes from "../methods/probes/v1";
import { directoryRecords } from "../methods/records";
import * as requestsV1 from "../methods/requests/v1";
import type { DerivationsFile as RequestsV1File } from "../methods/requests/v1/output";
import * as requestsV2 from "../methods/requests/v2";
import type { RunEvent } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { readPriceDirectory } from "../scripts/derive";
import {
	type ApiSources,
	buildApi,
	DEFAULT_BASE,
	FINDINGS_PATH,
	FINDINGS_V2_PATH,
	LAYOUT,
	LIST_PATH,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	seriesPath,
	windowPath,
} from "../scripts/lib/api";
import { checkApi } from "../scripts/lib/api-check";
import { buildEconomicsWindows, buildProbesWindows, findingOverlapsWindow, inWindow, readWindowRecords, WINDOW_NAMES, windowBounds } from "../scripts/lib/api-windows";
import { fetchTree } from "../site/scripts/fetch-tree";
import { readTree } from "../site/src/data/tree";
import { HandMade, rampRequests, requestRun } from "./hand-made-requests";
import { SAMPLE_FILE } from "./prices-fixtures";

setDefaultTimeout(120_000);

type Json = Record<string, any>;

function binBounds(ns: number): [number, number] {
	if (ns < 128) return [ns, ns + 1];
	let e = 7;
	while (2 ** (e + 1) <= ns) e++;
	const width = 2 ** (e - 6);
	const lower = Math.floor(ns / width) * width;
	return [lower, lower + width];
}

const OVERFLOW = 2 ** 48;

function opHistogram(metric: string, times: readonly number[], t: number): RunEvent {
	const bins = new Map<number, [number, number, number]>();
	let min = Number.POSITIVE_INFINITY;
	let max = 0;
	let sum = 0;
	for (const ns of times) {
		min = Math.min(min, ns);
		max = Math.max(max, ns);
		sum += ns;
		const [lower, upper] = binBounds(ns);
		const bin = bins.get(lower);
		if (bin === undefined) bins.set(lower, [lower, upper, 1]);
		else bin[2] += 1;
	}
	return {
		t,
		event: "op_histogram",
		metric,
		unit: "ns",
		sub_bins: 64,
		count: times.length,
		min_ns: min,
		max_ns: max,
		sum_ns: sum,
		overflow: 0,
		overflow_from_ns: OVERFLOW,
		bins: [...bins.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b),
	};
}

function opsStream(times: readonly number[]): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-11-12T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false });
	events.push({ event: "observed", t: (t += 1000), values: { warmup_reads: 64 } });
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 2_000_000), sample: 0 });
	for (let i = 1; i <= 3; i++) {
		events.push({ event: "sample_started", t: (t += 1000), sample: i, warmup: false, repetitions: 1 });
		events.push({ event: "sample_ended", t: (t += 1_000_000), sample: i });
	}
	events.push(opHistogram("tcp_rtt", times, (t += 1000)));
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000aa" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

const S3_HOST = "bucket.s3.us-east-2.amazonaws.com";
const S3_SERVICE = { name: "s3_fixtures", inputs: { endpoint: `https://${S3_HOST}`, region: "us-east-2" }, secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"] };

function headStream(n: number, from: number, step: number): string {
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
		push("name_resolved", { request: sample, server: "172.31.0.2:53", name: S3_HOST, reply_bytes: 80, rcode: 0, truncated: false, answers: [`${S3_HOST}. 5 A 3.5.133.225`], address: "3.5.133.225", cpu_ns: 9000 });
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
			headers: [["Host", S3_HOST]],
			signing: { algorithm: "AWS4-HMAC-SHA256", credential_scope: "20261201/us-east-2/s3/aws4_request", signed_headers: "host;x-amz-content-sha256;x-amz-date" },
			cpu_ns: 20_000,
		});
		const firstByte = total - fixed.dns - fixed.connect - fixed.tls - fixed.send - fixed.headers - fixed.end;
		t += firstByte;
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
	return `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

function probeStream(spotUsd: string, launchNs: number): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-11-12T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false });
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 50_000_000), sample: 0 });
	events.push({
		event: "ec2_probe",
		t,
		sample: 0,
		mode: "launch_ready",
		target_type: "c6i.8xlarge",
		target_zone: "us-east-2c",
		status: "ok",
		capacity_error: false,
		offering_available: true,
		spot_price_usd: spotUsd,
		launch_to_running_ns: launchNs,
	});
	events.push({ event: "sample_started", t: (t += 1000), sample: 1, warmup: false, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 50_000_000), sample: 1 });
	events.push({
		event: "ec2_probe",
		t,
		sample: 1,
		mode: "launch_ready",
		target_type: "c6i.8xlarge",
		target_zone: "us-east-2c",
		status: "ok",
		capacity_error: false,
		offering_available: true,
		spot_price_usd: spotUsd,
		launch_to_running_ns: launchNs,
	});
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000bb" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

/** ISO timestamp `daysAgo` days before Anchor (2026-12-10T12:00:00.000Z), optionally offset by hours. */
const ANCHOR_MS = Date.UTC(2026, 11, 10, 12, 0, 0);
const atDaysAgo = (daysAgo: number, extraHours = 0): string => new Date(ANCHOR_MS - daysAgo * 86_400_000 + extraHours * 3_600_000).toISOString();

interface WindowsFixture {
	runsDir: string;
	recordsDir: string;
	runsV1: RunsFile;
	requestsV1: RequestsV1File;
	ops: ops.DerivationsFile;
	requestsV2: requestsV2.DerivationsFile;
	probes: probes.DerivationsFile;
	economics: economics.EconomicsFile;
	findingsV1: findingsV1.FindingsFile;
	findingsV2: findingsV2.FindingsV2File;
	tree: Map<string, Uint8Array>;
	treeDir: string;
	ids: {
		rollbackMemory: string;
		staleMemory: string;
		rollbackCompress: string;
		staleCompress: string;
		crossRegionS3: string;
		stepSyscall: string;
		spikeSort: string;
		netRtt: string;
		httpGet: string;
		httpHead: string;
		ec2Probe: string;
	};
}

let fx: WindowsFixture;
const readJson = (tree: ReadonlyMap<string, Uint8Array>, path: string): Json => JSON.parse(new TextDecoder().decode(tree.get(path)));

beforeAll(async () => {
	const made = new HandMade();

	// 1. memory_read on c6i.8xlarge: A -> B -> A rollback across 20d, 5d, 0d (non-contiguous Group A!)
	//    Group A (binary b1) at 20d, 19d, 18d -> Group B (binary b2, slower) at 5d, 4d, 3d -> back to Group A (binary b1) at 0.5d, 0d!
	for (const [d, bin, ns] of [
		[20, "mem-a", 100],
		[19, "mem-a", 101],
		[18, "mem-a", 99],
		[5, "mem-b", 160],
		[4, "mem-b", 162],
		[3, "mem-b", 158],
		[0.5, "mem-a", 100],
		[0, "mem-a", 101],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "memory_read",
			binary: bin,
			instanceType: "c6i.8xlarge",
			params: { size_bytes: 1_073_741_824 },
			samplesNs: [ns, ns + 1, ns - 1],
			bytesPerRepetition: 1_073_741_824,
		});
	}

	// 2. memory_read on m5.large: ONLY ran 12..10 days ago -> EMPTY in 1d and 7d, populated in 30d and 365d!
	for (const d of [12, 11, 10]) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "memory_read",
			binary: "mem-m5",
			instanceType: "m5.large",
			params: { size_bytes: 1_073_741_824 },
			samplesNs: [500, 502, 498],
			bytesPerRepetition: 1_073_741_824,
		});
	}

	// 2b. compress on c6i.8xlarge: single-threaded CPU-compute bandwidth with A -> B -> A rollback!
	for (const [d, bin, ns] of [
		[20, "cmp-a", 100],
		[19, "cmp-a", 101],
		[18, "cmp-a", 99],
		[5, "cmp-b", 160],
		[4, "cmp-b", 162],
		[3, "cmp-b", 158],
		[0.5, "cmp-a", 100],
		[0, "cmp-a", 101],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "compress",
			binary: bin,
			instanceType: "c6i.8xlarge",
			params: { algorithm: "zstd", direction: "compress", level: 1, size_bytes: 65536 },
			samplesNs: [ns, ns + 1, ns - 1],
			bytesPerRepetition: 65536,
		});
	}

	// 2c. compress on m5.large: ONLY ran 12..10 days ago -> EMPTY in 1d and 7d, populated in 30d and 365d!
	for (const d of [12, 11, 10]) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "compress",
			binary: "cmp-m5",
			instanceType: "m5.large",
			params: { algorithm: "zstd", direction: "compress", level: 1, size_bytes: 65536 },
			samplesNs: [500, 502, 498],
			bytesPerRepetition: 65536,
		});
	}

	// 2d. s3_throughput (cross-Region: us-east-2 client -> us-west-2 bucket), ran 12..10 days ago (empty in 1d/7d, populated in 30d/365d)
	for (const d of [12, 11, 10]) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "s3_throughput",
			binary: "s3-xreg",
			instanceType: "c6i.8xlarge",
			params: { concurrency: 16, object_bytes: 16777216 },
			service: { name: "s3_fixtures_us_west_2", inputs: { endpoint: "https://bucket.s3.us-west-2.amazonaws.com", region: "us-west-2" }, secret_inputs: [] },
			samplesNs: [100_000_000, 101_000_000, 99_000_000],
			bytesPerRepetition: 16_777_216,
		});
	}

	// 3. syscall on c6i.8xlarge: permanent cloud_step! 6 fast Runs (~100 ns) at 35..30d, then 6 slow Runs (~200 ns) at 20d..0d (overlaps ALL 4 windows!).
	for (const [d, ns] of [
		[35, 100],
		[34, 101],
		[33, 99],
		[32, 100],
		[31, 102],
		[30, 98],
		[20, 200],
		[15, 201],
		[10, 199],
		[5, 202],
		[2, 198],
		[0, 200],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "syscall",
			binary: "sys",
			instanceType: "c6i.8xlarge",
			params: { call: "getpid" },
			samplesNs: [ns, ns + 1, ns - 1],
			bytesPerRepetition: null,
		});
	}

	// 4. sort on c6i.8xlarge: historical transient_spike 15..14 days ago (recovered before 7d -> in 30d/365d ONLY, NOT in 1d/7d!).
	for (const [d, ns] of [
		[25, 100],
		[24, 101],
		[23, 99],
		[22, 100],
		[21, 102],
		[20, 98],
		[15, 260],
		[14, 250],
		[12, 100],
		[10, 101],
		[5, 99],
		[2, 100],
		[0, 101],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "sort",
			binary: "srt",
			instanceType: "c6i.8xlarge",
			params: { size_bytes: 1_048_576 },
			samplesNs: [ns, ns + 1, ns - 1],
			bytesPerRepetition: null,
		});
	}

	// 5. net_rtt (ops_v1): 3 Runs across windows (20d group A, 4d group A, 0.25d group B via kernel change) with distinct op_histograms!
	for (const [d, kernel, times] of [
		[20, "6.1.100", [100_000, 110_000, 120_000, 130_000]],
		[4, "6.1.100", [200_000, 210_000, 220_000, 230_000]],
		[0.25, "6.1.200", [300_000, 310_000, 320_000, 330_000]],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "net_rtt",
			binary: "net",
			instanceType: "c6i.8xlarge",
			params: { peer: "same_az" },
			samples: 3,
			kernel,
			stdout: opsStream(times),
		});
	}

	// 6. http_get (requests_v1): 2 Runs (20d fast, 0.25d slower) with 25 requests each.
	requestRun(made, {
		startedAt: atDaysAgo(20),
		instanceType: "c6i.8xlarge",
		stream: { connection: "new", requests: rampRequests(25, 10_000_000, 100_000) },
	});
	requestRun(made, {
		startedAt: atDaysAgo(0.25),
		instanceType: "c6i.8xlarge",
		stream: { connection: "new", requests: rampRequests(25, 40_000_000, 100_000) },
	});

	// 7. http_head (requests_v2): 2 Runs (15d group A, 0.25d group B via processor change) with 20 requests each.
	made.run({
		startedAt: atDaysAgo(15),
		benchmark: "http_head",
		binary: "head",
		instanceType: "c6i.8xlarge",
		params: { key: "http_get/v1/4096", connection: "new", gap_mean_ms: 10, budget_seconds: 60, timeout_ms: 5000, auth: "sigv4" },
		samples: 20,
		networkSections: true,
		service: S3_SERVICE,
		processor: "cpu-a",
		stdout: headStream(20, 5_000_000, 50_000),
	});
	made.run({
		startedAt: atDaysAgo(0.25),
		benchmark: "http_head",
		binary: "head",
		instanceType: "c6i.8xlarge",
		params: { key: "http_get/v1/4096", connection: "new", gap_mean_ms: 10, budget_seconds: 60, timeout_ms: 5000, auth: "sigv4" },
		samples: 20,
		networkSections: true,
		service: S3_SERVICE,
		processor: "cpu-b",
		stdout: headStream(20, 15_000_000, 50_000),
	});

	// 8. ec2_launch_probe (probes_v1): 3 Runs across 20d, 3d, 0.25d with distinct Spot prices & launch latencies.
	for (const [d, spot, launch] of [
		[20, "0.120000", 10_000_000_000],
		[3, "0.180000", 15_000_000_000],
		[0.25, "0.250000", 25_000_000_000],
	] as const) {
		made.run({
			startedAt: atDaysAgo(d),
			benchmark: "ec2_launch_probe",
			binary: "probe",
			instanceType: "c6i.8xlarge",
			params: { mode: "launch_ready", target_type: "c6i.8xlarge", target_zone: "us-east-2c" },
			samples: 1,
			stdout: probeStream(spot, launch),
		});
	}

	const runsDir = mkdtempSync(join(tmpdir(), "api-windows-runs-"));
	const recordsDir = mkdtempSync(join(tmpdir(), "api-windows-records-"));
	for (const file of made.files) {
		mkdirSync(dirname(join(runsDir, file.path)), { recursive: true });
		writeFileSync(join(runsDir, file.path), `${JSON.stringify(file.record, null, 2)}\n`);
	}
	const priceRel = "prices/2026/11/11/aws.json";
	mkdirSync(dirname(join(runsDir, priceRel)), { recursive: true });
	copyFileSync(SAMPLE_FILE, join(runsDir, priceRel));

	const files = [...made.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const rec = directoryRecords(recordsDir);
	const runsV1Raw = runsMethod.derive(files, await runsMethod.gather(files, made.fetch, { records: rec }));
	const requestsV1Raw = requestsV1.derive(files, await requestsV1.gather(files, made.fetch, { records: rec }));
	const opsRaw = ops.derive(files, await ops.gather(files, made.fetch, { records: rec }));
	const requestsV2Raw = requestsV2.derive(files, await requestsV2.gather(files, made.fetch, { records: rec }));
	const probesRaw = probes.derive(files, await probes.gather(files, made.fetch, { records: rec }));

	const runsV1 = JSON.parse(runsMethod.serialize(runsV1Raw)) as RunsFile;
	const requestsV1File = JSON.parse(requestsV1.serialize(requestsV1Raw)) as RequestsV1File;
	const opsFile = JSON.parse(ops.serialize(opsRaw)) as ops.DerivationsFile;
	const requestsV2File = JSON.parse(requestsV2.serialize(requestsV2Raw)) as requestsV2.DerivationsFile;
	const probesFile = JSON.parse(probes.serialize(probesRaw)) as probes.DerivationsFile;
	const economicsFile = JSON.parse(economics.serialize(economics.derive({ runs: runsV1, prices: readPriceDirectory(join(runsDir, "prices")) }))) as economics.EconomicsFile;
	const findingsV1File = JSON.parse(findingsV1.serialize(findingsV1.derive({ runs: runsV1, economics: economicsFile }))) as findingsV1.FindingsFile;
	const findingsV2File = JSON.parse(findingsV2.serialize(findingsV2.derive({ runs: runsV1, economics: economicsFile }))) as findingsV2.FindingsV2File;

	const windowRecords = readWindowRecords(runsDir, recordsDir, {
		ops: opsFile.derivations,
		requestsV1: requestsV1File.derivations,
		requestsV2: requestsV2File.derivations,
		probes: probesFile.derivations,
	});
	// Verify every reduced record was actually loaded from disk!
	expect(windowRecords.ops.size).toBe(3);
	expect(windowRecords.requestsV1.size).toBe(2);
	expect(windowRecords.requestsV2.size).toBe(2);
	expect(windowRecords.probes.size).toBe(3);

	const sources: ApiSources = {
		base: DEFAULT_BASE,
		docs: "https://example.test/docs",
		runsV1,
		requests: requestsV1File,
		ops: opsFile,
		requestsV2: requestsV2File,
		probes: probesFile,
		economics: economicsFile,
		findings: findingsV1File,
		findingsV2: findingsV2File,
		records: windowRecords,
		prices: readPriceFiles(runsDir),
		boots: readBootSummaries(runsDir),
		bootFiles: readBootFiles(runsDir),
		schemas: readApiSchemas(),
	};

	const tree = buildApi(sources);
	const treeDir = mkdtempSync(join(tmpdir(), "api-windows-tree-"));
	for (const [path, bytes] of tree) {
		mkdirSync(dirname(join(treeDir, path)), { recursive: true });
		writeFileSync(join(treeDir, path), bytes);
	}

	const idOf = (benchmark: string, instanceType?: string): string => {
		const found = runsV1.derivations.find((d) => d.series.benchmark === benchmark && (instanceType === undefined || d.series.target.instance_type === instanceType));
		if (!found) throw new Error(`missing ${benchmark} ${instanceType ?? ""}`);
		return found.series.id;
	};

	fx = {
		runsDir,
		recordsDir,
		runsV1,
		requestsV1: requestsV1File,
		ops: opsFile,
		requestsV2: requestsV2File,
		probes: probesFile,
		economics: economicsFile,
		findingsV1: findingsV1File,
		findingsV2: findingsV2File,
		tree,
		treeDir,
		ids: {
			rollbackMemory: idOf("memory_read", "c6i.8xlarge"),
			staleMemory: idOf("memory_read", "m5.large"),
			rollbackCompress: idOf("compress", "c6i.8xlarge"),
			staleCompress: idOf("compress", "m5.large"),
			crossRegionS3: idOf("s3_throughput", "c6i.8xlarge"),
			stepSyscall: idOf("syscall"),
			spikeSort: idOf("sort"),
			netRtt: idOf("net_rtt"),
			httpGet: idOf("http_get"),
			httpHead: idOf("http_head"),
			ec2Probe: idOf("ec2_launch_probe"),
		},
	};
});

describe("layout 4: checkApi and backward-compatible v1/findings.json + v1/findings-v2.json", () => {
	test("passes closed schema validation and full checkApi with zero problems", () => {
		const windowRecords = readWindowRecords(fx.runsDir, fx.recordsDir, {
			ops: fx.ops.derivations,
			requestsV1: fx.requestsV1.derivations,
			requestsV2: fx.requestsV2.derivations,
			probes: fx.probes.derivations,
		});
		const result = checkApi({
			tree: fx.treeDir,
			runs: fx.runsDir,
			base: DEFAULT_BASE,
			runsV1: fx.runsV1,
			requests: fx.requestsV1,
			ops: fx.ops,
			requestsV2: fx.requestsV2,
			probes: fx.probes,
			economics: fx.economics,
			findings: fx.findingsV1,
			findingsV2: fx.findingsV2,
			records: windowRecords,
		});
		expect(result.problems).toEqual([]);
	});

	test("publishes v1/findings-v2.json alongside intact v1/findings.json and links both + all 4 window catalogs from v1/index.json", () => {
		const index = readJson(fx.tree, "v1/index.json");
		expect(index.layout).toBe(LAYOUT);
		expect(index.findings.url).toBe(`${DEFAULT_BASE}/${FINDINGS_V2_PATH}`);
		expect(index.findings.schema_url).toBe(`${DEFAULT_BASE}/v1/schemas/findings-v2.schema.json`);
		expect(index.findings.v1_url).toBe(`${DEFAULT_BASE}/${FINDINGS_PATH}`);
		expect(index.findings.v1_schema_url).toBe(`${DEFAULT_BASE}/v1/schemas/findings.schema.json`);

		// Both v1/findings.json and v1/findings-v2.json are present and distinct.
		const f1 = readJson(fx.tree, FINDINGS_PATH);
		const f2 = readJson(fx.tree, FINDINGS_V2_PATH);
		expect(f1.schema).toBe("ledgermath.api.findings/1");
		expect(f2.schema).toBe("ledgermath.api.findings/2");
		expect(f2.method).toEqual({ name: "findings", version: 2 });

		// Every v1/windows/{1d,7d,30d,365d}.json has matching sha256 and bytes in v1/index.json.
		expect(index.windows.generated_at).toBe(index.newest_run_started_at);
		for (const w of WINDOW_NAMES) {
			const path = windowPath(w);
			const raw = fx.tree.get(path) as Uint8Array;
			expect(raw).toBeDefined();
			expect(index.windows[w]).toEqual({
				url: `${DEFAULT_BASE}/${path}`,
				sha256: createHash("sha256").update(raw).digest("hex"),
				bytes: raw.length,
			});
		}
	});
});

describe("layout 4: two-dimensional window × group stratification across all 6 Methods", () => {
	test("stratifies A -> B -> A rollback cleanly in runs_v1 and economics_v1", () => {
		const file = readJson(fx.tree, seriesPath(fx.ids.rollbackMemory));
		// Top-level all-time fields and derivations.findings_v1 remain intact.
		expect(file.derivations.findings_v1).toBeDefined();
		expect(file.derivations.findings_v2).toBeDefined();

		const rw = file.derivations.runs_v1.windows;
		// 1d: only the 2 rolled-back Group A Runs (at 0.5d and 0d; HandMade defaults to 100 repetitions -> 100/100 = 1.0 ns/rep)
		expect(rw["1d"].runs).toBe(2);
		expect(rw["1d"].groups).toEqual(["A"]);
		expect(Object.keys(rw["1d"].by_group)).toEqual(["A"]);
		expect(rw["1d"].by_group.A.percentiles.time_per_repetition_ns.p50).toBeCloseTo(1.005, 3);

		// 7d: Group B appeared first (5d, 4d, 3d), then rolled back to Group A (0.5d, 0d) -> order of first appearance is ["B", "A"]!
		expect(rw["7d"].runs).toBe(5);
		expect(rw["7d"].groups).toEqual(["B", "A"]);
		expect(Object.keys(rw["7d"].by_group).sort()).toEqual([...rw["7d"].groups].sort());
		expect(rw["7d"].by_group.B.runs).toBe(3);
		expect(rw["7d"].by_group.B.percentiles.time_per_repetition_ns.p50).toBeCloseTo(1.6, 3);
		expect(rw["7d"].by_group.A.runs).toBe(2);
		expect(rw["7d"].by_group.A.percentiles.time_per_repetition_ns.p50).toBeCloseTo(1.005, 3);

		// 30d: Group A appeared first (20d, 19d, 18d), then B (5d, 4d, 3d), then A again (0.5d, 0d) -> ["A", "B"], A has 5 Runs!
		expect(rw["30d"].runs).toBe(8);
		expect(rw["30d"].groups).toEqual(["A", "B"]);
		expect(rw["30d"].by_group.A.runs).toBe(5);
		expect(rw["30d"].by_group.B.runs).toBe(3);

		// economics_v1 mirrors the exact same window × group stratification, with faster Group A cheaper per GB/s than slower Group B!
		const ew = file.derivations.economics_v1.windows;
		expect(ew["7d"].covered).toBe(true);
		expect(ew["7d"].groups).toEqual(["B", "A"]);
		expect(ew["7d"].by_group.A.figures.usd_per_gb_s).toBeLessThan(ew["7d"].by_group.B.figures.usd_per_gb_s);
	});

	test("handles empty 1d and 7d windows cleanly (runs: 0, groups: [], by_group: {}, economics uncovered with reason) while 30d/365d are populated", () => {
		const file = readJson(fx.tree, seriesPath(fx.ids.staleMemory));
		for (const w of ["1d", "7d"] as const) {
			const rw = file.derivations.runs_v1.windows[w];
			expect(rw.runs).toBe(0);
			expect(rw.counted_runs).toBe(0);
			expect(rw.failed_runs).toBe(0);
			expect(rw.groups).toEqual([]);
			expect(rw.by_group).toEqual({});
			expect(rw.percentiles).toEqual({ time_per_repetition_ns: null, bytes_per_second: null });

			const ew = file.derivations.economics_v1.windows[w];
			expect(ew.covered).toBe(false);
			expect(typeof ew.reason).toBe("string");
			expect(ew.reason.length).toBeGreaterThan(0);
			expect(ew.groups).toEqual([]);
			expect(ew.by_group).toEqual({});
			expect(ew.ratios.usd_per_gb_s).toEqual({ covered: false, reason: "no counted Run in this window" });
		}
		// 30d and 365d are populated and covered!
		for (const w of ["30d", "365d"] as const) {
			expect(file.derivations.runs_v1.windows[w].runs).toBe(3);
			expect(file.derivations.runs_v1.windows[w].groups).toEqual(["A"]);
			expect(file.derivations.economics_v1.windows[w].covered).toBe(true);
			expect(file.derivations.economics_v1.windows[w].ratios.usd_per_gb_s.value).toBeGreaterThan(0);
		}
	});

	test("pools ops_v1, requests_v1, requests_v2, and probes_v1 exactly per window and per group using reduced records", () => {
		// ops_v1: 1d has only Group B (300..330 us), 7d has Group A (200..230 us) + Group B (300..330 us), 30d has 2 Group A runs + 1 Group B run
		const opsFile = readJson(fx.tree, seriesPath(fx.ids.netRtt));
		const ow = opsFile.derivations.ops_v1.windows;
		expect(ow["1d"].groups).toEqual(["B"]);
		expect(ow["1d"].pool.metrics.tcp_rtt.min_ns).toBe(300_000);
		expect(ow["1d"].pool.metrics.tcp_rtt.max_ns).toBe(330_000);
		expect(ow["7d"].groups).toEqual(["A", "B"]);
		expect(ow["7d"].pool.metrics.tcp_rtt.count).toBe(8);
		expect(ow["7d"].pool.metrics.tcp_rtt.min_ns).toBe(200_000);
		expect(ow["7d"].pool.metrics.tcp_rtt.max_ns).toBe(330_000);
		expect(ow["7d"].by_group.A.pool.metrics.tcp_rtt.max_ns).toBe(230_000);
		expect(ow["7d"].by_group.B.pool.metrics.tcp_rtt.min_ns).toBe(300_000);
		expect(ow["30d"].pool.metrics.tcp_rtt.count).toBe(12);
		expect(ow["30d"].pool.metrics.tcp_rtt.min_ns).toBe(100_000);
		expect(ow["30d"].by_group.A.pool.metrics.tcp_rtt.count).toBe(8);

		// requests_v1: 1d has 25 requests (40ms+), 30d pools all 50 requests (10ms..42.4ms)
		const req1 = readJson(fx.tree, seriesPath(fx.ids.httpGet));
		const r1w = req1.derivations.requests_v1.windows;
		expect(r1w["1d"].pool.requests).toBe(25);
		expect(r1w["1d"].pool.phases.total.min).toBeGreaterThanOrEqual(40_000_000);
		expect(r1w["30d"].pool.requests).toBe(50);
		expect(r1w["30d"].pool.phases.total.min).toBeLessThan(15_000_000);

		// requests_v2: 1d has Group B (15ms+), 30d has Group A (5ms+) and Group B (15ms+) stratified
		const req2 = readJson(fx.tree, seriesPath(fx.ids.httpHead));
		const r2w = req2.derivations.requests_v2.windows;
		expect(r2w["1d"].groups).toEqual(["B"]);
		expect(r2w["1d"].pool.requests).toBe(20);
		expect(r2w["30d"].groups).toEqual(["A", "B"]);
		expect(r2w["30d"].pool.requests).toBe(40);
		expect(r2w["30d"].by_group.A.pool.phases.total.min).toBe(5_000_000);
		expect(r2w["30d"].by_group.B.pool.phases.total.min).toBe(15_000_000);

		// probes_v1: 1d has spot=0.25, 7d has spot=[0.18, 0.25], 30d has spot=[0.12, 0.18, 0.25]
		const prb = readJson(fx.tree, seriesPath(fx.ids.ec2Probe));
		const pw = prb.derivations.probes_v1.windows;
		expect(pw["1d"].pool.spot_price.min_usd).toBe(0.25);
		expect(pw["7d"].pool.spot_price.count).toBe(2);
		expect(pw["7d"].pool.spot_price.min_usd).toBe(0.18);
		expect(pw["7d"].pool.spot_price.latest_usd).toBe(0.25);
		expect(pw["30d"].pool.spot_price.count).toBe(3);
		expect(pw["30d"].pool.spot_price.min_usd).toBe(0.12);
		expect(pw["30d"].pool.launch_latency.min_ns).toBe(10_000_000_000);
		expect(pw["30d"].pool.launch_latency.max_ns).toBe(25_000_000_000);
	});
});

describe("layout 4: compact window catalogs and dated findings_v2 overlap", () => {
	test("includes permanent cloud_step across all 4 windows and historical transient_spike only in 30d and 365d", () => {
		const rowIn = (w: (typeof WINDOW_NAMES)[number], id: string): Json => {
			const cat = readJson(fx.tree, windowPath(w));
			return cat.series.find((s: Json) => s.id === id);
		};

		// Permanent cloud_step on syscall (started 20d ago, still active today): overlaps 1d, 7d, 30d, 365d!
		for (const w of WINDOW_NAMES) {
			const row = rowIn(w, fx.ids.stepSyscall);
			expect(row.derivations.findings_v2.by_kind.cloud_step).toBe(1);
			expect(row.derivations.findings_v2.count).toBeGreaterThanOrEqual(1);
		}

		// Historical transient_spike on sort (15d..14d ago, recovered before 7d): absent from 1d and 7d, present in 30d and 365d!
		for (const w of ["1d", "7d"] as const) {
			const row = rowIn(w, fx.ids.spikeSort);
			expect(row.derivations.findings_v2.by_kind.transient_spike).toBe(0);
		}
		for (const w of ["30d", "365d"] as const) {
			const row = rowIn(w, fx.ids.spikeSort);
			expect(row.derivations.findings_v2.by_kind.transient_spike).toBe(1);
		}
	});
});

describe("layout 4: CloudFront edge routing and site tree reader / fetcher", () => {
	test("isServedKey and viewer-request function serve v1/findings-v2.json, v1/windows/{1d,7d,30d,365d}.json, and new schemas, and reject invalid window names", () => {
		type Handler = (event: { context: { eventType: string }; request: { method: string; uri: string; headers: Record<string, { value: string }> } }) => unknown;
		const handler = new Function(`${REQUEST_FUNCTION_CODE}\nreturn handler;`)() as Handler;
		const routed = (key: string): boolean => {
			const out = handler({ context: { eventType: "viewer-request" }, request: { method: "GET", uri: `/${key}`, headers: { host: { value: API_DOMAIN.name } } } }) as { statusCode?: number };
			return out.statusCode === undefined;
		};

		for (const key of [
			"v1/findings.json",
			"v1/findings-v2.json",
			"v1/windows/1d.json",
			"v1/windows/7d.json",
			"v1/windows/30d.json",
			"v1/windows/365d.json",
			"v1/schemas/findings-v2.schema.json",
			"v1/schemas/window.schema.json",
		]) {
			expect([key, isServedKey(key), routed(key)]).toEqual([key, true, true]);
		}
		for (const bad of ["v1/windows/90d.json", "v1/windows/all.json", "v1/windows/1d.json.bak", "v1/findings-v3.json"]) {
			expect([bad, isServedKey(bad), routed(bad)]).toEqual([bad, false, false]);
		}
	});

	test("site readTree and fetchTree read and verify layout 4 trees with v1/findings-v2.json and v1/windows/*.json", async () => {
		const loaded = readTree(fx.treeDir);
		expect(loaded.findings?.schema).toBe("ledgermath.api.findings/2");
		expect(loaded.windows).toBeDefined();
		expect(Object.keys(loaded.windows ?? {}).sort()).toEqual(["1d", "30d", "365d", "7d"]);
		expect(loaded.windows?.["7d"].series_count).toBe(fx.runsV1.derivations.length);

		// Also test fetchTree end-to-end against an in-memory HTTP stand-in serving fx.tree!
		const dest = mkdtempSync(join(tmpdir(), "api-windows-fetched-"));
		const get = async (url: string): Promise<Response> => {
			const key = new URL(url).pathname.slice(1);
			const bytes = fx.tree.get(key);
			if (!bytes) return new Response("not found", { status: 404 });
			return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": "application/json" } });
		};
		await fetchTree(dest, { get, drawers: false });
		const fetched = readTree(dest);
		expect(fetched.findings?.schema).toBe("ledgermath.api.findings/2");
		expect(fetched.findings?.count).toBe(fx.findingsV2.findings.length);
		expect(Object.keys(fetched.windows ?? {}).sort()).toEqual(["1d", "30d", "365d", "7d"]);

		// Tampering with a local window file without updating index.windows[w].sha256 must fail readTree().
		const tamperedDir = mkdtempSync(join(tmpdir(), "api-windows-tampered-"));
		for (const [key, bytes] of fx.tree) {
			const full = join(tamperedDir, ...key.split("/"));
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, bytes);
		}
		const w30Path = join(tamperedDir, "v1", "windows", "30d.json");
		const w30 = JSON.parse(new TextDecoder().decode(fx.tree.get("v1/windows/30d.json")!)) as Json;
		w30.series[0].runs += 1;
		writeFileSync(w30Path, JSON.stringify(w30));
		expect(() => readTree(tamperedDir)).toThrow(/v1\/windows\/30d\.json digest/);
	});

	test("nanosecond window bounds, strict readWindowRecords, Spot latest_usd fallback, and EBS non-newest-group protection", () => {
		// 1. Nanosecond-exact window boundaries (.123500000Z anchor excludes 100us before start and 100us after end).
		const bounds = windowBounds("2026-12-07T12:00:00.123500000Z")["1d"];
		expect(bounds.start).toBe("2026-12-06T12:00:00.123500000Z");
		expect(bounds.end).toBe("2026-12-07T12:00:00.123500000Z");
		expect(inWindow("2026-12-06T12:00:00.123400000Z", bounds)).toBe(false);
		expect(inWindow("2026-12-06T12:00:00.123500000Z", bounds)).toBe(true);
		expect(inWindow("2026-12-07T12:00:00.123500000Z", bounds)).toBe(true);
		expect(inWindow("2026-12-07T12:00:00.123600000Z", bounds)).toBe(false);
		expect(findingOverlapsWindow({ started_at: "2026-12-06T12:00:00.123000000Z", ended_at: "2026-12-06T12:00:00.123499999Z" }, bounds)).toBe(false);
		expect(findingOverlapsWindow({ started_at: "2026-12-06T12:00:00.123000000Z", ended_at: "2026-12-06T12:00:00.123500000Z" }, bounds)).toBe(true);

		// 2. readWindowRecords fails loud on missing directory or missing reduced record for a counted Run.
		expect(() => readWindowRecords(fx.runsDir, join(tmpdir(), "definitely-does-not-exist-records-dir"), { ops: fx.ops.derivations })).toThrow(/does not exist/);
		const emptyRecDir = mkdtempSync(join(tmpdir(), "api-windows-empty-rec-"));
		expect(() => readWindowRecords(fx.runsDir, emptyRecDir, { ops: fx.ops.derivations })).toThrow(/missing or invalid reduced record/);

		// 3. Spot fallback preserves point.spot_price.latest_usd (not p50_usd) when a single Run in a partial window observed multiple prices.
		const fakeProbeDerivation = {
			...fx.probes.derivations[0]!,
			points: [
				{
					...fx.probes.derivations[0]!.points[0]!,
					run: "older-probe-run",
					started_at: "2026-12-01T11:00:00.000000000Z",
					group: "A",
					counted: true,
					spot_price: { count: 1, latest_usd: 0.25, min_usd: 0.25, p50_usd: 0.25, max_usd: 0.25 },
				},
				{
					...fx.probes.derivations[0]!.points[0]!,
					run: "recent-probe-run",
					started_at: "2026-12-07T11:00:00.000000000Z",
					group: "A",
					counted: true,
					spot_price: { count: 3, latest_usd: 0.41, min_usd: 0.35, p50_usd: 0.37, max_usd: 0.41 },
				},
			],
		};
		const probeWin = buildProbesWindows(fakeProbeDerivation, windowBounds("2026-12-07T12:00:00.000000000Z"));
		expect(probeWin["1d"].pool.spot_price?.latest_usd).toBe(0.41);
		expect(probeWin["1d"].pool.spot_price?.p50_usd).toBe(0.37);

		// 4. EBS Series refuses to inherit newest-group volume price onto older Groups or multi-Group windows.
		const sampleEcon = fx.economics.derivations[0]!;
		const fakeEbsEcon: economics.SeriesEconomics = {
			...sampleEcon,
			group_id: "B",
			profile: { ...sampleEcon.profile, disk: "root_volume", iops: true, single_threaded_cpu: false },
			per_physical_core: null,
			per_vcpu: null,
			ratios: {
				...sampleEcon.ratios,
				volume_usd_per_month: { covered: true, value: 5.12, unit: "USD per month", formula: "64 * 0.08", citations: [] },
				volume_usd_per_hour: { covered: true, value: 5.12 / 730, unit: "USD per hour", formula: "5.12 / 730", citations: [] },
				total_usd_per_hour: { covered: true, value: 0.096 + 5.12 / 730, unit: "USD per hour", formula: "0.096 + 5.12/730", citations: [] },
			},
		};
		const fakeRunsWindows = {
			"1d": {
				start: "2026-12-06T12:00:00Z",
				end: "2026-12-07T12:00:00Z",
				runs: 2,
				counted_runs: 2,
				failed_runs: 0,
				groups: ["A", "B"],
				percentiles: { time_per_repetition_ns: { p5: 1000, p50: 1000, p95: 1000, count: 2 }, bytes_per_second: null },
				by_group: {
					A: {
						runs: 1,
						counted_runs: 1,
						failed_runs: 0,
						first_run_started_at: "2026-12-06T13:00:00Z",
						newest_run_started_at: "2026-12-06T13:00:00Z",
						percentiles: { time_per_repetition_ns: { p5: 1000, p50: 1000, p95: 1000, count: 1 }, bytes_per_second: null },
					},
					B: {
						runs: 1,
						counted_runs: 1,
						failed_runs: 0,
						first_run_started_at: "2026-12-07T11:00:00Z",
						newest_run_started_at: "2026-12-07T11:00:00Z",
						percentiles: { time_per_repetition_ns: { p5: 1000, p50: 1000, p95: 1000, count: 1 }, bytes_per_second: null },
					},
				},
			},
		};
		const ebsWindows = buildEconomicsWindows(fakeEbsEcon, {
			"1d": fakeRunsWindows["1d"],
			"7d": fakeRunsWindows["1d"],
			"30d": fakeRunsWindows["1d"],
			"365d": fakeRunsWindows["1d"],
		});
		// Multi-group window and older Group A must NOT inherit Group B's volume cost, while usd_per_hour stays covered:
		expect(ebsWindows["1d"].ratios.volume_usd_per_month?.covered).toBe(false);
		expect(ebsWindows["1d"].ratios.total_usd_per_hour.covered).toBe(false);
		expect(ebsWindows["1d"].figures.total_usd_per_hour).toBeNull();
		expect(ebsWindows["1d"].figures.usd_per_10k_iops).toBeNull();
		expect(ebsWindows["1d"].figures.usd_per_hour).toBeGreaterThan(0);
		expect(ebsWindows["1d"].by_group.A.figures.total_usd_per_hour).toBeNull();
		expect(ebsWindows["1d"].by_group.A.figures.usd_per_10k_iops).toBeNull();
		expect(ebsWindows["1d"].by_group.A.figures.usd_per_hour).toBeGreaterThan(0);
		// Newest Group B keeps exact volume + total + IOPS pricing:
		expect(ebsWindows["1d"].by_group.B.figures.total_usd_per_hour).toBeCloseTo(0.096 + 5.12 / 730, 6);
		expect(ebsWindows["1d"].by_group.B.figures.usd_per_10k_iops).toBeGreaterThan(0);
		expect(ebsWindows["1d"].per_physical_core).toBeNull();
		expect(ebsWindows["1d"].per_vcpu).toBeNull();
	});

	test("exposes compact cpu, per_physical_core, and per_vcpu in series.json, benchmark lists, windows/*.json, and full Figures in series/<id>.json (including windows and by_group)", async () => {
		// Inject consistent 16-core / 32-vCPU (SMT 2:1) topology into every Run of the fixture and re-derive economics v1.
		const smtTopo: economics.ObservedCpu = { vcpus: 32, physical_cores: 16, threads_per_core: 2, source: "lscpu" };
		const cpuEvidence: Record<string, economics.RunCpu> = {};
		for (const d of fx.runsV1.derivations) {
			for (const run of d.runs) cpuEvidence[run.id] = { cpu: smtTopo, reason: null };
		}
		const prices = readPriceDirectory(join(fx.runsDir, "prices"));
		const econWithCpu = JSON.parse(
			economics.serialize(economics.derive({ runs: fx.runsV1, prices, evidence: { runs: {}, cpu: cpuEvidence } })),
		) as economics.EconomicsFile;

		const tree = buildApi({
			base: DEFAULT_BASE,
			docs: "https://example.test/docs",
			runsV1: fx.runsV1,
			requests: fx.requestsV1,
			ops: fx.ops,
			requestsV2: fx.requestsV2,
			probes: fx.probes,
			economics: econWithCpu,
			findings: fx.findingsV1,
			findingsV2: fx.findingsV2,
			prices: readPriceFiles(fx.runsDir),
			boots: readBootSummaries(fx.runsDir),
			bootFiles: readBootFiles(fx.runsDir),
			schemas: readApiSchemas(),
		});
		const dir = mkdtempSync(join(tmpdir(), "api-windows-cpu-"));
		try {
			for (const [path, bytes] of tree) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), bytes);
			}
			const checked = checkApi({
				tree: dir,
				runs: fx.runsDir,
				base: DEFAULT_BASE,
				runsV1: fx.runsV1,
				requests: fx.requestsV1,
				ops: fx.ops,
				requestsV2: fx.requestsV2,
				probes: fx.probes,
				economics: econWithCpu,
				findings: fx.findingsV1,
				findingsV2: fx.findingsV2,
			});
			expect(checked.problems).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// Single-threaded CPU compute benchmark (compress / rollbackCompress) has cpu + per_physical_core + per_vcpu everywhere
		const list = readJson(tree, LIST_PATH);
		const row = (list.series as Json[]).find((r) => r.id === fx.ids.rollbackCompress)!;
		expect(row.derivations.economics_v1.cpu).toEqual({ vcpus: 32, physical_cores: 16, threads_per_core: 2 });
		expect(row.derivations.economics_v1.per_physical_core.usd_per_hour).toBeCloseTo(row.derivations.economics_v1.figures.usd_per_hour / 16, 12);
		expect(row.derivations.economics_v1.per_vcpu.usd_per_hour).toBeCloseTo(row.derivations.economics_v1.per_physical_core.usd_per_hour / 2, 12);
		expect(row.derivations.economics_v1.per_physical_core.usd_per_gb_s).toBeCloseTo(row.derivations.economics_v1.figures.usd_per_gb_s / 16, 12);
		expect(row.derivations.economics_v1.per_vcpu.usd_per_gb_s).toBeCloseTo(row.derivations.economics_v1.per_physical_core.usd_per_gb_s / 2, 12);

		// Memory-bandwidth benchmark (memory_read / rollbackMemory) keeps whole-box usd_per_gb_s and reports null per_physical_core / per_vcpu
		const memRow = (list.series as Json[]).find((r) => r.id === fx.ids.rollbackMemory)!;
		expect(memRow.derivations.economics_v1.cpu).toEqual({ vcpus: 32, physical_cores: 16, threads_per_core: 2 });
		expect(memRow.derivations.economics_v1.figures.usd_per_gb_s).toBeGreaterThan(0);
		expect(memRow.derivations.economics_v1.per_physical_core).toBeNull();
		expect(memRow.derivations.economics_v1.per_vcpu).toBeNull();

		// Series file has full Figures at top-level and in windows, and compact numeric figures in by_group (with Group A cheaper per core than slower Group B!)
		const seriesFile = readJson(tree, seriesPath(fx.ids.rollbackCompress));
		const econBlock = seriesFile.derivations.economics_v1;
		expect(econBlock.cpu).toEqual(smtTopo);
		expect(econBlock.per_physical_core.usd_per_gb_s.covered).toBe(true);
		expect(econBlock.per_physical_core.usd_per_gb_s.formula).toContain("physical_cores");
		expect(econBlock.per_vcpu.usd_per_gb_s.formula).toContain("vcpus");
		expect(econBlock.windows["7d"].cpu).toEqual({ vcpus: 32, physical_cores: 16, threads_per_core: 2 });
		expect(econBlock.windows["7d"].per_physical_core.usd_per_gb_s.covered).toBe(true);
		expect(econBlock.cpu_by_group.A).toEqual(smtTopo);
		expect(econBlock.cpu_by_group.B).toEqual(smtTopo);
		expect(econBlock.windows["7d"].by_group.A.figures.usd_per_gb_s).toBeLessThan(
			econBlock.windows["7d"].by_group.B.figures.usd_per_gb_s,
		);

		// Sliding window catalog v1/windows/7d.json mirrors compact cpu + per_physical_core + per_vcpu
		const win7d = readJson(tree, windowPath("7d"));
		const winRow = (win7d.series as Json[]).find((r) => r.id === fx.ids.rollbackCompress)!;
		expect(winRow.derivations.economics_v1.cpu).toEqual({ vcpus: 32, physical_cores: 16, threads_per_core: 2 });
		expect(winRow.derivations.economics_v1.per_physical_core.usd_per_gb_s).toBe(econBlock.windows["7d"].per_physical_core.usd_per_gb_s.value);
		expect(winRow.derivations.economics_v1.per_vcpu.usd_per_gb_s).toBe(econBlock.windows["7d"].per_vcpu.usd_per_gb_s.value);

		// Empty 1d window for staleCompress reports covered: false Figures in series file and null cpu/values in v1/windows/1d.json
		const oldSeriesFile = readJson(tree, seriesPath(fx.ids.staleCompress));
		expect(oldSeriesFile.derivations.economics_v1.windows["1d"].cpu).toBeNull();
		expect(oldSeriesFile.derivations.economics_v1.windows["1d"].per_physical_core.usd_per_hour.covered).toBe(false);
		const win1d = readJson(tree, windowPath("1d"));
		const oldWinRow = (win1d.series as Json[]).find((r) => r.id === fx.ids.staleCompress)!;
		expect(oldWinRow.derivations.economics_v1.cpu).toBeNull();
		expect(oldWinRow.derivations.economics_v1.per_physical_core.usd_per_hour).toBeNull();
		expect(oldWinRow.derivations.economics_v1.per_vcpu.usd_per_hour).toBeNull();

		// Cross-Region S3 Series reports uncovered transfer_usd_per_gb (never null) at top-level and in every window!
		const xregFile = readJson(tree, seriesPath(fx.ids.crossRegionS3)).derivations.economics_v1;
		expect(xregFile.profile.transfer).toBe("s3_inter_region");
		expect(xregFile.ratios.transfer_usd_per_gb).toEqual({ covered: false, reason: "inter-Region S3 transfer is not priced in this price file" });
		expect(xregFile.windows["30d"].ratios.transfer_usd_per_gb).toEqual({ covered: false, reason: "inter-Region S3 transfer is not priced in this price file" });
		expect(xregFile.windows["30d"].figures.transfer_usd_per_gb).toBeNull();
		expect(xregFile.windows["1d"].ratios.transfer_usd_per_gb).toEqual({ covered: false, reason: "no counted Run in this window" });

		// Non-single-threaded Series (net_rtt) has cpu populated, per_physical_core/per_vcpu strictly null everywhere
		const netRow = (list.series as Json[]).find((r) => r.id === fx.ids.netRtt)!;
		expect(netRow.derivations.economics_v1.cpu).toEqual({ vcpus: 32, physical_cores: 16, threads_per_core: 2 });
		expect(netRow.derivations.economics_v1.per_physical_core).toBeNull();
		expect(netRow.derivations.economics_v1.per_vcpu).toBeNull();
		const netWinRow = (win7d.series as Json[]).find((r) => r.id === fx.ids.netRtt)!;
		expect(netWinRow.derivations.economics_v1.per_physical_core).toBeNull();
		expect(netWinRow.derivations.economics_v1.per_vcpu).toBeNull();
	});

	test("historical groups use their own recorded CPU topology, mixed-topology windows leave unit figures uncovered, and legacy pre-core-aware economics derivations normalize cleanly", async () => {
		const topoA: economics.ObservedCpu = { vcpus: 8, physical_cores: 8, threads_per_core: 1, source: "lscpu" };
		const topoB: economics.ObservedCpu = { vcpus: 4, physical_cores: 2, threads_per_core: 2, source: "lscpu" };
		const cpuMap: Record<string, economics.RunCpu> = {};
		const targetSeries = fx.runsV1.derivations.find((s) => s.series.id === fx.ids.rollbackCompress)!;
		for (const p of targetSeries.points) {
			if (!p.counted) continue;
			// Group A ran on 8 cores / 8 vCPUs; Group B ran on 2 cores / 4 vCPUs.
			cpuMap[p.run] = { cpu: p.group === "A" ? topoA : topoB, reason: null };
		}
		const prices = readPriceDirectory(join(fx.runsDir, "prices"));
		const econMixed = JSON.parse(
			economics.serialize(economics.derive({ runs: fx.runsV1, prices, evidence: { runs: {}, cpu: cpuMap } })),
		) as economics.EconomicsFile;
		const tree = buildApi({
			base: DEFAULT_BASE,
			docs: "https://example.test/docs",
			runsV1: fx.runsV1,
			requests: fx.requestsV1,
			ops: fx.ops,
			requestsV2: fx.requestsV2,
			probes: fx.probes,
			economics: econMixed,
			findings: fx.findingsV1,
			findingsV2: fx.findingsV2,
			prices: readPriceFiles(fx.runsDir),
			boots: readBootSummaries(fx.runsDir),
			bootFiles: readBootFiles(fx.runsDir),
			schemas: readApiSchemas(),
		});
		const dir = mkdtempSync(join(tmpdir(), "api-windows-mixed-cpu-"));
		try {
			for (const [path, bytes] of tree) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), bytes);
			}
			const checked = checkApi({
				tree: dir,
				runs: fx.runsDir,
				base: DEFAULT_BASE,
				runsV1: fx.runsV1,
				requests: fx.requestsV1,
				ops: fx.ops,
				requestsV2: fx.requestsV2,
				probes: fx.probes,
				economics: econMixed,
				findings: fx.findingsV1,
				findingsV2: fx.findingsV2,
			});
			expect(checked.problems).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const detail = readJson(tree, seriesPath(fx.ids.rollbackCompress)).derivations.economics_v1;
		const boxHourly = detail.ratios.usd_per_hour.value as number;
		expect(detail.cpu_by_group.A).toEqual(topoA);
		expect(detail.cpu_by_group.B).toEqual(topoB);
		// In 7d (contains both A and B): cpu_by_group preserves each group's own topology, while the mixed window leaves cpu null & unit figures uncovered.
		const w7 = detail.windows["7d"];
		expect(w7.by_group.A.figures.usd_per_hour).toBeCloseTo(boxHourly, 12);
		expect(w7.by_group.B.figures.usd_per_hour).toBeCloseTo(boxHourly, 12);
		expect(w7.cpu).toBeNull();
		expect(w7.per_physical_core.usd_per_hour.covered).toBe(false);
		expect(w7.per_physical_core.usd_per_hour.reason).toContain("different CPU topologies");
		expect(w7.per_vcpu.usd_per_hour.covered).toBe(false);

		const win7Row = (readJson(tree, windowPath("7d")).series as Json[]).find((r) => r.id === fx.ids.rollbackCompress)!;
		expect(win7Row.derivations.economics_v1.cpu).toBeNull();
		expect(win7Row.derivations.economics_v1.per_physical_core.usd_per_hour).toBeNull();
		expect(win7Row.derivations.economics_v1.per_vcpu.usd_per_hour).toBeNull();

		// 1d window contains only Group A (newest rollback), so 1d agrees on topoA cleanly.
		const w1 = detail.windows["1d"];
		expect(w1.groups).toEqual(["A"]);
		expect(w1.cpu).toEqual({ vcpus: 8, physical_cores: 8, threads_per_core: 1 });
		expect(w1.per_physical_core.usd_per_hour.covered).toBe(true);
		expect(w1.per_physical_core.usd_per_hour.value).toBeCloseTo(boxHourly / 8, 12);

		// Legacy pre-core-aware / pre-volume_by_group economics v1 derivation (missing cpu, cpu_by_group, volume_by_group, per_physical_core, per_vcpu, profile.single_threaded_cpu) normalizes cleanly and passes closed checkApi.
		const legacyEcon = structuredClone(fx.economics) as unknown as Json;
		for (const d of legacyEcon.derivations as Json[]) {
			delete d.volume_by_group;
			delete d.cpu;
			delete d.cpu_by_group;
			delete d.per_physical_core;
			delete d.per_vcpu;
			delete d.profile.single_threaded_cpu;
		}
		const legacyTree = buildApi({
			base: DEFAULT_BASE,
			docs: "https://example.test/docs",
			runsV1: fx.runsV1,
			requests: fx.requestsV1,
			ops: fx.ops,
			requestsV2: fx.requestsV2,
			probes: fx.probes,
			economics: legacyEcon as unknown as typeof fx.economics,
			findings: fx.findingsV1,
			findingsV2: fx.findingsV2,
			prices: readPriceFiles(fx.runsDir),
			boots: readBootSummaries(fx.runsDir),
			bootFiles: readBootFiles(fx.runsDir),
			schemas: readApiSchemas(),
		});
		const legacyDir = mkdtempSync(join(tmpdir(), "api-windows-legacy-econ-"));
		try {
			for (const [path, bytes] of legacyTree) {
				mkdirSync(dirname(join(legacyDir, path)), { recursive: true });
				writeFileSync(join(legacyDir, path), bytes);
			}
			const legacyCheck = checkApi({
				tree: legacyDir,
				runs: fx.runsDir,
				base: DEFAULT_BASE,
				runsV1: fx.runsV1,
				requests: fx.requestsV1,
				ops: fx.ops,
				requestsV2: fx.requestsV2,
				probes: fx.probes,
				economics: legacyEcon as unknown as typeof fx.economics,
				findings: fx.findingsV1,
				findingsV2: fx.findingsV2,
			});
			expect(legacyCheck.problems).toEqual([]);
		} finally {
			rmSync(legacyDir, { recursive: true, force: true });
		}
	});

	test("EBS volume_by_group: multi-group sliding windows stay covered when groups share the same spec, stay uncovered when specs differ, and preserve legacy conservative behavior", async () => {
		const made = new HandMade();
		// Series 1: disk_read_random on io2_16k — Group A (15d..14d ago, kernel 1) and Group B (0.5d..0d ago, kernel 2) share identical io2 spec.
		for (const [d, kernel, ns] of [
			[15, "6.1.100", 80_000],
			[14, "6.1.100", 82_000],
			[0.5, "6.1.200", 100_000],
			[0, "6.1.200", 102_000],
		] as const) {
			made.run({
				startedAt: atDaysAgo(d),
				benchmark: "disk_read_random",
				binary: "disk-rand",
				kernel,
				instanceType: "c6i.8xlarge",
				params: { disk: "io2_16k", request_bytes: 4096 },
				samplesNs: [ns, ns + 1000, ns - 1000],
				bytesPerRepetition: null,
			});
		}
		// Series 2: disk_read_random on gp3_16k — Group A (15d ago, 64 GiB) and Group B (0.25d ago, 32 GiB) have DIFFERENT volume specs.
		made.run({
			startedAt: atDaysAgo(15),
			benchmark: "disk_read_random",
			binary: "disk-rand",
			kernel: "6.1.100",
			instanceType: "c6i.8xlarge",
			params: { disk: "gp3_16k", request_bytes: 4096 },
			samplesNs: [90_000, 91_000, 89_000],
			bytesPerRepetition: null,
		});
		made.run({
			startedAt: atDaysAgo(0.25),
			benchmark: "disk_read_random",
			binary: "disk-rand",
			kernel: "6.1.200",
			instanceType: "c6i.8xlarge",
			params: { disk: "gp3_16k", request_bytes: 4096 },
			samplesNs: [110_000, 111_000, 109_000],
			bytesPerRepetition: null,
		});

		const ebsRunsDir = mkdtempSync(join(tmpdir(), "api-windows-ebs-runs-"));
		const ebsTreeDir = mkdtempSync(join(tmpdir(), "api-windows-ebs-tree-"));
		const legacyTreeDir = mkdtempSync(join(tmpdir(), "api-windows-ebs-legacy-tree-"));
		try {
			for (const file of made.files) {
				mkdirSync(dirname(join(ebsRunsDir, file.path)), { recursive: true });
				writeFileSync(join(ebsRunsDir, file.path), `${JSON.stringify(file.record, null, 2)}\n`);
			}
			const priceRel = "prices/2026/11/11/aws.json";
			mkdirSync(dirname(join(ebsRunsDir, priceRel)), { recursive: true });
			copyFileSync(SAMPLE_FILE, join(ebsRunsDir, priceRel));

			const files = [...made.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
			const runsV1 = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as RunsFile;
			const requestsV1File = JSON.parse(requestsV1.serialize(requestsV1.derive(files, await requestsV1.gather(files, made.fetch)))) as RequestsV1File;

			const io2Series = runsV1.derivations.find((d) => d.series.params.disk === "io2_16k")!;
			const gp3Series = runsV1.derivations.find((d) => d.series.params.disk === "gp3_16k")!;

			const io2Spec: economics.ObservedVolume = { type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" };
			const gp3SpecA: economics.ObservedVolume = { type: "gp3", size_gib: 64, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" };
			const gp3SpecB: economics.ObservedVolume = { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" };

			const volEvidence: Record<string, economics.RunVolume> = {};
			for (const p of io2Series.points) {
				volEvidence[p.run] = { volume: io2Spec, reason: null };
			}
			for (const p of gp3Series.points) {
				volEvidence[p.run] = { volume: p.group === "A" ? gp3SpecA : gp3SpecB, reason: null };
			}

			const prices = readPriceDirectory(join(ebsRunsDir, "prices"));
			const econFile = JSON.parse(
				economics.serialize(economics.derive({ runs: runsV1, prices, evidence: { runs: volEvidence } })),
			) as economics.EconomicsFile;

			const tree = buildApi({
				base: DEFAULT_BASE,
				docs: "https://example.test/docs",
				runsV1,
				requests: requestsV1File,
				economics: econFile,
				prices: readPriceFiles(ebsRunsDir),
				boots: readBootSummaries(ebsRunsDir),
				bootFiles: readBootFiles(ebsRunsDir),
				schemas: readApiSchemas(),
			});
			for (const [path, bytes] of tree) {
				mkdirSync(dirname(join(ebsTreeDir, path)), { recursive: true });
				writeFileSync(join(ebsTreeDir, path), bytes);
			}
			const checked = checkApi({
				tree: ebsTreeDir,
				runs: ebsRunsDir,
				base: DEFAULT_BASE,
				runsV1,
				requests: requestsV1File,
				economics: econFile,
			});
			expect(checked.problems).toEqual([]);

			// (a) Same-spec multi-group EBS Series (io2_16k): volume_by_group has both A and B, and 30d window stays covered with finite figures!
			const io2Detail = readJson(tree, seriesPath(io2Series.series.id)).derivations.economics_v1;
			expect(io2Detail.group_id).toBe("B");
			expect(io2Detail.volume).toEqual({ name: "io2_16k", ...io2Spec });
			expect(io2Detail.volume_by_group).toEqual({
				A: { name: "io2_16k", ...io2Spec },
				B: { name: "io2_16k", ...io2Spec },
			});
			const io2W30 = io2Detail.windows["30d"];
			expect(io2W30.groups).toEqual(["A", "B"]);
			expect(io2W30.ratios.volume_usd_per_month.covered).toBe(true);
			expect(io2W30.ratios.volume_usd_per_hour.covered).toBe(true);
			expect(io2W30.ratios.total_usd_per_hour.covered).toBe(true);
			expect(io2W30.ratios.usd_per_10k_iops.covered).toBe(true);
			expect(Number.isFinite(io2W30.figures.total_usd_per_hour)).toBe(true);
			expect(Number.isFinite(io2W30.figures.usd_per_10k_iops)).toBe(true);
			expect(io2W30.figures.total_usd_per_hour).toBeCloseTo(io2Detail.ratios.total_usd_per_hour.value, 12);
			// Both older group A and newest group B in by_group stay covered (A was faster, so cheaper per 10k IOPS):
			expect(Number.isFinite(io2W30.by_group.A.figures.total_usd_per_hour)).toBe(true);
			expect(Number.isFinite(io2W30.by_group.A.figures.usd_per_10k_iops)).toBe(true);
			expect(Number.isFinite(io2W30.by_group.B.figures.usd_per_10k_iops)).toBe(true);
			expect(io2W30.by_group.A.figures.usd_per_10k_iops).toBeLessThan(io2W30.by_group.B.figures.usd_per_10k_iops);
			// Compact v1/windows/30d.json also carries finite total_usd_per_hour and usd_per_10k_iops!
			const win30RowIo2 = (readJson(tree, windowPath("30d")).series as Json[]).find((r) => r.id === io2Series.series.id)!;
			expect(win30RowIo2.derivations.economics_v1.figures.total_usd_per_hour).toBeCloseTo(io2W30.figures.total_usd_per_hour, 12);
			expect(win30RowIo2.derivations.economics_v1.figures.usd_per_10k_iops).toBeCloseTo(io2W30.figures.usd_per_10k_iops, 12);

			// (b) Differing-spec multi-group EBS Series (gp3_16k): volume_by_group records each group's spec; mixed 30d window and older group A stay uncovered, while newest group B (and 1d) stay covered!
			const gp3Detail = readJson(tree, seriesPath(gp3Series.series.id)).derivations.economics_v1;
			expect(gp3Detail.group_id).toBe("B");
			expect(gp3Detail.volume).toEqual({ name: "gp3_16k", ...gp3SpecB });
			expect(gp3Detail.volume_by_group).toEqual({
				A: { name: "gp3_16k", ...gp3SpecA },
				B: { name: "gp3_16k", ...gp3SpecB },
			});
			const gp3W30 = gp3Detail.windows["30d"];
			expect(gp3W30.groups).toEqual(["A", "B"]);
			expect(gp3W30.ratios.volume_usd_per_month.covered).toBe(false);
			expect(gp3W30.ratios.volume_usd_per_month.reason).toContain("different EBS volume specs");
			expect(gp3W30.ratios.total_usd_per_hour.covered).toBe(false);
			expect(gp3W30.figures.total_usd_per_hour).toBeNull();
			expect(gp3W30.figures.usd_per_10k_iops).toBeNull();
			expect(gp3W30.figures.usd_per_hour).toBeGreaterThan(0);
			expect(gp3W30.by_group.A.figures.total_usd_per_hour).toBeNull();
			expect(gp3W30.by_group.A.figures.usd_per_10k_iops).toBeNull();
			expect(gp3W30.by_group.B.figures.total_usd_per_hour).toBeCloseTo(gp3Detail.ratios.total_usd_per_hour.value, 12);
			expect(gp3W30.by_group.B.figures.usd_per_10k_iops).toBeGreaterThan(0);
			const gp3W1 = gp3Detail.windows["1d"];
			expect(gp3W1.groups).toEqual(["B"]);
			expect(gp3W1.ratios.total_usd_per_hour.covered).toBe(true);
			expect(gp3W1.figures.usd_per_10k_iops).toBeGreaterThan(0);

			// (c) Legacy economics_v1 derivation missing volume_by_group normalizes cleanly, passes checkApi, and stays conservatively uncovered on multi-group / older-group EBS windows.
			const legacyEcon = structuredClone(econFile) as unknown as Json;
			for (const d of legacyEcon.derivations as Json[]) delete d.volume_by_group;
			const legacyTree = buildApi({
				base: DEFAULT_BASE,
				docs: "https://example.test/docs",
				runsV1,
				requests: requestsV1File,
				economics: legacyEcon as unknown as economics.EconomicsFile,
				prices: readPriceFiles(ebsRunsDir),
				boots: readBootSummaries(ebsRunsDir),
				bootFiles: readBootFiles(ebsRunsDir),
				schemas: readApiSchemas(),
			});
			for (const [path, bytes] of legacyTree) {
				mkdirSync(dirname(join(legacyTreeDir, path)), { recursive: true });
				writeFileSync(join(legacyTreeDir, path), bytes);
			}
			const legacyCheck = checkApi({
				tree: legacyTreeDir,
				runs: ebsRunsDir,
				base: DEFAULT_BASE,
				runsV1,
				requests: requestsV1File,
				economics: legacyEcon as unknown as economics.EconomicsFile,
			});
			expect(legacyCheck.problems).toEqual([]);
			const legacyIo2 = readJson(legacyTree, seriesPath(io2Series.series.id)).derivations.economics_v1;
			expect(legacyIo2.volume_by_group).toEqual({ B: { name: "io2_16k", ...io2Spec } });
			expect(legacyIo2.windows["30d"].ratios.total_usd_per_hour.covered).toBe(false);
			expect(legacyIo2.windows["30d"].ratios.total_usd_per_hour.reason).toContain("recorded an EBS volume spec");
			expect(legacyIo2.windows["30d"].figures.usd_per_10k_iops).toBeNull();
			expect(legacyIo2.windows["30d"].by_group.A.figures.usd_per_10k_iops).toBeNull();
			expect(legacyIo2.windows["30d"].by_group.B.figures.usd_per_10k_iops).toBeGreaterThan(0);
		} finally {
			rmSync(ebsRunsDir, { recursive: true, force: true });
			rmSync(ebsTreeDir, { recursive: true, force: true });
			rmSync(legacyTreeDir, { recursive: true, force: true });
		}
	});
});
