// Method ops v1: the Series whose streams tally their operations in op_histogram events.
// Every stream here is made by hand, shaped as benchmarks/harness/c/lm_hist.c writes the
// event (tests/op-histogram.ts holds the C streams to that shape); the bins of each time are
// worked out here apart from the Method's code.

import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as ops from "../methods/ops/v1";
import { histogramSummary, MetricSum, type OpHistogram } from "../methods/ops/v1/ops";
import { OPS_RECORD, OPS_RECORD_KEY, type OpsRecord, reduceOps } from "../methods/ops/v1/record";
import { codeDigest, memoryRecords, SCHEMA_FILES } from "../methods/records";
import { exactStats, TALLY_PRECISION, TallySum, tallyOf, tallyStats } from "../methods/requests/v1/numbers";
import type { ParamValue, RunEvent, RunExit } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import { HandMade } from "./hand-made-runs";

setDefaultTimeout(120_000);

const OVERFLOW = 2 ** 48;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A tiny deterministic generator, so "random" times are the same on every machine. */
function lcg(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

/** n times from `from`, spread over `spread` ns, deterministic. */
function times(n: number, from: number, spread: number, seed = 1): number[] {
	const next = lcg(seed);
	return Array.from({ length: n }, () => from + Math.floor(next() * spread));
}

/** The bin a time falls in, as lm_hist.h writes it, worked out here: [lower, upper exclusive]. */
function binBounds(ns: number): [number, number] {
	if (ns < 128) return [ns, ns + 1];
	let e = 7;
	while (2 ** (e + 1) <= ns) e++;
	const width = 2 ** (e - 6);
	const lower = Math.floor(ns / width) * width;
	return [lower, lower + width];
}

interface HistogramSpec {
	metric: string;
	times: number[];
	interval?: string;
	/** Members set over what the times give, to break the event. */
	overrides?: Record<string, unknown>;
}

/** One op_histogram, its members in lm_hist.c's order. */
function opHistogram(spec: HistogramSpec, t: number): RunEvent {
	const bins = new Map<number, [number, number, number]>();
	let overflow = 0;
	let min = Number.POSITIVE_INFINITY;
	let max = 0;
	let sum = 0;
	for (const ns of spec.times) {
		if (ns < min) min = ns;
		if (ns > max) max = ns;
		sum += ns;
		if (ns >= OVERFLOW) {
			overflow++;
			continue;
		}
		const [lower, upper] = binBounds(ns);
		const found = bins.get(lower);
		if (found === undefined) bins.set(lower, [lower, upper, 1]);
		else found[2]++;
	}
	const n = spec.times.length;
	return {
		event: "op_histogram",
		t,
		metric: spec.metric,
		unit: "ns",
		...(spec.interval === undefined ? {} : { interval: spec.interval }),
		sub_bins: 64,
		count: n,
		min_ns: n === 0 ? 0 : min,
		max_ns: n === 0 ? 0 : max,
		sum_ns: sum,
		overflow,
		overflow_from_ns: OVERFLOW,
		bins: [...bins.values()].sort((a, b) => a[0] - b[0]),
		...spec.overrides,
	};
}

interface OpsStream {
	/** Counted samples, after one warmup sample. */
	samples: number;
	/** Each counted sample's time; defaults to 1 ms each. */
	sampleNs?: number[];
	repetitions?: number;
	/** Each counted sample's repetitions, over `repetitions`. */
	sampleRepetitions?: number[];
	/** Each sample's throughput_sample.throughput_bps, the warmup's first, as s3_throughput writes one; none when absent. */
	throughputBps?: unknown[];
	histograms: HistogramSpec[];
	bytesPerRepetition?: number;
	quick?: boolean;
}

function opsStream(spec: OpsStream): string {
	const events: RunEvent[] = [];
	let t = 1_000_000;
	events.push({ event: "started", t, schema: "ledgermath.events/1", wall_utc: "2026-12-01T10:00:00.000000000Z", clock: "CLOCK_MONOTONIC_RAW", clock_read_ns: 20, quick: spec.quick ?? false });
	events.push({ event: "observed", t: (t += 1000), values: { ...(spec.bytesPerRepetition === undefined ? {} : { bytes_per_repetition: spec.bytesPerRepetition }), warmup_reads: 64 } });
	const throughput = (sample: number, warmup: boolean, at: number): void => {
		if (spec.throughputBps !== undefined) events.push({ event: "throughput_sample", t: at, sample, warmup, throughput_bps: spec.throughputBps[sample] });
	};
	events.push({ event: "sample_started", t: (t += 1000), sample: 0, warmup: true, repetitions: 1 });
	throughput(0, true, t + 2_000_000);
	events.push({ event: "sample_ended", t: (t += 2_000_000), sample: 0 });
	for (let i = 0; i < spec.samples; i++) {
		events.push({ event: "sample_started", t: (t += 1000), sample: i + 1, warmup: false, repetitions: spec.sampleRepetitions?.[i] ?? spec.repetitions ?? 1 });
		const ended = t + (spec.sampleNs?.[i] ?? 1_000_000);
		throughput(i + 1, false, ended);
		events.push({ event: "sample_ended", t: (t = ended), sample: i + 1 });
	}
	for (const histogram of spec.histograms) events.push(opHistogram(histogram, (t += 1000)));
	events.push({ event: "verified", t: (t += 1000), checksum: "0x00000000000000aa" });
	events.push({ event: "finished", t: (t += 1000) });
	return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

interface OpsRunOptions {
	startedAt: string;
	benchmark: string;
	params?: Record<string, ParamValue>;
	exit?: RunExit;
	processor?: string;
	samples?: number;
	stream: OpsStream;
}

function opsRun(made: HandMade, options: OpsRunOptions) {
	return made.run({
		startedAt: options.startedAt,
		benchmark: options.benchmark,
		binary: options.benchmark,
		params: options.params ?? { scope: "same_az" },
		samples: options.samples ?? options.stream.samples,
		...(options.exit === undefined ? {} : { exit: options.exit }),
		...(options.processor === undefined ? {} : { processor: options.processor }),
		stdout: opsStream(options.stream),
	});
}

async function derived(made: HandMade): Promise<ops.DerivationsFile> {
	return ops.derive(made.files, await ops.gather(made.files, made.fetch));
}

function seriesOf(file: ops.DerivationsFile, benchmark: string): ops.SeriesDerivation {
	const found = file.derivations.filter((d) => d.series.benchmark === benchmark);
	expect(found.length).toBe(1);
	return found[0] as ops.SeriesDerivation;
}

/** The figures Method requests v1's arithmetic gives the same times, for comparison. */
function expectedSummary(values: readonly number[]): ops.MetricSummary {
	const stats = tallyStats(tallyOf(values));
	return {
		count: values.length,
		overflow: 0,
		min_ns: stats.min,
		max_ns: stats.max,
		mean_ns: values.reduce((sum, v) => sum + v, 0) / values.length,
		p50_ns: stats.p50,
		p90_ns: stats.p90,
		p95_ns: stats.p95,
		p99_ns: stats.p99,
		p99_9_ns: stats["p99.9"],
	};
}

const pick = ({ count, overflow, min_ns, max_ns, mean_ns, p50_ns, p90_ns, p95_ns, p99_ns, p99_9_ns }: ops.MetricSummary): ops.MetricSummary => ({ count, overflow, min_ns, max_ns, mean_ns, p50_ns, p90_ns, p95_ns, p99_ns, p99_9_ns });

describe("Method ops v1 over Runs", () => {
	test("net_region_mesh: two metrics per Run, each a figure of its own, pooled across Runs from the summed histograms", async () => {
		const made = new HandMade();
		const tcp1 = times(50, 76_860_000, 40_000, 1);
		const tls1 = times(50, 78_300_000, 700_000, 2);
		const tcp2 = times(50, 76_870_000, 50_000, 3);
		const tls2 = times(50, 78_400_000, 600_000, 4);
		const params = { target_region: "eu-west-1", gap_mean_ms: 50, budget_seconds: 60, timeout_ms: 5000 };
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_region_mesh", params, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: tcp1 }, { metric: "tls_rtt", times: tls1 }] } });
		opsRun(made, { startedAt: "2026-12-02T10:00:00Z", benchmark: "net_region_mesh", params, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: tcp2 }, { metric: "tls_rtt", times: tls2 }] } });
		made.run({ startedAt: "2026-12-01T09:00:00Z" }); // memory_read: no op_histogram, not this Method's
		const file = await derived(made);
		expect(file.method).toEqual({ name: "ops", version: 1 });
		expect(file.derivations.length).toBe(1);
		const s = seriesOf(file, "net_region_mesh");
		expect(s.runs.map((run) => run.path)).toEqual(s.points.map((point) => point.path));
		const [first, second] = s.points;
		expect(first?.counted).toBe(true);
		expect(Object.keys(first?.metrics ?? {})).toEqual(["tcp_rtt", "tls_rtt"]);
		expect(pick(first?.metrics.tcp_rtt as ops.MetricSummary)).toEqual(expectedSummary(tcp1));
		expect(pick(first?.metrics.tls_rtt as ops.MetricSummary)).toEqual(expectedSummary(tls1));
		expect(pick(second?.metrics.tls_rtt as ops.MetricSummary)).toEqual(expectedSummary(tls2));
		expect(first?.metrics.tcp_rtt?.interval).toBeNull();
		expect(first?.counted_samples).toBe(50);
		// A Run's point carries no histogram; the pools do.
		for (const point of s.points) for (const metric of Object.values(point.metrics)) expect("histogram" in metric).toBe(false);
		const tcp = s.pool.metrics.tcp_rtt as ops.PooledMetric;
		expect(s.pool.runs).toBe(2);
		expect(tcp.runs).toBe(2);
		expect(pick(tcp)).toEqual({ ...expectedSummary([...tcp1, ...tcp2]), mean_ns: (tcp1.reduce((a, b) => a + b, 0) + tcp2.reduce((a, b) => a + b, 0)) / 100 });
		const sum = new TallySum();
		sum.add(tallyOf(tcp1));
		sum.add(tallyOf(tcp2));
		expect(tcp.histogram).toEqual(sum.tally()?.bins as Array<[number, number]>);
		const exact = exactStats([...tcp1, ...tcp2]);
		for (const name of ["p50", "p90", "p95", "p99"] as const) expect(Math.abs((tcp[`${name}_ns`] as number) / (exact[name] as number) - 1)).toBeLessThanOrEqual(TALLY_PRECISION);
		expect(tcp.p99_9_ns).toBeNull(); // 100 times: a 99th, no 99.9th
		expect(s.groups.length).toBe(1);
		expect(s.groups[0]?.pool).toEqual(s.pool);
	});

	test("one metric per Run, from each kind of benchmark that writes one: disk, io_uring, S3, network round trips", async () => {
		const made = new HandMade();
		const read = times(40, 240_000, 50_000, 5);
		const ring = times(10 * 64, 300_000, 70_000, 6);
		const write = times(10 * 32, 90_000, 30_000, 7);
		const get = times(10 * 50, 3_000_000, 2_000_000, 8);
		const rtt = times(30, 60_000, 10_000, 9);
		const written = times(25, 700_000, 400_000, 10);
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "disk_read_latency", params: { disk: "root_volume", request_bytes: 4096 }, stream: { samples: 40, sampleNs: read, histograms: [{ metric: "read_latency", interval: "counted_samples", times: read }], bytesPerRepetition: 4096 } });
		opsRun(made, { startedAt: "2026-12-01T10:05:00Z", benchmark: "disk_write_latency", params: { disk: "gp3_16k", request_bytes: 16384 }, stream: { samples: 25, sampleNs: written, histograms: [{ metric: "write_latency", interval: "counted_samples", times: written }], bytesPerRepetition: 16384 } });
		opsRun(made, { startedAt: "2026-12-01T10:01:00Z", benchmark: "disk_read_io_uring", params: { disk: "root_volume", queue_depth: 64 }, stream: { samples: 10, repetitions: 64, histograms: [{ metric: "io_uring_read_latency", interval: "counted_samples", times: ring }] } });
		opsRun(made, { startedAt: "2026-12-01T10:02:00Z", benchmark: "disk_write_io_uring", params: { disk: "root_volume", queue_depth: 32 }, stream: { samples: 10, repetitions: 32, histograms: [{ metric: "io_uring_write_latency", interval: "counted_samples", times: write }] } });
		opsRun(made, { startedAt: "2026-12-01T10:03:00Z", benchmark: "s3_throughput", params: { object_bytes: 65536, concurrency: 2 }, stream: { samples: 10, repetitions: 50, histograms: [{ metric: "get_latency", interval: "counted_samples", times: get }], bytesPerRepetition: 65536 } });
		opsRun(made, { startedAt: "2026-12-01T10:04:00Z", benchmark: "net_rtt", params: { scope: "same_az", protocol: "tcp_echo" }, stream: { samples: 30, sampleNs: rtt, histograms: [{ metric: "rtt", interval: "counted_samples", times: rtt }] } });
		const file = await derived(made);
		expect(file.derivations.map((d) => d.series.benchmark).sort()).toEqual(["disk_read_io_uring", "disk_read_latency", "disk_write_io_uring", "disk_write_latency", "net_rtt", "s3_throughput"]);
		const cases: Array<[string, string, number[]]> = [
			["disk_read_latency", "read_latency", read],
			["disk_write_latency", "write_latency", written],
			["disk_read_io_uring", "io_uring_read_latency", ring],
			["disk_write_io_uring", "io_uring_write_latency", write],
			["s3_throughput", "get_latency", get],
			["net_rtt", "rtt", rtt],
		];
		for (const [benchmark, metric, values] of cases) {
			const s = seriesOf(file, benchmark);
			const point = s.points[0] as ops.Point;
			expect(point.counted).toBe(true);
			expect(Object.keys(point.metrics)).toEqual([metric]);
			expect(point.metrics[metric]?.interval).toBe("counted_samples");
			expect(pick(point.metrics[metric] as ops.MetricSummary)).toEqual(expectedSummary(values));
			expect(s.pool.metrics[metric]?.count).toBe(values.length);
			expect(s.pool.metrics[metric]?.histogram.reduce((total, [, n]) => total + n, 0)).toBe(values.length);
		}
		// io_uring: many operations per sample, so the count is samples × repetitions, not the samples.
		expect(seriesOf(file, "disk_read_io_uring").points[0]?.counted_samples).toBe(10);
		expect(seriesOf(file, "disk_read_io_uring").points[0]?.metrics.io_uring_read_latency?.count).toBe(640);
		// Bytes per second only where bytes_per_repetition was observed: runs v1's figure from the median sample.
		expect(seriesOf(file, "net_rtt").points[0]?.bytes_per_second).toBeNull();
		const disk = seriesOf(file, "disk_read_latency").points[0] as ops.Point;
		const sorted = [...read].sort((a, b) => a - b);
		expect(disk.bytes_per_repetition).toBe(4096);
		expect(disk.bytes_per_second).toBe((4096 * 1e9) / (((sorted[19] as number) + (sorted[20] as number)) / 2));
		const s3 = seriesOf(file, "s3_throughput");
		expect(s3.points[0]?.bytes_per_second).toBe((65536 * 1e9) / (1_000_000 / 50));
		expect(s3.pool.bytes_per_second).toEqual({ runs: 1, min: s3.points[0]?.bytes_per_second as number, p50: s3.points[0]?.bytes_per_second as number, max: s3.points[0]?.bytes_per_second as number });
		// runs v1 gives the same bytes per second for the same Run.
		const v1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		const v1Disk = v1.derivations.find((d) => d.series.benchmark === "disk_read_latency")?.points[0];
		expect(disk.bytes_per_second).toBe(v1Disk?.bytes_per_second as number);
	});

	test("s3_throughput across two Runs: each Run's bytes per second, and their least, median and greatest", async () => {
		const made = new HandMade();
		const params = { object_bytes: 65536, concurrency: 2 };
		opsRun(made, { startedAt: "2026-12-01T10:03:00Z", benchmark: "s3_throughput", params, stream: { samples: 3, sampleNs: [1_000_000, 2_000_000, 3_000_000], repetitions: 10, histograms: [{ metric: "get_latency", times: times(30, 3_000_000, 10_000, 1) }], bytesPerRepetition: 65536 } });
		opsRun(made, { startedAt: "2026-12-02T10:03:00Z", benchmark: "s3_throughput", params, stream: { samples: 3, sampleNs: [4_000_000, 4_000_000, 4_000_000], repetitions: 10, histograms: [{ metric: "get_latency", times: times(30, 3_000_000, 10_000, 2) }], bytesPerRepetition: 65536 } });
		const s = seriesOf(await derived(made), "s3_throughput");
		const a = (65536 * 1e9) / 200_000;
		const b = (65536 * 1e9) / 400_000;
		expect(s.points.map((point) => point.bytes_per_second)).toEqual([a, b]);
		expect(s.pool.bytes_per_second).toEqual({ runs: 2, min: b, p50: b + 0.5 * (a - b), max: a });
	});

	test("the support rule: a percentile only from as many times as it needs, at 9, 10, 19, 20, 99, 100, 999 and 1000", async () => {
		const made = new HandMade();
		const counts = [9, 10, 19, 20, 99, 100, 999, 1000];
		counts.forEach((n, i) => {
			opsRun(made, { startedAt: `2026-12-01T10:${String(i).padStart(2, "0")}:00Z`, benchmark: "disk_read_latency", params: { n }, stream: { samples: n, histograms: [{ metric: "read_latency", times: Array.from({ length: n }, (_, k) => 1000 + k * 37) }] } });
		});
		const file = await derived(made);
		const reported = (n: number): string[] => {
			const metric = file.derivations.find((d) => d.series.params.n === n)?.points[0]?.metrics.read_latency as ops.RunMetric;
			return (["p50_ns", "p90_ns", "p95_ns", "p99_ns", "p99_9_ns"] as const).filter((name) => metric[name] !== null);
		};
		expect(reported(9)).toEqual(["p50_ns"]);
		expect(reported(10)).toEqual(["p50_ns", "p90_ns"]);
		expect(reported(19)).toEqual(["p50_ns", "p90_ns"]);
		expect(reported(20)).toEqual(["p50_ns", "p90_ns", "p95_ns"]);
		expect(reported(99)).toEqual(["p50_ns", "p90_ns", "p95_ns"]);
		expect(reported(100)).toEqual(["p50_ns", "p90_ns", "p95_ns", "p99_ns"]);
		expect(reported(999)).toEqual(["p50_ns", "p90_ns", "p95_ns", "p99_ns"]);
		expect(reported(1000)).toEqual(["p50_ns", "p90_ns", "p95_ns", "p99_ns", "p99_9_ns"]);
		expect(file.percentiles.map((p) => [p.name, p.least_count])).toEqual([
			["p50_ns", 2],
			["p90_ns", 10],
			["p95_ns", 20],
			["p99_ns", 100],
			["p99_9_ns", 1000],
		]);
		// One time supports no percentile at all, and still has its least, greatest and mean.
		expect(histogramSummary({ count: 1, overflow: 0, overflow_from_ns: null, min: 500, max: 500, sum: 500, bins: [[binOfHere(500), 1]] })).toEqual({ count: 1, overflow: 0, min_ns: 500, max_ns: 500, mean_ns: 500, p50_ns: null, p90_ns: null, p95_ns: null, p99_ns: null, p99_9_ns: null });
	});

	test("times past the last bin: counted in overflow, max_ns exact, and a percentile that needs one of them is null", async () => {
		const made = new HandMade();
		const binned = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000];
		const past = [OVERFLOW + 5, OVERFLOW + 1_000_000];
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "ec2_launch_probe", params: { mode: "launch_ready" }, stream: { samples: 10, histograms: [{ metric: "ec2_probe_latency", times: [...binned, ...past] }] } });
		opsRun(made, { startedAt: "2026-12-02T10:00:00Z", benchmark: "ec2_launch_probe", params: { mode: "launch_ready" }, stream: { samples: 10, histograms: [{ metric: "ec2_probe_latency", times: binned.map((ns) => ns + 10).concat([9000, 9100]) }] } });
		const s = seriesOf(await derived(made), "ec2_launch_probe");
		const metric = s.points[0]?.metrics.ec2_probe_latency as ops.RunMetric;
		expect(s.points[0]?.counted).toBe(true);
		expect(metric.count).toBe(10);
		expect(metric.overflow).toBe(2);
		expect(metric.min_ns).toBe(1000);
		expect(metric.max_ns).toBe(OVERFLOW + 1_000_000);
		expect(metric.mean_ns).toBe([...binned, ...past].reduce((a, b) => a + b, 0) / 10);
		// h = 4.5 for the median: ranks 4 and 5, both binned (5000 and 6000, each read as its bin's middle).
		expect(metric.p50_ns).toBe(middle(5000) + 0.5 * (middle(6000) - middle(5000)));
		// h = 8.1 for the 90th: rank 8 is past the bins, its time unknown.
		expect(metric.p90_ns).toBeNull();
		const pooled = s.pool.metrics.ec2_probe_latency as ops.PooledMetric;
		expect([pooled.count, pooled.overflow, pooled.max_ns]).toEqual([20, 2, OVERFLOW + 1_000_000]);
		expect(pooled.histogram.reduce((total, [, n]) => total + n, 0)).toBe(18);
		expect(pooled.p50_ns).not.toBeNull();
		// 20 times: the 95th needs ranks 18 and 19, both past the bins; the 90th ranks 17 and 18.
		expect(pooled.p90_ns).toBeNull();
		expect(pooled.p95_ns).toBeNull();
	});

	test("an exit 4 counts when something was timed, its probes that failed simply not in the histogram; with nothing timed it is failed", async () => {
		const made = new HandMade();
		const params = { target_region: "eu-west-1" };
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_region_mesh", params, exit: { code: 4 }, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: times(45, 77_000_000, 50_000) }, { metric: "tls_rtt", times: times(44, 78_000_000, 900_000) }] } });
		opsRun(made, { startedAt: "2026-12-02T10:00:00Z", benchmark: "net_region_mesh", params, exit: { code: 4 }, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: times(50, 77_000_000, 50_000) }, { metric: "tls_rtt", times: [] }] } });
		opsRun(made, { startedAt: "2026-12-03T10:00:00Z", benchmark: "net_region_mesh", params, exit: { code: 4 }, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: [] }, { metric: "tls_rtt", times: [] }] } });
		opsRun(made, { startedAt: "2026-12-04T10:00:00Z", benchmark: "net_region_mesh", params, exit: { code: 1 }, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: times(50, 77_000_000, 50_000) }] } });
		opsRun(made, { startedAt: "2026-12-05T10:00:00Z", benchmark: "net_region_mesh", params, exit: { code: 4 }, samples: 60, stream: { samples: 50, histograms: [{ metric: "tcp_rtt", times: times(50, 77_000_000, 50_000) }] } });
		const s = seriesOf(await derived(made), "net_region_mesh");
		const [partial, oneEmpty, allEmpty, exit1, short] = s.points;
		expect([partial?.counted, partial?.exit_code, partial?.counted_samples, partial?.metrics.tcp_rtt?.count, partial?.metrics.tls_rtt?.count]).toEqual([true, 4, 50, 45, 44]);
		expect(oneEmpty?.counted).toBe(true);
		expect(oneEmpty?.metrics.tls_rtt).toEqual({ interval: null, count: 0, overflow: 0, min_ns: null, max_ns: null, mean_ns: null, p50_ns: null, p90_ns: null, p95_ns: null, p99_ns: null, p99_9_ns: null });
		expect(allEmpty?.counted).toBe(false);
		expect(allEmpty?.failure).toBe("exit code 4, and no operation was timed: every op_histogram's count is 0");
		expect(allEmpty?.metrics).toEqual({});
		expect(exit1?.failure).toBe("exit code 1");
		expect(short?.failure).toBe("expected 60 counted samples, found 50: the Run was cut short");
		expect(s.pool.runs).toBe(2);
		expect(s.pool.metrics.tcp_rtt?.count).toBe(95);
		expect(s.pool.metrics.tls_rtt?.runs).toBe(2);
		expect(s.pool.metrics.tls_rtt?.count).toBe(44);
	});

	test("groups are runs v1's, with the same letters, each with its own pool", async () => {
		const made = new HandMade();
		const params = { scope: "same_az", protocol: "tcp_echo" };
		const a = times(30, 60_000, 1000, 1);
		const b = times(30, 61_000, 1000, 2);
		const c = times(30, 90_000, 1000, 3);
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_rtt", params, stream: { samples: 30, histograms: [{ metric: "rtt", times: a }] } });
		opsRun(made, { startedAt: "2026-12-02T10:00:00Z", benchmark: "net_rtt", params, processor: "AMD EPYC 7R13 Processor", stream: { samples: 30, histograms: [{ metric: "rtt", times: c }] } });
		opsRun(made, { startedAt: "2026-12-03T10:00:00Z", benchmark: "net_rtt", params, stream: { samples: 30, histograms: [{ metric: "rtt", times: b }] } });
		const s = seriesOf(await derived(made), "net_rtt");
		expect(s.points.map((point) => point.group)).toEqual(["A", "B", "A"]);
		const v1 = runsMethod.derive(made.files, await runsMethod.gather(made.files, made.fetch));
		expect(v1.derivations[0]?.points.map((point) => point.group)).toEqual(["A", "B", "A"]);
		expect(s.groups.map((group) => [group.id, group.runs.length, group.pool.runs])).toEqual([
			["A", 2, 2],
			["B", 1, 1],
		]);
		expect(pick(s.groups[0]?.pool.metrics.rtt as ops.MetricSummary)).toEqual(expectedSummary([...a, ...b]));
		expect(pick(s.groups[1]?.pool.metrics.rtt as ops.MetricSummary)).toEqual(expectedSummary(c));
		expect(s.groups[0]?.facts.cpuid).not.toBe(s.groups[1]?.facts.cpuid);
		expect(s.pool.metrics.rtt?.count).toBe(90);
	});

	test("a quick stream is shown and in no figure", async () => {
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_rtt", stream: { samples: 5, quick: true, histograms: [{ metric: "rtt", times: times(5, 60_000, 1000) }] } });
		const s = seriesOf(await derived(made), "net_rtt");
		expect(s.points[0]?.counted).toBe(false);
		expect(s.points[0]?.failure).toContain("this is a --quick stream");
		expect(s.pool).toEqual({ runs: 0, metrics: {}, bytes_per_second: null });
	});

	test("a malformed op_histogram keeps its Run out of every figure, with why; alone, its Series is still shown", async () => {
		const values = [130, 140, 300, 300, 1000, 5000];
		const good = opHistogram({ metric: "read_latency", times: values }, 0);
		const bins = good.bins as Array<[number, number, number]>;
		const cases: Array<[string, Record<string, unknown> | HistogramSpec[], string]> = [
			["sub_bins", { sub_bins: 32 }, "sub_bins is 32, not 64"],
			["unit", { unit: "us" }, 'unit is "us", not "ns"'],
			["count", { count: 7 }, "its bins hold 6 times and its overflow 0, which is not its count 7"],
			["upper", { bins: [[bins[0]?.[0], (bins[0]?.[1] as number) + 1, bins[0]?.[2]], ...bins.slice(1)] }, "its upper bound is not"],
			["lower", { bins: [[129, 131, 1], ...bins.slice(1)] }, "129 ns is not the least time of a bin"],
			["order", { bins: [...bins].reverse() }, "its bins are not in strictly rising order"],
			["zero", { bins: [...bins, [OVERFLOW - 2 ** 41, OVERFLOW, 0]] }, "is not a bin and a count of at least 1"],
			["min", { min_ns: 135 }, "min_ns 135 is not in its first bin"],
			["max", { max_ns: 4000 }, "max_ns 4000 is not in its last bin"],
			["sum", { sum_ns: 10 }, "sum_ns 10 is not between count × min_ns and count × max_ns"],
			["metric", { metric: "Read-Latency" }, 'metric "Read-Latency" is not a word'],
			["whole", { count: 6.5 }, "count is 6.5, not a whole number"],
			["safe", { sum_ns: 2 ** 53 + 2 }, "sum_ns is 9007199254740994, not a whole number"],
			["array", { bins: {} }, "bins is not an array"],
			["triple", { bins: [[128, 130]] }, "is not [lower_ns, upper_ns, count] of whole numbers"],
			["overflow", { overflow: 1, count: 7 }, "max_ns 5000 is below the overflow it counts"],
			["interval", { interval: 3 }, "interval is 3, not a string"],
			[
				"duplicate",
				[
					{ metric: "read_latency", times: values },
					{ metric: "read_latency", times: values },
				],
				"metric read_latency was already given on line",
			],
		];
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T09:00:00Z", benchmark: "disk_read_latency", stream: { samples: 6, histograms: [{ metric: "read_latency", times: values }] } });
		cases.forEach(([name, broken], i) => {
			const histograms = Array.isArray(broken) ? broken : [{ metric: "read_latency", times: values, overrides: broken }];
			opsRun(made, { startedAt: `2026-12-01T10:${String(i).padStart(2, "0")}:00Z`, benchmark: "disk_read_latency", params: { scope: "same_az", case: name }, stream: { samples: 6, histograms } });
		});
		// Every broken Run is a Series of its own (its params), each shown failed beside nothing that counts.
		const file = await derived(made);
		for (const [name, , reason] of cases) {
			const point = file.derivations.find((d) => d.series.params.case === name)?.points[0];
			expect({ name, counted: point?.counted, failure: point?.failure?.includes("op_histogram: ") && point.failure.includes(reason) }).toEqual({ name, counted: false, failure: true });
			expect(point?.metrics).toEqual({});
		}
		expect(file.derivations.find((d) => d.series.params.case === undefined)?.points[0]?.counted).toBe(true);
		// A stream whose op_histogram carries no string metric holds no operation: alone, its Series is not this Method's.
		const lone = new HandMade();
		opsRun(lone, { startedAt: "2026-12-01T10:00:00Z", benchmark: "disk_read_latency", stream: { samples: 6, histograms: [{ metric: "read_latency", times: values, overrides: { metric: 7 } }] } });
		expect((await derived(lone)).derivations).toEqual([]);
	});

	test("a metric may be any word, constructor and toString too: no metric is taken for an object's own member", async () => {
		const made = new HandMade();
		const x = times(20, 5000, 1000, 1);
		const y = times(20, 9000, 1000, 2);
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_rtt", stream: { samples: 20, histograms: [{ metric: "constructor", times: x }, { metric: "tostring", times: y }, { metric: "hasownproperty", times: [] }] } });
		const s = seriesOf(await derived(made), "net_rtt");
		expect(Object.keys(s.points[0]?.metrics ?? {})).toEqual(["constructor", "hasownproperty", "tostring"]);
		expect(Object.hasOwn(s.pool.metrics, "constructor")).toBe(true);
		expect(own(s.pool.metrics, "constructor")?.count).toBe(20);
		expect(own(s.points[0]?.metrics ?? {}, "hasownproperty")?.count).toBe(0);
		const written = JSON.parse(ops.serialize(await derived(made))) as ops.DerivationsFile;
		expect(own(written.derivations[0]?.pool.metrics ?? {}, "constructor")?.count).toBe(20);
	});
});

