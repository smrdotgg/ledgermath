// Method probes v1: the Series whose streams emit ec2_probe events
// (ec2_launch_probe in spot_price or launch_ready mode, and any future
// benchmark that emits ec2_probe).

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as probes from "../methods/probes/v1";
import { parseSpotPrice } from "../methods/probes/v1/probes";
import { PROBES_RECORD, PROBES_RECORD_KEY, type ProbesRecord, reduceProbes } from "../methods/probes/v1/record";
import { codeDigest, directoryRecords, memoryRecords, SCHEMA_FILES } from "../methods/records";
import type { ParamValue, RunEvent, RunExit } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import { HandMade } from "./hand-made-runs";

setDefaultTimeout(120_000);

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

interface ProbeEventSpec {
	mode?: string;
	status: string;
	capacity_error?: boolean;
	offering_available?: boolean | null;
	spot_price_usd?: string | null;
	launch_to_running_ns?: number | null;
	overrides?: Record<string, unknown>;
}

interface ProbeStreamSpec {
	/** Warmup probe event, when the mode has a warmup sample (sample 0). */
	warmup?: ProbeEventSpec;
	/** Counted probe events (samples 1..N when warmup is present, else 0..N-1). */
	probes: ProbeEventSpec[];
	quick?: boolean;
}

function probeEvent(sample: number, t: number, spec: ProbeEventSpec): RunEvent {
	const status = spec.status;
	return {
		event: "ec2_probe",
		t,
		sample,
		mode: spec.mode ?? "spot_price",
		target_type: "c8g.2xlarge",
		target_zone: "us-east-2c",
		status,
		capacity_error: spec.capacity_error ?? status === "capacity_error",
		offering_available: spec.offering_available === undefined ? true : spec.offering_available,
		spot_price_usd: spec.spot_price_usd === undefined ? null : spec.spot_price_usd,
		launch_to_running_ns: spec.launch_to_running_ns === undefined ? null : spec.launch_to_running_ns,
		...spec.overrides,
	};
}

function probeStream(spec: ProbeStreamSpec): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-12-01T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: spec.quick ?? false });
	events.push({ event: "observed", t: (t += 1000), values: { mode: spec.probes[0]?.mode ?? "spot_price", target_type: "c8g.2xlarge", target_zone: "us-east-2c" } });
	let nextSample = 0;
	if (spec.warmup !== undefined) {
		events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
		events.push({ event: "sample_ended", t: (t += 2_000_000), sample: 0 });
		events.push(probeEvent(0, t, spec.warmup));
		nextSample = 1;
	}
	for (const p of spec.probes) {
		const sample = nextSample++;
		events.push({ event: "sample_started", t: (t += 1000), sample, warmup: false, repetitions: 1 });
		events.push({ event: "sample_ended", t: (t += 1_000_000), sample });
		events.push(probeEvent(sample, t, p));
	}
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000aa" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function probeRun(
	made: HandMade,
	options: {
		startedAt: string;
		params?: Record<string, ParamValue>;
		exit?: RunExit;
		processor?: string;
		samples?: number;
		stream: ProbeStreamSpec;
	},
) {
	return made.run({
		startedAt: options.startedAt,
		benchmark: "ec2_launch_probe",
		binary: "ec2_launch_probe",
		params: options.params ?? { mode: "spot_price", target_type: "c8g.2xlarge", target_zone: "us-east-2c" },
		samples: options.samples ?? options.stream.probes.length,
		...(options.exit === undefined ? {} : { exit: options.exit }),
		...(options.processor === undefined ? {} : { processor: options.processor }),
		stdout: probeStream(options.stream),
	});
}

async function derived(made: HandMade): Promise<probes.DerivationsFile> {
	return probes.derive(made.files, await probes.gather(made.files, made.fetch));
}

