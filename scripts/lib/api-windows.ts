/**
 * Sliding-window × Group stratification for the data API, across every Method.
 *
 * Four fixed sliding windows anchored to `generated_at`:
 *   - "1d"   (1 day   = 86,400,000 ms)
 *   - "7d"   (7 days)
 *   - "30d"  (30 days)
 *   - "365d" (365 days)
 *
 * A Run belongs to window `w` iff:
 *   Date.parse(point.started_at) >= generatedAtMs - windowMs
 *   && Date.parse(point.started_at) <= generatedAtMs
 *
 * Within each window, `groups` lists every Group ID present among Runs in that
 * window in order of first appearance, and `by_group` has one entry per Group
 * ID in `groups` (empty `{}` when `groups` is `[]`). Because filtering is
 * strictly `point.group === id && inWindow(point)`, non-contiguous rollbacks
 * (A -> B -> A) and interleaved CPU steppings stratify cleanly.
 *
 * When a `--records` directory (containing the reduced stream records kept by
 * `scripts/derive.ts`) is provided, `ops_v1`, `requests_v1`, `requests_v2`, and
 * `probes_v1` pool per-Run histograms and observations 100% exactly using each
 * Method's own pooling arithmetic (`MetricSum`, `TallySum`, `addCounts`,
 * `summarizePooledSpotPrice`, `summarizePooledLaunchLatency`). When records are
 * not provided, exact all-time / whole-group / single-run reuse is used where
 * applicable, with a deterministic point-based fallback for multi-run subsets.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ObservedCpu } from "../../methods/economics/v1/evidence";
import type { SeriesEconomics, SeriesVolume } from "../../methods/economics/v1/index";
import { type Figure, figure, HOURS_PER_MONTH, type UnitRatios, unitRatiosFromHourly, uncovered } from "../../methods/economics/v1/ratios";
import type { Finding as FindingV2, Kind as FindingV2Kind } from "../../methods/findings/v2/index";
import { KINDS as FINDING_V2_KINDS } from "../../methods/findings/v2/index";
import type { BytesPerSecond as OpsBps, Point as OpPoint, PooledMetric, SeriesDerivation as SeriesOps } from "../../methods/ops/v1/index";
import { MetricSum, type MetricSummary } from "../../methods/ops/v1/ops";
import { OPS_RECORD, type OpsRecord } from "../../methods/ops/v1/record";
import type { Point as ProbePoint, Pool as ProbesPool, SeriesDerivation as SeriesProbes } from "../../methods/probes/v1/index";
import { addCounts, emptyCounts, type PooledLaunchLatency, type PooledSpotPrice, summarizePooledLaunchLatency, summarizePooledSpotPrice } from "../../methods/probes/v1/probes";
import { PROBES_RECORD, type ProbesRecord } from "../../methods/probes/v1/record";
import type { StreamReducer } from "../../methods/records";
import { atOrAbove as requestAtOrAbove, PERCENTILES as REQUEST_PERCENTILES, type Stats as RequestStats, supports as requestSupports, tallyStats, TallySum } from "../../methods/requests/v1/numbers";
import type { Point as RequestsPoint, SeriesDerivation as SeriesRequests } from "../../methods/requests/v1/output";
import { type FailureCount, REQUESTS_RECORD, type RequestsRecord } from "../../methods/requests/v1/record";
import { PHASES, type Phase } from "../../methods/requests/v1/requests";
import type { Point as RequestsV2Point, SeriesDerivation as SeriesRequestsV2 } from "../../methods/requests/v2/index";
import { REQUESTS_V2_RECORD, type RequestsV2Record } from "../../methods/requests/v2/record";
import { canonicalJson, compareText } from "../../methods/run";
import { median, percentile } from "../../methods/runs/v1/numbers";
import type { Point as RunsPoint, SeriesDerivation as RunsDerivation } from "../../methods/runs/v1/output";

export const WINDOW_NAMES = ["1d", "7d", "30d", "365d"] as const;
export type WindowName = (typeof WINDOW_NAMES)[number];

const DAY_MS = 86_400_000;
const DAY_NS = 86_400_000_000_000n;
const WINDOW_NS: Readonly<Record<WindowName, bigint>> = Object.freeze({
	"1d": 1n * DAY_NS,
	"7d": 7n * DAY_NS,
	"30d": 30n * DAY_NS,
	"365d": 365n * DAY_NS,
});

export const WINDOW_MS: Readonly<Record<WindowName, number>> = Object.freeze({
	"1d": 1 * DAY_MS,
	"7d": 7 * DAY_MS,
	"30d": 30 * DAY_MS,
	"365d": 365 * DAY_MS,
});

const ISO_UTC_NS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

/** Parse an ISO-8601 UTC timestamp to whole nanoseconds since the Unix epoch, or null when invalid. */
export function parseUtcNs(iso: string): bigint | null {
	const m = ISO_UTC_NS.exec(iso);
	if (m === null) {
		const ms = Date.parse(iso);
		return Number.isFinite(ms) ? BigInt(Math.trunc(ms)) * 1_000_000n : null;
	}
	const secMs = Date.parse(`${m[1]}Z`);
	if (!Number.isFinite(secMs)) return null;
	const frac = m[2] === undefined ? 0n : BigInt(m[2].padEnd(9, "0"));
	return BigInt(secMs) * 1_000_000n + frac;
}

/** Format nanoseconds since the Unix epoch as ISO-8601 UTC, preserving the fractional digit width of `template` when given. */
function formatUtcNs(ns: bigint, template?: string): string {
	const fracWidth = template ? (ISO_UTC_NS.exec(template)?.[2]?.length ?? 0) : 0;
	const floorDiv = (a: bigint, b: bigint): bigint => (a >= 0n ? a / b : -((-a + b - 1n) / b));
	const sec = floorDiv(ns, 1_000_000_000n);
	const subNs = ns - sec * 1_000_000_000n;
	const base = new Date(Number(sec) * 1000).toISOString().slice(0, 19);
	if (subNs === 0n && fracWidth === 0) return `${base}Z`;
	const padded = subNs.toString().padStart(9, "0");
	const digits = fracWidth > 0 ? padded.slice(0, fracWidth) : padded.replace(/0+$/, "");
	return digits.length > 0 ? `${base}.${digits}Z` : `${base}Z`;
}

export interface WindowBounds {
	window: WindowName;
	start: string | null;
	end: string | null;
	startMs: number | null;
	endMs: number | null;
	startNs: bigint | null;
	endNs: bigint | null;
}

/** Compute the four sliding window bounds anchored to `generatedAt` (null when there are no Runs). */
export function windowBounds(generatedAt: string | null): Record<WindowName, WindowBounds> {
	const endNs = generatedAt === null ? null : parseUtcNs(generatedAt);
	const make = (window: WindowName): WindowBounds => {
		if (endNs === null || generatedAt === null) {
			return { window, start: null, end: null, startMs: null, endMs: null, startNs: null, endNs: null };
		}
		const startNs = endNs - WINDOW_NS[window];
		return {
			window,
			start: formatUtcNs(startNs, generatedAt),
			end: generatedAt,
			startMs: Number(startNs / 1_000_000n),
			endMs: Number(endNs / 1_000_000n),
			startNs,
			endNs,
		};
	};
	return { "1d": make("1d"), "7d": make("7d"), "30d": make("30d"), "365d": make("365d") };
}