describe("the reduced record of a Run's stream, kept between runs", () => {
	const streams = (): Record<string, string> => ({
		mesh: opsStream({ samples: 20, histograms: [{ metric: "tcp_rtt", times: times(20, 77_000_000, 9_000_000) }, { metric: "tls_rtt", times: times(18, 78_000_000, 9_000_000) }] }),
		overflow: opsStream({ samples: 3, histograms: [{ metric: "launch", times: [5000, OVERFLOW, OVERFLOW + 7] }] }),
		throughput: opsStream({ samples: 4, repetitions: 10, bytesPerRepetition: 65536, histograms: [{ metric: "get_latency", interval: "counted_samples", times: times(40, 3_000_000, 900_000) }] }),
		empty: opsStream({ samples: 4, histograms: [{ metric: "probe", times: [] }] }),
		broken: opsStream({ samples: 4, histograms: [{ metric: "probe", times: [1, 2], overrides: { count: 3 } }] }),
		quick: opsStream({ samples: 2, quick: true, histograms: [{ metric: "probe", times: [1, 2] }] }),
		none: `${JSON.stringify({ event: "started", t: 1 })}\n`,
		garbage: "not json\n",
	});

	test("every record reads back from its kept form exactly as it was made", () => {
		for (const [name, text] of Object.entries(streams())) {
			const record = reduceOps(bytes(text));
			const back = OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(record))));
			expect({ name, back }).toEqual({ name, back: record });
		}
		const mesh = reduceOps(bytes(streams().mesh as string));
		expect(mesh.holds_ops).toBe(true);
		expect(mesh.metrics.map((h) => h.metric)).toEqual(["tcp_rtt", "tls_rtt"]);
		expect(reduceOps(bytes(streams().throughput as string)).bytes_per_second).toBe((65536 * 1e9) / 100_000);
		expect(reduceOps(bytes(streams().broken as string)).metrics).toEqual([]);
		expect(reduceOps(bytes(streams().none as string)).holds_ops).toBe(false);
	});

	test("a kept record that does not hold together is never used", () => {
		const record = reduceOps(bytes(streams().mesh as string));
		const json = (): OpsRecord => JSON.parse(JSON.stringify(OPS_RECORD.toJson(record)));
		const tampered: Array<[string, (r: OpsRecord) => void]> = [
			["a count", (r) => (r.metrics[0] as { count: number }).count++],
			["a bin's count", (r) => ((r.metrics[0]?.bins[0] as [number, number])[1] += 1)],
			["the bins' order", (r) => r.metrics[0]?.bins.reverse()],
			["the metrics' order", (r) => r.metrics.reverse()],
			["a least time outside its bin", (r) => ((r.metrics[0] as { min_ns: number }).min_ns -= 20_000_000)],
			["a sum", (r) => ((r.metrics[0] as { sum_ns: number }).sum_ns = 1)],
			["a metric name", (r) => ((r.metrics[0] as { metric: string }).metric = "Not A Word")],
			["a bin of three", (r) => ((r.metrics[0] as { bins: unknown[] }).bins[0] = [1, 2, 3])],
			["a member too many", (r) => ((r.metrics[0] as unknown as Record<string, unknown>).extra = 1)],
			["a problem beside metrics", (r) => r.problems.push("made up")],
			["no counted sample", (r) => (r.counted = 0)],
			["no metric", (r) => (r.metrics = [])],
			["bytes per second without bytes per repetition", (r) => (r.bytes_per_second = 1)],
			["holds_ops not a boolean", (r) => ((r as unknown as Record<string, unknown>).holds_ops = "yes")],
		];
		for (const [name, change] of tampered) {
			const value = json();
			change(value);
			expect({ name, read: OPS_RECORD.fromJson(value) }).toEqual({ name, read: null });
		}
		expect(OPS_RECORD.fromJson(json())).toEqual(record);
		expect(OPS_RECORD.fromJson(null)).toBeNull();
		expect(OPS_RECORD.fromJson([])).toBeNull();
	});

	test("no stream makes the reducer throw, whatever value an op_histogram's member holds: each Run is counted or failed with why, its record reads back", () => {
		const weird: unknown[] = [null, true, -1, 1.5, 2 ** 60, "x", "", [], {}, [[1, 2, 3]], [[-1, 0, 1]], [[2 ** 53, 2 ** 53 + 1, 1]], Number.MAX_VALUE];
		const members = ["metric", "unit", "interval", "sub_bins", "count", "min_ns", "max_ns", "sum_ns", "overflow", "overflow_from_ns", "bins"];
		for (const member of members) {
			for (const value of weird) {
				const text = opsStream({ samples: 3, histograms: [{ metric: "probe", times: [100, 200, 300], overrides: { [member]: value } }] });
				const record = reduceOps(bytes(text));
				expect(OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(record))))).toEqual(record);
			}
		}
	});

	test("the Derivations are the same bytes with no records, while making them, and from them alone, fetching no stream; and whatever order the files come in", async () => {
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_region_mesh", stream: { samples: 20, histograms: [{ metric: "tcp_rtt", times: times(20, 77_000_000, 50_000) }, { metric: "tls_rtt", times: times(19, 78_000_000, 90_000) }] } });
		opsRun(made, { startedAt: "2026-12-02T10:00:00Z", benchmark: "net_region_mesh", exit: { code: 4 }, stream: { samples: 20, histograms: [{ metric: "tcp_rtt", times: times(17, 77_000_000, 50_000) }, { metric: "tls_rtt", times: times(16, 78_000_000, 90_000) }] } });
		opsRun(made, { startedAt: "2026-12-01T11:00:00Z", benchmark: "s3_throughput", params: { concurrency: 2 }, stream: { samples: 4, repetitions: 10, bytesPerRepetition: 65536, histograms: [{ metric: "get_latency", times: times(40, 3_000_000, 900_000) }] } });
		opsRun(made, { startedAt: "2026-12-01T12:00:00Z", benchmark: "net_rtt", stream: { samples: 4, histograms: [{ metric: "rtt", times: [1, 2], overrides: { count: 3 } }] } });
		made.run({ startedAt: "2026-12-01T09:00:00Z" });
		const none = ops.serialize(ops.derive(made.files, await ops.gather(made.files, made.fetch)));
		const store = memoryRecords();
		const making = await ops.gather(made.files, made.fetch, { records: store });
		expect(making.counts).toEqual({ fetched: 5, kept: 0 });
		expect(ops.serialize(ops.derive(made.files, making))).toBe(none);
		const refuse = async (): Promise<Uint8Array | null> => {
			throw new Error("a stream was fetched although its record is kept");
		};
		const kept = await ops.gather(made.files, made.fetch, { records: store, fetchStream: refuse });
		expect(kept.counts).toEqual({ fetched: 0, kept: 5 });
		expect(ops.serialize(ops.derive(made.files, kept))).toBe(none);
		const reversed = [...made.files].reverse();
		expect(ops.serialize(ops.derive(reversed, await ops.gather(reversed, made.fetch)))).toBe(none);
		expect(store.texts.size).toBe(5);
		expect([...store.texts.keys()].every((key) => key.startsWith(`${OPS_RECORD_KEY}/sha256:`))).toBe(true);
	});

	test("s3_throughput, exit 4: a sample in which no GET completed moved 0 bytes, whatever placeholder repetitions it wrote; the rate is its throughput_samples', and its record reads back", async () => {
		const object = 1_048_576;
		// Two counted samples of 200 ms in which nothing completed (s3_throughput then writes repetitions 1), and one in which three GETs did.
		const stream: OpsStream = {
			samples: 3,
			sampleNs: [200_000_000, 200_000_000, 200_000_000],
			sampleRepetitions: [1, 1, 3],
			bytesPerRepetition: object,
			throughputBps: [5_000_000, 0, 0, (3 * object * 1e9) / 200_000_000],
			histograms: [{ metric: "get_latency", interval: "counted_samples", times: [60_000_000, 61_000_000, 62_000_000] }],
		};
		const record = reduceOps(bytes(opsStream(stream)));
		// The repetitions alone would credit each empty sample with one object: 1 MiB × 10^9 / median(200 ms, 200 ms, 66.7 ms) = 5.24 MB/s.
		expect(record.bytes_per_second).toBe(0);
		expect(record.bytes_per_second_from).toBe("throughput_samples");
		expect(record.bytes_per_repetition).toBe(object);
		expect(OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(record))))).toEqual(record);
		// A throughput_bps that is not a finite number of at least 0, or a counted sample with none, gives no rate: not the repetitions' instead.
		for (const bad of [-1, "fast", null]) {
			const broken = reduceOps(bytes(opsStream({ ...stream, throughputBps: [0, 0, bad, 1] })));
			expect({ bad, rate: broken.bytes_per_second, from: broken.bytes_per_second_from, metrics: broken.metrics.length }).toEqual({ bad, rate: null, from: null, metrics: 1 });
			expect(OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(broken))))).toEqual(broken);
		}
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T11:00:00Z", benchmark: "s3_throughput", params: { concurrency: 2 }, exit: { code: 4 }, stream });
		opsRun(made, { startedAt: "2026-12-01T12:00:00Z", benchmark: "s3_throughput", params: { concurrency: 2 }, stream: { ...stream, sampleRepetitions: [3, 3, 3], throughputBps: [5_000_000, 15_000_000, 16_000_000, 17_000_000] } });
		const store = memoryRecords();
		const making = await ops.gather(made.files, made.fetch, { records: store });
		const kept = await ops.gather(made.files, made.fetch, { records: store });
		expect([making.counts, kept.counts]).toEqual([
			{ fetched: 2, kept: 0 },
			{ fetched: 0, kept: 2 },
		]);
		const file = ops.derive(made.files, kept);
		expect(ops.serialize(file)).toBe(ops.serialize(ops.derive(made.files, making)));
		const s = seriesOf(file, "s3_throughput");
		expect(s.points.map((point) => [point.counted, point.exit_code, point.bytes_per_second])).toEqual([
			[true, 4, 0],
			[true, 0, 16_000_000],
		]);
		expect(s.pool.bytes_per_second).toEqual({ runs: 2, min: 0, p50: 8_000_000, max: 16_000_000 });
	});

	test("a bytes per repetition so small its rate underflows to 0 gives no rate, and the record still reads back: the reducer never throws on its own record", async () => {
		const stream: OpsStream = { samples: 1, sampleNs: [6_000_000_000], bytesPerRepetition: 5e-324, histograms: [{ metric: "probe", times: [100, 200, 300] }] };
		const record = reduceOps(bytes(opsStream(stream)));
		expect((5e-324 * 1e9) / 6e9).toBe(0);
		expect([record.bytes_per_repetition, record.bytes_per_second, record.bytes_per_second_from]).toEqual([5e-324, null, null]);
		expect(OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(record))))).toEqual(record);
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "net_rtt", stream });
		const store = memoryRecords();
		await ops.gather(made.files, made.fetch, { records: store });
		const kept = await ops.gather(made.files, made.fetch, { records: store });
		expect(kept.counts).toEqual({ fetched: 0, kept: 1 });
		expect(seriesOf(ops.derive(made.files, kept), "net_rtt").points[0]?.bytes_per_second).toBeNull();
	});

	test("two throughput_bps samples at Number.MAX_VALUE do not overflow their median to Infinity, and the record reads back without throwing", async () => {
		const stream: OpsStream = {
			samples: 2,
			throughputBps: [0, Number.MAX_VALUE, Number.MAX_VALUE],
			histograms: [{ metric: "get_latency", interval: "counted_samples", times: [100, 200, 300] }],
		};
		const record = reduceOps(bytes(opsStream(stream)));
		expect(record.bytes_per_second).toBe(Number.MAX_VALUE);
		expect(record.bytes_per_second_from).toBe("throughput_samples");
		expect(OPS_RECORD.fromJson(JSON.parse(JSON.stringify(OPS_RECORD.toJson(record))))).toEqual(record);
		const made = new HandMade();
		opsRun(made, { startedAt: "2026-12-01T10:00:00Z", benchmark: "s3_throughput", stream });
		const store = memoryRecords();
		await ops.gather(made.files, made.fetch, { records: store });
		const kept = await ops.gather(made.files, made.fetch, { records: store });
		expect(kept.counts).toEqual({ fetched: 0, kept: 1 });
		expect(seriesOf(ops.derive(made.files, kept), "s3_throughput").points[0]?.bytes_per_second).toBe(Number.MAX_VALUE);
	});

	test("the record's key: ops, version 1, and the digest of the code that reduces, which is none of another Method's", () => {
		expect(OPS_RECORD_KEY).toMatch(/^ops-v1-[0-9a-f]{16}$/);
		const { files } = codeDigest([`${import.meta.dir}/../methods/ops/v1/record.ts`], SCHEMA_FILES);
		expect(files).toEqual([
			"methods/ops/v1/ops.ts",
			"methods/ops/v1/record.ts",
			"methods/records.ts",
			"methods/requests/v1/numbers.ts",
			"methods/run.ts",
			"methods/runs/v1/facts.ts",
			"methods/runs/v1/numbers.ts",
			"methods/runs/v1/stream.ts",
			"schemas/events.schema.json",
			"schemas/run.schema.json",
		]);
	});
});

