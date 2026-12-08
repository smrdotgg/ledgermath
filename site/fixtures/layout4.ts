// A layout 4 tree for the site's tests, made from the fixture tree (./tree, layout 3): the four
// sliding-window catalogs (v1/windows/<window>.json, linked from the table of contents with their
// sha256 and size), Method findings v2's list (v1/findings-v2.json: one finding of every kind, each
// dated, one of them older than 30 days), and a Series file for every Series a drawer opens, each
// with its Groups (their split facts), its windows with their by_group figures, its findings and,
// for one Series, Runs whose Group goes A → B → A.
//
// Made up from the fixture's real rows, so no page publishes them: for the tests of src/data/windows.ts,
// of the build and of `bun run check` on a layout 4 tree (src/data/windows.test.ts, scripts/windows.test.ts).
//
//     bun fixtures/layout4.ts OUT     writes the tree into OUT (a new directory)

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { drawerFiles, SERIES_SCHEMA } from "../src/data/drawers";
import { readTree, type SeriesRow } from "../src/data/tree";

export const FIXTURE_TREE = join(import.meta.dir, "tree");
const BASE = "https://api.ledgermath.com/";
export const WINDOWS = ["1d", "7d", "30d", "365d"] as const;
type W = (typeof WINDOWS)[number];
const DAY = 86_400_000;

type Loose = Record<string, any>;

/** When the windows end: the fixture's newest Run. */
export const GENERATED_AT = "2026-11-19T17:07:23.182448102Z";
const END_MS = Date.parse(GENERATED_AT);
const LENGTH: Record<W, number> = { "1d": 1, "7d": 7, "30d": 30, "365d": 365 };
const startOf = (w: W) => {
	const d = new Date(END_MS - LENGTH[w] * DAY).toISOString();
	return `${d.slice(0, 19)}.182448102Z`;
};
const at = (days: number) => `${new Date(END_MS - days * DAY).toISOString().slice(0, 19)}.000000000Z`;

/** The Groups of a row: as many IDs as runs v1 counts. */
const groupIds = (row: SeriesRow) => ["A", "B", "C", "D"].slice(0, Math.max(1, Number((row.derivations.runs_v1 as Loose | undefined)?.groups ?? 1)));

/** The Series the tests pick by what they measure. */
export function picks(rows: readonly SeriesRow[]) {
	const find = (benchmark: string, type: string, params: Loose = {}) => {
		const row = rows.find((r) => r.benchmark === benchmark && r.build === "static" && r.target.instance_type === type && Object.entries(params).every(([k, v]) => r.params[k] === v));
		if (!row) throw new Error(`the fixture tree has no ${benchmark} on ${type}`);
		return row;
	};
	return {
		/** A cloud step, Runs A → B → A. */
		step: find("hash", "c8i.2xlarge", { algorithm: "sha256", size_bytes: 64 }),
		spike: find("memory_read", "c8i.2xlarge"),
		modes: find("sort", "c8i.2xlarge"),
		shift: find("syscall", "c8i.2xlarge"),
		drift: find("mutex", "c8i.2xlarge"),
		value: find("hash", "m5.large", { algorithm: "sha256", size_bytes: 64 }),
		/** A cloud step older than 30 days: in 365d and every Run alone. */
		old: find("tcp_echo", "c8i.2xlarge"),
	};
}

// ---------------------------------------------------------------- economics v1, made up

/**
 * Method economics v1 for some of the fixture's rows (the fixture tree gives none), as the API
 * writes it since it priced single-threaded CPU Series per physical core and per vCPU:
 *  - hash (single-threaded): per physical core and per vCPU on every machine but c6i.8xlarge,
 *    whose economics are as a tree written before the bases (no cpu, per_physical_core, per_vcpu);
 *    on m5.large in 7 and 30 days, groups of different CPU topologies, so no per-core figure there;
 *  - memory_read with one thread (single-threaded): per physical core and per vCPU; with every
 *    thread (multi-threaded): per_physical_core null;
 *  - disk_read_random (I/O): per_physical_core null.
 * Hourly prices and topologies made up for the tests (c8a.2xlarge without SMT); every figure the
 * Method's arithmetic of them and the row's own medians, scaled as the window's are.
 */
