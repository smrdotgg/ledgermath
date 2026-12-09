/**
 * Regression tests for economics v1 taking its bandwidth basis from ops v1
 * (including exit-4 Runs when runs v1 has 0 or fewer counted Runs):
 * buildApi() recoverability checks and checkApi() month-file verification
 * must accept valid ops_v1 Run citations and still reject tampered citations
 * for both ops_v1-backed and runs_v1-backed Series.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as economics from "../methods/economics/v1";
import * as ops from "../methods/ops/v1";
import * as requests from "../methods/requests/v1";
import type { DerivationsFile as RequestsFile } from "../methods/requests/v1/output";
import type { Run, RunEvent, RunExit } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { readPriceDirectory } from "../scripts/derive";
import {
	type ApiSources,
	buildApi,
	DEFAULT_BASE,
	monthPath,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	seriesPath,
	windowPath,
} from "../scripts/lib/api";
import { type CheckSources, checkApi } from "../scripts/lib/api-check";
import { HandMade, S3_FIXTURES } from "./hand-made-requests";
import { SAMPLE_FILE } from "./prices-fixtures";

setDefaultTimeout(120_000);

type Json = Record<string, any>;

const OVERFLOW = 2 ** 48;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeTree(tree: Map<string, Uint8Array>): string {
	const dir = makeTempDir("api-econ-ops-tree-");
	for (const [path, bytes] of tree) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), bytes);
	}
	return dir;
}

function binBounds(ns: number): [number, number] {
	if (ns < 128) return [ns, ns + 1];
	let e = 7;
	while (2 ** (e + 1) <= ns) e++;
	const width = 2 ** (e - 6);
	const lower = Math.floor(ns / width) * width;
	return [lower, lower + width];
}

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
		const found = bins.get(lower);
		if (found === undefined) bins.set(lower, [lower, upper, 1]);
		else found[2]++;
	}
	return {
		event: "op_histogram",
		t,
		metric,
		unit: "ns",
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

/**
 * A throughput stream emitting `throughput_sample` events plus an `op_histogram`
 * so Method ops v1 derives it. When `exitCode === 4`, runs v1 leaves the Run
 * uncounted while ops v1 counts its throughput samples.
 */
function throughputStream(bpsSamples: readonly number[], objectBytes: number): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-11-12T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: false });
	events.push({ event: "observed", t: (t += 1000), values: { bytes_per_repetition: objectBytes } });
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	events.push({ event: "sample_ended", t: (t += 5_000_000), sample: 0 });
	bpsSamples.forEach((bps, i) => {
		const sample = i + 1;
		const elapsedNs = Math.max(1_000_000, Math.round((objectBytes * 1e9) / Math.max(bps, 1)));
		events.push({ event: "sample_started", t: (t += 1000), sample, warmup: false, repetitions: 1 });
		events.push({ event: "throughput_sample", t: (t += elapsedNs - 1000), sample, bytes: objectBytes, elapsed_ns: elapsedNs, throughput_bps: bps });
		events.push({ event: "sample_ended", t: (t += 1000), sample });
	});
	events.push(opHistogram("s3_chunk_ttfb", [12_000_000, 14_000_000, 16_000_000], (t += 1000)));
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000cc" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

interface Fixture {
	runsDir: string;
	runsV1: RunsFile;
	requestsV1: RequestsFile;
	opsFile: ops.DerivationsFile;
	economicsFile: economics.EconomicsFile;
	sources: ApiSources;
	allExit4Id: string;
	mixedId: string;
	multiGroupId: string;
	memoryId: string;
}

const S3_EXPRESS = {
	name: "s3_express",
	inputs: { endpoint: "https://fixtures--use2-az3--x-s3.s3express-use2-az3.us-east-2.amazonaws.com", region: "us-east-2" },
	secret_inputs: ["aws_access_key_id", "aws_secret_access_key", "aws_session_token"],
};

let fx: Fixture;
let builtTree: Map<string, Uint8Array>;
let builtDir: string;

function checkOf(dir: string, sources: ApiSources): CheckSources {
	return {
		tree: dir,
		runs: fx.runsDir,
		base: DEFAULT_BASE,
		runsV1: sources.runsV1,
		requests: sources.requests,
		ops: sources.ops ?? null,
		economics: sources.economics ?? null,
	};
}