/** Whether a point started within `bounds` (inclusive on both ends, exact to the nanosecond). */
export function inWindow(startedAt: string, bounds: WindowBounds): boolean {
	if (bounds.startNs === null || bounds.endNs === null) return false;
	const t = parseUtcNs(startedAt);
	return t !== null && t >= bounds.startNs && t <= bounds.endNs;
}

/** Whether a dated finding [started_at, ended_at] overlaps `bounds` [start, end] (exact to the nanosecond). */
export function findingOverlapsWindow(finding: Pick<FindingV2, "started_at" | "ended_at">, bounds: WindowBounds): boolean {
	if (bounds.startNs === null || bounds.endNs === null) return false;
	const fStart = parseUtcNs(finding.started_at);
	const fEnd = parseUtcNs(finding.ended_at);
	if (fStart === null || fEnd === null) return false;
	return fStart <= bounds.endNs && fEnd >= bounds.startNs;
}

// ---------------------------------------------------------------- exact per-Run record store reader

/** Reduced per-Run stream records, keyed by Run id, used for exact histogram/probe pooling across arbitrary windows and groups. */
export interface WindowRecords {
	ops: ReadonlyMap<string, OpsRecord>;
	requestsV1: ReadonlyMap<string, RequestsRecord>;
	requestsV2: ReadonlyMap<string, RequestsV2Record>;
	probes: ReadonlyMap<string, ProbesRecord>;
}

const SHA256_HASH = /^sha256:([0-9a-f]{64})$/;

function readKeptRecord<R>(recordsDir: string, reducer: StreamReducer<R>, stdout: string): R | null {
	const hex = SHA256_HASH.exec(stdout)?.[1];
	if (hex === undefined) return null;
	const path = join(recordsDir, reducer.key, `${hex}.json`);
	if (!existsSync(path)) return null;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			schema?: unknown;
			reducer?: unknown;
			stdout?: unknown;
			digest?: unknown;
			record?: unknown;
		};
		if (typeof raw !== "object" || raw === null) return null;
		if (raw.schema !== "ledgermath.reduced/2" || raw.reducer !== reducer.key || raw.stdout !== stdout || raw.record === undefined) return null;
		const digest = `sha256:${createHash("sha256").update(canonicalJson(raw.record)).digest("hex")}`;
		if (raw.digest !== digest) return null;
		return reducer.fromJson(raw.record);
	} catch {
		return null;
	}
}

/**
 * Load kept stream records from `recordsDir` for every Run referenced by the
 * given derivations, mapping Run id -> reduced record via each Run file's
 * `blobs.stdout.sha256` in `runsDir`.
 */
export function readWindowRecords(
	runsDir: string,
	recordsDir: string,
	derivations: {
		ops?: ReadonlyArray<SeriesOps>;
		requestsV1?: ReadonlyArray<SeriesRequests>;
		requestsV2?: ReadonlyArray<SeriesRequestsV2>;
		probes?: ReadonlyArray<SeriesProbes>;
	},
): WindowRecords {
	const ops = new Map<string, OpsRecord>();
	const requestsV1 = new Map<string, RequestsRecord>();
	const requestsV2 = new Map<string, RequestsV2Record>();
	const probes = new Map<string, ProbesRecord>();
	if (!existsSync(recordsDir) || !statSync(recordsDir).isDirectory()) {
		throw new Error(`records directory ${recordsDir} does not exist or is not a directory`);
	}

	const stdoutByRun = new Map<string, string | null>();
	const stdoutOf = (runId: string, relPath: string): string | null => {
		const cached = stdoutByRun.get(runId);
		if (cached !== undefined) return cached;
		const full = join(runsDir, ...relPath.split("/"));
		let hash: string | null = null;
		if (existsSync(full) && statSync(full).isFile()) {
			try {
				const parsed = JSON.parse(readFileSync(full, "utf8")) as { stdout?: unknown };
				const candidate = parsed?.stdout;
				if (typeof candidate === "string" && SHA256_HASH.test(candidate)) hash = candidate;
			} catch {
				hash = null;
			}
		}
		stdoutByRun.set(runId, hash);
		return hash;
	};

	const load = <R>(
		label: string,
		list: ReadonlyArray<{ points: ReadonlyArray<{ run: string; path: string; counted: boolean }> }> | undefined,
		reducer: StreamReducer<R>,
		target: Map<string, R>,
	): void => {
		if (!list) return;
		for (const series of list) {
			for (const point of series.points) {
				if (!point.counted || target.has(point.run)) continue;
				const stdout = stdoutOf(point.run, point.path);
				if (stdout === null) {
					throw new Error(`${label}: counted Run ${point.run} (${point.path}) is missing or has no stdout hash in ${runsDir}`);
				}
				const record = readKeptRecord(recordsDir, reducer, stdout);
				if (record === null) {
					throw new Error(`${label}: missing or invalid reduced record for counted Run ${point.run} (${reducer.key}, ${stdout}) in ${recordsDir}`);
				}
				target.set(point.run, record);
			}
		}
	};

	load("ops_v1", derivations.ops, OPS_RECORD, ops);
	load("requests_v1", derivations.requestsV1, REQUESTS_RECORD, requestsV1);
	load("requests_v2", derivations.requestsV2, REQUESTS_V2_RECORD, requestsV2);
	load("probes_v1", derivations.probes, PROBES_RECORD, probes);
	return { ops, requestsV1, requestsV2, probes };
}

// ---------------------------------------------------------------- shared helpers

interface BasePoint {
	run: string;
	started_at: string;
	group: string;
	counted: boolean;
}

/** Distinct Group IDs present among points in order of first appearance. */
function groupsInOrder(points: readonly BasePoint[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const point of points) {
		if (seen.has(point.group)) continue;
		seen.add(point.group);
		out.push(point.group);
	}
	return out;
}

function runSpan(points: readonly BasePoint[]): { first_run_started_at: string; newest_run_started_at: string } {
	const starts = points.map((point) => point.started_at).sort(compareText);
	return {
		first_run_started_at: starts[0] as string,
		newest_run_started_at: starts[starts.length - 1] as string,
	};
}

function pointCounts(points: readonly BasePoint[]): { runs: number; counted_runs: number; failed_runs: number } {
	const counted = points.filter((point) => point.counted).length;
	return { runs: points.length, counted_runs: counted, failed_runs: points.length - counted };
}

// ---------------------------------------------------------------- runs_v1 windows

export interface StatSummary {
	count: number;
	p5: number | null;
	p50: number | null;
	p95: number | null;
}

export interface RunsWindowPercentiles {
	time_per_repetition_ns: StatSummary | null;
	bytes_per_second: StatSummary | null;
}

export interface RunsWindowGroup {
	runs: number;
	counted_runs: number;
	failed_runs: number;
	first_run_started_at: string;
	newest_run_started_at: string;
	percentiles: RunsWindowPercentiles;
}

export interface RunsWindow {
	start: string | null;
	end: string | null;
	runs: number;
	counted_runs: number;
	failed_runs: number;
	groups: string[];
	percentiles: RunsWindowPercentiles;
	by_group: Record<string, RunsWindowGroup>;
}

function statOf(values: readonly number[]): StatSummary | null {
	if (values.length === 0) return null;
	const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);
	return {
		count: values.length,
		p5: finite(percentile(values, 5)),
		p50: finite(percentile(values, 50)),
		p95: finite(percentile(values, 95)),
	};
}