const HOURLY: Record<string, number> = { "c8i.2xlarge": 0.3528, "c8a.2xlarge": 0.4, "m5.large": 0.096, "i4i.2xlarge": 0.686, "c6i.8xlarge": 1.36 };
const TOPOLOGY: Record<string, { vcpus: number; physical_cores: number; threads_per_core: number }> = {
	"c8i.2xlarge": { vcpus: 8, physical_cores: 4, threads_per_core: 2 },
	"c8a.2xlarge": { vcpus: 8, physical_cores: 8, threads_per_core: 1 },
	"m5.large": { vcpus: 2, physical_cores: 1, threads_per_core: 2 },
	"i4i.2xlarge": { vcpus: 8, physical_cores: 4, threads_per_core: 2 },
	"c6i.8xlarge": { vcpus: 32, physical_cores: 16, threads_per_core: 2 },
};
const PRICE_FILE = "prices/2026/11/19/aws.json";
/** Why a window of m5.large's hash has no per-core figure: the API's words. */
export const MIXED_TOPOLOGY = "contributing groups in this window recorded different CPU topologies";

type EconProfile = { kind: "compute" | "bandwidth" | "iops"; single: boolean; legacy: boolean };

/** How economics v1 prices ROW in the fixture, or null when it does not. */
export function econProfile(row: SeriesRow): EconProfile | null {
	const type = String(row.target.instance_type);
	if (HOURLY[type] === undefined) return null;
	if (row.benchmark === "hash") return { kind: "compute", single: true, legacy: type === "c6i.8xlarge" };
	if (row.benchmark === "memory_read") return { kind: "bandwidth", single: row.params.threads === 1, legacy: false };
	if (row.benchmark === "disk_read_random") return { kind: "iops", single: false, legacy: false };
	return null;
}

/** Whether ROW's Runs in window W (null: every Run) are of groups with different CPU topologies. */
const mixedIn = (row: SeriesRow, w: W | null) => row.benchmark === "hash" && row.target.instance_type === "m5.large" && row.params.algorithm === "sha256" && (w === "7d" || w === "30d");

/** A covered figure, as the API writes one. */
const fig = (value: number, unit: string, formula: string) => ({ covered: true, value, unit, formula, citations: [{ price_file: PRICE_FILE, rate_code: "FIXTURE.JRTCKXETXF.6YS6EN2CT7" }] });