describe("Method probes v1 over Runs", () => {
	test("spot_price mode: excludes warmup, parses decimal strings strictly, summarizes per Run and pooled with latest_usd and latest_at", async () => {
		const made = new HandMade();
		// Run 1: warmup has an outlier price 9.9999 that MUST be excluded; counted samples observe 0.1300, 0.1320, 0.1340.
		probeRun(made, {
			startedAt: "2026-12-01T10:00:00Z",
			stream: {
				warmup: { status: "ok", offering_available: true, spot_price_usd: "9.999900" },
				probes: [
					{ status: "ok", offering_available: true, spot_price_usd: "0.130000" },
					{ status: "ok", offering_available: true, spot_price_usd: "0.132000" },
					{ status: "ok", offering_available: false, spot_price_usd: "0.134000" },
				],
			},
		});
		// Run 2: newer Run with exit 4 (one sample where offering lookup failed, status "error",
		// alongside two ok samples) — still counts, and a valid spot_price_usd read before the
		// offering lookup failed is preserved rather than discarded!
		probeRun(made, {
			startedAt: "2026-12-02T10:00:00Z",
			exit: { code: 4 },
			stream: {
				warmup: { status: "ok", offering_available: true, spot_price_usd: "0.131000" },
				probes: [
					{ status: "ok", offering_available: true, spot_price_usd: "0.136000" },
					{ status: "error", offering_available: null, spot_price_usd: "0.137000" },
					{ status: "ok", offering_available: true, spot_price_usd: "0.138000" },
				],
			},
		});
		// Unrelated benchmark with no ec2_probe events is ignored by probes v1.
		made.run({ startedAt: "2026-12-01T09:00:00Z" });

		const file = await derived(made);
		expect(file.method).toEqual({ name: "probes", version: 1 });
		expect(file.derivations.length).toBe(1);
		const s = file.derivations[0] as probes.SeriesDerivation;
		expect(s.series.benchmark).toBe("ec2_launch_probe");
		expect(s.points.length).toBe(2);

		const [p1, p2] = s.points;
		expect(p1?.counted).toBe(true);
		expect(p1?.counts).toEqual({ total: 3, ok: 3, capacity_error: 0, timeout: 0, error: 0, offering_available_true: 2, offering_available_false: 1 });
		expect(p1?.spot_price).toEqual({ count: 3, latest_usd: 0.134, min_usd: 0.13, p50_usd: 0.132, max_usd: 0.134 });
		expect(p1?.launch_latency).toBeNull();

		expect(p2?.counted).toBe(true);
		expect(p2?.exit_code).toBe(4);
		expect(p2?.counts).toEqual({ total: 3, ok: 2, capacity_error: 0, timeout: 0, error: 1, offering_available_true: 2, offering_available_false: 0 });
		expect(p2?.spot_price).toEqual({ count: 3, latest_usd: 0.138, min_usd: 0.136, p50_usd: 0.137, max_usd: 0.138 });
		expect(p2?.launch_latency).toBeNull();

		// Pooled across both Runs: sorted prices [0.13, 0.132, 0.134, 0.136, 0.137, 0.138] -> p50 = 0.135, latest = 0.138 from Run 2.
		expect(s.pool).toEqual({
			runs: 2,
			counts: { total: 6, ok: 5, capacity_error: 0, timeout: 0, error: 1, offering_available_true: 4, offering_available_false: 1 },
			spot_price: { runs: 2, count: 6, latest_usd: 0.138, latest_at: p2?.started_at as string, min_usd: 0.13, p50_usd: 0.135, max_usd: 0.138 },
			launch_latency: null,
		});
		expect(s.groups.length).toBe(1);
		expect(s.groups[0]?.pool).toEqual(s.pool);
	});

	test("launch_ready mode: tallies capacity_error, timeout, error, ended_before_running, interrupted and launch_to_running_ns percentiles", async () => {
		const made = new HandMade();
		const params = { mode: "launch_ready", target_type: "c8g.2xlarge", target_zone: "us-east-2c" };
		probeRun(made, {
			startedAt: "2026-12-01T10:00:00Z",
			params,
			exit: { code: 4 },
			stream: {
				probes: [
					{ mode: "launch_ready", status: "ok", offering_available: null, launch_to_running_ns: 10_000_000_000 },
					{ mode: "launch_ready", status: "capacity_error", capacity_error: true, offering_available: null, launch_to_running_ns: null },
					{ mode: "launch_ready", status: "timeout", offering_available: null, launch_to_running_ns: null },
					{ mode: "launch_ready", status: "ok", offering_available: null, launch_to_running_ns: 20_000_000_000 },
				],
			},
		});
		probeRun(made, {
			startedAt: "2026-12-02T10:00:00Z",
			params,
			exit: { code: 4 },
			stream: {
				probes: [
					{ mode: "launch_ready", status: "ok", offering_available: null, launch_to_running_ns: 30_000_000_000 },
					{ mode: "launch_ready", status: "ended_before_running", offering_available: null, launch_to_running_ns: null },
					{ mode: "launch_ready", status: "interrupted", offering_available: null, launch_to_running_ns: null },
					{ mode: "launch_ready", status: "ok", offering_available: null, launch_to_running_ns: 40_000_000_000 },
				],
			},
		});

		const file = await derived(made);
		expect(file.derivations.length).toBe(1);
		const s = file.derivations[0] as probes.SeriesDerivation;
		expect(s.pool.runs).toBe(2);
		expect(s.pool.counts).toEqual({
			total: 8,
			ok: 4,
			capacity_error: 1,
			timeout: 1,
			error: 2,
			offering_available_true: 0,
			offering_available_false: 0,
		});
		expect(s.pool.spot_price).toBeNull();
		// Sorted latencies [10e9, 20e9, 30e9, 40e9]: p50 = 25e9, p95 = 10e9 + 0.95*3*(10e9) = 38.5e9 (R type 7: h = 3 * 0.95 = 2.85 -> 30e9 + 0.85 * 10e9 = 38.5e9)
		expect(s.pool.launch_latency).toEqual({
			runs: 2,
			count: 4,
			min_ns: 10_000_000_000,
			p50_ns: 25_000_000_000,
			p95_ns: 38_500_000_000,
			max_ns: 40_000_000_000,
		});
	});

	test("split-fact groups match runs v1's letters and separate pools per group", async () => {
		const made = new HandMade();
		probeRun(made, {
			startedAt: "2026-12-01T10:00:00Z",
			processor: "Intel(R) Xeon(R) 8375C",
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.100000" }] },
		});
		probeRun(made, {
			startedAt: "2026-12-02T10:00:00Z",
			processor: "Intel(R) Xeon(R) 8488C",
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.200000" }] },
		});
		const pFile = await derived(made);
		const rFile = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		expect(pFile.derivations[0]?.points.map((p) => p.group)).toEqual(["A", "B"]);
		expect(pFile.derivations[0]?.points.map((p) => p.group)).toEqual(rFile.derivations[0]?.points.map((p) => p.group));
		expect(pFile.derivations[0]?.groups.map((g) => g.pool.spot_price?.latest_usd)).toEqual([0.1, 0.2]);
	});

	test("failed Runs (bad exit code, short sample count, invalid spot_price_usd, missing ec2_probe) are recorded with failure reasons and excluded from pools", async () => {
		const made = new HandMade();
		probeRun(made, {
			startedAt: "2026-12-01T10:00:00Z",
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.125000" }] },
		});
		probeRun(made, {
			startedAt: "2026-12-02T10:00:00Z",
			exit: { code: 1 },
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.999000" }] },
		});
		probeRun(made, {
			startedAt: "2026-12-03T10:00:00Z",
			samples: 3, // asked for 3, stream only has 1
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.888000" }] },
		});
		probeRun(made, {
			startedAt: "2026-12-04T10:00:00Z",
			stream: { probes: [{ status: "ok", offering_available: true, spot_price_usd: "not-a-number" }] },
		});
		const file = await derived(made);
		const s = file.derivations[0] as probes.SeriesDerivation;
		expect(s.points.map((p) => p.counted)).toEqual([true, false, false, false]);
		expect(s.points[1]?.failure).toContain("exit code 1");
		expect(s.points[2]?.failure).toContain("cut short");
		expect(s.points[3]?.failure).toContain("spot_price_usd");
		expect(s.pool.runs).toBe(1);
		expect(s.pool.spot_price?.latest_usd).toBe(0.125);
	});
});