function summarizeRunsPoints(points: readonly RunsPoint[]): RunsWindowPercentiles {
	const counted = points.filter((point) => point.counted);
	const timeValues = counted.map((point) => (point.time_per_repetition_ns === null ? Number.POSITIVE_INFINITY : point.time_per_repetition_ns));
	const bpsPoints = counted.filter((point) => point.bytes_per_repetition !== null);
	const bpsValues = bpsPoints.map((point) => (point.bytes_per_second === null ? Number.POSITIVE_INFINITY : point.bytes_per_second));
	return {
		time_per_repetition_ns: statOf(timeValues),
		bytes_per_second: statOf(bpsValues),
	};
}

export function buildRunsWindows(derivation: RunsDerivation, boundsMap: Readonly<Record<WindowName, WindowBounds>>): Record<WindowName, RunsWindow> {
	const buildOne = (bounds: WindowBounds): RunsWindow => {
		const pts = derivation.points.filter((point) => inWindow(point.started_at, bounds));
		const groups = groupsInOrder(pts);
		const byGroup: Record<string, RunsWindowGroup> = {};
		for (const group of groups) {
			const groupPts = pts.filter((point) => point.group === group);
			byGroup[group] = {
				...pointCounts(groupPts),
				...runSpan(groupPts),
				percentiles: summarizeRunsPoints(groupPts),
			};
		}
		return {
			start: bounds.start,
			end: bounds.end,
			...pointCounts(pts),
			groups,
			percentiles: summarizeRunsPoints(pts),
			by_group: byGroup,
		};
	};
	return { "1d": buildOne(boundsMap["1d"]), "7d": buildOne(boundsMap["7d"]), "30d": buildOne(boundsMap["30d"]), "365d": buildOne(boundsMap["365d"]) };
}

// ---------------------------------------------------------------- ops_v1 windows

export type CompactOpMetric = Omit<PooledMetric, "histogram">;

export interface OpsWindowPool {
	runs: number;
	metrics: Record<string, CompactOpMetric>;
	bytes_per_second: OpsBps | null;
}

export interface OpsWindowGroup {
	runs: number;
	counted_runs: number;
	failed_runs: number;
	first_run_started_at: string;
	newest_run_started_at: string;
	pool: OpsWindowPool;
}

export interface OpsWindow {
	start: string | null;
	end: string | null;
	runs: number;
	counted_runs: number;
	failed_runs: number;
	groups: string[];
	pool: OpsWindowPool;
	by_group: Record<string, OpsWindowGroup>;
}

function stripOpHistograms(metrics: Readonly<Record<string, PooledMetric>>): Record<string, CompactOpMetric> {
	const out: Record<string, CompactOpMetric> = {};
	for (const name of Object.keys(metrics).sort(compareText)) {
		const { histogram: _histogram, ...rest } = metrics[name] as PooledMetric & { histogram?: unknown };
		out[name] = rest;
	}
	return out;
}

function summarizeOpsBps(values: readonly number[]): OpsBps | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return {
		runs: sorted.length,
		min: sorted[0] as number,
		p50: median(sorted),
		max: sorted[sorted.length - 1] as number,
	};
}

function poolOpsSlice(
	derivation: SeriesOps,
	slice: readonly OpPoint[],
	groupId: string | null,
	records: WindowRecords | null | undefined,
): OpsWindowPool {
	const counted = slice.filter((point) => point.counted);
	if (counted.length === 0) return { runs: 0, metrics: {}, bytes_per_second: null };

	// Exact histogram pooling via reduced stream records when available for every counted Run in the slice.
	if (records && counted.every((point) => records.ops.has(point.run))) {
		const sums = new Map<string, MetricSum>();
		const bps: number[] = [];
		for (const point of counted) {
			const record = records.ops.get(point.run) as OpsRecord;
			for (const histogram of record.metrics) {
				let sum = sums.get(histogram.metric);
				if (sum === undefined) {
					sum = new MetricSum();
					sums.set(histogram.metric, sum);
				}
				sum.add(histogram);
			}
			if (point.bytes_per_second !== null && Number.isFinite(point.bytes_per_second)) bps.push(point.bytes_per_second);
		}
		const metrics: Record<string, CompactOpMetric> = {};
		for (const name of [...sums.keys()].sort(compareText)) {
			const sum = sums.get(name) as MetricSum;
			metrics[name] = { runs: sum.runs, ...sum.summary() };
		}
		return { runs: counted.length, metrics, bytes_per_second: summarizeOpsBps(bps) };
	}

	// Exact reuse when slice matches the entire all-time Series.
	const allCounted = derivation.points.filter((point) => point.counted);
	if (groupId === null && counted.length === allCounted.length) {
		return {
			runs: derivation.pool.runs,
			metrics: stripOpHistograms(derivation.pool.metrics),
			bytes_per_second: derivation.pool.bytes_per_second,
		};
	}

	// Exact reuse when slice matches an entire all-time Group.
	if (groupId !== null) {
		const group = derivation.groups.find((g) => g.id === groupId);
		if (group !== undefined && counted.length === group.pool.runs) {
			return {
				runs: group.pool.runs,
				metrics: stripOpHistograms(group.pool.metrics),
				bytes_per_second: group.pool.bytes_per_second,
			};
		}
	}

	// Exact reuse when there is a single counted Run.
	if (counted.length === 1) {
		const only = counted[0] as OpPoint;
		const metrics: Record<string, CompactOpMetric> = {};
		for (const name of Object.keys(only.metrics).sort(compareText)) {
			const m = only.metrics[name]!;
			metrics[name] = {
				runs: 1,
				count: m.count,
				overflow: m.overflow,
				min_ns: m.min_ns,
				max_ns: m.max_ns,
				mean_ns: m.mean_ns,
				p50_ns: m.p50_ns,
				p90_ns: m.p90_ns,
				p95_ns: m.p95_ns,
				p99_ns: m.p99_ns,
				p99_9_ns: m.p99_9_ns,
			};
		}
		const bps = only.bytes_per_second !== null && Number.isFinite(only.bytes_per_second) ? [only.bytes_per_second] : [];
		return { runs: 1, metrics, bytes_per_second: summarizeOpsBps(bps) };
	}

	// Deterministic point-based aggregation fallback when records are unavailable for a multi-run subset.
	const metricNames = [...new Set(counted.flatMap((point) => Object.keys(point.metrics)))].sort(compareText);
	const metrics: Record<string, CompactOpMetric> = {};
	for (const name of metricNames) {
		const entries = counted.flatMap((point) => (point.metrics[name] ? [point.metrics[name]!] : []));
		let count = 0;
		let overflow = 0;
		let minNs: number | null = null;
		let maxNs: number | null = null;
		let weightedSum = 0;
		let weightedCount = 0;
		for (const e of entries) {
			count += e.count;
			overflow += e.overflow;
			if (e.min_ns !== null && (minNs === null || e.min_ns < minNs)) minNs = e.min_ns;
			if (e.max_ns !== null && (maxNs === null || e.max_ns > maxNs)) maxNs = e.max_ns;
			if (e.mean_ns !== null && e.count > 0) {
				weightedSum += e.mean_ns * e.count;
				weightedCount += e.count;
			}
		}
		const medOf = (pick: (e: (typeof entries)[number]) => number | null, minCount: number): number | null => {
			if (count < minCount) return null;
			const vals = entries.map(pick).filter((v): v is number => v !== null);
			return vals.length === 0 ? null : median(vals);
		};
		metrics[name] = {
			runs: entries.length,
			count,
			overflow,
			min_ns: minNs,
			max_ns: maxNs,
			mean_ns: weightedCount > 0 ? weightedSum / weightedCount : null,
			p50_ns: medOf((e) => e.p50_ns, 2),
			p90_ns: medOf((e) => e.p90_ns, 10),
			p95_ns: medOf((e) => e.p95_ns, 20),
			p99_ns: medOf((e) => e.p99_ns, 100),
			p99_9_ns: medOf((e) => e.p99_9_ns, 1000),
		};
	}
	const bps = counted.map((point) => point.bytes_per_second).filter((v): v is number => v !== null && Number.isFinite(v));
	return { runs: counted.length, metrics, bytes_per_second: summarizeOpsBps(bps) };
}