/** Economics v1 of ROW over Runs whose medians are the row's scaled by F (times ×F, rates ÷F), in window W (null: every Run): figures, and Figures as a Series file gives them. */
export function econOf(row: SeriesRow, f: number, w: W | null) {
	const p = econProfile(row);
	if (!p) return null;
	const type = String(row.target.instance_type);
	const H = HOURLY[type]!;
	const topology = TOPOLOGY[type]!;
	const pct = (row.derivations.runs_v1 as Loose).percentiles as Loose;
	const t = typeof pct.time_per_repetition_ns?.p50 === "number" ? pct.time_per_repetition_ns.p50 * f : null;
	const bps = typeof pct.bytes_per_second?.p50 === "number" ? pct.bytes_per_second.p50 * (1 / f) : null;
	const key = p.kind === "compute" ? "compute_usd_per_1m_ops" : p.kind === "bandwidth" ? "usd_per_gb_s" : "usd_per_10k_iops";
	const of = (h: number): number | null => (p.kind === "compute" ? (t === null ? null : (h / 3600) * (t / 1e9) * 1e6) : p.kind === "bandwidth" ? (bps === null ? null : h / (bps / 1e9)) : t === null ? null : h / (1e9 / t / 1e4));
	const unit = p.kind === "compute" ? "USD per 10^6 operations" : p.kind === "bandwidth" ? "USD per hour per GB/s" : "USD per hour per 10^4 IOPS";
	const box = of(H);
	const figures: Loose = { usd_per_hour: H, total_usd_per_hour: H, usd_per_gb_s: null, usd_per_10k_iops: null, usd_per_1m_ops: null, compute_usd_per_1m_ops: null, transfer_usd_per_gb: null, [key]: box };
	const mixed = mixedIn(row, w);
	const cpu = mixed ? null : topology;
	// One basis' compact figures and Figures, from its hourly price (H ÷ cores or vCPUs).
	const basis = (divisor: number, per: string, field: string) => {
		if (mixed) {
			const no = { covered: false, reason: MIXED_TOPOLOGY };
			return {
				compact: { usd_per_hour: null, usd_per_gb_s: null, usd_per_1m_ops: null, compute_usd_per_1m_ops: null },
				full: { usd_per_hour: no, usd_per_gb_s: p.kind === "bandwidth" ? no : null, usd_per_tb_transferred: p.kind === "bandwidth" ? no : null, compute_usd_per_1m_ops: p.kind === "compute" ? no : null, usd_per_1m_ops: p.kind === "compute" ? no : null },
			};
		}
		const h = H / divisor;
		const v = of(h);
		const hourly = fig(h, `USD per hour per ${per}`, `${H} per hour ÷ ${divisor} ${field}`);
		const made = v === null ? null : fig(v, unit, `(${hourly.formula}) priced on the medians`);
		return {
			compact: { usd_per_hour: h, usd_per_gb_s: p.kind === "bandwidth" ? v : null, usd_per_1m_ops: p.kind === "compute" ? v : null, compute_usd_per_1m_ops: p.kind === "compute" ? v : null },
			full: { usd_per_hour: hourly, usd_per_gb_s: p.kind === "bandwidth" ? made : null, usd_per_tb_transferred: null, compute_usd_per_1m_ops: p.kind === "compute" ? made : null, usd_per_1m_ops: p.kind === "compute" ? made : null },
		};
	};
	const core = p.single ? basis(topology.physical_cores, "physical core", "physical_cores") : null;
	const vcpu = p.single ? basis(topology.vcpus, "vCPU", "vcpus") : null;
	const bases = p.legacy ? {} : { cpu, per_physical_core: core?.compact ?? null, per_vcpu: vcpu?.compact ?? null };
	const fullBases = p.legacy ? {} : { cpu: cpu ? { ...cpu, source: "lscpu" } : null, per_physical_core: core?.full ?? null, per_vcpu: vcpu?.full ?? null };
	const ratios: Loose = { usd_per_hour: fig(H, "USD per hour", `${H} per hour`), total_usd_per_hour: fig(H, "USD per hour", `${H} per hour`), [key]: box === null ? { covered: false, reason: "no counted Run gives a median" } : fig(box, unit, `${H} per hour priced on the medians`) };
	return { key, figures, bases, fullBases, ratios };
}

/** ROW with economics v1 in its derivations (econOf over every Run), when the fixture prices it. */
function withEconomics(row: Loose): Loose {
	const e = econOf(row as SeriesRow, 1, null);
	return e ? { ...row, derivations: { ...row.derivations, economics_v1: { method: { name: "economics", version: 1 }, covered: true, figures: e.figures, ...e.bases } } } : row;
}

/** Percentiles scaled by F (times) or 1/F (rates): a window's made-up figures. */
const scaled = (p: Loose | null | undefined, f: number): Loose | null => (p ? { ...p, p5: p.p5 === null ? null : p.p5 * f, p50: p.p50 === null ? null : p.p50 * f, p95: p.p95 === null ? null : p.p95 * f } : null);

