/**
 * Method findings, version 1: the detectors, and the statistics they use.
 *
 * Each detector reads one Series of Method runs v1 (its counted Runs' times
 * per repetition, in time order, and its split-fact groups), or Method
 * economics v1's figures, and gives what it found as plain numbers; index.ts
 * names, ranks and words them. No randomness anywhere: the optimal partition
 * into levels is found exactly, by dynamic programming over the sorted
 * values, and every tie is broken by order.
 */

import { canonicalJson, compareText } from "../../run";
import type { Figure, SeriesEconomics } from "../../economics/v1/index";
import { SPLIT_FACTS } from "../../runs/v1/facts";
import { median } from "../../runs/v1/numbers";
import type { Group, SeriesDerivation } from "../../runs/v1/output";
import { compareSeries } from "../../series";

/** Every threshold a detector uses, written into the file beside the findings. */
export const THRESHOLDS = Object.freeze({
	/** code_or_kernel_shift: counted Runs each group needs. */
	shift_min_runs: 3,
	/** code_or_kernel_shift: the least relative change of the median. */
	shift_min_relative: 0.05,
	/** code_or_kernel_shift: the change must exceed this many times the larger of the two groups' median absolute deviations. */
	shift_mad_multiple: 2,
	/** cloud_drift: counted Runs the group needs. */
	drift_min_runs: 6,
	/** cloud_drift: the tail is the newest min(this, ⌊n / 3⌋) Runs. */
	drift_max_tail: 4,
	/** cloud_drift: both z-scores must exceed this. */
	drift_min_z: 2,
	/** cloud_drift on the newest Run alone: both z-scores must reach this. */
	drift_newest_min_z: 4,
	/** cloud_drift: the least relative change of the median. */
	drift_min_relative: 0.05,
	/** The scale that makes a median absolute deviation estimate a standard deviation for normal data. */
	mad_scale: 1.4826,
	/** multimodal_levels: counted Runs the group needs. */
	levels_min_runs: 6,
	/** multimodal_levels: Runs each level needs. */
	levels_min_level_runs: 2,
	/** multimodal_levels: adjacent levels' medians must differ by at least this, relative to the lower. */
	levels_min_separation: 0.1,
	/** multimodal_levels: the gap between adjacent levels must exceed this many times the larger of their median absolute deviations. */
	levels_gap_mad_multiple: 2,
	/** multimodal_levels: the least share of the variance the levels explain. */
	levels_min_variance_explained: 0.8,
	/** multimodal_levels: three levels are chosen over two only when they explain at least this much more of the variance. */
	levels_min_third_gain: 0.12,
	/** best_value: distinct instance types needed. */
	best_value_min_instance_types: 2,
});

/** The median absolute deviation from the median. */
export function mad(values: readonly number[]): number {
	const center = median(values);
	return median(values.map((value) => Math.abs(value - center)));
}

/**
 * The sample standard deviation (n − 1); 0 for one value. By Welford's
 * algorithm: equal values give exactly 0 (the mean is the first value, and
 * every deviation from it is 0), where a mean summed first can round away
 * from them and leave a deviation that is not there.
 */
export function stddev(values: readonly number[]): number {
	if (values.length < 2) return 0;
	let mean = 0;
	let squares = 0;
	let n = 0;
	for (const value of values) {
		n++;
		const delta = value - mean;
		mean += delta / n;
		squares += delta * (value - mean);
	}
	return Math.sqrt(Math.max(0, squares) / (n - 1));
}

/** One counted Run of a Series: its id, its group, and its time per repetition. */
export interface Observation {
	run: string;
	group: string;
	ns: number;
}

/** The counted Runs of a Series with a time per repetition, in time order (runs v1 lists its points so). */
export function observations(series: SeriesDerivation): Observation[] {
	return series.points.flatMap((point) =>
		point.counted && point.time_per_repetition_ns !== null && Number.isFinite(point.time_per_repetition_ns)
			? [{ run: point.run, group: point.group, ns: point.time_per_repetition_ns }]
			: [],
	);
}

/** A group's counted Runs, in time order. */
export function byGroup(list: readonly Observation[]): Map<string, Observation[]> {
	const groups = new Map<string, Observation[]>();
	for (const observation of list) {
		const members = groups.get(observation.group) ?? [];
		members.push(observation);
		groups.set(observation.group, members);
	}
	return groups;
}