beforeAll(async () => {
	const made = new HandMade();
	const objectBytes = 16_777_216;
	const addThroughput = (opts: {
		startedAt: string;
		benchmark: "s3_put_throughput" | "s3_throughput";
		service: NonNullable<Run["service"]>;
		params: Record<string, string | number | boolean>;
		bps: readonly number[];
		exit: RunExit;
		processor?: string;
	}) =>
		made.run({
			startedAt: opts.startedAt,
			benchmark: opts.benchmark,
			binary: opts.benchmark,
			instanceType: "c6i.8xlarge",
			networkSections: true,
			service: opts.service,
			params: opts.params,
			samples: opts.bps.length,
			stdout: throughputStream(opts.bps, objectBytes),
			exit: opts.exit,
			...(opts.processor === undefined ? {} : { processor: opts.processor }),
		});

	// 1. All exit-4 Series (0 runs_v1 counted Runs, 3 ops_v1 counted Runs) — mirrors live dc63fa2df150.
	addThroughput({
		startedAt: "2026-11-12T04:10:00Z",
		benchmark: "s3_put_throughput",
		service: S3_EXPRESS,
		params: { mode: "put", object_bytes: objectBytes, concurrency: 64 },
		bps: [1.7e9, 1.8e9, 1.9e9],
		exit: { code: 4 },
	});
	addThroughput({
		startedAt: "2026-11-13T04:10:00Z",
		benchmark: "s3_put_throughput",
		service: S3_EXPRESS,
		params: { mode: "put", object_bytes: objectBytes, concurrency: 64 },
		bps: [1.9e9, 2.0e9, 2.1e9],
		exit: { code: 4 },
	});
	addThroughput({
		startedAt: "2026-11-14T04:10:00Z",
		benchmark: "s3_put_throughput",
		service: S3_EXPRESS,
		params: { mode: "put", object_bytes: objectBytes, concurrency: 64 },
		bps: [2.1e9, 2.2e9, 2.3e9],
		exit: { code: 4 },
	});

	// 2. Mixed group: 1 exit-0 Run (counted by runs_v1 + ops_v1) + 2 exit-4 Runs (counted by ops_v1 only).
	addThroughput({
		startedAt: "2026-11-12T05:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 64 },
		bps: [4.8e9, 5.0e9, 5.2e9],
		exit: { code: 0 },
	});
	addThroughput({
		startedAt: "2026-11-13T05:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 64 },
		bps: [1.9e9, 2.0e9, 2.1e9],
		exit: { code: 4 },
	});
	addThroughput({
		startedAt: "2026-11-14T05:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 64 },
		bps: [2.4e9, 2.5e9, 2.6e9],
		exit: { code: 4 },
	});

	// 3. Multi-group Series: Group A has an exit-0 Run, newer Group B (different processor) has only exit-4 Runs.
	addThroughput({
		startedAt: "2026-11-12T06:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 32 },
		bps: [2.9e9, 3.0e9, 3.1e9],
		exit: { code: 0 },
	});
	addThroughput({
		startedAt: "2026-11-13T06:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 32 },
		bps: [1.4e9, 1.5e9, 1.6e9],
		exit: { code: 4 },
		processor: "Intel(R) Xeon(R) Platinum 8259CL",
	});
	addThroughput({
		startedAt: "2026-11-14T06:10:00Z",
		benchmark: "s3_throughput",
		service: S3_FIXTURES,
		params: { object_bytes: objectBytes, concurrency: 32 },
		bps: [1.6e9, 1.7e9, 1.8e9],
		exit: { code: 4 },
		processor: "Intel(R) Xeon(R) Platinum 8259CL",
	});

	// 4. Control non-ops_v1 Series (runs_v1 basis).
	made.run({ startedAt: "2026-11-12T07:10:00Z", benchmark: "memory_read", instanceType: "c6i.8xlarge", params: { size: 1048576 }, samplesNs: [40_000, 41_000, 42_000], bytesPerRepetition: 1048576 });
	made.run({ startedAt: "2026-11-13T07:10:00Z", benchmark: "memory_read", instanceType: "c6i.8xlarge", params: { size: 1048576 }, samplesNs: [40_500, 41_500, 42_500], bytesPerRepetition: 1048576 });

	const files = [...made.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const runsDir = makeTempDir("api-econ-ops-runs-");
	for (const file of made.files) {
		mkdirSync(dirname(join(runsDir, file.path)), { recursive: true });
		writeFileSync(join(runsDir, file.path), `${JSON.stringify(file.record, null, 2)}\n`);
	}
	mkdirSync(join(runsDir, "prices", "2026", "11", "11"), { recursive: true });
	copyFileSync(SAMPLE_FILE, join(runsDir, "prices", "2026", "11", "11", "aws.json"));

	const runsV1 = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as RunsFile;
	const requestsV1 = JSON.parse(requests.serialize(requests.derive(files, await requests.gather(files, made.fetch)))) as RequestsFile;
	const opsFile = JSON.parse(ops.serialize(ops.derive(files, await ops.gather(files, made.fetch)))) as ops.DerivationsFile;
	const evidence = await economics.gather(files, runsV1, made.fetch, { ops: opsFile });
	const economicsFile = JSON.parse(
		economics.serialize(economics.derive({ runs: runsV1, prices: readPriceDirectory(join(runsDir, "prices")), evidence, ops: opsFile, others: [requestsV1, opsFile] })),
	) as economics.EconomicsFile;

	const idOf = (pred: (s: RunsFile["derivations"][number]["series"]) => boolean): string => {
		const found = runsV1.derivations.find((d) => pred(d.series));
		if (found === undefined) throw new Error("missing expected Series");
		return found.series.id;
	};

	const sources: ApiSources = {
		base: DEFAULT_BASE,
		docs: "https://example.test/docs",
		runsV1,
		requests: requestsV1,
		ops: opsFile,
		economics: economicsFile,
		prices: readPriceFiles(runsDir),
		boots: readBootSummaries(runsDir),
		bootFiles: readBootFiles(runsDir),
		schemas: readApiSchemas(),
	};

	fx = {
		runsDir,
		runsV1,
		requestsV1,
		opsFile,
		economicsFile,
		sources,
		allExit4Id: idOf((s) => s.benchmark === "s3_put_throughput"),
		mixedId: idOf((s) => s.benchmark === "s3_throughput" && s.params.concurrency === 64),
		multiGroupId: idOf((s) => s.benchmark === "s3_throughput" && s.params.concurrency === 32),
		memoryId: idOf((s) => s.benchmark === "memory_read"),
	};

	builtTree = buildApi(fx.sources);
	builtDir = writeTree(builtTree);
});

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("economics_v1 citing ops_v1 counted Runs in buildApi and checkApi", () => {
	test("builds and passes checkApi with zero problems for all-exit-4, mixed exit-0/exit-4, and multi-group ops_v1 Series", () => {
		expect(checkApi(checkOf(builtDir, fx.sources)).problems).toEqual([]);

		// 1. All exit-4 Series: 0 runs_v1 counted Runs, 3 ops_v1 counted Runs.
		const exit4Doc = JSON.parse(new TextDecoder().decode(builtTree.get(seriesPath(fx.allExit4Id)))) as Json;
		expect(exit4Doc.derivations.runs_v1.counted_runs).toBe(0);
		expect(exit4Doc.derivations.ops_v1.counted_runs).toBe(3);
		expect(exit4Doc.derivations.economics_v1.group_id).toBe("A");
		expect(exit4Doc.derivations.economics_v1.group_run_count).toBe(3);
		expect(exit4Doc.derivations.economics_v1.series_run_count).toBe(3);
		expect(exit4Doc.derivations.economics_v1.basis.bytes_per_second).toBe(2.0e9);
		expect(exit4Doc.derivations.economics_v1.ratios.usd_per_gb_s.covered).toBe(true);
		expect(exit4Doc.derivations.economics_v1.windows["7d"].basis_runs).toBe(3);
		expect(exit4Doc.derivations.economics_v1.windows["7d"].by_group.A.basis_runs).toBe(3);
		expect(exit4Doc.derivations.economics_v1.windows["7d"].ratios.usd_per_gb_s.covered).toBe(true);

		const win7d = JSON.parse(new TextDecoder().decode(builtTree.get(windowPath("7d")))) as Json;
		const exit4WinRow = (win7d.series as Json[]).find((r) => r.id === fx.allExit4Id);
		expect(exit4WinRow).toBeDefined();
		expect(exit4WinRow!.derivations.economics_v1.basis_runs).toBe(3);
		expect(exit4WinRow!.derivations.economics_v1.figures.usd_per_gb_s).toBeCloseTo(exit4Doc.derivations.economics_v1.ratios.usd_per_gb_s.value, 12);

		// 2. Mixed group: 1 exit-0 Run + 2 exit-4 Runs -> economics_v1 cites all 3 ops_v1 Runs (median 2.5 GB/s, not lucky 5.0 GB/s).
		const mixedDoc = JSON.parse(new TextDecoder().decode(builtTree.get(seriesPath(fx.mixedId)))) as Json;
		expect(mixedDoc.derivations.runs_v1.counted_runs).toBe(1);
		expect(mixedDoc.derivations.ops_v1.counted_runs).toBe(3);
		expect(mixedDoc.derivations.economics_v1.group_id).toBe("A");
		expect(mixedDoc.derivations.economics_v1.group_run_count).toBe(3);
		expect(mixedDoc.derivations.economics_v1.basis.bytes_per_second).toBe(2.5e9);
		expect(mixedDoc.derivations.economics_v1.windows["7d"].basis_runs).toBe(3);

		// 3. Multi-group: Group A exit-0, newer Group B all exit-4 -> economics_v1 uses Group B (2 ops_v1 Runs).
		const multiDoc = JSON.parse(new TextDecoder().decode(builtTree.get(seriesPath(fx.multiGroupId)))) as Json;
		expect(multiDoc.derivations.economics_v1.group_id).toBe("B");
		expect(multiDoc.derivations.economics_v1.group_run_count).toBe(2);
		expect(multiDoc.derivations.economics_v1.basis.bytes_per_second).toBe(1.6e9);
		expect(multiDoc.derivations.economics_v1.windows["7d"].by_group.B.basis_runs).toBe(2);
	});

	test("tampering with economics_v1 cited Runs fails both buildApi and checkApi (for ops_v1-backed and runs_v1-backed Series)", () => {
		// (a) Drop one Run from all-exit-4 ops_v1-backed Series.
		const droppedOps = structuredClone(fx.economicsFile);
		const exit4Econ = droppedOps.derivations.find((d) => d.series.id === fx.allExit4Id)!;
		exit4Econ.runs = exit4Econ.runs.slice(0, 2);
		expect(() => buildApi({ ...fx.sources, economics: droppedOps })).toThrow(/economics v1 cites other Runs \(2\) than ops v1's counted points of its group A \(3\)/);
		const droppedOpsProblems = checkApi(checkOf(builtDir, { ...fx.sources, economics: droppedOps })).problems;
		expect(droppedOpsProblems).toContainEqual(expect.stringContaining(`${seriesPath(fx.allExit4Id)}: economics v1's basis lists other Runs in its Derivation`));

		// (b) Tamper a Run's sha256 on mixed ops_v1-backed Series.
		const badShaOps = structuredClone(fx.economicsFile);
		const mixedEcon = badShaOps.derivations.find((d) => d.series.id === fx.mixedId)!;
		mixedEcon.runs[0] = { ...mixedEcon.runs[0]!, sha256: `sha256:${"0".repeat(64)}` };
		expect(() => buildApi({ ...fx.sources, economics: badShaOps })).toThrow(/economics v1 cites other Runs/);
		const badShaProblems = checkApi(checkOf(builtDir, { ...fx.sources, economics: badShaOps })).problems;
		expect(badShaProblems).toContainEqual(expect.stringContaining(`economics v1 cites Run ${mixedEcon.runs[0]!.id} otherwise than ops v1 does`));

		// (c) Tamper runs_v1-backed control Series (memory_read) -> strict runs_v1 check still catches it.
		const droppedRuns = structuredClone(fx.economicsFile);
		const memEcon = droppedRuns.derivations.find((d) => d.series.id === fx.memoryId)!;
		memEcon.runs = memEcon.runs.slice(0, 1);
		expect(() => buildApi({ ...fx.sources, economics: droppedRuns })).toThrow(/economics v1 cites other Runs \(1\) than runs v1's counted points of its group A \(2\)/);
		const droppedRunsProblems = checkApi(checkOf(builtDir, { ...fx.sources, economics: droppedRuns })).problems;
		expect(droppedRunsProblems).toContainEqual(expect.stringContaining(`${seriesPath(fx.memoryId)}: economics v1's basis lists other Runs in its Derivation`));

		// (d) Tamper the ops_v1 month file on disk (null out bytes_per_second on a cited Run) -> checkApi catches it.
		const tamperedDir = makeTempDir("api-econ-ops-tampered-");
		cpSync(builtDir, tamperedDir, { recursive: true });
		const mPath = monthPath(fx.allExit4Id, "2026-11");
		const mFull = join(tamperedDir, ...mPath.split("/"));
		const mDoc = JSON.parse(readFileSync(mFull, "utf8")) as Json;
		mDoc.derivations.ops_v1.points[0].bytes_per_second = null;
		writeFileSync(mFull, JSON.stringify(mDoc, null, 2));
		const diskProblems = checkApi(checkOf(tamperedDir, fx.sources)).problems;
		expect(diskProblems).toContainEqual(expect.stringContaining(`${seriesPath(fx.allExit4Id)}: economics v1's basis lists other Runs in its Derivation`));

		// (e) Omitting ops_v1 from buildApi when economics_v1 cited ops_v1 Runs must fail (not recoverable without ops_v1).
		expect(() => buildApi({ ...fx.sources, ops: null })).toThrow(/economics v1 cites other Runs \(3\) than runs v1's counted points of its group A \(0\)/);
	});
});
