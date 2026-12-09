/**
 * Method findings v2: full-timeline dated findings (`started_at`, `ended_at` on
 * every finding) across all six kinds (`code_or_kernel_shift`, `cloud_step`,
 * `cloud_drift`, `transient_spike`, interleaved `multimodal_levels`, and
 * `best_value`), strict guards against interleaved/noisy/ongoing false
 * positives, stability as new Runs accumulate, closed JSON Schema validation,
 * and published-word hygiene.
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
	type FindingsV2File,
	KINDS,
	type LevelsFinding,
	METHOD,
	serialize,
	type ShiftFinding,
	type SpikeFinding,
	type StepFinding,
	type ValueFinding,
} from "../methods/findings/v2";
import { detectCloudStep, detectLevels, detectTransientSpikes, episodesPerLabel, isTrulyInterleaved } from "../methods/findings/v2/detect";
import type { ParamValue } from "../methods/run";
import type { DerivationsFile as OpsFile, SeriesDerivation as OpsSeries } from "../methods/ops/v1";
import { percentile } from "../methods/runs/v1/numbers";
import type { DerivationsFile, Group, Point, SeriesDerivation, Stat } from "../methods/runs/v1/output";
import { seriesIdentity } from "../methods/series";
import { closeSchema } from "../scripts/lib/api-check";
import { wordRules } from "../scripts/lib/published-words";

const ROOT = join(import.meta.dir, "..");
const V1_PATH = "prices/2026/11/11/aws.json";
const V1: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/repository", V1_PATH), "utf8"));
const loaded = (path: string, file: PriceFileLike): LoadedPriceFile => ({
	path,
	file,
	sha256: sha256Of(new TextEncoder().encode(JSON.stringify(file))),
});

type Facts = Record<string, string | number | null>;
const FACTS: Facts = {
	binary: "sha256:b1",
	runner: "sha256:r1",
	samples: 10,
	image: "ami-1",
	cpuid: "c1",
	lscpu: "l1",
	sys_cpu: "s1",
	kernel: "k1",
	process: "p1",
	packages: "pk1",
};

interface RunSpec {
	group?: string;
	ns: number | null;
	bytes?: number;
	startedAt?: string;
}

interface SeriesSpec {
	benchmark: string;
	params?: Record<string, ParamValue>;
	instanceType?: string;
	service?: string | null;
	runs: RunSpec[];
	facts?: Record<string, Facts>;
	startDay?: number;
}

function stat(points: readonly Point[], value: (point: Point) => number | null): Stat | null {
	const used = points.filter((point) => point.counted && value(point) !== null);
	if (used.length === 0) return null;
	const values = used.map((point) => value(point) as number);
	return {
		count: used.length,
		runs: used.map((point) => point.run),
		p5: percentile(values, 5),
		p50: percentile(values, 50),
		p95: percentile(values, 95),
	};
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
	const baseMs = Date.UTC(2026, 10, spec.startDay ?? 1, 0, 0, 0);
	const points: Point[] = spec.runs.map((run, i) => ({
		run: `s${series}r${String(i).padStart(3, "0")}`,
		path: `runs/2026/11/20/s${series}r${i}.json`,
		started_at: run.startedAt ?? new Date(baseMs + i * 6 * 3_600_000).toISOString(),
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
			percentiles: {
				time_per_repetition_ns: stat(members, (p) => p.time_per_repetition_ns),
				bytes_per_second: stat(members, (p) => p.bytes_per_second),
			},
		};
	});
	return {
		method: { name: "runs", version: 1 },
		series: identity,
		runs: points.map((point) => ({ id: point.run, path: point.path, sha256: "0".repeat(64) })),
		points,
		percentiles: {
			time_per_repetition_ns: stat(points, (p) => p.time_per_repetition_ns),
			bytes_per_second: stat(points, (p) => p.bytes_per_second),
		},
		groups,
		differed: [],
		sections: [],
	};
}

function runsFile(derivations: SeriesDerivation[]): DerivationsFile {
	const starts = derivations.flatMap((d) => d.points.map((p) => p.started_at)).sort();
	return {
		schema: "ledgermath.derivations/1",
		method: { name: "runs", version: 1 },
		definitions: {},
		split_on: [],
		left_out: [],
		not_split_on: [],
		runs_read: derivations.reduce((sum, d) => sum + d.runs.length, 0),
		unreadable: [],
		newest_run_started_at: starts.at(-1) ?? null,
		derivations,
	};
}

describe("Method findings v2: interleaving helper", () => {
	test("distinguishes contiguous step, recovered spike, and truly interleaved levels", () => {
		// Contiguous step [0,0,0,0,1,1,1,1]: each label has 1 episode -> NOT interleaved.
		expect(episodesPerLabel([0, 0, 0, 0, 1, 1, 1, 1])).toEqual([1, 1]);
		expect(isTrulyInterleaved([0, 0, 0, 0, 1, 1, 1, 1])).toBe(false);

		// Recovered spike [0,0,0,1,1,0,0,0]: label 0 has 2 episodes, label 1 has 1 -> NOT interleaved.
		expect(episodesPerLabel([0, 0, 0, 1, 1, 0, 0, 0])).toEqual([2, 1]);
		expect(isTrulyInterleaved([0, 0, 0, 1, 1, 0, 0, 0])).toBe(false);

		// Truly interleaved [0,1,0,1,0,1]: both labels have >= 2 episodes -> interleaved.
		expect(episodesPerLabel([0, 1, 0, 1, 0, 1])).toEqual([3, 3]);
		expect(isTrulyInterleaved([0, 1, 0, 1, 0, 1])).toBe(true);
	});
});

describe("Method findings v2: code_or_kernel_shift", () => {
	test("dates the shift to the after Group's span and handles A -> B -> A rollback cleanly", () => {
		const runs: RunSpec[] = [
			// Initial A regime
			{ group: "A", ns: 100 },
			{ group: "A", ns: 101 },
			{ group: "A", ns: 99 },
			{ group: "A", ns: 100 },
			// Rollout B (slower by 50%)
			{ group: "B", ns: 150 },
			{ group: "B", ns: 151 },
			{ group: "B", ns: 149 },
			{ group: "B", ns: 150 },
			// Rollback to A
			{ group: "A", ns: 100 },
			{ group: "A", ns: 101 },
			{ group: "A", ns: 99 },
		];
		const s = makeSeries({
			benchmark: "hash",
			params: { algorithm: "sha256" },
			runs,
			facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } },
		});
		const out = derive({ runs: runsFile([s]) });
		const shifts = out.findings.filter((f): f is ShiftFinding => f.kind === "code_or_kernel_shift");
		expect(shifts.length).toBe(1);
		const shift = shifts[0] as ShiftFinding;
		expect(shift.direction).toBe("slower");
		expect(shift.before.group).toBe("A");
		expect(shift.after.group).toBe("B");
		expect(shift.started_at).toBe(s.points[4]!.started_at);
		expect(shift.ended_at).toBe(s.points[7]!.started_at);
		expect(shift.after.first_run_started_at).toBe(s.points[4]!.started_at);
		expect(shift.after.newest_run_started_at).toBe(s.points[7]!.started_at);
		expect(shift.before.first_run_started_at).toBe(s.points[0]!.started_at);
		expect(shift.before.newest_run_started_at).toBe(s.points[10]!.started_at);
	});
});

describe("Method findings v2: cloud_step", () => {
	test("detects a permanent 2x slowdown mid-Group, stays detected permanently with stable ID, never demoted to info, and suppresses cloud_drift and multimodal_levels", () => {
		const before = [100, 101, 99, 100, 102, 98, 100, 101];
		const afterShort = [200, 202, 198, 201, 199];
		const afterLong = Array.from({ length: 24 }, (_, i) => 200 + ((i % 3) - 1));

		const sShort = makeSeries({
			benchmark: "memory_read",
			runs: [...before, ...afterShort].map((ns) => ({ ns })),
		});
		const outShort = derive({ runs: runsFile([sShort]) });
		const stepsShort = outShort.findings.filter((f): f is StepFinding => f.kind === "cloud_step");
		expect(stepsShort.length).toBe(1);
		const stepShort = stepsShort[0] as StepFinding;
		expect(stepShort.direction).toBe("slower");
		expect(stepShort.severity).toBe("high");
		expect(stepShort.pct_change).toBeCloseTo(100, 0);
		expect(stepShort.started_at).toBe(sShort.points[before.length]!.started_at);
		expect(stepShort.ended_at).toBe(sShort.points[sShort.points.length - 1]!.started_at);
		expect(stepShort.before.runs).toBe(before.length);
		expect(stepShort.after.runs).toBe(afterShort.length);
		expect(outShort.findings.some((f) => f.kind === "cloud_drift")).toBe(false);
		expect(outShort.findings.some((f) => f.kind === "multimodal_levels")).toBe(false);

		// Add 19 more post-step Runs (24 post-step Runs total, ~6 days later): step stays detected with the exact same ID!
		const sLong: SeriesDerivation = {
			...sShort,
			points: [...before, ...afterLong].map((ns, i) => ({
				run: i < sShort.points.length ? sShort.points[i]!.run : `sExtra${String(i).padStart(3, "0")}`,
				path: `runs/2026/11/20/extra${i}.json`,
				started_at: new Date(Date.UTC(2026, 10, 1) + i * 6 * 3_600_000).toISOString(),
				boot: `boot-${i}`,
				group: "A",
				counted: true,
				failure: null,
				samples: [],
				time_per_repetition_ns: ns,
				bytes_per_repetition: null,
				bytes_per_second: null,
			})),
		};
		sLong.runs = sLong.points.map((p) => ({ id: p.run, path: p.path, sha256: "0".repeat(64) }));
		sLong.groups = [{ id: "A", facts: FACTS, runs: sLong.points.map((p) => p.run), percentiles: { time_per_repetition_ns: stat(sLong.points, (p) => p.time_per_repetition_ns), bytes_per_second: null } }];

		const outLong = derive({ runs: runsFile([sLong]) });
		const stepsLong = outLong.findings.filter((f): f is StepFinding => f.kind === "cloud_step");
		expect(stepsLong.length).toBe(1);
		const stepLong = stepsLong[0] as StepFinding;
		expect(stepLong.id).toBe(stepShort.id); // Stable ID anchored at change_run!
		expect(stepLong.severity).toBe("high"); // Never demoted to info!
		expect(stepLong.after.runs).toBe(afterLong.length);
		expect(stepLong.started_at).toBe(sLong.points[before.length]!.started_at);
		expect(stepLong.ended_at).toBe(sLong.points[sLong.points.length - 1]!.started_at);
		expect(outLong.findings.some((f) => f.kind === "cloud_drift")).toBe(false);
		expect(outLong.findings.some((f) => f.kind === "multimodal_levels")).toBe(false);
	});

	test("detects a permanent speedup (faster direction) with medium severity for a 15% improvement", () => {
		const runs = [100, 101, 99, 100, 100, 101, 85, 84, 86, 85, 85, 84].map((ns) => ({ ns }));
		const s = makeSeries({ benchmark: "disk_read", runs });
		const out = derive({ runs: runsFile([s]) });
		const steps = out.findings.filter((f): f is StepFinding => f.kind === "cloud_step");
		expect(steps.length).toBe(1);
		expect(steps[0]!.direction).toBe("faster");
		expect(steps[0]!.severity).toBe("medium");
		expect(steps[0]!.pct_change).toBeLessThan(-10);
	});
});

describe("Method findings v2: transient_spike", () => {
	test("detects a recovered multi-Run burst (Black Friday congestion day) with exact started_at/ended_at", () => {
		// 6 normal runs -> 4 spike runs (~2x slower) -> 6 normal runs
		const values = [100, 101, 99, 100, 102, 98, 210, 225, 215, 205, 100, 99, 101, 100, 98, 102];
		const s = makeSeries({ benchmark: "http_get", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		const spikes = out.findings.filter((f): f is SpikeFinding => f.kind === "transient_spike");
		expect(spikes.length).toBe(1);
		const spike = spikes[0] as SpikeFinding;
		expect(spike.direction).toBe("slower");
		expect(spike.severity).toBe("high");
		expect(spike.spike.runs).toBe(4);
		expect(spike.spike.run_ids).toEqual([s.points[6]!.run, s.points[7]!.run, s.points[8]!.run, s.points[9]!.run]);
		expect(spike.started_at).toBe(s.points[6]!.started_at);
		expect(spike.ended_at).toBe(s.points[9]!.started_at);
		expect(spike.baseline.runs).toBe(12);
		expect(spike.z_score).toBeGreaterThanOrEqual(3);
		expect(spike.robust_z_score).toBeGreaterThanOrEqual(4);
		expect(out.findings.some((f) => f.kind === "cloud_step")).toBe(false);
		expect(out.findings.some((f) => f.kind === "multimodal_levels")).toBe(false);
	});

	test("detects a recovered single-Run spike", () => {
		const values = [100, 101, 99, 100, 101, 180, 100, 99, 101, 100];
		const s = makeSeries({ benchmark: "net_rtt", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		const spikes = out.findings.filter((f): f is SpikeFinding => f.kind === "transient_spike");
		expect(spikes.length).toBe(1);
		expect(spikes[0]!.spike.runs).toBe(1);
		expect(spikes[0]!.started_at).toBe(s.points[5]!.started_at);
		expect(spikes[0]!.ended_at).toBe(s.points[5]!.started_at);
	});

	test("does NOT fire on an ongoing tail shift without recovery", () => {
		const values = [100, 101, 99, 100, 102, 98, 100, 101, 150, 152];
		const obs = values.map((ns, i) => ({
			run: `r${i}`,
			ns,
			started_at: new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString(),
		}));
		expect(detectTransientSpikes(obs)).toEqual([]);
	});

	test("does NOT fire on a noisy baseline (high CV)", () => {
		// Baseline fluctuates widely between 50 and 150 (CV > 0.25)
		const values = [50, 140, 60, 150, 55, 145, 220, 60, 140, 50, 150, 55];
		const obs = values.map((ns, i) => ({
			run: `r${i}`,
			ns,
			started_at: new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString(),
		}));
		expect(detectTransientSpikes(obs)).toEqual([]);
	});

	test("two recovered 3-Run bursts in a long Group fire two transient_spikes (NOT multimodal_levels)", () => {
		const values = [
			...Array(18).fill(0).map((_, i) => 100 + (i % 3) - 1),
			180, 182, 179, // burst 1 (e.g. Black Friday)
			...Array(18).fill(0).map((_, i) => 100 + (i % 3) - 1),
			185, 183, 181, // burst 2 (e.g. Cyber Monday)
			...Array(18).fill(0).map((_, i) => 100 + (i % 3) - 1),
		];
		const s = makeSeries({ benchmark: "http_get", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		expect(out.findings.some((f) => f.kind === "multimodal_levels")).toBe(false);
		const spikes = out.findings.filter((f): f is SpikeFinding => f.kind === "transient_spike");
		expect(spikes.length).toBe(2);
	});

	test("does NOT accept an opposite-direction anomaly as a normal recovery flank", () => {
		// Spike at index 6 (200) followed immediately by an extreme dip at index 7 (20)
		const values = [100, 101, 99, 100, 101, 99, 200, 20, 100, 101, 99, 100];
		const obs = values.map((ns, i) => ({
			run: `r${i}`,
			ns,
			started_at: new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString(),
		}));
		expect(detectTransientSpikes(obs)).toEqual([]);
	});
});

describe("Method findings v2: interleaved multimodal_levels", () => {
	test("fires on truly interleaved levels (interleaved === true) and suppresses cloud_step, transient_spike, and cloud_drift", () => {
		// Alternating fast/slow hosts across boots: 100 vs 200
		const values = [100, 200, 101, 199, 99, 201, 100, 200, 102, 198, 98, 202];
		const s = makeSeries({ benchmark: "memory_write", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		const levels = out.findings.filter((f): f is LevelsFinding => f.kind === "multimodal_levels");
		expect(levels.length).toBe(1);
		const level = levels[0] as LevelsFinding;
		expect(level.interleaved).toBe(true);
		expect(level.levels.length).toBe(2);
		expect(level.started_at).toBe(s.points[0]!.started_at);
		expect(level.ended_at).toBe(s.points[s.points.length - 1]!.started_at);
		expect(out.findings.some((f) => f.kind === "cloud_step")).toBe(false);
		expect(out.findings.some((f) => f.kind === "transient_spike")).toBe(false);
		expect(out.findings.some((f) => f.kind === "cloud_drift")).toBe(false);
	});

	test("does NOT fire multimodal_levels on a contiguous step (detectLevels returns null)", () => {
		const values = [100, 101, 99, 100, 102, 98, 200, 201, 199, 200, 202, 198];
		const obs = values.map((ns, i) => ({
			run: `r${i}`,
			ns,
			started_at: new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString(),
		}));
		expect(detectLevels(obs)).toBeNull();
		expect(detectCloudStep(obs)).not.toBeNull();
	});

	test("cloud_step survives a single late stray outlier on a clean 40% permanent step", () => {
		const before = Array(15).fill(0).map((_, i) => 100 + (i % 3) - 1);
		const after = Array(15).fill(0).map((_, i) => (i === 10 ? 110 : 140 + (i % 3) - 1));
		const values = [...before, ...after];
		const s = makeSeries({ benchmark: "disk_read_random", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		const steps = out.findings.filter((f): f is StepFinding => f.kind === "cloud_step");
		expect(steps.length).toBe(1);
		expect(steps[0]!.direction).toBe("slower");
		expect(steps[0]!.pct_change).toBeCloseTo(40, 0);
	});
});

describe("Method findings v2: cloud_drift", () => {
	test("fires on a recent tail shift (7% slower, below cloud_step's 10% threshold) when neither cloud_step nor multimodal_levels explains the Group", () => {
		// 10 steady baseline Runs (~100) + 6 recent 7% slower Runs (~107) -> below cloud_step's 10% threshold, unrecovered (not transient_spike)
		const values = [100, 101, 99, 100, 101, 99, 100, 101, 99, 100, 107, 108, 106, 107, 108, 106];
		const s = makeSeries({ benchmark: "syscall", runs: values.map((ns) => ({ ns })) });
		const out = derive({ runs: runsFile([s]) });
		const drifts = out.findings.filter((f): f is DriftFinding => f.kind === "cloud_drift");
		expect(drifts.length).toBe(1);
		const drift = drifts[0] as DriftFinding;
		expect(drift.direction).toBe("slower");
		expect(drift.recent.runs).toBe(4);
		expect(drift.started_at).toBe(s.points[12]!.started_at);
		expect(drift.ended_at).toBe(s.points[15]!.started_at);
		expect(drift.recent.run_ids).toEqual(s.points.slice(12).map((p) => p.run));
		expect(out.findings.some((f) => f.kind === "cloud_step")).toBe(false);
		expect(out.findings.some((f) => f.kind === "transient_spike")).toBe(false);
	});
});

describe("Method findings v2: best_value, determinism, closed schema, and word hygiene", () => {
	test("dates best_value from compared Series' newest Runs, validates against closed findings-v2.schema.json, and is deterministic & word-clean", () => {
		const s1 = makeSeries({
			benchmark: "memory_read",
			instanceType: "m5.large",
			runs: [
				{ ns: 100, bytes: 10_000_000_000 },
				{ ns: 100, bytes: 10_000_000_000 },
				{ ns: 100, bytes: 10_000_000_000 },
			],
		});
		const s2 = makeSeries({
			benchmark: "memory_read",
			instanceType: "c6i.8xlarge",
			startDay: 5,
			runs: [
				{ ns: 20, bytes: 120_000_000_000 },
				{ ns: 20, bytes: 120_000_000_000 },
				{ ns: 20, bytes: 120_000_000_000 },
			],
		});
		// Include a shift, a step, a spike, an interleaved multimodal, and a drift in one derivation!
		const sStep = makeSeries({ benchmark: "sort", runs: [100, 101, 99, 100, 100, 180, 182, 178, 180, 181].map((ns) => ({ ns })) });
		const sSpike = makeSeries({ benchmark: "net_rtt", runs: [100, 101, 99, 100, 100, 99, 240, 250, 100, 101, 99, 100].map((ns) => ({ ns })) });
		const sMulti = makeSeries({ benchmark: "mutex", runs: [100, 200, 101, 199, 99, 201, 100, 200, 102, 198].map((ns) => ({ ns })) });
		const sDrift = makeSeries({ benchmark: "syscall", runs: [100, 101, 99, 100, 101, 99, 100, 101, 99, 100, 107, 108, 106, 107, 108, 106].map((ns) => ({ ns })) });
		const sShift = makeSeries({
			benchmark: "hash",
			runs: [
				{ group: "A", ns: 100 },
				{ group: "A", ns: 101 },
				{ group: "A", ns: 99 },
				{ group: "B", ns: 140 },
				{ group: "B", ns: 141 },
				{ group: "B", ns: 139 },
			],
			facts: { A: FACTS, B: { ...FACTS, kernel: "k2" } },
		});

		const runs = runsFile([s1, s2, sStep, sSpike, sMulti, sDrift, sShift]);
		const economics = deriveEconomics({ runs, prices: [loaded(V1_PATH, V1)] });

		const out1 = derive({ runs, economics });
		const out2 = derive({ runs, economics });
		expect(serialize(out1)).toBe(serialize(out2));
		expect(out1.method).toEqual(METHOD);

		// Every one of the 6 kinds is present!
		const presentKinds = new Set(out1.findings.map((f) => f.kind));
		for (const kind of KINDS) expect(presentKinds.has(kind)).toBe(true);

		// Every finding carries valid ISO-8601 started_at <= ended_at and a 12-hex id.
		for (const f of out1.findings) {
			expect(f.id).toMatch(/^[0-9a-f]{12}$/);
			expect(Date.parse(f.started_at)).not.toBeNaN();
			expect(Date.parse(f.ended_at)).not.toBeNaN();
			expect(Date.parse(f.started_at)).toBeLessThanOrEqual(Date.parse(f.ended_at));
		}

		// best_value carries timestamps derived from compared Series' newest Runs.
		const values = out1.findings.filter((f): f is ValueFinding => f.kind === "best_value");
		expect(values.length).toBeGreaterThanOrEqual(1);
		const val = values[0] as ValueFinding;
		expect(val.started_at).toBe(s1.points[2]!.started_at);
		expect(val.ended_at).toBe(s2.points[2]!.started_at);

		// Validate as API v1/findings-v2.json against closed schemas/api/v1/findings-v2.schema.json!
		const rawSchema = JSON.parse(readFileSync(join(ROOT, "schemas/api/v1/findings-v2.schema.json"), "utf8"));
		const ajv = new Ajv2020({ strict: true, allErrors: true });
		const validate = ajv.compile(closeSchema(rawSchema));
		const apiDoc = {
			schema: "ledgermath.api.findings/2",
			schema_url: "https://api.ledgermath.com/v1/schemas/findings-v2.schema.json",
			index: "https://api.ledgermath.com/v1/index.json",
			url: "https://api.ledgermath.com/v1/findings-v2.json",
			method: out1.method,
			definitions: out1.definitions,
			thresholds: out1.thresholds,
			inputs: out1.inputs,
			count: out1.findings.length,
			left_out: 0,
			by_severity: {
				high: out1.findings.filter((f) => f.severity === "high").length,
				medium: out1.findings.filter((f) => f.severity === "medium").length,
				info: out1.findings.filter((f) => f.severity === "info").length,
			},
			by_kind: Object.fromEntries(KINDS.map((k) => [k, out1.findings.filter((f) => f.kind === k).length])),
			findings: out1.findings.map((f) => ({
				...f,
				url: `https://api.ledgermath.com/v1/series/${f.series_id}.json`,
			})),
		};
		expect(validate(apiDoc)).toBe(true);

		// Word hygiene: neither DEFINITIONS nor any generated summary references repo internals.
		const { referencesIn } = wordRules(ROOT);
		for (const [key, text] of Object.entries(DEFINITIONS)) {
			expect([key, referencesIn(text)]).toEqual([key, []]);
		}
		for (const f of out1.findings) {
			expect([f.kind, referencesIn(f.summary)]).toEqual([f.kind, []]);
		}
	});

	test("observes ops_v1 exit-4 throughput Runs for timeline detectors (cloud_step) and best_value", () => {
		const bytesPerRep = 16_777_216;
		// 12 runs all exited 4 (runs_v1 uncounted), with a clean 2x throughput drop mid-group in ops_v1:
		const beforeRates = [2.0e9, 2.01e9, 1.99e9, 2.0e9, 2.02e9, 1.98e9];
		const afterRates = [1.0e9, 1.01e9, 0.99e9, 1.0e9, 1.01e9, 0.99e9];
		const allRates = [...beforeRates, ...afterRates];

		const sFast = makeSeries({
			benchmark: "s3_put_throughput",
			params: { mode: "put", object_bytes: bytesPerRep, concurrency: 64 },
			instanceType: "c6i.8xlarge",
			service: "s3_express",
			runs: allRates.map(() => ({ ns: null })),
		});
		const sSlow = makeSeries({
			benchmark: "s3_put_throughput",
			params: { mode: "put", object_bytes: bytesPerRep, concurrency: 64 },
			instanceType: "m5.large",
			service: "s3_express",
			runs: [1, 2, 3].map(() => ({ ns: null })),
		});

		const toOps = (series: SeriesDerivation, rates: number[]): OpsSeries => {
			const points = series.points.map((point, i) => ({
				run: point.run,
				path: point.path,
				started_at: point.started_at,
				boot: point.boot,
				group: point.group,
				counted: true,
				failure: null,
				exit_code: 4,
				counted_samples: 3,
				metrics: {},
				bytes_per_repetition: bytesPerRep,
				bytes_per_second: rates[i]!,
			}));
			const sorted = [...rates].sort((a, b) => a - b);
			const bps = { runs: sorted.length, min: sorted[0]!, p50: percentile(sorted, 50), max: sorted[sorted.length - 1]! };
			return {
				method: { name: "ops", version: 1 },
				series: series.series,
				runs: series.runs,
				points,
				pool: { runs: points.length, metrics: {}, bytes_per_second: bps },
				groups: [{ id: "A", facts: FACTS, runs: points.map((p) => p.run), pool: { runs: points.length, metrics: {}, bytes_per_second: bps } }],
			};
		};
		const opsFile: OpsFile = {
			schema: "ledgermath.derivations/1",
			method: { name: "ops", version: 1 },
			definitions: {},
			percentiles: [],
			histogram: { bins_per_doubling: 64, exact_below_ns: 128, precision: 0.015625, definition: "" },
			split_on: [],
			left_out: [],
			runs_read: sFast.runs.length + sSlow.runs.length,
			unreadable: [],
			derivations: [toOps(sFast, allRates), toOps(sSlow, [0.2e9, 0.2e9, 0.2e9])],
		};
		const runs = runsFile([sFast, sSlow]);
		const economics = deriveEconomics({ runs, prices: [loaded(V1_PATH, V1)], ops: opsFile });

		// Without ops, neither cloud_step nor best_value can fire on all-exit-4 runs.
		const econNoOps = deriveEconomics({ runs, prices: [loaded(V1_PATH, V1)] });
		expect(derive({ runs, economics: econNoOps }).findings).toEqual([]);

		// With ops + ops-aware economics, BOTH cloud_step and best_value fire cleanly!
		const out = derive({ runs, ops: opsFile, economics });
		const steps = out.findings.filter((f): f is StepFinding => f.kind === "cloud_step");
		expect(steps.length).toBe(1);
		expect(steps[0]!.series_id).toBe(sFast.series.id);
		expect(steps[0]!.direction).toBe("slower");
		expect(steps[0]!.pct_change).toBeCloseTo(100, 0);
		expect(steps[0]!.started_at).toBe(sFast.points[6]!.started_at);

		const values = out.findings.filter((f): f is ValueFinding => f.kind === "best_value");
		expect(values.length).toBe(1);
		expect(values[0]!.metric).toBe("usd_per_gb_s");
		expect(values[0]!.instance_types).toEqual(["c6i.8xlarge", "m5.large"]);
		expect(out.inputs).toContainEqual({ name: "ops", version: 1 });
	});

	test("mixed exit-0 and exit-4 Runs with identical even-sample measurements do not trigger a false cloud_step", () => {
		// Two 1-second samples completing 100 and 400 1-MiB objects:
		// runs v1 median time is (10ms + 2.5ms) / 2 = 6.25 ms, while inverted median throughput (250 obj/s) is 4.0 ms.
		// Using ops v1's equivalent time consistently across both exit-0 and exit-4 Runs prevents a false 36% step.
		const bytesPerRep = 1_048_576;
		const runsV1TimeNs = 6_250_000; // 6.25 ms
		const opsBps = 250 * bytesPerRep; // inverted = 4.0 ms
		const mixed = makeSeries({
			benchmark: "s3_put_throughput",
			params: { mode: "put", object_bytes: bytesPerRep, concurrency: 64 },
			instanceType: "c6i.8xlarge",
			service: "s3_express",
			runs: [
				...Array.from({ length: 6 }, () => ({ ns: runsV1TimeNs, bytes: opsBps })),
				...Array.from({ length: 6 }, () => ({ ns: null })),
			],
		});
		const opsPoints = mixed.points.map((point, i) => ({
			run: point.run,
			path: point.path,
			started_at: point.started_at,
			boot: point.boot,
			group: point.group,
			counted: true,
			failure: null,
			exit_code: i < 6 ? 0 : 4,
			counted_samples: 2,
			metrics: {},
			bytes_per_repetition: bytesPerRep,
			bytes_per_second: opsBps,
		}));
		const bpsStat = { runs: 12, min: opsBps, p50: opsBps, max: opsBps };
		const opsFile: OpsFile = {
			schema: "ledgermath.derivations/1",
			method: { name: "ops", version: 1 },
			definitions: {},
			percentiles: [],
			histogram: { bins_per_doubling: 64, exact_below_ns: 128, precision: 0.015625, definition: "" },
			split_on: [],
			left_out: [],
			runs_read: mixed.runs.length,
			unreadable: [],
			derivations: [
				{
					method: { name: "ops", version: 1 },
					series: mixed.series,
					runs: mixed.runs,
					points: opsPoints,
					pool: { runs: 12, metrics: {}, bytes_per_second: bpsStat },
					groups: [{ id: "A", facts: FACTS, runs: opsPoints.map((p) => p.run), pool: { runs: 12, metrics: {}, bytes_per_second: bpsStat } }],
				},
			],
		};
		const runs = runsFile([mixed]);
		const economics = deriveEconomics({ runs, prices: [loaded(V1_PATH, V1)], ops: opsFile });
		const out = derive({ runs, ops: opsFile, economics });
		expect(out.findings).toEqual([]);
	});
});
