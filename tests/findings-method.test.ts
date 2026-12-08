/**
 * Method findings v1: each kind of finding on Series made to show it, none on
 * Series that show nothing, and every summary in words a reader of the data
 * alone can follow.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import Ajv2020 from "ajv/dist/2020";

import { derive as deriveEconomics, type LoadedPriceFile, type PriceFileLike, sha256Of } from "../methods/economics/v1";
import {
	DEFINITIONS,
	derive,
	type DriftFinding,
	type Finding,
	type FindingsFile,
	type LevelsFinding,
	serialize,
	type ShiftFinding,
	type ValueFinding,
} from "../methods/findings/v1";
import { detectDrift, partition, stddev } from "../methods/findings/v1/detect";
import { percentile } from "../methods/runs/v1/numbers";
import type { DerivationsFile, Group, Point, SeriesDerivation, Stat } from "../methods/runs/v1/output";
import type { ParamValue } from "../methods/run";
import { seriesIdentity } from "../methods/series";
import { closeSchema } from "../scripts/lib/api-check";
import { wordRules } from "../scripts/lib/published-words";

const ROOT = join(import.meta.dir, "..");
const V1_PATH = "prices/2026/11/11/aws.json";
const V1: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/repository", V1_PATH), "utf8"));
/** A price file as the Method is given it, with the SHA-256 of the bytes it was read from (here, its JSON as written). */
const loaded = (path: string, file: PriceFileLike): LoadedPriceFile => ({ path, file, sha256: sha256Of(new TextEncoder().encode(JSON.stringify(file))) });

// ---- runs v1 Derivations, made by hand ----

type Facts = Record<string, string | number | null>;
const FACTS: Facts = { binary: "sha256:b1", runner: "sha256:r1", samples: 10, image: "ami-1", cpuid: "c1", lscpu: "l1", sys_cpu: "s1", kernel: "k1", process: "p1", packages: "pk1" };

interface RunSpec {
	group?: string;
	ns: number | null;
	bytes?: number;
}

interface SeriesSpec {
	benchmark: string;
	params?: Record<string, ParamValue>;
	instanceType?: string;
	service?: string | null;
	runs: RunSpec[];
	facts?: Record<string, Facts>;
}

function stat(points: readonly Point[], value: (point: Point) => number | null): Stat | null {
	const used = points.filter((point) => point.counted && value(point) !== null);
	if (used.length === 0) return null;
	const values = used.map((point) => value(point) as number);
	return { count: used.length, runs: used.map((point) => point.run), p5: percentile(values, 5), p50: percentile(values, 50), p95: percentile(values, 95) };
}

let made = 0;
function makeSeries(spec: SeriesSpec): SeriesDerivation {
	const identity = seriesIdentity({
		benchmark: spec.benchmark,
		params: spec.params ?? {},
		build: "static",
		target: { provider: "aws", instance_type: spec.instanceType ?? "m5.large", availability_zone_id: "use2-az3" },
		service: spec.service ?? null,
	});
	const series = made++;
	const points: Point[] = spec.runs.map((run, i) => ({
		run: `s${series}r${String(i).padStart(3, "0")}`,
		path: `runs/2026/11/20/s${series}r${i}.json`,
		started_at: `2026-11-${String(1 + Math.floor(i / 24)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`,
		boot: `boot-${i}`,
		group: run.group ?? "A",
		counted: run.ns !== null,
		failure: run.ns === null ? "a reason" : null,
		samples: [],
		time_per_repetition_ns: run.ns,
		bytes_per_repetition: null,
		bytes_per_second: run.ns === null ? null : (run.bytes ?? null),
	}));
	const letters = [...new Set(points.map((point) => point.group))];
	const groups: Group[] = letters.map((id) => {
		const members = points.filter((point) => point.group === id);
		return {
			id,
			facts: spec.facts?.[id] ?? FACTS,
			runs: members.map((point) => point.run),
			percentiles: { time_per_repetition_ns: stat(members, (p) => p.time_per_repetition_ns), bytes_per_second: stat(members, (p) => p.bytes_per_second) },
		};
	});
	return {
		method: { name: "runs", version: 1 },
		series: identity,
		runs: points.map((point) => ({ id: point.run, path: point.path, sha256: "0".repeat(64) })),
		points,
		percentiles: { time_per_repetition_ns: stat(points, (p) => p.time_per_repetition_ns), bytes_per_second: stat(points, (p) => p.bytes_per_second) },
		groups,
		differed: [],
		sections: [],
	};
}