export function buildOpsWindows(
	derivation: SeriesOps,
	boundsMap: Readonly<Record<WindowName, WindowBounds>>,
	records?: WindowRecords | null,
): Record<WindowName, OpsWindow> {
	const buildOne = (bounds: WindowBounds): OpsWindow => {
		const pts = derivation.points.filter((point) => inWindow(point.started_at, bounds));
		const groups = groupsInOrder(pts);
		const byGroup: Record<string, OpsWindowGroup> = {};
		for (const group of groups) {
			const groupPts = pts.filter((point) => point.group === group);
			byGroup[group] = {
				...pointCounts(groupPts),
				...runSpan(groupPts),
				pool: poolOpsSlice(derivation, groupPts, group, records),
			};
		}
		return {
			start: bounds.start,
			end: bounds.end,
			...pointCounts(pts),
			groups,
			pool: poolOpsSlice(derivation, pts, null, records),
			by_group: byGroup,
		};
	};
	return { "1d": buildOne(boundsMap["1d"]), "7d": buildOne(boundsMap["7d"]), "30d": buildOne(boundsMap["30d"]), "365d": buildOne(boundsMap["365d"]) };
}

// ---------------------------------------------------------------- requests_v1 & requests_v2 windows

export interface RequestsWindowPool {
	runs: number;
	requests: number;
	failed: number;
	phases: Partial<Record<Phase, RequestStats>>;
	failures: FailureCount[];
}

export interface RequestsWindowGroup {
	runs: number;
	counted_runs: number;
	failed_runs: number;
	first_run_started_at: string;
	newest_run_started_at: string;
	pool: RequestsWindowPool;
}

export interface RequestsWindow {
	start: string | null;
	end: string | null;
	runs: number;
	counted_runs: number;
	failed_runs: number;
	groups: string[];
	pool: RequestsWindowPool;
	by_group: Record<string, RequestsWindowGroup>;
}

function stripRequestHistograms(phases: Partial<Record<Phase, RequestStats & { histogram?: unknown }>>): Partial<Record<Phase, RequestStats>> {
	const out: Partial<Record<Phase, RequestStats>> = {};
	for (const phase of PHASES) {
		const pooled = phases[phase];
		if (pooled === undefined) continue;
		const { histogram: _histogram, ...stats } = pooled;
		out[phase] = stats;
	}
	return out;
}

function sumFailureCounts(lists: ReadonlyArray<readonly FailureCount[]>): FailureCount[] {
	const counts = new Map<string, FailureCount>();
	for (const list of lists) {
		for (const item of list) {
			const key = `${item.phase}\u0000${item.kind}`;
			const existing = counts.get(key);
			if (existing === undefined) counts.set(key, { phase: item.phase, kind: item.kind, count: item.count });
			else existing.count += item.count;
		}
	}
	return [...counts.values()].sort((a, b) => compareText(a.phase, b.phase) || compareText(a.kind, b.kind));
}

function poolRequestsSlice(
	derivation: SeriesRequests | SeriesRequestsV2,
	slice: ReadonlyArray<RequestsPoint | RequestsV2Point>,
	groupId: string | null,
	recordMap: ReadonlyMap<string, RequestsRecord | RequestsV2Record> | undefined,
): RequestsWindowPool {
	const counted = slice.filter((point) => point.counted);
	if (counted.length === 0) return { runs: 0, requests: 0, failed: 0, phases: {}, failures: [] };

	// Exact histogram pooling via reduced stream records when available for every counted Run in the slice.
	if (recordMap && counted.every((point) => recordMap.has(point.run))) {
		let requests = 0;
		let failed = 0;
		const sums = new Map<Phase, TallySum>();
		const failureLists: Array<readonly FailureCount[]> = [];
		for (const point of counted) {
			const record = recordMap.get(point.run) as RequestsRecord | RequestsV2Record;
			requests += record.succeeded;
			failed += record.failed;
			failureLists.push(record.failures);
			for (const phase of PHASES) {
				const runPhase = record.phases[phase];
				if (runPhase === undefined) continue;
				let sum = sums.get(phase);
				if (sum === undefined) {
					sum = new TallySum();
					sums.set(phase, sum);
				}
				sum.add(runPhase.tally);
			}
		}
		const phases: Partial<Record<Phase, RequestStats>> = {};
		for (const phase of PHASES) {
			const sum = sums.get(phase);
			if (sum === undefined) continue;
			const tally = sum.tally();
			if (tally !== null) phases[phase] = tallyStats(tally);
		}
		return { runs: counted.length, requests, failed, phases, failures: sumFailureCounts(failureLists) };
	}

	// Exact reuse when slice matches the entire all-time Series.
	const allCounted = derivation.points.filter((point) => point.counted);
	if (groupId === null && counted.length === allCounted.length) {
		return {
			runs: derivation.pool.runs,
			requests: derivation.pool.requests,
			failed: derivation.pool.failed,
			phases: stripRequestHistograms(derivation.pool.phases),
			failures: derivation.pool.failures,
		};
	}

	// Exact reuse when slice matches an entire all-time Group.
	if (groupId !== null) {
		const group = derivation.groups.find((g) => g.id === groupId);
		if (group !== undefined && counted.length === group.pool.runs) {
			return {
				runs: group.pool.runs,
				requests: group.pool.requests,
				failed: group.pool.failed,
				phases: stripRequestHistograms(group.pool.phases),
				failures: group.pool.failures,
			};
		}
	}

	// Exact reuse for a single counted Run.
	if (counted.length === 1) {
		const only = counted[0] as RequestsPoint | RequestsV2Point;
		return {
			runs: 1,
			requests: only.succeeded,
			failed: only.failed,
			phases: stripRequestHistograms(only.phases),
			failures: only.failures,
		};
	}

	// Deterministic point-based aggregation fallback when records are unavailable for a multi-run subset.
	let requests = 0;
	let failed = 0;
	for (const point of counted) {
		requests += point.succeeded;
		failed += point.failed;
	}
	const phases: Partial<Record<Phase, RequestStats>> = {};
	for (const phase of PHASES) {
		const entries = counted.flatMap((point) => (point.phases[phase] ? [point.phases[phase]!] : []));
		if (entries.length === 0) continue;
		let count = 0;
		let min = Number.POSITIVE_INFINITY;
		let max = Number.NEGATIVE_INFINITY;
		for (const e of entries) {
			count += e.count;
			if (e.min < min) min = e.min;
			if (e.max > max) max = e.max;
		}
		const values: Record<string, number | null> = {};
		const atOrAbove: Partial<Record<string, number>> = {};
		for (const p of REQUEST_PERCENTILES) {
			if (!requestSupports(count, p.perMille)) {
				values[p.name] = null;
				continue;
			}
			const perRun = entries.map((e) => e[p.name]).filter((v): v is number => v !== null);
			if (perRun.length > 0) {
				values[p.name] = median(perRun);
				atOrAbove[p.name] = requestAtOrAbove(count, p.perMille);
			} else {
				values[p.name] = null;
			}
		}
		phases[phase] = {
			count,
			min,
			max,
			p50: values.p50 ?? null,
			p90: values.p90 ?? null,
			p95: values.p95 ?? null,
			p99: values.p99 ?? null,
			"p99.9": values["p99.9"] ?? null,
			at_or_above: atOrAbove as RequestStats["at_or_above"],
		};
	}
	return {
		runs: counted.length,
		requests,
		failed,
		phases,
		failures: sumFailureCounts(counted.map((point) => point.failures)),
	};
}