// ---- code_or_kernel_shift ----

/** Split facts whose change means the hardware or the measurement changed, not the code: a shift across one of them is not a code or kernel shift. */
export const CONFOUNDING_FACTS: readonly string[] = ["cpuid", "lscpu", "sys_cpu", "samples"];

export interface GroupFigure {
	group: string;
	runs: number;
	median_ns: number;
	mad_ns: number;
}

export interface Shift {
	cause: "binary" | "kernel" | "binary_and_kernel";
	direction: "faster" | "slower";
	pct_change: number;
	before: GroupFigure;
	after: GroupFigure;
	changed_facts: string[];
}

function groupFigure(group: string, members: readonly Observation[]): GroupFigure {
	const values = members.map((member) => member.ns);
	return { group, runs: values.length, median_ns: median(values), mad_ns: mad(values) };
}

/**
 * Each shift between a group and the one before it in time: for each group
 * but the first to have a counted Run, the group of the counted Run just
 * before its first. Only when the binary or the kernel, or both, differ
 * between the two and no confounding fact does, both have at least
 * shift_min_runs counted Runs, the median moved by at least
 * shift_min_relative, and by more than shift_mad_multiple times the larger
 * median absolute deviation.
 */
export function detectShifts(series: SeriesDerivation): Shift[] {
	const list = observations(series);
	const groups = byGroup(list);
	const facts = new Map<string, Group["facts"]>(series.groups.map((group) => [group.id, group.facts]));
	const seen = new Set<string>();
	const shifts: Shift[] = [];
	for (let i = 0; i < list.length; i++) {
		const current = list[i] as Observation;
		// Only a group's first counted Run starts a shift, from the group of the counted Run just before it.
		if (seen.has(current.group)) continue;
		seen.add(current.group);
		if (i === 0) continue;
		const previous = list[i - 1] as Observation;
		const beforeFacts = facts.get(previous.group);
		const afterFacts = facts.get(current.group);
		if (beforeFacts === undefined || afterFacts === undefined) continue;
		const order = SPLIT_FACTS.map(({ fact }) => fact);
		const names = [...new Set([...order, ...Object.keys(beforeFacts), ...Object.keys(afterFacts)])];
		const changed = names.filter((name) => (beforeFacts[name] ?? null) !== (afterFacts[name] ?? null));
		const binary = changed.includes("binary");
		const kernel = changed.includes("kernel");
		if (!binary && !kernel) continue;
		if (changed.some((name) => CONFOUNDING_FACTS.includes(name))) continue;
		const beforeMembers = groups.get(previous.group) ?? [];
		const afterMembers = groups.get(current.group) ?? [];
		if (beforeMembers.length < THRESHOLDS.shift_min_runs || afterMembers.length < THRESHOLDS.shift_min_runs) continue;
		const before = groupFigure(previous.group, beforeMembers);
		const after = groupFigure(current.group, afterMembers);
		if (!(before.median_ns > 0)) continue;
		const delta = after.median_ns - before.median_ns;
		const relative = Math.abs(delta) / before.median_ns;
		if (!(relative >= THRESHOLDS.shift_min_relative)) continue;
		if (!(Math.abs(delta) > THRESHOLDS.shift_mad_multiple * Math.max(before.mad_ns, after.mad_ns))) continue;
		const pct = (delta / before.median_ns) * 100;
		if (!Number.isFinite(pct)) continue;
		shifts.push({
			cause: binary && kernel ? "binary_and_kernel" : binary ? "binary" : "kernel",
			direction: delta < 0 ? "faster" : "slower",
			pct_change: pct,
			before,
			after,
			changed_facts: changed,
		});
	}
	return shifts;
}

// ---- multimodal_levels ----

export interface Level {
	median_ns: number;
	min_ns: number;
	max_ns: number;
	runs: number;
	share: number;
	mad_ns: number;
	run_ids: string[];
}

export interface Levels {
	k: 2 | 3;
	levels: Level[];
	variance_explained: number;
	/** What k = 2 explains, for comparison when three levels were chosen. */
	variance_explained_two: number;
	/** Whether the levels alternate in time (more changes of level, Run to Run, than k − 1). */
	interleaved: boolean;
}