function runsFile(derivations: SeriesDerivation[]): DerivationsFile {
	return {
		schema: "ledgermath.derivations/1",
		method: { name: "runs", version: 1 },
		definitions: {},
		split_on: [],
		left_out: [],
		not_split_on: [],
		runs_read: 0,
		unreadable: [],
		sections: [],
		derivations,
	};
}

/** A fixed sequence of numbers in [0, 1): the same on every machine, nothing random. */
function sequence(seed: number): () => number {
	let x = seed >>> 0;
	return () => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return x / 2 ** 32;
	};
}

/** n values about `center`, each within ±`spread` of it (relative), bell-shaped. */
function around(next: () => number, center: number, spread: number, n: number): number[] {
	return Array.from({ length: n }, () => center * (1 + (spread * (next() + next() + next() + next() - 2)) / 2));
}

const runsOf = (values: readonly number[], group = "A"): RunSpec[] => values.map((ns) => ({ group, ns }));

function medianOf(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function sampleStddev(values: readonly number[]): number {
	const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
	return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1));
}

const of = <K extends Finding["kind"]>(file: FindingsFile, kind: K): Array<Extract<Finding, { kind: K }>> =>
	file.findings.filter((finding): finding is Extract<Finding, { kind: K }> => finding.kind === kind);

const findingsOf = (...series: SeriesDerivation[]): FindingsFile => derive({ runs: runsFile(series) });

describe("nothing to find, nothing found", () => {
	test("steady Series, bell-shaped and flat noise, one group or several that changed nothing that matters: no finding", () => {
		const next = sequence(1);
		const flat = sequence(2);
		const file = findingsOf(
			makeSeries({ benchmark: "hash", params: { algorithm: "sha256" }, runs: runsOf(around(next, 520, 0.02, 30)) }),
			makeSeries({ benchmark: "syscall", params: { call: "getpid" }, runs: runsOf(around(next, 61, 0.04, 60)) }),
			makeSeries({ benchmark: "sort", runs: runsOf(around(next, 4.2e7, 0.01, 8)) }),
			makeSeries({ benchmark: "memory_read", runs: runsOf(Array.from({ length: 40 }, () => 9e7 * (0.97 + 0.06 * flat()))) }),
			makeSeries({
				benchmark: "mutex",
				params: { threads: 2 },
				runs: [...runsOf(around(next, 30000, 0.02, 12), "A"), ...runsOf(around(next, 30000, 0.02, 12), "B")],
				facts: { A: FACTS, B: { ...FACTS, packages: "pk2", runner: "sha256:r2" } },
			}),
			makeSeries({ benchmark: "disk_write", runs: [...runsOf(around(next, 2e6, 0.05, 20)), { ns: null }, { ns: null }] }),
		);
		expect(file.findings).toEqual([]);
		expect(file.by_series).toEqual({});
	});
});