/** How each window changes a row: its factor on times, its Runs, its Groups. */
function plan(row: SeriesRow, index: number, w: W, step: string): { runs: number; f: number; groups: string[] } | null {
	const ids = groupIds(row);
	if (w === "365d") return { runs: row.runs, f: 1, groups: ids };
	if (w === "30d") return { runs: row.runs, f: row.id === step ? 1.02 : 1, groups: row.id === step ? ["A", "B"] : ids };
	if (w === "7d") return { runs: Math.min(row.runs, 7), f: 1.04, groups: row.id === step ? ["A", "B"] : index % 2 === 0 ? ids.slice(0, 1) : ids };
	return index % 3 === 0 || row.id === step ? { runs: 1, f: 1.08, groups: row.id === step ? ["A"] : ids.slice(-1) } : null;
}

function catalogRow(row: SeriesRow, p: { runs: number; f: number; groups: string[] } | null, findings: Loose[], bounds: { start: string; end: string }, w: W): Loose {
	const econ = econOf(row, p?.f ?? 1, w);
	const runsV1 = row.derivations.runs_v1 as Loose | undefined;
	const runs = p?.runs ?? 0;
	const counted = Math.min(runs, runsV1?.counted_runs ?? runs);
	const overlapping = findings.filter((f) => f.series_id === row.id && f.started_at <= bounds.end && f.ended_at >= bounds.start);
	const kinds = ["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"];
	return {
		id: row.id,
		url: row.url,
		benchmark: row.benchmark,
		params: row.params,
		build: row.build,
		target: row.target,
		service: row.service,
		runs,
		counted_runs: counted,
		failed_runs: runs - counted,
		groups: p?.groups ?? [],
		derivations: {
			...(runsV1
				? {
						runs_v1: {
							method: { name: "runs", version: 1 },
							runs,
							counted_runs: counted,
							failed_runs: runs - counted,
							groups: p?.groups ?? [],
							percentiles: p
								? { time_per_repetition_ns: scaled(runsV1.percentiles.time_per_repetition_ns, p.f) && { ...scaled(runsV1.percentiles.time_per_repetition_ns, p.f), count: counted }, bytes_per_second: scaled(runsV1.percentiles.bytes_per_second, 1 / p.f) && { ...scaled(runsV1.percentiles.bytes_per_second, 1 / p.f), count: counted } }
								: { time_per_repetition_ns: null, bytes_per_second: null },
						},
					}
				: {}),
			// Every other Method's figures as the row's (requests, ops, probes), over the window's Runs; economics v1's figures as the row's.
			...Object.fromEntries(
				["requests_v1", "ops_v1", "requests_v2", "probes_v1"].flatMap((name) => {
					const d = (row.derivations as Loose)[name] as Loose | undefined;
					if (!d) return [];
					const c = Math.min(runs, d.counted_runs ?? runs);
					return [[name, { method: d.method, runs, counted_runs: c, failed_runs: runs - c, groups: p?.groups ?? [], pool: p ? d.pool : { runs: 0, requests: 0, failed: 0, phases: {}, metrics: {}, metrics_left_out: 0, bytes_per_second: null } }]];
				}),
			),
			// economics v1's figures over the window's Runs (econOf), and a single-threaded CPU Series' bases.
			...(econ ? { economics_v1: { method: { name: "economics", version: 1 }, covered: true, basis_runs: counted, figures: econ.figures, ...econ.bases } } : {}),
			findings_v2: {
				method: { name: "findings", version: 2 },
				count: overlapping.length,
				by_severity: { high: overlapping.filter((f) => f.severity === "high").length, medium: overlapping.filter((f) => f.severity === "medium").length, info: overlapping.filter((f) => f.severity === "info").length },
				by_kind: Object.fromEntries(kinds.map((k) => [k, overlapping.filter((f) => f.kind === k).length])),
			},
		},
	};
}

const identity = (row: SeriesRow) => ({ series_id: row.id, url: row.url, benchmark: row.benchmark, params: row.params, build: row.build, service: row.service, target: row.target });
const median = (row: SeriesRow) => Number((row.derivations.runs_v1 as Loose).percentiles.time_per_repetition_ns.p50);