/**
 * The partition of sorted values into k contiguous parts of at least `least`
 * values each that has the least sum of squared deviations from each part's
 * mean: exactly, by dynamic programming (the optimal k-means partition of
 * values on a line is contiguous in sorted order). Ties go to the earliest
 * boundary. Returns the starts of parts 2..k and the sum, or null when there
 * are too few values.
 */
export function partition(sorted: readonly number[], k: number, least: number): { starts: number[]; sse: number } | null {
	const n = sorted.length;
	if (k < 1 || n < k * least) return null;
	// Shifted by the middle value, so that the sums of squares stay small and exact where they can.
	const shift = sorted[Math.floor(n / 2)] as number;
	const sums = new Float64Array(n + 1);
	const squares = new Float64Array(n + 1);
	for (let i = 0; i < n; i++) {
		const y = (sorted[i] as number) - shift;
		sums[i + 1] = (sums[i] as number) + y;
		squares[i + 1] = (squares[i] as number) + y * y;
	}
	const cost = (from: number, to: number): number => {
		const count = to - from;
		const sum = (sums[to] as number) - (sums[from] as number);
		return Math.max(0, (squares[to] as number) - (squares[from] as number) - (sum * sum) / count);
	};
	// best[c][j]: least cost of the first j values in c parts; from[c][j]: where the last part starts.
	const best: Float64Array[] = [];
	const from: Int32Array[] = [];
	for (let c = 0; c <= k; c++) {
		best.push(new Float64Array(n + 1).fill(Number.POSITIVE_INFINITY));
		from.push(new Int32Array(n + 1).fill(-1));
	}
	(best[0] as Float64Array)[0] = 0;
	for (let c = 1; c <= k; c++) {
		const row = best[c] as Float64Array;
		const back = from[c] as Int32Array;
		const prior = best[c - 1] as Float64Array;
		for (let j = c * least; j <= n; j++) {
			for (let i = (c - 1) * least; i <= j - least; i++) {
				const base = prior[i] as number;
				if (base === Number.POSITIVE_INFINITY) continue;
				const total = base + cost(i, j);
				if (total < (row[j] as number)) {
					row[j] = total;
					back[j] = i;
				}
			}
		}
	}
	const sse = (best[k] as Float64Array)[n] as number;
	if (!Number.isFinite(sse)) return null;
	const starts: number[] = [];
	let j = n;
	for (let c = k; c >= 1; c--) {
		const i = (from[c] as Int32Array)[j] as number;
		if (c > 1) starts.unshift(i);
		j = i;
	}
	return { starts, sse };
}

/** The parts of sorted observations at the given starts. */
function parts<T>(sorted: readonly T[], starts: readonly number[]): T[][] {
	const bounds = [0, ...starts, sorted.length];
	return bounds.slice(1).map((end, index) => sorted.slice(bounds[index] as number, end));
}

function levelOf(members: readonly Observation[], total: number): Level {
	const values = members.map((member) => member.ns);
	return {
		median_ns: median(values),
		min_ns: Math.min(...values),
		max_ns: Math.max(...values),
		runs: values.length,
		share: values.length / total,
		mad_ns: mad(values),
		run_ids: members.map((member) => member.run),
	};
}

/** Whether levels qualify: adjacent medians far enough apart, and a clear gap between adjacent levels. */
function separated(levels: readonly Level[]): boolean {
	for (let i = 1; i < levels.length; i++) {
		const lower = levels[i - 1] as Level;
		const upper = levels[i] as Level;
		if (!(lower.median_ns > 0)) return false;
		if (!((upper.median_ns - lower.median_ns) / lower.median_ns >= THRESHOLDS.levels_min_separation)) return false;
		if (!(upper.min_ns - lower.max_ns > THRESHOLDS.levels_gap_mad_multiple * Math.max(lower.mad_ns, upper.mad_ns))) return false;
	}
	return true;
}

/**
 * Whether a group's counted Runs (in time order) sit at two or three levels:
 * the optimal partition into k levels of at least levels_min_level_runs Runs
 * each, for k = 2 and 3, qualifies when adjacent medians differ by at least
 * levels_min_separation, the gap between adjacent levels exceeds
 * levels_gap_mad_multiple times their larger median absolute deviation, and
 * the levels explain at least levels_min_variance_explained of the variance.
 * Three levels are chosen only when they qualify and explain at least
 * levels_min_third_gain more than two do; otherwise two, when they qualify.
 */