describe("PROBES_RECORD caching and stream resilience", () => {
	test("key includes probes-v1 and code digest; reads from cached records without re-fetching stdout blobs; identical bytes kept or not", async () => {
		expect(PROBES_RECORD_KEY).toMatch(/^probes-v1-[0-9a-f]{16}$/);
		expect(PROBES_RECORD_KEY).toBe(`probes-v1-${codeDigest([join(import.meta.dir, "..", "methods", "probes", "v1", "record.ts")], SCHEMA_FILES).digest.slice(0, 16)}`);

		const made = new HandMade();
		probeRun(made, {
			startedAt: "2026-12-01T10:00:00Z",
			stream: {
				warmup: { status: "ok", offering_available: true, spot_price_usd: "0.150000" },
				probes: [
					{ status: "ok", offering_available: true, spot_price_usd: "0.131500" },
					{ status: "ok", offering_available: true, spot_price_usd: "0.132000" },
				],
			},
		});
		made.run({ startedAt: "2026-12-01T09:00:00Z" });

		// Memory store: first pass fetches streams; second pass reads cached records and never calls fetchStream.
		const store = memoryRecords();
		const first = await probes.gather(made.files, made.fetch, { records: store });
		expect(first.counts.fetched).toBe(2);
		expect(first.counts.kept).toBe(0);

		const fetchedOnSecond: string[] = [];
		const second = await probes.gather(made.files, made.fetch, {
			records: store,
			fetchStream: async (hash) => {
				fetchedOnSecond.push(hash);
				return made.fetch(hash);
			},
		});
		expect(second.counts).toEqual({ fetched: 0, kept: 2 });
		expect(fetchedOnSecond).toEqual([]);

		// Directory store: persists on disk and never re-fetches on a second gather.
		const dir = mkdtempSync(join(tmpdir(), "probes-records-"));
		try {
			const disk = directoryRecords(dir);
			const diskFirst = await probes.gather(made.files, made.fetch, { records: disk });
			expect(diskFirst.counts).toEqual({ fetched: 2, kept: 0 });
			let diskStreamCalls = 0;
			const diskSecond = await probes.gather(made.files, made.fetch, {
				records: disk,
				fetchStream: async (hash) => {
					diskStreamCalls++;
					return made.fetch(hash);
				},
			});
			expect(diskSecond.counts).toEqual({ fetched: 0, kept: 2 });
			expect(diskStreamCalls).toBe(0);

			// Exact same serialized bytes with or without cached records.
			const uncached = await probes.gather(made.files, made.fetch);
			const bytesUncached = probes.serialize(probes.derive(made.files, uncached));
			const bytesMemory = probes.serialize(probes.derive(made.files, second));
			const bytesDisk = probes.serialize(probes.derive(made.files, diskSecond));
			expect(bytesMemory).toBe(bytesUncached);
			expect(bytesDisk).toBe(bytesUncached);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("parseSpotPrice accepts only non-negative finite decimal strings", () => {
		expect(parseSpotPrice("0")).toBe(0);
		expect(parseSpotPrice("0.131500")).toBe(0.1315);
		expect(parseSpotPrice("12.5")).toBe(12.5);
		for (const bad of ["", " ", "-0.1", "+0.1", "1e5", "1e-5", "NaN", "Infinity", "0.1.2", ".5", "5.", " 0.1", "0.1 ", "1e400"]) {
			expect([bad, parseSpotPrice(bad)]).toEqual([bad, null]);
		}
	});

	test("fromJson rejects damaged records; hostile streams always reduce to a record that round-trips", () => {
		const valid = reduceProbes(
			bytes(
				probeStream({
					probes: [{ status: "ok", offering_available: true, spot_price_usd: "0.131500" }],
				}),
			),
		);
		const json = PROBES_RECORD.toJson(valid) as Record<string, unknown>;
		expect(PROBES_RECORD.fromJson(json)).toEqual(valid);

		// Corrupt invariants one by one and confirm fromJson rejects each.
		const mutations: Array<(copy: Record<string, any>) => void> = [
			(c) => { c.counts.total = 99; }, // total != ok + capacity_error + timeout + error
			(c) => { c.counts.offering_available_true = 2; }, // offering > total
			(c) => { c.counts.ok = -1; },
			(c) => { c.spot_prices_usd = [-0.5]; },
			(c) => { c.spot_prices_usd = [0.1, 0.2]; }, // more prices than ok events
			(c) => { c.launch_to_running_ns = [1.5]; }, // non-integer ns
			(c) => { c.holds_probes = "yes"; },
			(c) => { c.counted = -1; },
			(c) => { c.problems = [123]; },
			(c) => {
				c.holds_probes = false;
				c.counted = null;
				c.counts = { total: 0, ok: 0, capacity_error: 0, timeout: 0, error: 0, offering_available_true: 0, offering_available_false: 0 };
				c.spot_prices_usd = [];
			},
			(c) => {
				c.holds_probes = false;
				c.counted = 0;
				c.counts = { total: 0, ok: 0, capacity_error: 0, timeout: 0, error: 0, offering_available_true: 0, offering_available_false: 0 };
				c.spot_prices_usd = [];
			},
		];
		for (const mutate of mutations) {
			const copy = structuredClone(json);
			mutate(copy);
			expect(PROBES_RECORD.fromJson(copy)).toBeNull();
		}

		// Hostile ec2_probe shapes never crash and always round-trip through fromJson.
		const hostileOverrides: Record<string, unknown>[] = [
			{ status: "unknown_status" },
			{ status: "capacity_error", capacity_error: false },
			{ status: "ok", capacity_error: true },
			{ offering_available: "true" },
			{ spot_price_usd: 0.1315 },
			{ spot_price_usd: "-1.0" },
			{ spot_price_usd: "1e5" },
			{ launch_to_running_ns: -5 },
			{ launch_to_running_ns: 12.5 },
			{ launch_to_running_ns: "100" },
			{ sample: "constructor" },
			{ sample: 99 },
		];
		for (const overrides of hostileOverrides) {
			const stream = probeStream({ probes: [{ status: "ok", overrides }] });
			const reduced: ProbesRecord = reduceProbes(bytes(stream));
			expect(reduced.problems.length).toBeGreaterThan(0);
			expect(PROBES_RECORD.fromJson(PROBES_RECORD.toJson(reduced))).toEqual(reduced);
		}
	});
});