describe("code_or_kernel_shift", () => {
	const next = sequence(3);
	const before = around(next, 1000, 0.02, 8);
	const faster = around(next, 850, 0.02, 8);
	const slower = around(next, 1120, 0.02, 8);
	const binary = makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, runs: [...runsOf(before, "A"), ...runsOf(faster, "B")], facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } } });
	const kernel = makeSeries({ benchmark: "hash", params: { algorithm: "siphash" }, runs: [...runsOf(before, "A"), ...runsOf(slower, "B")], facts: { A: FACTS, B: { ...FACTS, kernel: "k2" } } });
	const both = makeSeries({
		benchmark: "sort",
		runs: [...runsOf(before, "A"), ...runsOf(slower, "B")],
		facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2", kernel: "k2", image: "ami-2", packages: "pk2" } },
	});

	test("a new binary 15% faster: its cause, direction and change, from the groups' medians", () => {
		const file = findingsOf(binary);
		expect(file.findings).toHaveLength(1);
		const shift = file.findings[0] as ShiftFinding;
		expect(shift.kind).toBe("code_or_kernel_shift");
		expect(shift.cause).toBe("binary");
		expect(shift.direction).toBe("faster");
		expect(shift.changed_facts).toEqual(["binary"]);
		expect(shift.before).toMatchObject({ group: "A", runs: 8, median_ns: medianOf(before) });
		expect(shift.after).toMatchObject({ group: "B", runs: 8, median_ns: medianOf(faster) });
		expect(shift.pct_change).toBe(((medianOf(faster) - medianOf(before)) / medianOf(before)) * 100);
		expect(shift.pct_change).toBeLessThan(-12);
		expect(shift.pct_change).toBeGreaterThan(-18);
		expect(shift.severity).toBe("medium");
		expect(shift.series_id).toBe(binary.series.id);
		expect(shift.summary).toContain("faster after its binary changed, from group A to group B");
		expect(file.by_series).toEqual({ [binary.series.id]: [shift.id] });
	});

	test("a new kernel 12% slower, and both changing at once with the image and packages", () => {
		const one = findingsOf(kernel).findings as ShiftFinding[];
		expect(one.map((f) => [f.cause, f.direction])).toEqual([["kernel", "slower"]]);
		expect(one[0]?.pct_change).toBeCloseTo(((medianOf(slower) - medianOf(before)) / medianOf(before)) * 100, 12);
		const two = findingsOf(both).findings as ShiftFinding[];
		expect(two.map((f) => [f.cause, f.direction])).toEqual([["binary_and_kernel", "slower"]]);
		expect(two[0]?.changed_facts).toEqual(["binary", "image", "kernel", "packages"]);
	});

	test("not across a change of hardware or sample count, not under 5%, not with fewer than 3 Runs a side, not for another fact", () => {
		const confounded = makeSeries({ benchmark: "hash", runs: [...runsOf(before, "A"), ...runsOf(faster, "B")], facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2", cpuid: "c2" } } });
		const samples = makeSeries({ benchmark: "hash", runs: [...runsOf(before, "A"), ...runsOf(faster, "B")], facts: { A: FACTS, B: { ...FACTS, kernel: "k2", samples: 20 } } });
		const small = makeSeries({ benchmark: "hash", runs: [...runsOf(before, "A"), ...runsOf(around(next, 1030, 0.005, 8), "B")], facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } } });
		const few = makeSeries({ benchmark: "hash", runs: [...runsOf(before, "A"), ...runsOf(faster.slice(0, 2), "B")], facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } } });
		const other = makeSeries({ benchmark: "hash", runs: [...runsOf(before, "A"), ...runsOf(faster, "B")], facts: { A: FACTS, B: { ...FACTS, packages: "pk2" } } });
		expect(of(findingsOf(confounded, samples, small, few, other), "code_or_kernel_shift")).toEqual([]);
	});

	test("not when the noise is larger than twice the change's median absolute deviations allow", () => {
		const noisy = makeSeries({
			benchmark: "hash",
			runs: [...runsOf([800, 1250, 900, 1180, 1000, 760], "A"), ...runsOf([1120, 700, 1300, 1050, 860, 1210], "B")],
			facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } },
		});
		expect(of(findingsOf(noisy), "code_or_kernel_shift")).toEqual([]);
	});

	test("from the group just before, when groups interleave", () => {
		const series = makeSeries({
			benchmark: "hash",
			runs: [...runsOf(before.slice(0, 4), "A"), ...runsOf(around(next, 1000, 0.02, 4), "B"), ...runsOf(before.slice(4), "A"), ...runsOf(faster, "C")],
			facts: { A: FACTS, B: { ...FACTS, runner: "sha256:r2" }, C: { ...FACTS, kernel: "k2" } },
		});
		const shifts = of(findingsOf(series), "code_or_kernel_shift");
		expect(shifts.map((s) => [s.before.group, s.after.group, s.cause])).toEqual([["A", "C", "kernel"]]);
	});
});