export function detectLevels(members: readonly Observation[]): Levels | null {
	const n = members.length;
	if (n < THRESHOLDS.levels_min_runs) return null;
	const sorted = members.map((member, index) => ({ member, index })).sort((a, b) => a.member.ns - b.member.ns || a.index - b.index);
	const values = sorted.map((entry) => entry.member.ns);
	const one = partition(values, 1, 1);
	if (one === null || !(one.sse > 0)) return null;
	const evaluate = (k: 2 | 3): { levels: Level[]; explained: number; labels: number[] } | null => {
		const found = partition(values, k, THRESHOLDS.levels_min_level_runs);
		if (found === null) return null;
		const split = parts(sorted, found.starts);
		const levels = split.map((part) => levelOf(part.map((entry) => entry.member), n));
		const labels = new Array<number>(n).fill(0);
		split.forEach((part, level) => {
			for (const entry of part) labels[entry.index] = level;
		});
		return { levels, explained: 1 - found.sse / one.sse, labels };
	};
	const two = evaluate(2);
	const three = evaluate(3);
	const qualifies = (candidate: typeof two): boolean =>
		candidate !== null && candidate.explained >= THRESHOLDS.levels_min_variance_explained && separated(candidate.levels) && Number.isFinite(candidate.explained);
	const twoExplained = two?.explained ?? 0;
	let chosen: { k: 2 | 3; found: NonNullable<typeof two> } | null = null;
	if (three !== null && qualifies(three) && three.explained - twoExplained >= THRESHOLDS.levels_min_third_gain) chosen = { k: 3, found: three };
	else if (two !== null && qualifies(two)) chosen = { k: 2, found: two };
	if (chosen === null) return null;
	let changes = 0;
	for (let i = 1; i < n; i++) if (chosen.found.labels[i] !== chosen.found.labels[i - 1]) changes++;
	return {
		k: chosen.k,
		levels: chosen.found.levels,
		variance_explained: chosen.found.explained,
		variance_explained_two: twoExplained,
		interleaved: changes > chosen.k - 1,
	};
}

// ---- cloud_drift ----

export interface Drift {
	window: "tail" | "newest_run";
	direction: "faster" | "slower";
	pct_change: number;
	z_score: number;
	robust_z_score: number;
	recent: { runs: number; median_ns: number; run_ids: string[] };
	baseline: { runs: number; median_ns: number; mad_ns: number; stddev_ns: number; first_run: string; last_run: string };
}

/** The test of a recent window against the Runs before it; null when it does not pass. */
function windowTest(baseline: readonly Observation[], recent: readonly Observation[], minZ: number, window: Drift["window"]): Drift | null {
	const base = baseline.map((member) => member.ns);
	const tail = recent.map((member) => member.ns);
	const center = median(base);
	const spread = stddev(base);
	const deviation = mad(base);
	if (!(center > 0) || !(spread > 0)) return null;
	const delta = median(tail) - center;
	const relative = Math.abs(delta) / center;
	if (!(relative >= THRESHOLDS.drift_min_relative)) return null;
	const z = Math.abs(delta) / spread;
	const robustScale = deviation > 0 ? THRESHOLDS.mad_scale * deviation : spread;
	const robust = Math.abs(delta) / robustScale;
	const passes = window === "tail" ? z > minZ && robust > minZ : z >= minZ && robust >= minZ;
	if (!passes) return null;
	// Every recent Run on the same side of the baseline's median: a shift, not one stray Run.
	if (!tail.every((value) => (delta > 0 ? value > center : value < center))) return null;
	// The newest Run alone counts only beyond everything before it.
	if (window === "newest_run" && !(delta > 0 ? (tail[0] as number) > Math.max(...base) : (tail[0] as number) < Math.min(...base))) return null;
	const pct = (delta / center) * 100;
	if (![pct, z, robust].every(Number.isFinite)) return null;
	return {
		window,
		direction: delta < 0 ? "faster" : "slower",
		pct_change: pct,
		z_score: z,
		robust_z_score: robust,
		recent: { runs: tail.length, median_ns: median(tail), run_ids: recent.map((member) => member.run) },
		baseline: {
			runs: base.length,
			median_ns: center,
			mad_ns: deviation,
			stddev_ns: spread,
			first_run: (baseline[0] as Observation).run,
			last_run: (baseline[baseline.length - 1] as Observation).run,
		},
	};
}