export function buildRequestsWindows(
	derivation: SeriesRequests | SeriesRequestsV2,
	boundsMap: Readonly<Record<WindowName, WindowBounds>>,
	recordMap?: ReadonlyMap<string, RequestsRecord | RequestsV2Record>,
): Record<WindowName, RequestsWindow> {
	const buildOne = (bounds: WindowBounds): RequestsWindow => {
		const pts = derivation.points.filter((point) => inWindow(point.started_at, bounds));
		const groups = groupsInOrder(pts);
		const byGroup: Record<string, RequestsWindowGroup> = {};
		for (const group of groups) {
			const groupPts = pts.filter((point) => point.group === group);
			byGroup[group] = {
				...pointCounts(groupPts),
				...runSpan(groupPts),
				pool: poolRequestsSlice(derivation, groupPts, group, recordMap),
			};
		}
		return {
			start: bounds.start,
			end: bounds.end,
			...pointCounts(pts),
			groups,
			pool: poolRequestsSlice(derivation, pts, null, recordMap),
			by_group: byGroup,
		};
	};
	return { "1d": buildOne(boundsMap["1d"]), "7d": buildOne(boundsMap["7d"]), "30d": buildOne(boundsMap["30d"]), "365d": buildOne(boundsMap["365d"]) };
}

// ---------------------------------------------------------------- probes_v1 windows

export interface ProbesWindowGroup {
	runs: number;
	counted_runs: number;
	failed_runs: number;
	first_run_started_at: string;
	newest_run_started_at: string;
	pool: ProbesPool;
}

export interface ProbesWindow {
	start: string | null;
	end: string | null;
	runs: number;
	counted_runs: number;
	failed_runs: number;
	groups: string[];
	pool: ProbesPool;
	by_group: Record<string, ProbesWindowGroup>;
}

function poolProbesSlice(
	derivation: SeriesProbes,
	slice: readonly ProbePoint[],
	groupId: string | null,
	records: WindowRecords | null | undefined,
): ProbesPool {
	const counted = slice.filter((point) => point.counted);
	if (counted.length === 0) return { runs: 0, counts: emptyCounts(), spot_price: null, launch_latency: null };

	// Exact observation pooling via reduced stream records when available for every counted Run in the slice.
	if (records && counted.every((point) => records.probes.has(point.run))) {
		const counts = emptyCounts();
		const spotRuns: Array<{ started_at: string; prices: readonly number[] }> = [];
		const launchRuns: Array<{ times: readonly number[] }> = [];
		for (const point of counted) {
			const record = records.probes.get(point.run) as ProbesRecord;
			addCounts(counts, record.counts);
			spotRuns.push({ started_at: point.started_at, prices: record.spot_prices_usd });
			launchRuns.push({ times: record.launch_to_running_ns });
		}
		return {
			runs: counted.length,
			counts,
			spot_price: summarizePooledSpotPrice(spotRuns),
			launch_latency: summarizePooledLaunchLatency(launchRuns),
		};
	}

	// Exact reuse when slice matches entire all-time Series.
	const allCounted = derivation.points.filter((point) => point.counted);
	if (groupId === null && counted.length === allCounted.length) return derivation.pool;

	// Exact reuse when slice matches entire all-time Group.
	if (groupId !== null) {
		const group = derivation.groups.find((g) => g.id === groupId);
		if (group !== undefined && counted.length === group.pool.runs) return group.pool;
	}

	// Exact reuse when every counted Run has <= 1 observation per probe type (or single counted Run with exact percentiles).
	const counts = emptyCounts();
	for (const point of counted) addCounts(counts, point.counts);

	const spotPoints = counted.filter((point) => point.spot_price !== null);
	let spotPrice: PooledSpotPrice | null = null;
	if (spotPoints.length > 0) {
		if (spotPoints.every((point) => point.spot_price!.count === 1)) {
			spotPrice = summarizePooledSpotPrice(spotPoints.map((point) => ({ started_at: point.started_at, prices: [point.spot_price!.min_usd] })));
		} else if (spotPoints.length === 1) {
			const only = spotPoints[0] as ProbePoint;
			const sp = only.spot_price!;
			spotPrice = {
				runs: 1,
				count: sp.count,
				latest_usd: sp.latest_usd,
				latest_at: only.started_at,
				min_usd: sp.min_usd,
				p50_usd: sp.p50_usd,
				max_usd: sp.max_usd,
			};
		} else {
			const newest = spotPoints[spotPoints.length - 1] as ProbePoint;
			spotPrice = {
				runs: spotPoints.length,
				count: spotPoints.reduce((sum, p) => sum + p.spot_price!.count, 0),
				latest_usd: newest.spot_price!.latest_usd,
				latest_at: newest.started_at,
				min_usd: Math.min(...spotPoints.map((p) => p.spot_price!.min_usd)),
				p50_usd: median(spotPoints.map((p) => p.spot_price!.p50_usd)),
				max_usd: Math.max(...spotPoints.map((p) => p.spot_price!.max_usd)),
			};
		}
	}

	const launchPoints = counted.filter((point) => point.launch_latency !== null);
	let launchLatency: PooledLaunchLatency | null = null;
	if (launchPoints.length > 0) {
		if (launchPoints.every((point) => point.launch_latency!.count === 1)) {
			launchLatency = summarizePooledLaunchLatency(launchPoints.map((point) => ({ times: [point.launch_latency!.min_ns] })));
		} else if (launchPoints.length === 1) {
			const ll = (launchPoints[0] as ProbePoint).launch_latency!;
			launchLatency = { runs: 1, count: ll.count, min_ns: ll.min_ns, p50_ns: ll.p50_ns, p95_ns: ll.p95_ns, max_ns: ll.max_ns };
		} else {
			launchLatency = {
				runs: launchPoints.length,
				count: launchPoints.reduce((sum, p) => sum + p.launch_latency!.count, 0),
				min_ns: Math.min(...launchPoints.map((p) => p.launch_latency!.min_ns)),
				p50_ns: median(launchPoints.map((p) => p.launch_latency!.p50_ns)),
				p95_ns: median(launchPoints.map((p) => p.launch_latency!.p95_ns)),
				max_ns: Math.max(...launchPoints.map((p) => p.launch_latency!.max_ns)),
			};
		}
	}

	return { runs: counted.length, counts, spot_price: spotPrice, launch_latency: launchLatency };
}