describe("cloud_drift", () => {
	test("the newest 4 Runs 15% slower than the 20 before them, every fact the same: its z-scores, from the baseline", () => {
		const next = sequence(4);
		const baseline = around(next, 1000, 0.02, 20);
		const tail = around(next, 1150, 0.02, 4);
		const series = makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, runs: runsOf([...baseline, ...tail]) });
		const file = findingsOf(series);
		expect(file.findings).toHaveLength(1);
		const drift = file.findings[0] as DriftFinding;
		expect(drift.kind).toBe("cloud_drift");
		expect(drift.window).toBe("tail");
		expect(drift.group).toBe("A");
		expect(drift.direction).toBe("slower");
		const center = medianOf(baseline);
		const delta = medianOf(tail) - center;
		expect(drift.pct_change).toBe((delta / center) * 100);
		expect(drift.z_score).toBeCloseTo(Math.abs(delta) / sampleStddev(baseline), 9);
		const deviation = medianOf(baseline.map((value) => Math.abs(value - center)));
		expect(drift.robust_z_score).toBeCloseTo(Math.abs(delta) / (1.4826 * deviation), 9);
		expect(drift.z_score).toBeGreaterThan(2);
		expect(drift.recent).toEqual({ runs: 4, median_ns: medianOf(tail), run_ids: series.points.slice(20).map((p) => p.run) });
		expect(drift.baseline).toMatchObject({ runs: 20, median_ns: center, first_run: series.points[0]?.run, last_run: series.points[19]?.run });
		expect(drift.severity).toBe("medium");
		expect(drift.summary).toContain("The newest 4 Runs of group A are");
		expect(drift.summary).toContain("slower than the 20 Runs before them, with no recorded fact changing");
	});

	test("faster too; and under 5% nothing, however steady", () => {
		const next = sequence(5);
		const improved = makeSeries({ benchmark: "s3_throughput", runs: runsOf([...around(next, 1000, 0.02, 20), ...around(next, 700, 0.02, 4)]) });
		const slight = makeSeries({ benchmark: "s3_throughput", runs: runsOf([...around(next, 1000, 0.004, 20), ...around(next, 1030, 0.004, 4)]) });
		const file = findingsOf(improved, slight);
		const drifts = of(file, "cloud_drift");
		expect(drifts.map((d) => [d.series_id, d.direction, d.severity])).toEqual([[improved.series.id, "faster", "high"]]);
		expect(file.findings).toHaveLength(1);
	});

	test("the newest Run alone, far beyond every Run before it", () => {
		const next = sequence(6);
		const series = makeSeries({ benchmark: "net_rtt", runs: runsOf([...around(next, 1000, 0.02, 20), 1500]) });
		const drifts = of(findingsOf(series), "cloud_drift");
		expect(drifts).toHaveLength(1);
		expect(drifts[0]?.window).toBe("newest_run");
		expect(drifts[0]?.severity).toBe("info");
		expect(drifts[0]?.recent.run_ids).toEqual([series.points[20]?.run as string]);
		expect(drifts[0]?.summary).toContain("The newest Run of group A is");
	});

	test("not with fewer than 6 Runs", () => {
		const few = makeSeries({ benchmark: "hash", runs: runsOf([1000, 1001, 999, 1300, 1310]) });
		expect(findingsOf(few).findings).toEqual([]);
	});

	test("not when the baseline's standard deviation is 0, however its times round: six of 100.1 ns, then three of 110.11 ns", () => {
		const constant = [100.1, 100.1, 100.1, 100.1, 100.1, 100.1];
		// A mean summed first rounds away from 100.1, and leaves a deviation the times do not have.
		const mean = constant.reduce((sum, value) => sum + value, 0) / constant.length;
		expect(mean).not.toBe(100.1);
		expect(stddev(constant)).toBe(0);
		expect(stddev([100.1])).toBe(0);
		expect(stddev([1, 2, 3, 4])).toBeCloseTo(sampleStddev([1, 2, 3, 4]), 12);
		const values = [...constant, 110.11, 110.11, 110.11];
		const members = values.map((ns, i) => ({ run: `r${i}`, group: "A", ns }));
		// Read with the deviation rounding leaves, the tail was found at a z-score of about 6.4 × 10^14.
		expect(detectDrift(members)).toBeNull();
		expect(of(findingsOf(makeSeries({ benchmark: "hash", runs: runsOf(values) })), "cloud_drift")).toEqual([]);
	});
});