/** Method findings v2's findings for the fixture's rows: one of each kind, in the Method's rank order (high first). */
export function layout4Findings(rows: readonly SeriesRow[]): Loose[] {
	const p = picks(rows);
	const m = (row: SeriesRow) => median(row);
	return [
		{
			id: "bbbbbbbbbbb1",
			kind: "cloud_step",
			severity: "high",
			started_at: at(9),
			ended_at: at(0.2),
			...identity(p.step),
			summary: "hash (algorithm sha256, size_bytes 64), static build, on c8i.2xlarge: the median of group A stepped 31.2% slower on 2026-11-15 and stayed there.",
			group: "A",
			direction: "slower",
			pct_change: 31.234567,
			variance_explained: 0.91,
			before: { runs: 4, median_ns: m(p.step), mad_ns: 0.5, first_run: "01b00000-0000-7000-8000-000000000001", last_run: "01b00000-0000-7000-8000-000000000004", first_run_started_at: at(9), newest_run_started_at: at(5.5) },
			after: { runs: 3, median_ns: m(p.step) * 1.31234567, mad_ns: 0.5, first_run: "01b00000-0000-7000-8000-000000000005", last_run: "01b00000-0000-7000-8000-000000000007", first_run_started_at: at(4.5), newest_run_started_at: at(0.2) },
		},
		{
			id: "bbbbbbbbbbb2",
			kind: "transient_spike",
			severity: "high",
			started_at: at(6.5),
			ended_at: at(5.5),
			...identity(p.spike),
			summary: "memory_read, static build, on c8i.2xlarge: 2 Runs of group A ran 41.5% slower, then recovered.",
			group: "A",
			direction: "slower",
			pct_change: 41.5,
			z_score: 9.5,
			robust_z_score: 11.25,
			spike: { runs: 2, median_ns: m(p.spike) * 1.415, run_ids: ["01b00000-0000-7000-8000-0000000000a1", "01b00000-0000-7000-8000-0000000000a2"] },
			baseline: { runs: 12, median_ns: m(p.spike), mad_ns: 1.5, stddev_ns: 2.5 },
		},
		{
			id: "bbbbbbbbbbb3",
			kind: "multimodal_levels",
			severity: "medium",
			started_at: at(8),
			ended_at: at(0.1),
			...identity(p.modes),
			summary: "sort, static build, on c8i.2xlarge: the 15 Runs of group A sit at 2 interleaved levels of time per repetition.",
			group: "A",
			runs: 15,
			k: 2,
			levels: [
				{ median_ns: m(p.modes), min_ns: m(p.modes) * 0.99, max_ns: m(p.modes) * 1.01, runs: 9, share: 0.6, mad_ns: 2, run_ids: ["01b00000-0000-7000-8000-0000000000b1"] },
				{ median_ns: m(p.modes) * 2.1, min_ns: m(p.modes) * 2.05, max_ns: m(p.modes) * 2.15, runs: 6, share: 0.4, mad_ns: 3, run_ids: ["01b00000-0000-7000-8000-0000000000b2"] },
			],
			variance_explained: 0.97,
			variance_explained_two: 0.97,
			interleaved: true,
		},
		{
			id: "bbbbbbbbbbb4",
			kind: "code_or_kernel_shift",
			severity: "medium",
			started_at: at(4),
			ended_at: at(4),
			...identity(p.shift),
			summary: "syscall, static build, on c8i.2xlarge: the median moved 12.5% faster when the kernel changed.",
			cause: "kernel",
			direction: "faster",
			pct_change: -12.5,
			before: { group: "A", runs: 5, median_ns: m(p.shift), mad_ns: 0.2, first_run_started_at: at(8), newest_run_started_at: at(4.5) },
			after: { group: "B", runs: 4, median_ns: m(p.shift) * 0.875, mad_ns: 0.2, first_run_started_at: at(4), newest_run_started_at: at(0.3) },
			changed_facts: ["kernel"],
		},
		{
			id: "bbbbbbbbbbb5",
			kind: "cloud_drift",
			severity: "info",
			started_at: at(2),
			ended_at: at(0.1),
			...identity(p.drift),
			summary: "mutex, static build, on c8i.2xlarge: the newest 3 Runs of group A moved 9.75% slower than the 10 before them.",
			group: "A",
			window: "tail",
			direction: "slower",
			pct_change: 9.75,
			z_score: 4.5,
			robust_z_score: 5.5,
			recent: { runs: 3, median_ns: m(p.drift) * 1.0975, run_ids: ["01b00000-0000-7000-8000-0000000000c1"] },
			baseline: { runs: 10, median_ns: m(p.drift), mad_ns: 1, stddev_ns: 1.5, first_run: "01b00000-0000-7000-8000-0000000000c2", last_run: "01b00000-0000-7000-8000-0000000000c3" },
		},
		{
			id: "bbbbbbbbbbb6",
			kind: "best_value",
			severity: "info",
			started_at: at(8),
			ended_at: at(0.1),
			...identity(p.value),
			summary: "hash (algorithm sha256, size_bytes 64), static build: m5.large has the lowest cost of the box's time per million operations.",
			metric: "compute_usd_per_1m_ops",
			unit: "USD per 10^6 operations",
			leader: { series_id: p.value.id, instance_type: "m5.large", availability_zone_id: "use2-az3", value: 0.0012345678, group_id: "A", series_run_count: 3, group_run_count: 3, formula: "x", citations: [] },
			runner_up: { series_id: p.step.id, instance_type: "c8i.2xlarge", availability_zone_id: "use2-az3", value: 0.003085, group_id: "A", series_run_count: 3, group_run_count: 3, formula: "y", citations: [] },
			advantage: 1.1,
			candidates: 2,
			instance_types: ["c8i.2xlarge", "m5.large"],
		},
		{
			id: "bbbbbbbbbbb7",
			kind: "cloud_step",
			severity: "info",
			started_at: at(170),
			ended_at: at(160),
			...identity(p.old),
			summary: "tcp_echo, static build, on c8i.2xlarge: the median of group A stepped 7.5% faster in June.",
			group: "A",
			direction: "faster",
			pct_change: -7.5,
			variance_explained: 0.8,
			before: { runs: 5, median_ns: m(p.old), mad_ns: 1, first_run: "01b00000-0000-7000-8000-0000000000d1", last_run: "01b00000-0000-7000-8000-0000000000d2", first_run_started_at: at(170), newest_run_started_at: at(165) },
			after: { runs: 5, median_ns: m(p.old) * 0.925, mad_ns: 1, first_run: "01b00000-0000-7000-8000-0000000000d3", last_run: "01b00000-0000-7000-8000-0000000000d4", first_run_started_at: at(164), newest_run_started_at: at(160) },
		},
	];
}