describe("pooling histograms whose overflows start at different times", () => {
	const histogram = (h: Omit<OpHistogram, "metric" | "interval">): OpHistogram => ({ metric: "launch", interval: null, ...h });
	// Two times counted in overflow from 128 ns: each 128 ns or more, but where above that, the histogram does not say.
	const early = histogram({ count: 2, overflow: 2, overflow_from_ns: 128, min_ns: 128, max_ns: 128, sum_ns: 256, bins: [] });
	// Four times of 200 ns and four of 300 ns, binned, with overflow only from 2^48.
	const binned = histogram({ count: 8, overflow: 0, overflow_from_ns: OVERFLOW, min_ns: 200, max_ns: 300, sum_ns: 2000, bins: [[binOfHere(200), 4], [binOfHere(300), 4]] });

	test("the sum is coarsened at the lowest start of an overflow: no binned time ranks above an overflowed time it may be below, so the median is unknown, never 300 ns", () => {
		// The times are 128, 128, 200 ×4, 300 ×4: the median is 200 ns. Ranked as summed, the two overflows above every binned time, it read 300 ns.
		const sum = new MetricSum();
		sum.add(early);
		sum.add(binned);
		const pooled = sum.histogram();
		expect(pooled).toEqual({ count: 10, overflow: 10, overflow_from_ns: 128, min: 128, max: 300, sum: 2256, bins: [] });
		const summary = sum.summary();
		expect([summary.count, summary.overflow, summary.min_ns, summary.max_ns, summary.mean_ns, summary.p50_ns, summary.p90_ns]).toEqual([10, 10, 128, 300, 225.6, null, null]);
		// Whatever order the Runs come in.
		const reversed = new MetricSum();
		reversed.add(binned);
		reversed.add(early);
		expect(reversed.histogram()).toEqual(pooled);
	});

	test("bins below the lowest start stay binned and are read as before; the overflow then starts at the first bin moved, when that is lower", () => {
		const low = histogram({ count: 6, overflow: 0, overflow_from_ns: OVERFLOW, min_ns: 50, max_ns: 50, sum_ns: 300, bins: [[50, 6]] });
		// One time counted in overflow from 129 ns; and two of 128 ns, binned in [128, 130), which reaches past 129: moved, so the overflow starts at 128.
		const from129 = histogram({ count: 1, overflow: 1, overflow_from_ns: 129, min_ns: 129, max_ns: 129, sum_ns: 129, bins: [] });
		const at128 = histogram({ count: 2, overflow: 0, overflow_from_ns: OVERFLOW, min_ns: 128, max_ns: 128, sum_ns: 256, bins: [[binOfHere(128), 2]] });
		const sum = new MetricSum();
		for (const h of [low, from129, at128, binned]) sum.add(h);
		const pooled = sum.histogram();
		expect(pooled).toEqual({ count: 17, overflow: 11, overflow_from_ns: 128, min: 50, max: 300, sum: 2685, bins: [[50, 6]] });
		// Ranks 0 to 5 are the six times of 50 ns, binned: the 5th percentile and the least are read from them.
		expect(sum.summary().min_ns).toBe(50);
		// One Run's own histogram, or Runs sharing where their overflow starts, are not coarsened.
		const alone = new MetricSum();
		alone.add(binned);
		expect(alone.histogram()?.bins).toEqual(binned.bins);
		expect(alone.summary()).toEqual(histogramSummary({ count: 8, overflow: 0, overflow_from_ns: OVERFLOW, min: 200, max: 300, sum: 2000, bins: binned.bins }));
	});
});

/** A member of an object only if it is the object's own, never one it inherits (constructor, toString…). */
function own<T>(object: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(object, key) ? (Object.getOwnPropertyDescriptor(object, key)?.value as T) : undefined;
}

/** The time a bin stands for when a percentile is read: its lower bound plus half its width, the time itself in a bin of width 1. */
function middle(ns: number): number {
	const [lower, upper] = binBounds(ns);
	return upper - lower === 1 ? lower : lower + (upper - lower) / 2;
}

/** binOf for a time below 2^48, worked out here: the index of binBounds' bin. */
function binOfHere(ns: number): number {
	if (ns < 128) return ns;
	let e = 7;
	while (2 ** (e + 1) <= ns) e++;
	return 64 * (e - 5) + Math.floor(ns / 2 ** (e - 6)) - 64;
}