export function buildProbesWindows(
	derivation: SeriesProbes,
	boundsMap: Readonly<Record<WindowName, WindowBounds>>,
	records?: WindowRecords | null,
): Record<WindowName, ProbesWindow> {
	const buildOne = (bounds: WindowBounds): ProbesWindow => {
		const pts = derivation.points.filter((point) => inWindow(point.started_at, bounds));
		const groups = groupsInOrder(pts);
		const byGroup: Record<string, ProbesWindowGroup> = {};
		for (const group of groups) {
			const groupPts = pts.filter((point) => point.group === group);
			byGroup[group] = {
				...pointCounts(groupPts),
				...runSpan(groupPts),
				pool: poolProbesSlice(derivation, groupPts, group, records),
			};
		}
		return {
			start: bounds.start,
			end: bounds.end,
			...pointCounts(pts),
			groups,
			pool: poolProbesSlice(derivation, pts, null, records),
			by_group: byGroup,
		};
	};
	return { "1d": buildOne(boundsMap["1d"]), "7d": buildOne(boundsMap["7d"]), "30d": buildOne(boundsMap["30d"]), "365d": buildOne(boundsMap["365d"]) };
}

// ---------------------------------------------------------------- economics_v1 windows

export const ECONOMICS_FIGURE_KEYS = [
	"usd_per_hour",
	"total_usd_per_hour",
	"usd_per_gb_s",
	"usd_per_10k_iops",
	"usd_per_1m_ops",
	"compute_usd_per_1m_ops",
	"transfer_usd_per_gb",
] as const;

export type EconomicsFigures = Record<(typeof ECONOMICS_FIGURE_KEYS)[number], number | null>;

export const ECONOMICS_UNIT_FIGURE_KEYS = ["usd_per_hour", "usd_per_gb_s", "usd_per_1m_ops", "compute_usd_per_1m_ops"] as const;

export type EconomicsUnitFigures = Record<(typeof ECONOMICS_UNIT_FIGURE_KEYS)[number], number | null>;

export interface CompactCpu {
	vcpus: number;
	physical_cores: number;
	threads_per_core: number;
}

export function compactCpu(cpu: ObservedCpu | null | undefined): CompactCpu | null {
	if (cpu === null || cpu === undefined) return null;
	return { vcpus: cpu.vcpus, physical_cores: cpu.physical_cores, threads_per_core: cpu.threads_per_core };
}

export function compactUnitFigures(ratios: UnitRatios | null | undefined): EconomicsUnitFigures | null {
	if (ratios === null || ratios === undefined) return null;
	const val = (f: Figure | null): number | null => (f !== null && f.covered ? f.value : null);
	return {
		usd_per_hour: val(ratios.usd_per_hour),
		usd_per_gb_s: val(ratios.usd_per_gb_s),
		usd_per_1m_ops: val(ratios.usd_per_1m_ops),
		compute_usd_per_1m_ops: val(ratios.compute_usd_per_1m_ops),
	};
}

export interface EconomicsWindowRatios {
	usd_per_hour: Figure;
	volume_usd_per_month: Figure | null;
	volume_usd_per_hour: Figure | null;
	total_usd_per_hour: Figure;
	usd_per_gb_s: Figure | null;
	usd_per_tb_transferred: Figure | null;
	usd_per_10k_iops: Figure | null;
	usd_per_10k_iops_month: Figure | null;
	usd_per_1m_ops: Figure | null;
	compute_usd_per_1m_ops: Figure | null;
	transfer_usd_per_gb: Figure | null;
	internet_egress_usd_per_gb: Figure | null;
}

export interface CompactCpu {
	vcpus: number;
	physical_cores: number;
	threads_per_core: number;
}

export interface EconomicsWindowGroup {
	covered: boolean;
	reason: string | null;
	basis_runs: number;
	first_run_started_at: string;
	newest_run_started_at: string;
	figures: EconomicsFigures;
}

export interface EconomicsWindow {
	start: string | null;
	end: string | null;
	covered: boolean;
	reason: string | null;
	groups: string[];
	basis_runs: number;
	cpu: CompactCpu | null;
	figures: EconomicsFigures;
	ratios: EconomicsWindowRatios;
	per_physical_core: UnitRatios | null;
	per_vcpu: UnitRatios | null;
	by_group: Record<string, EconomicsWindowGroup>;
}

const because = (f: Figure): Figure => (f.covered ? f : uncovered(f.reason));
const nullFigures = (): EconomicsFigures => ({
	usd_per_hour: null,
	total_usd_per_hour: null,
	usd_per_gb_s: null,
	usd_per_10k_iops: null,
	usd_per_1m_ops: null,
	compute_usd_per_1m_ops: null,
	transfer_usd_per_gb: null,
});

function isEbsSeries(ofEconomics: SeriesEconomics): boolean {
	return ofEconomics.profile.disk !== null && ofEconomics.profile.disk !== "instance_store";
}

function sameVolumeSpec(a: SeriesVolume, b: SeriesVolume): boolean {
	return (
		a.name === b.name &&
		a.type === b.type &&
		a.size_gib === b.size_gib &&
		(a.iops ?? null) === (b.iops ?? null) &&
		(a.throughput_mib_s ?? null) === (b.throughput_mib_s ?? null)
	);
}

function resolveGroupVolume(ofEconomics: SeriesEconomics, group: string): SeriesVolume | null {
	const byGroup = ofEconomics.volume_by_group;
	if (byGroup !== undefined) {
		return Object.hasOwn(byGroup, group) ? (byGroup[group] ?? null) : null;
	}
	return group === ofEconomics.group_id ? (ofEconomics.volume ?? null) : null;
}

function resolveWindowVolumeUncoveredReason(ofEconomics: SeriesEconomics, countedGroups: readonly string[]): string | null {
	if (!isEbsSeries(ofEconomics)) return null;
	if (countedGroups.length === 0) return "no counted Run in this window recorded an EBS volume spec";
	if (countedGroups.length === 1 && countedGroups[0] === ofEconomics.group_id) return null;

	let agreed: SeriesVolume | null = null;
	for (const group of countedGroups) {
		const gVol = resolveGroupVolume(ofEconomics, group);
		if (gVol === null) {
			return countedGroups.length === 1
				? `group ${group} recorded no EBS volume spec`
				: "not every contributing group in this window recorded an EBS volume spec";
		}
		if (agreed === null) {
			agreed = gVol;
		} else if (!sameVolumeSpec(agreed, gVol)) {
			return "contributing groups in this window recorded different EBS volume specs";
		}
	}
	// base.volume_usd_per_month/hour were priced from ofEconomics.volume (the newest group's spec).
	// Reuse them only when ofEconomics.volume is present and matches every counted group in this window.
	if (ofEconomics.volume === null) {
		return ofEconomics.group_id === null
			? "no counted Run in this window recorded an EBS volume spec"
			: `the newest group (${ofEconomics.group_id}) recorded no EBS volume spec`;
	}
	if (!sameVolumeSpec(agreed!, ofEconomics.volume)) {
		return countedGroups.length === 1
			? `group ${countedGroups[0]} recorded a different EBS volume spec than the newest group (${ofEconomics.group_id})`
			: `contributing groups in this window recorded a different EBS volume spec than the newest group (${ofEconomics.group_id})`;
	}
	return null;
}