describe("multimodal_levels", () => {
	/** Fast and slow Runs of mutex, interleaved from boot to boot, the newest four fast. */
	function mutexLike(): { series: SeriesDerivation; fast: number[]; slow: number[] } {
		const next = sequence(7);
		const fast: number[] = [];
		const slow: number[] = [];
		const values: number[] = [];
		for (let i = 0; i < 34; i++) {
			const isFast = i >= 30 || next() < 0.3;
			const value = isFast ? 141000 * (1 + 0.003 * (next() - 0.5)) : 184000 * (1 + 0.003 * (next() - 0.5));
			(isFast ? fast : slow).push(value);
			values.push(value);
		}
		return { series: makeSeries({ benchmark: "mutex", params: { threads: 1, placement: "one_cpu", idle_threads: 1 }, runs: runsOf(values) }), fast, slow };
	}

	test("two levels like mutex's, 141 µs and 184 µs: exactly, not three, and the newest Runs on one level are no drift", () => {
		const { series, fast, slow } = mutexLike();
		const file = findingsOf(series);
		expect(file.findings.map((f) => f.kind)).toEqual(["multimodal_levels"]);
		const levels = file.findings[0] as LevelsFinding;
		expect(levels.k).toBe(2);
		expect(levels.group).toBe("A");
		expect(levels.runs).toBe(34);
		expect(levels.levels.map((l) => l.runs)).toEqual([fast.length, slow.length]);
		expect(levels.levels.map((l) => l.median_ns)).toEqual([medianOf(fast), medianOf(slow)]);
		expect(levels.levels.map((l) => [l.min_ns, l.max_ns])).toEqual([
			[Math.min(...fast), Math.max(...fast)],
			[Math.min(...slow), Math.max(...slow)],
		]);
		expect(levels.levels.map((l) => l.share)).toEqual([fast.length / 34, slow.length / 34]);
		expect(levels.levels[0]?.run_ids).toEqual(series.points.filter((p) => (p.time_per_repetition_ns as number) < 160000).map((p) => p.run).sort((a, b) => {
			const ns = (id: string) => series.points.find((p) => p.run === id)?.time_per_repetition_ns as number;
			return ns(a) - ns(b);
		}));
		expect(levels.variance_explained).toBeGreaterThan(0.99);
		expect(levels.interleaved).toBe(true);
		expect(levels.severity).toBe("high");
		expect(levels.summary).toContain("sit at 2 levels of time per repetition");
		expect(levels.summary).toContain("The levels alternate from Run to Run");
	});

	test("three levels when there are three, and two when the third explains too little", () => {
		const next = sequence(8);
		const centers = [100000, 130000, 170000];
		const values = Array.from({ length: 24 }, (_, i) => (centers[i % 3] as number) * (1 + 0.004 * (next() - 0.5)));
		const tri = makeSeries({ benchmark: "hash", params: { algorithm: "sha256" }, runs: runsOf(values) });
		const found = of(findingsOf(tri), "multimodal_levels");
		expect(found).toHaveLength(1);
		expect(found[0]?.k).toBe(3);
		expect(found[0]?.levels.map((l) => l.runs)).toEqual([8, 8, 8]);
		expect(found[0]?.levels.map((l) => l.median_ns)).toEqual([0, 1, 2].map((j) => medianOf(values.filter((_, i) => i % 3 === j))));
		expect((found[0]?.variance_explained ?? 0) - (found[0]?.variance_explained_two ?? 0)).toBeGreaterThanOrEqual(0.12);
		// sha256 on m5.large, two levels 15% apart.
		const hash = makeSeries({ benchmark: "hash", params: { algorithm: "sha256", size_bytes: 64 }, runs: runsOf(Array.from({ length: 12 }, (_, i) => (i % 4 === 0 ? 600 : 520) * (1 + 0.002 * (next() - 0.5)))) });
		const two = of(findingsOf(hash), "multimodal_levels");
		expect(two.map((f) => [f.k, f.levels.map((l) => l.runs)])).toEqual([[2, [9, 3]]]);
	});

	test("not for a wide but even spread, not for bell-shaped noise, not for one stray Run", () => {
		const next = sequence(10);
		const even = Array.from({ length: 30 }, (_, i) => 100 + ((i * 17) % 30) * (100 / 29));
		const spread = makeSeries({ benchmark: "hash", runs: runsOf(even) });
		const bell = makeSeries({ benchmark: "hash", runs: runsOf(around(next, 1000, 0.3, 40)) });
		const stray = makeSeries({ benchmark: "hash", runs: runsOf([...around(next, 1000, 0.01, 15), 2000, ...around(next, 1000, 0.01, 10)]) });
		const file = findingsOf(spread, bell, stray);
		expect(of(file, "multimodal_levels")).toEqual([]);
	});

	test("the partition is the exact optimum over the sorted values", () => {
		const values = [1, 2, 3, 10, 11, 12, 30, 31];
		expect(partition(values, 3, 2)).toEqual({ starts: [3, 6], sse: 2 + 2 + 0.5 });
		expect(partition(values, 2, 2)?.starts).toEqual([6]);
		expect(partition([1, 2, 3], 2, 2)).toBeNull();
	});
});