/** The split facts of a Group: the step Series' B differs from A in its binary and its runner; any other's in its kernel. */
function facts(id: string, step: boolean): Loose {
	const h = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
	const base = { binary: h("binary-1"), cpuid: h("cpuid"), image: "ami-0123456789abcdef0", kernel: h("kernel-1"), lscpu: h("lscpu"), packages: h("packages"), process: h("process"), runner: h("runner-1"), samples: 3, sys_cpu: h("sys_cpu") };
	if (id === "A") return base;
	return step ? { ...base, binary: h(`binary-${id}`), runner: h(`runner-${id}`) } : { ...base, kernel: h(`kernel-${id}`) };
}

/** A Series file for ROW, as the API's layout 4 writes it, cut short: its Groups, newest Runs, windows and findings. */
export function layout4SeriesFile(row: SeriesRow, index: number, step: string, findings: Loose[]): Loose {
	const runsV1 = row.derivations.runs_v1 as Loose;
	const ids = groupIds(row);
	const isStep = row.id === step;
	const p50 = median(row);
	// A → B → A for the step Series; otherwise its Groups in turn, the newest Run in the last.
	const sequence = isStep ? ["A", "A", "B", "B", "A", "A"] : ["A", "A", "A", ...ids.slice(-1), ...ids.slice(-1), ...ids.slice(-1)];
	const days = [9, 7, 5, 3, 1.5, 0.3];
	const points = sequence.map((group, i) => ({
		run: `01b0${row.id.slice(0, 4)}-0000-7000-8000-${String(i).padStart(12, "0")}`,
		path: `runs/2026/11/${at(days[i]!).slice(8, 10)}/run-${row.id}-${i}.json`,
		evidence: `${BASE}runs/2026/11/${at(days[i]!).slice(8, 10)}/run-${row.id}-${i}.json`,
		started_at: at(days[i]!),
		group,
		counted: true,
		failure: null,
		time_per_repetition_ns: p50 * (group === "B" ? 1.3 : 1) * (1 + i / 1000),
		bytes_per_second: null,
	}));
	const groupFigures = (g: string, f: number) => ({ time_per_repetition_ns: scaled(runsV1.percentiles.time_per_repetition_ns, (g === "A" ? 0.98 : 1.3) * f), bytes_per_second: scaled(runsV1.percentiles.bytes_per_second, 1 / ((g === "A" ? 0.98 : 1.3) * f)) });
	const windows: Loose = {};
	for (const w of WINDOWS) {
		const pl = plan(row, index, w, step);
		const groups = pl?.groups ?? [];
		windows[w] = {
			start: startOf(w),
			end: GENERATED_AT,
			runs: pl?.runs ?? 0,
			counted_runs: pl ? Math.min(pl.runs, runsV1.counted_runs) : 0,
			failed_runs: 0,
			groups,
			percentiles: pl ? { time_per_repetition_ns: scaled(runsV1.percentiles.time_per_repetition_ns, pl.f), bytes_per_second: scaled(runsV1.percentiles.bytes_per_second, 1 / pl.f) } : { time_per_repetition_ns: null, bytes_per_second: null },
			by_group: Object.fromEntries(
				groups.map((g) => [
					g,
					{ runs: isStep && g === "A" ? 4 : 2, counted_runs: isStep && g === "A" ? 4 : 2, failed_runs: 0, first_run_started_at: at(9), newest_run_started_at: at(g === "A" ? 0.3 : 3), percentiles: groupFigures(g, pl!.f) },
				]),
			),
		};
	}
	const mine = findings.filter((f) => f.series_id === row.id);
	// economics v1 as a Series file gives it: its Figures over every Run, and each window's figures, bases and Groups' figures.
	const all = econOf(row, 1, null);
	const economics = all
		? {
				method: { name: "economics", version: 1 },
				covered: true,
				reason: null,
				group_id: ids.at(-1),
				ratios: all.ratios,
				...all.fullBases,
				windows: Object.fromEntries(
					WINDOWS.map((w) => {
						const pl = plan(row, index, w, step);
						const e = econOf(row, pl?.f ?? 1, w)!;
						const groups = pl?.groups ?? [];
						return [
							w,
							{
								covered: true,
								reason: null,
								groups,
								basis_runs: windows[w].counted_runs,
								figures: e.figures,
								...e.fullBases,
								...("cpu" in e.fullBases ? { cpu: e.bases.cpu } : {}),
								by_group: Object.fromEntries(groups.map((g) => [g, { covered: true, reason: null, figures: econOf(row, (g === "A" ? 0.98 : 1.3) * (pl?.f ?? 1), w)!.figures }])),
							},
						];
					}),
				),
			}
		: undefined;
	return {
		schema: SERIES_SCHEMA,
		index: `${BASE}v1/index.json`,
		id: row.id,
		url: row.url,
		benchmark: row.benchmark,
		params: row.params,
		build: row.build,
		target: row.target,
		service: row.service,
		runs: row.runs,
		newest_run_started_at: row.newest_run_started_at,
		derivations: {
			...row.derivations,
			runs_v1: {
				...runsV1,
				method: { name: "runs", version: 1 },
				groups: ids.map((id) => ({ id, facts: facts(id, isStep), counted_runs: 1, failed_runs: 0, oldest_run_started_at: at(9), newest_run_started_at: at(0.3), percentiles: groupFigures(id, 1) })),
				newest_points: points,
				windows,
			},
			...(mine.length > 0 ? { findings_v2: { method: { name: "findings", version: 2 }, findings: mine } } : {}),
			...(economics ? { economics_v1: economics } : {}),
		},
	};
}