function resolveGroupCpu(ofEconomics: SeriesEconomics, group: string): CompactCpu | null {
	const byGroup = ofEconomics.cpu_by_group;
	const raw =
		byGroup !== undefined
			? Object.hasOwn(byGroup, group)
				? (byGroup[group] ?? null)
				: null
			: group === ofEconomics.group_id
				? (ofEconomics.cpu ?? null)
				: null;
	if (raw === null) return null;
	return { vcpus: raw.vcpus, physical_cores: raw.physical_cores, threads_per_core: raw.threads_per_core };
}

function resolveWindowCpu(ofEconomics: SeriesEconomics, countedGroups: readonly string[]): { cpu: CompactCpu | null; reason: string | null } {
	if (countedGroups.length === 0) return { cpu: null, reason: "no counted Run in this window" };
	let agreed: CompactCpu | null = null;
	for (const group of countedGroups) {
		const gCpu = resolveGroupCpu(ofEconomics, group);
		if (gCpu === null) {
			if (countedGroups.length === 1 && group === ofEconomics.group_id && ofEconomics.per_physical_core !== null && !ofEconomics.per_physical_core.usd_per_hour.covered) {
				return { cpu: null, reason: ofEconomics.per_physical_core.usd_per_hour.reason };
			}
			return {
				cpu: null,
				reason:
					countedGroups.length === 1
						? `CPU topology was not recorded for group ${group}`
						: "CPU topology was not recorded for every contributing group in this window",
			};
		}
		if (agreed === null) {
			agreed = gCpu;
		} else if (agreed.vcpus !== gCpu.vcpus || agreed.physical_cores !== gCpu.physical_cores || agreed.threads_per_core !== gCpu.threads_per_core) {
			return { cpu: null, reason: "contributing groups in this window recorded different CPU topologies" };
		}
	}
	return { cpu: agreed, reason: null };
}

function computeWindowEconomics(
	ofEconomics: SeriesEconomics,
	basisRuns: number,
	pcts: RunsWindowPercentiles,
	emptyReason: string,
	countedGroups: readonly string[],
): {
	covered: boolean;
	reason: string | null;
	basis_runs: number;
	cpu: CompactCpu | null;
	figures: EconomicsFigures;
	ratios: EconomicsWindowRatios;
	per_physical_core: UnitRatios | null;
	per_vcpu: UnitRatios | null;
} {
	const profile = ofEconomics.profile;
	const base = ofEconomics.ratios;

	if (basisRuns === 0) {
		const noRuns = uncovered(emptyReason);
		const ratios: EconomicsWindowRatios = {
			usd_per_hour: noRuns,
			volume_usd_per_month: base.volume_usd_per_month === null ? null : noRuns,
			volume_usd_per_hour: base.volume_usd_per_hour === null ? null : noRuns,
			total_usd_per_hour: noRuns,
			usd_per_gb_s: profile.bandwidth ? noRuns : null,
			usd_per_tb_transferred: profile.bandwidth ? noRuns : null,
			usd_per_10k_iops: profile.iops ? noRuns : null,
			usd_per_10k_iops_month: profile.iops ? noRuns : null,
			usd_per_1m_ops: profile.per_operation || profile.s3_request !== null ? noRuns : null,
			compute_usd_per_1m_ops: profile.per_operation || profile.s3_request !== null ? noRuns : null,
			transfer_usd_per_gb: profile.transfer !== null ? noRuns : null,
			internet_egress_usd_per_gb: profile.network ? noRuns : null,
		};
		const emptyUnit: UnitRatios | null = profile.single_threaded_cpu
			? {
					usd_per_hour: noRuns,
					usd_per_gb_s: profile.bandwidth ? noRuns : null,
					usd_per_tb_transferred: profile.bandwidth ? noRuns : null,
					compute_usd_per_1m_ops: profile.per_operation ? noRuns : null,
					usd_per_1m_ops: profile.per_operation ? noRuns : null,
				}
			: null;
		return { covered: false, reason: emptyReason, basis_runs: 0, cpu: null, figures: nullFigures(), ratios, per_physical_core: emptyUnit, per_vcpu: emptyUnit };
	}

	const volumeUncoveredReason = resolveWindowVolumeUncoveredReason(ofEconomics, countedGroups);
	const volumeMonth: Figure | null =
		base.volume_usd_per_month === null ? null : volumeUncoveredReason !== null ? uncovered(volumeUncoveredReason) : base.volume_usd_per_month;
	const volumeHour: Figure | null =
		base.volume_usd_per_hour === null ? null : volumeUncoveredReason !== null ? uncovered(volumeUncoveredReason) : base.volume_usd_per_hour;
	const total: Figure = volumeUncoveredReason !== null ? uncovered(volumeUncoveredReason) : base.total_usd_per_hour;
	const cite = total.covered ? total.citations : [];
	const t = pcts.time_per_repetition_ns?.p50 ?? null;
	const bps = pcts.bytes_per_second?.p50 ?? null;
	const positive = (v: number | null): v is number => v !== null && Number.isFinite(v) && v > 0;
	const iops = profile.iops && positive(t) && Number.isFinite(1e9 / t) ? 1e9 / t : null;
	const ops = profile.operations_per_repetition;

	const withTotal = (make: (hourly: number) => Figure): Figure => (total.covered ? make(total.value) : because(total));
	const needs = (value: number | null, what: string, make: (value: number, hourly: number) => Figure): Figure =>
		value === null ? uncovered(`no counted Run in this window gives ${what}`) : withTotal((hourly) => make(value, hourly));

	const usdPerGbS = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) => figure(hourly / (rate / 1e9), "USD per hour per GB/s", `${hourly} per hour ÷ (${rate} bytes per second ÷ 10^9)`, cite))
		: null;
	const usdPerTb = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) =>
				figure((hourly * (1e12 / rate)) / 3600, "USD per 10^12 bytes", `${hourly} per hour × (10^12 ÷ ${rate} bytes per second) ÷ 3600 seconds`, cite),
			)
		: null;
	const usdPer10kIops = profile.iops
		? needs(iops, "a time per repetition", (rate, hourly) => figure(hourly / (rate / 10000), "USD per hour per 10,000 IOPS", `${hourly} per hour ÷ (${rate} IOPS ÷ 10,000)`, cite))
		: null;
	const usdPer10kIopsMonth = profile.iops
		? needs(iops, "a time per repetition", (rate, hourly) =>
				figure((hourly * HOURS_PER_MONTH) / (rate / 10000), "USD per month per 10,000 IOPS", `${hourly} per hour × ${HOURS_PER_MONTH} hours ÷ (${rate} IOPS ÷ 10,000)`, cite),
			)
		: null;
	const compute =
		profile.per_operation || profile.s3_request !== null
			? needs(t, "a time per repetition", (time, hourly) =>
					figure(
						(hourly / 3600) * (time / ops / 1e9) * 1e6,
						"USD per 10^6 operations",
						`(${hourly} per hour ÷ 3600 seconds) × (${time} ns ÷ ${ops} operations per repetition ÷ 10^9) × 10^6`,
						cite,
					),
				)
			: null;
	const perMillion: Figure | null = profile.s3_request !== null ? base.usd_per_1m_ops : compute;

	const ratios: EconomicsWindowRatios = {
		usd_per_hour: base.usd_per_hour,
		volume_usd_per_month: volumeMonth,
		volume_usd_per_hour: volumeHour,
		total_usd_per_hour: total,
		usd_per_gb_s: usdPerGbS,
		usd_per_tb_transferred: usdPerTb,
		usd_per_10k_iops: usdPer10kIops,
		usd_per_10k_iops_month: usdPer10kIopsMonth,
		usd_per_1m_ops: perMillion,
		compute_usd_per_1m_ops: compute,
		transfer_usd_per_gb: base.transfer_usd_per_gb,
		internet_egress_usd_per_gb: base.internet_egress_usd_per_gb,
	};

	const val = (f: Figure | null): number | null => (f !== null && f.covered ? f.value : null);
	const figures: EconomicsFigures = {
		usd_per_hour: val(ratios.usd_per_hour),
		total_usd_per_hour: val(ratios.total_usd_per_hour),
		usd_per_gb_s: val(ratios.usd_per_gb_s),
		usd_per_10k_iops: val(ratios.usd_per_10k_iops),
		usd_per_1m_ops: val(ratios.usd_per_1m_ops),
		compute_usd_per_1m_ops: val(ratios.compute_usd_per_1m_ops),
		transfer_usd_per_gb: val(ratios.transfer_usd_per_gb),
	};

	const resolvedCpu = resolveWindowCpu(ofEconomics, countedGroups);
	const windowBasis = { time_per_repetition_ns: t, bytes_per_second: bps, operations_per_repetition: ops };
	let perPhysicalCore: UnitRatios | null = null;
	let perVcpu: UnitRatios | null = null;
	if (profile.single_threaded_cpu) {
		let perCoreHourly: Figure;
		let perVcpuHourly: Figure;
		if (!base.usd_per_hour.covered) {
			perCoreHourly = because(base.usd_per_hour);
			perVcpuHourly = because(base.usd_per_hour);
		} else if (resolvedCpu.cpu === null) {
			const reason = resolvedCpu.reason ?? "CPU topology was not recorded for this window";
			perCoreHourly = uncovered(reason);
			perVcpuHourly = uncovered(reason);
		} else {
			perCoreHourly = figure(
				base.usd_per_hour.value / resolvedCpu.cpu.physical_cores,
				"USD per hour per physical core",
				`${base.usd_per_hour.value} per hour ÷ ${resolvedCpu.cpu.physical_cores} physical_cores`,
				base.usd_per_hour.citations,
			);
			perVcpuHourly = figure(
				base.usd_per_hour.value / resolvedCpu.cpu.vcpus,
				"USD per hour per vCPU",
				`${base.usd_per_hour.value} per hour ÷ ${resolvedCpu.cpu.vcpus} vcpus`,
				base.usd_per_hour.citations,
			);
		}
		perPhysicalCore = unitRatiosFromHourly(profile, perCoreHourly, windowBasis, "no counted Run in this window gives");
		perVcpu = unitRatiosFromHourly(profile, perVcpuHourly, windowBasis, "no counted Run in this window gives");
	}

	return {
		covered: ofEconomics.covered,
		reason: ofEconomics.reason,
		basis_runs: basisRuns,
		cpu: resolvedCpu.cpu,
		figures,
		ratios,
		per_physical_core: perPhysicalCore,
		per_vcpu: perVcpu,
	};
}