describe("best_value", () => {
	function economics() {
		const series = [
			makeSeries({ benchmark: "memory_read", params: { path: "avx2", threads: 1 }, instanceType: "c6i.8xlarge", runs: [{ ns: 5e7, bytes: 20e9 }, { ns: 5e7, bytes: 20e9 }] }),
			makeSeries({ benchmark: "memory_read", params: { path: "avx2", threads: 1 }, instanceType: "m5.large", runs: [{ ns: 1e8, bytes: 10e9 }, { ns: 1e8, bytes: 10e9 }] }),
			makeSeries({ benchmark: "memory_read", params: { path: "avx2", threads: 1 }, instanceType: "i4i.2xlarge", runs: [{ ns: 7e7, bytes: 15e9 }, { ns: 7e7, bytes: 15e9 }] }),
			makeSeries({ benchmark: "memory_read", params: { path: "avx2", threads: 1 }, instanceType: "c8g.2xlarge", runs: [{ ns: 1e7, bytes: 90e9 }] }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, instanceType: "m5.large", runs: [{ ns: 250000 }] }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, instanceType: "i4i.2xlarge", runs: [{ ns: 125000 }] }),
			makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, instanceType: "m5.large", runs: [{ ns: 20 }] }),
		];
		// Each disk Series' Runs recorded their root volume, 8 GiB of gp3 at its included IOPS and throughput: priced with the instance.
		const root = { volume: { type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" as const }, reason: null };
		const evidence = { runs: Object.fromEntries(series.filter((one) => one.series.params.disk === "root_volume").flatMap((one) => one.points.map((point) => [point.run, root]))) };
		return { series, file: deriveEconomics({ runs: runsFile(series), prices: [loaded(V1_PATH, V1)], evidence }) };
	}

	test("the lowest price per GB/s of the instance types priced, the runner-up, the advantage and the citations", () => {
		const { series, file: priced } = economics();
		const file = derive({ runs: runsFile(series), economics: priced });
		const values = of(file, "best_value");
		expect(values.map((v) => [v.benchmark, v.metric])).toEqual([
			["memory_read", "usd_per_gb_s"],
			["disk_read_random", "usd_per_10k_iops"],
		]);
		const memory = values[0] as ValueFinding;
		expect(memory.leader.instance_type).toBe("m5.large");
		expect(memory.leader.value).toBe(0.096 / 10);
		expect(memory.runner_up.instance_type).toBe("i4i.2xlarge");
		expect(memory.runner_up.value).toBe(0.686 / 15);
		expect(memory.advantage).toBe(0.686 / 15 / (0.096 / 10));
		expect(memory.instance_types).toEqual(["c6i.8xlarge", "i4i.2xlarge", "m5.large"]);
		expect(memory.candidates).toBe(3);
		expect(memory.severity).toBe("high");
		expect(memory.leader.citations).toEqual([
			{ price_file: V1_PATH, sku: "8D49XP354UEYTHGM", rate_code: "8D49XP354UEYTHGM.JRTCKXETXF.6YS6EN2CT7", price_usd: 0.096, unit: "Hrs", rule: "ec2-instance-on-demand-linux" },
		]);
		expect(memory.leader).toMatchObject({ group_id: "A", series_run_count: 2, group_run_count: 2 });
		expect(memory.series_id).toBe(memory.leader.series_id);
		expect(file.by_series[memory.runner_up.series_id]).toContain(memory.id);
		expect(memory.summary).toBe(
			"memory_read (path=avx2, threads=1), static build. Of 3 priced instance types, m5.large has the lowest price per GB/s of sustained rate, per hour at $0.009600. That is 4.76 times less than i4i.2xlarge at $0.04573.",
		);
		const disk = values[1] as ValueFinding;
		expect(disk.leader.instance_type).toBe("m5.large");
		expect(disk.leader.value).toBeCloseTo((0.096 + (8 * 0.08) / 730) / 0.4, 14);
		expect(disk.runner_up.value).toBeCloseTo((0.686 + (8 * 0.08) / 730) / 0.8, 14);
	});

	test("the box's time per million operations, a fraction of a cent written in exponent form", () => {
		const series = [
			makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, instanceType: "m5.large", runs: [{ ns: 20 }] }),
			makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, instanceType: "c6i.8xlarge", runs: [{ ns: 10 }] }),
		];
		const priced = deriveEconomics({ runs: runsFile(series), prices: [loaded(V1_PATH, V1)] });
		const [value] = of(derive({ runs: runsFile(series), economics: priced }), "best_value");
		expect(value?.metric).toBe("compute_usd_per_1m_ops");
		expect(value?.leader.value).toBeCloseTo((0.096 / 3600) * 20e-9 * 1e6, 20);
		expect(value?.summary).toBe(
			"hash (algorithm=crc32), static build. Of 2 priced instance types, m5.large has the lowest cost of the box's time per million operations at $5.333e-7. That is 7.08 times less than c6i.8xlarge at $3.778e-6.",
		);
	});

	test("none without economics, and none for a benchmark priced on one instance type", () => {
		const { series } = economics();
		expect(of(derive({ runs: runsFile(series) }), "best_value")).toEqual([]);
		expect(of(derive({ runs: runsFile(series), economics: economics().file }), "best_value").some((v) => v.benchmark === "hash")).toBe(false);
	});
});