/**
 * Whether a group's newest Runs moved away from the Runs before them, every
 * split fact unchanged: with n ≥ drift_min_runs counted Runs, the tail is the
 * newest min(drift_max_tail, ⌊n / 3⌋), the baseline the rest. The tail's
 * median against the baseline's must move by at least drift_min_relative and
 * by more than drift_min_z both in the baseline's standard deviations and in
 * its median absolute deviations × mad_scale (its standard deviation when that
 * is 0), with every tail Run on the same side of the baseline's median. When
 * the tail does not, the newest Run alone against all before it, at
 * drift_newest_min_z and beyond the least or greatest before it. Not when the
 * baseline itself sits at several levels (detectLevels), whose Runs landing on
 * one level are no drift.
 */
export function detectDrift(members: readonly Observation[]): Drift | null {
	const n = members.length;
	if (n < THRESHOLDS.drift_min_runs) return null;
	const k = Math.min(THRESHOLDS.drift_max_tail, Math.floor(n / 3));
	const baseline = members.slice(0, n - k);
	if (detectLevels(baseline) !== null) return null;
	const tail = windowTest(baseline, members.slice(n - k), THRESHOLDS.drift_min_z, "tail");
	if (tail !== null) return tail;
	const before = members.slice(0, n - 1);
	if (detectLevels(before) !== null) return null;
	return windowTest(before, members.slice(n - 1), THRESHOLDS.drift_newest_min_z, "newest_run");
}

// ---- best_value ----

/** The economics figures best_value compares, in the order it prefers them. */
export const VALUE_METRICS = ["usd_per_gb_s", "usd_per_10k_iops", "compute_usd_per_1m_ops"] as const;
export type ValueMetric = (typeof VALUE_METRICS)[number];

export interface ValueEntry {
	series: SeriesEconomics;
	instance_type: string;
	value: number;
	figure: Extract<Figure, { covered: true }>;
}

export interface BestValue {
	metric: ValueMetric;
	unit: string;
	leader: ValueEntry;
	runner_up: ValueEntry;
	advantage: number;
	candidates: number;
	instance_types: string[];
}

/**
 * For each set of covered Series that share benchmark, params, build, service
 * and provider: the first metric of VALUE_METRICS covered on at least
 * best_value_min_instance_types instance types, its lowest value (the leader,
 * ties to the Series listed first) and the lowest on another instance type
 * (the runner-up), and how many times the leader's value the runner-up's is.
 */
export function detectBestValue(derivations: readonly SeriesEconomics[]): BestValue[] {
	const sets = new Map<string, SeriesEconomics[]>();
	for (const derivation of derivations) {
		if (!derivation.covered) continue;
		const { series } = derivation;
		const key = canonicalJson({ benchmark: series.benchmark, params: series.params, build: series.build, service: series.service, provider: series.target.provider });
		const members = sets.get(key) ?? [];
		members.push(derivation);
		sets.set(key, members);
	}
	const found: BestValue[] = [];
	for (const key of [...sets.keys()].sort(compareText)) {
		const members = (sets.get(key) as SeriesEconomics[]).slice().sort((a, b) => compareSeries(a.series, b.series));
		for (const metric of VALUE_METRICS) {
			const entries: ValueEntry[] = members.flatMap((series) => {
				const f = series.ratios[metric];
				const type = series.series.target.instance_type;
				return f !== null && f.covered && typeof type === "string" && Number.isFinite(f.value) && f.value > 0 ? [{ series, instance_type: type, value: f.value, figure: f }] : [];
			});
			const types = [...new Set(entries.map((entry) => entry.instance_type))].sort(compareText);
			if (types.length < THRESHOLDS.best_value_min_instance_types) continue;
			const ranked = entries.slice().sort((a, b) => a.value - b.value || compareSeries(a.series.series, b.series.series));
			const leader = ranked[0] as ValueEntry;
			const runner = ranked.find((entry) => entry.instance_type !== leader.instance_type) as ValueEntry;
			const advantage = runner.value / leader.value;
			if (Number.isFinite(advantage)) {
				found.push({ metric, unit: leader.figure.unit, leader, runner_up: runner, advantage, candidates: entries.length, instance_types: types });
			}
			break;
		}
	}
	return found;
}