export function buildEconomicsWindows(
	ofEconomics: SeriesEconomics,
	runsWindows: Readonly<Record<WindowName, RunsWindow>>,
	opsWindows?: Readonly<Record<WindowName, OpsWindow>>,
): Record<WindowName, EconomicsWindow> {
	const preferOps = (runsBps: RunsWindowPercentiles["bytes_per_second"], opsBps: OpsBps | null | undefined): opsBps is OpsBps =>
		ofEconomics.profile.bandwidth &&
		opsBps != null &&
		Number.isFinite(opsBps.p50) &&
		opsBps.p50 > 0 &&
		(runsBps === null || opsBps.runs > runsBps.count);

	const buildOne = (w: WindowName): EconomicsWindow => {
		const rw = runsWindows[w];
		const ow = opsWindows?.[w];
		const useWholeOps = preferOps(rw.percentiles.bytes_per_second, ow?.pool.bytes_per_second);
		const wholePcts: RunsWindowPercentiles = useWholeOps
			? {
					...rw.percentiles,
					bytes_per_second: {
						count: ow!.pool.bytes_per_second!.runs,
						p5: ow!.pool.bytes_per_second!.min,
						p50: ow!.pool.bytes_per_second!.p50,
						p95: ow!.pool.bytes_per_second!.max,
					},
				}
			: rw.percentiles;
		const wholeBasisRuns = useWholeOps ? ow!.pool.bytes_per_second!.runs : rw.counted_runs;
		const countedWindowGroups = useWholeOps
			? ow!.groups.filter((g) => (ow!.by_group[g]?.pool.bytes_per_second?.runs ?? 0) > 0)
			: rw.groups.filter((g) => (rw.by_group[g]?.counted_runs ?? 0) > 0);
		const whole = computeWindowEconomics(ofEconomics, wholeBasisRuns, wholePcts, "no counted Run in this window", countedWindowGroups);
		const byGroup: Record<string, EconomicsWindowGroup> = {};
		for (const group of rw.groups) {
			const rg = rw.by_group[group]!;
			const og = ow?.by_group[group];
			const useGroupOps = preferOps(rg.percentiles.bytes_per_second, og?.pool.bytes_per_second);
			const groupPcts: RunsWindowPercentiles = useGroupOps
				? {
						...rg.percentiles,
						bytes_per_second: {
							count: og!.pool.bytes_per_second!.runs,
							p5: og!.pool.bytes_per_second!.min,
							p50: og!.pool.bytes_per_second!.p50,
							p95: og!.pool.bytes_per_second!.max,
						},
					}
				: rg.percentiles;
			const groupBasisRuns = useGroupOps ? og!.pool.bytes_per_second!.runs : rg.counted_runs;
			const computed = computeWindowEconomics(
				ofEconomics,
				groupBasisRuns,
				groupPcts,
				"no counted Run in this group in this window",
				groupBasisRuns > 0 ? [group] : [],
			);
			byGroup[group] = {
				covered: computed.covered,
				reason: computed.reason,
				basis_runs: computed.basis_runs,
				first_run_started_at: rg.first_run_started_at,
				newest_run_started_at: rg.newest_run_started_at,
				figures: computed.figures,
			};
		}
		return {
			start: rw.start,
			end: rw.end,
			...whole,
			groups: rw.groups,
			by_group: byGroup,
		};
	};
	return { "1d": buildOne("1d"), "7d": buildOne("7d"), "30d": buildOne("30d"), "365d": buildOne("365d") };
}

// ---------------------------------------------------------------- compact per-window findings summary

export interface WindowFindingsV2Summary {
	method: { name: "findings"; version: 2 };
	count: number;
	by_severity: { high: number; medium: number; info: number };
	by_kind: Record<FindingV2Kind, number>;
}

export function summarizeWindowFindingsV2(findings: readonly FindingV2[], bounds: WindowBounds): WindowFindingsV2Summary {
	const overlapping = findings.filter((finding) => findingOverlapsWindow(finding, bounds));
	const bySeverity = {
		high: overlapping.filter((f) => f.severity === "high").length,
		medium: overlapping.filter((f) => f.severity === "medium").length,
		info: overlapping.filter((f) => f.severity === "info").length,
	};
	const byKind = Object.fromEntries(FINDING_V2_KINDS.map((kind) => [kind, overlapping.filter((f) => f.kind === kind).length])) as Record<FindingV2Kind, number>;
	return {
		method: { name: "findings", version: 2 },
		count: overlapping.length,
		by_severity: bySeverity,
		by_kind: byKind,
	};
}