describe("the file", () => {
	function everything(): { series: SeriesDerivation[]; file: FindingsFile } {
		const next = sequence(11);
		const series = [
			makeSeries({ benchmark: "hash", params: { algorithm: "crc32", size_bytes: 64 }, runs: [...runsOf(around(next, 1000, 0.02, 8), "A"), ...runsOf(around(next, 850, 0.02, 8), "B")], facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } } }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume", dir: "/var/tmp/ledgermath/disk", timeout_ms: 5000 }, runs: runsOf([...around(next, 1000, 0.02, 20), ...around(next, 1400, 0.02, 4)]) }),
			makeSeries({ benchmark: "mutex", runs: runsOf(Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? 141000 : 184000) * (1 + 0.002 * (next() - 0.5)))) }),
			makeSeries({ benchmark: "memory_read", params: { path: "scalar" }, instanceType: "c6i.8xlarge", runs: [{ ns: 5e7, bytes: 20e9 }, { ns: 5e7, bytes: 20e9 }] }),
			makeSeries({ benchmark: "memory_read", params: { path: "scalar" }, instanceType: "m5.large", runs: [{ ns: 1e8, bytes: 10e9 }, { ns: 1e8, bytes: 10e9 }] }),
		];
		const priced = deriveEconomics({ runs: runsFile(series), prices: [loaded(V1_PATH, V1)] });
		return { series, file: derive({ runs: runsFile(series), economics: priced, others: [{ method: { name: "requests", version: 1 } }] }) };
	}

	test("ranked by severity, then kind, then size; every id 12 hex digits; the same bytes whatever order the Series come in", () => {
		const { series, file } = everything();
		expect(file.findings.map((f) => [f.severity, f.kind])).toEqual([
			["high", "cloud_drift"],
			["high", "multimodal_levels"],
			["high", "best_value"],
			["medium", "code_or_kernel_shift"],
		]);
		for (const finding of file.findings) expect(finding.id).toMatch(/^[0-9a-f]{12}$/);
		expect(new Set(file.findings.map((f) => f.id)).size).toBe(file.findings.length);
		const priced = deriveEconomics({ runs: runsFile([...series].reverse()), prices: [loaded(V1_PATH, V1)] });
		const again = derive({ runs: runsFile([...series].reverse()), economics: priced, others: [{ method: { name: "requests", version: 1 } }] });
		expect(serialize(again)).toBe(serialize(file));
		expect(file.inputs).toEqual([
			{ name: "economics", version: 1 },
			{ name: "requests", version: 1 },
			{ name: "runs", version: 1 },
		]);
		expect(file.method).toEqual({ name: "findings", version: 1 });
		expect(Object.keys(file.by_series)).toEqual(Object.keys(file.by_series).sort());
	});

	test("every finding of each kind holds every field its kind's part of the data API's schema requires, and no other: and lacking one, is refused", () => {
		const { file } = everything();
		expect([...new Set(file.findings.map((finding) => finding.kind))].sort()).toEqual(["best_value", "cloud_drift", "code_or_kernel_shift", "multimodal_levels"]);
		const closed = closeSchema(JSON.parse(readFileSync(join(ROOT, "schemas", "api", "v1", "series.schema.json"), "utf8"))) as { $schema: string; $defs: Record<string, unknown> };
		const validate = new Ajv2020({ strict: true, allErrors: true }).compile({ $schema: closed.$schema, $defs: closed.$defs, $ref: "#/$defs/finding" });
		for (const finding of file.findings) {
			// As the data API writes it: JSON, as findings v1 does.
			const written = JSON.parse(JSON.stringify(finding)) as Record<string, unknown>;
			expect({ kind: finding.kind, valid: validate(written), errors: validate.errors ?? null }).toEqual({ kind: finding.kind, valid: true, errors: null });
			const required = { code_or_kernel_shift: "before", cloud_drift: "baseline", multimodal_levels: "levels", best_value: "leader" }[finding.kind];
			const { [required]: _dropped, ...lacking } = written;
			expect({ kind: finding.kind, valid: validate(lacking) }).toEqual({ kind: finding.kind, valid: false });
			expect({ kind: finding.kind, valid: validate({ ...written, made_up: 1 }) }).toEqual({ kind: finding.kind, valid: false });
		}
	});

	test("every summary and definition names nothing a reader of the data alone cannot fetch, and no path a param holds", () => {
		const { file } = everything();
		const rules = wordRules(ROOT);
		const texts = [...file.findings.map((f) => [`finding ${f.kind}`, f.summary] as const), ...Object.entries(DEFINITIONS).map(([name, text]) => [`definition ${name}`, text] as const)];
		const problems = texts.flatMap(([where, text]) => rules.referencesIn(text).map((found) => `${where}: ${found.kind}: ${found.text}`));
		expect(problems).toEqual([]);
		for (const finding of file.findings) {
			expect(finding.summary).not.toContain("/var/tmp");
			expect(finding.summary).not.toContain("timeout_ms");
			expect(finding.summary).not.toContain("`");
		}
		const drift = of(file, "cloud_drift")[0] as DriftFinding;
		expect(drift.summary.startsWith("disk_read_random (disk=root_volume), static build, on m5.large in zone use2-az3. The newest 4 Runs of group A are")).toBe(true);
	});

	test("a param, service or instance type that would name an option, an issue, a section, a file or a README is left out of a summary, which still passes the published words' rules", () => {
		const next = sequence(17);
		const rules = wordRules(ROOT);
		const params = { mode: "test:--quick", pr: 5, section: 2, notes: "x:readme", path: "scalar" };
		const drifting = (instanceType: string) => makeSeries({ benchmark: "hash", params, service: "dev-log", instanceType, runs: runsOf([...around(next, 1000, 0.02, 20), ...around(next, 1150, 0.02, 4)]) });
		const fast = makeSeries({ benchmark: "hash", params, instanceType: "c6i.8xlarge", runs: runsOf([...around(next, 100, 0.02, 3)]) });
		const slow = makeSeries({ benchmark: "hash", params, instanceType: "m5.large", runs: runsOf([...around(next, 900, 0.02, 3)]) });
		const series = [drifting("--quick"), drifting("bun.lock"), fast, slow];
		const priced = deriveEconomics({ runs: runsFile(series), prices: [loaded(V1_PATH, V1)] });
		const file = derive({ runs: runsFile(series), economics: priced });
		const drifts = of(file, "cloud_drift");
		expect(drifts).toHaveLength(2);
		for (const drift of drifts) expect(drift.summary.startsWith("hash (path=scalar), static build, on an unknown instance type in zone use2-az3. The newest 4 Runs of group A are")).toBe(true);
		expect(of(file, "best_value")[0]?.summary.startsWith("hash (path=scalar), static build. Of 2 priced instance types, ")).toBe(true);
		for (const finding of file.findings) {
			expect({ kind: finding.kind, found: rules.referencesIn(finding.summary) }).toEqual({ kind: finding.kind, found: [] });
			for (const word of ["--quick", "test:", "pr 5", "section 2", "readme", "dev-log", "bun.lock"]) expect({ kind: finding.kind, word, holds: finding.summary.includes(word) }).toEqual({ kind: finding.kind, word, holds: false });
		}
	});
});