/** Writes the layout 4 tree into DIR (a new directory); returns DIR. */
export function writeLayout4Tree(dir: string): string {
	if (existsSync(join(dir, "v1", "index.json"))) throw new Error(`${dir} already holds a tree`);
	const source = readTree(FIXTURE_TREE);
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
		return text;
	};
	mkdirSync(join(dir, "v1", "prices"), { recursive: true });
	copyFileSync(join(FIXTURE_TREE, source.paths.prices), join(dir, source.paths.prices));
	// The Series list with economics v1 where the fixture prices a row (withEconomics).
	const list = JSON.parse(readFileSync(join(FIXTURE_TREE, source.paths.seriesList), "utf8")) as Loose;
	list.series = (list.series as Loose[]).map(withEconomics);
	write(source.paths.seriesList, JSON.stringify(list, null, "\t"));
	const rows = source.seriesList.series.map((row) => withEconomics(row) as SeriesRow);
	const findings = layout4Findings(rows);
	const step = picks(rows).step.id;

	const links: Loose = { generated_at: GENERATED_AT };
	for (const w of WINDOWS) {
		const bounds = { start: startOf(w), end: GENERATED_AT };
		const url = `${BASE}v1/windows/${w}.json`;
		const text = write(
			`v1/windows/${w}.json`,
			JSON.stringify({
				schema: "ledgermath.api.window/1",
				schema_url: `${BASE}v1/schemas/window.schema.json`,
				index: `${BASE}v1/index.json`,
				url,
				layout: 4,
				generated_at: GENERATED_AT,
				window: w,
				start: bounds.start,
				end: bounds.end,
				series_count: rows.length,
				series: rows.map((row, i) => catalogRow(row, plan(row, i, w, step), findings, bounds, w)),
			}),
		);
		links[w] = { url, sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text) };
	}

	const count = (key: "kind" | "severity", value: string) => findings.filter((f) => f[key] === value).length;
	const findingsUrl = `${BASE}v1/findings-v2.json`;
	write(
		"v1/findings-v2.json",
		JSON.stringify({
			schema: "ledgermath.api.findings/2",
			schema_url: `${BASE}v1/schemas/findings-v2.schema.json`,
			index: `${BASE}v1/index.json`,
			url: findingsUrl,
			method: { name: "findings", version: 2 },
			count: findings.length,
			left_out: 0,
			by_severity: { high: count("severity", "high"), medium: count("severity", "medium"), info: count("severity", "info") },
			by_kind: Object.fromEntries(["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"].map((k) => [k, count("kind", k)])),
			findings,
		}),
	);

	const index = JSON.parse(readFileSync(join(FIXTURE_TREE, "v1", "index.json"), "utf8")) as Loose;
	index.layout = 4;
	index.windows = links;
	index.findings = {
		url: findingsUrl,
		count: findings.length,
		unlisted: findings.length - 3,
		list: findings.slice(0, 3).map((f) => ({ id: f.id, kind: f.kind, severity: f.severity, started_at: f.started_at, ended_at: f.ended_at, series_id: f.series_id, url: f.url, summary: f.summary })),
	};
	write("v1/index.json", JSON.stringify(index, null, "\t"));

	// The drawers' Series files, now that the tree reads as layout 4.
	const tree = readTree(dir);
	const order = new Map(rows.map((row, i) => [row.id, i]));
	for (const { row, path } of drawerFiles(tree)) write(path, JSON.stringify(layout4SeriesFile(row, order.get(row.id)!, step, findings)));
	return dir;
}

if (import.meta.main) {
	const out = process.argv[2];
	if (!out) {
		console.error("usage: bun fixtures/layout4.ts OUT");
		process.exit(2);
	}
	console.log(`wrote a layout 4 tree into ${writeLayout4Tree(out)}`);
}
