/**
 * Method findings, version 2: full-timeline dated detectors and the statistics they use.
 *
 * Each detector reads one Series of Method runs v1 (its counted Runs' times
 * per repetition and start timestamps, in time order, and its split-fact
 * groups), or Method economics v1's figures, and gives what it found as plain
 * numbers with exact Run-derived start and end timestamps; index.ts names,
 * ranks and words them. No randomness anywhere: the optimal partition into
 * levels and the optimal contiguous step-change split are found exactly, and
 * every tie is broken by order.
 */

import { canonicalJson, compareText } from "../../run";
import type { Figure, SeriesEconomics } from "../../economics/v1/index";
import { regionOfZoneId } from "../../economics/v1/prices";
import { S3_EXPRESS_SERVICE } from "../../economics/v1/ratios";
import type { SeriesDerivation as OpsSeries } from "../../ops/v1/index";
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
	/** cloud_step: counted Runs each side of the contiguous split needs. */
	step_min_segment_runs: 4,
	/** cloud_step: the least relative change of the median between before and after regimes. */
	step_min_relative: 0.1,
	/** cloud_step: the change must exceed this many times the larger of the two segments' median absolute deviations. */
	step_mad_multiple: 2,
	/** cloud_step: the least share of the group's variance the contiguous split explains. */
	step_min_variance_explained: 0.8,
	/** cloud_step: each side of the split must have at least this share of its Runs closer to its own median than the other side's. */
	step_min_purity: 0.9,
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
	/** cloud_drift: the least relative change of the median when the baseline standard deviation is 0. */
	drift_zero_sd_min_relative: 0.15,
	/** Relative scale floor (fraction of baseline median) used to compute finite z-scores when the baseline standard deviation is 0. */
	zero_sd_scale_floor: 0.01,
	/** transient_spike: counted Runs the group needs. */
	spike_min_runs: 8,
	/** transient_spike: normal Runs required immediately before and immediately after the burst. */
	spike_min_flank_runs: 2,
	/** transient_spike: the greatest number of consecutive Runs in one burst. */
	spike_max_burst_runs: 8,
	/** transient_spike: counted baseline Runs outside detected bursts the group needs. */
	spike_min_baseline_runs: 6,
	/** transient_spike: the least relative change from the baseline median for every Run in the burst. */
	spike_min_relative: 0.15,
	/** transient_spike: the least z-score against the baseline standard deviation. */
	spike_min_z: 3,
	/** transient_spike: the least robust z-score against the baseline median absolute deviation × mad_scale. */
	spike_min_robust_z: 4,
	/** transient_spike: the greatest allowed relative baseline spread (robust scale / median) so noisy baselines do not fire. */
	spike_max_baseline_cv: 0.25,
	/** The scale that makes a median absolute deviation estimate a standard deviation for normal data. */
	mad_scale: 1.4826,
	/** multimodal_levels: counted Runs the group needs. */
	levels_min_runs: 15,
	/** multimodal_levels: Runs each level needs. */
	levels_min_level_runs: 4,
	/** multimodal_levels: the least share of the group's Runs each level must hold, so rare holiday bursts stay transient_spike rather than multimodal_levels. */
	levels_min_share: 0.15,
	/** multimodal_levels: adjacent levels' medians must differ by at least this, relative to the lower. */
	levels_min_separation: 0.15,
	/** multimodal_levels: the gap between adjacent levels must exceed this many times the larger of their median absolute deviations. */
	levels_gap_mad_multiple: 2,
	/** multimodal_levels: adjacent levels' medians must differ by at least this many times their pooled within-level scale. */
	levels_separation_scale_multiple: 5,
	/** multimodal_levels: the least share of the variance two levels explain. */
	levels_min_variance_explained: 0.85,
	/** multimodal_levels: the least share of the variance three levels explain. */
	levels_min_variance_explained_three: 0.92,
	/** multimodal_levels: three levels are chosen over two only when they explain at least this much more of the variance. */
	levels_min_third_gain: 0.12,
	/** multimodal_levels: at least two distinct levels must each appear in at least this many separate contiguous episodes in time. */
	levels_min_interleaved_episodes: 2,
	/** best_value: distinct instance types needed. */
	best_value_min_instance_types: 2,
	/** best_value: counted Runs required in the newest group of each compared Series. */
	best_value_min_runs: 3,
	/** best_value: the least advantage (runner_up / leader) required so near-ties are not crowned as wins. */
	best_value_min_advantage: 1.05,
});

/** The median absolute deviation from the median. */
export function mad(values: readonly number[]): number {
	const center = median(values);
	return median(values.map((value) => Math.abs(value - center)));
}

/**
 * The sample standard deviation (n − 1); 0 for one value. By Welford's
 * algorithm so equal values give exactly 0.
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

/** Sum of squared deviations from the mean, shifted by the middle value for numerical stability. */
function sseOf(values: readonly number[]): number {
	const n = values.length;
	if (n <= 1) return 0;
	const shift = values[Math.floor(n / 2)] as number;
	let sum = 0;
	let squares = 0;
	for (const value of values) {
		const y = value - shift;
		sum += y;
		squares += y * y;
	}
	return Math.max(0, squares - (sum * sum) / n);
}

/** One counted Run of a Series: its id, its group, its start time, and its time per repetition. */
export interface Observation {
	run: string;
	group: string;
	started_at: string;
	ns: number;
}

function opsEquivalentNs(op: OpsSeries["points"][number] | undefined): number | null {
	if (
		op === undefined ||
		!op.counted ||
		op.bytes_per_repetition === null ||
		!Number.isFinite(op.bytes_per_repetition) ||
		op.bytes_per_repetition <= 0 ||
		op.bytes_per_second === null ||
		!Number.isFinite(op.bytes_per_second) ||
		op.bytes_per_second <= 0
	) {
		return null;
	}
	const ns = (op.bytes_per_repetition * 1e9) / op.bytes_per_second;
	return Number.isFinite(ns) && ns > 0 ? ns : null;
}

/** The counted Runs of a Series with a finite time per repetition, in time order (runs v1 lists its points so). When ops v1 is supplied and observes positive bytes_per_second for a Series, every counted Run of that Series uses ops v1's equivalent time per repetition (bytes_per_repetition × 10^9 / bytes_per_second) so exit-0 and exit-4 Runs share one consistent statistic. */
export function observations(series: SeriesDerivation, opsSeries?: OpsSeries | null): Observation[] {
	const opsByRun = opsSeries ? new Map(opsSeries.points.map((point) => [point.run, point])) : null;
	const useOpsThroughput = opsByRun !== null && series.points.some((point) => opsEquivalentNs(opsByRun.get(point.run)) !== null);
	return series.points.flatMap((point) => {
		if (useOpsThroughput && opsByRun !== null) {
			const ns = opsEquivalentNs(opsByRun.get(point.run));
			return ns !== null ? [{ run: point.run, group: point.group, started_at: point.started_at, ns }] : [];
		}
		if (point.counted && point.time_per_repetition_ns !== null && Number.isFinite(point.time_per_repetition_ns)) {
			return [{ run: point.run, group: point.group, started_at: point.started_at, ns: point.time_per_repetition_ns }];
		}
		return [];
	});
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

/** Count how many contiguous time episodes each cluster label appears in. */
export function episodesPerLabel(labels: readonly number[], k: number): number[] {
	const episodes = new Array<number>(k).fill(0);
	for (let i = 0; i < labels.length; i++) {
		if (i === 0 || labels[i] !== labels[i - 1]) {
			const label = labels[i] as number;
			episodes[label] = (episodes[label] ?? 0) + 1;
		}
	}
	return episodes;
}

/**
 * Whether cluster labels truly alternate in time: at least two distinct
 * levels each appear in at least levels_min_interleaved_episodes separate
 * contiguous episodes. A single contiguous step-change ([0..0, 1..1], episodes
 * [1, 1]) and a single recovered burst ([0..0, 1..1, 0..0], episodes [2, 1])
 * are NOT interleaved.
 */
export function isTrulyInterleaved(labels: readonly number[], k: number): boolean {
	const episodes = episodesPerLabel(labels, k);
	return episodes.filter((count) => count >= THRESHOLDS.levels_min_interleaved_episodes).length >= 2;
}

// ---- code_or_kernel_shift ----

/** Split facts whose change means the hardware or the measurement changed, not the code. */
export const CONFOUNDING_FACTS: readonly string[] = ["cpuid", "lscpu", "sys_cpu", "samples"];

export interface GroupFigure {
	group: string;
	runs: number;
	median_ns: number;
	mad_ns: number;
	first_run_started_at: string;
	newest_run_started_at: string;
}

export interface Shift {
	started_at: string;
	ended_at: string;
	cause: "binary" | "kernel" | "binary_and_kernel";
	direction: "faster" | "slower";
	pct_change: number;
	before: GroupFigure;
	after: GroupFigure;
	changed_facts: string[];
}

function groupFigure(group: string, members: readonly Observation[]): GroupFigure {
	const values = members.map((member) => member.ns);
	return {
		group,
		runs: values.length,
		median_ns: median(values),
		mad_ns: mad(values),
		first_run_started_at: (members[0] as Observation).started_at,
		newest_run_started_at: (members[members.length - 1] as Observation).started_at,
	};
}

/**
 * Each shift between a group and the one before it in time: for each group
 * but the first to have a counted Run, the group of the counted Run just
 * before its first. Dated with the after group's first and newest counted
 * Run timestamps (so an A -> B -> A rollback compares A to B once when B
 * first appears, with B's exact active span).
 */
export function detectShifts(series: SeriesDerivation, opsSeries?: OpsSeries | null): Shift[] {
	const list = observations(series, opsSeries);
	const groups = byGroup(list);
	const facts = new Map<string, Group["facts"]>(series.groups.map((group) => [group.id, group.facts]));
	const seen = new Set<string>();
	const shifts: Shift[] = [];
	for (let i = 0; i < list.length; i++) {
		const current = list[i] as Observation;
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
			started_at: after.first_run_started_at,
			ended_at: after.newest_run_started_at,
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
	started_at: string;
	ended_at: string;
	k: 2 | 3;
	levels: Level[];
	variance_explained: number;
	/** What k = 2 explains, for comparison when three levels were chosen. */
	variance_explained_two: number;
	/** Always true in version 2: non-interleaved steps are reported as cloud_step instead. */
	interleaved: true;
}

/**
 * The partition of sorted values into k contiguous parts of at least `least`
 * values each that has the least sum of squared deviations from each part's
 * mean, by dynamic programming. Ties go to the earliest boundary.
 */
export function partition(sorted: readonly number[], k: number, least: number): { starts: number[]; sse: number } | null {
	const n = sorted.length;
	if (k < 1 || n < k * least) return null;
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

function separated(levels: readonly Level[], stddevs: readonly number[]): boolean {
	for (let i = 1; i < levels.length; i++) {
		const lower = levels[i - 1] as Level;
		const upper = levels[i] as Level;
		if (!(lower.median_ns > 0)) return false;
		const medianGap = upper.median_ns - lower.median_ns;
		if (!(medianGap / lower.median_ns >= THRESHOLDS.levels_min_separation)) return false;
		if (!(upper.min_ns - lower.max_ns > THRESHOLDS.levels_gap_mad_multiple * Math.max(lower.mad_ns, upper.mad_ns))) return false;
		const lowerScale = Math.max(THRESHOLDS.mad_scale * lower.mad_ns, stddevs[i - 1] as number);
		const upperScale = Math.max(THRESHOLDS.mad_scale * upper.mad_ns, stddevs[i] as number);
		const pooledScale = Math.sqrt((lowerScale * lowerScale + upperScale * upperScale) / 2);
		if (pooledScale > 0 && !(medianGap / pooledScale >= THRESHOLDS.levels_separation_scale_multiple)) return false;
	}
	return true;
}

/**
 * Whether a group's counted Runs (in time order) sit at two or three separate
 * levels that truly interleave in time (at least two levels each appearing in
 * at least levels_min_interleaved_episodes separate contiguous episodes).
 * Non-interleaved contiguous steps return null so cloud_step handles them, and
 * single recovered bursts return null so transient_spike handles them.
 */
export function detectLevels(members: readonly Observation[]): Levels | null {
	const n = members.length;
	if (n < THRESHOLDS.levels_min_runs) return null;
	const sorted = members.map((member, index) => ({ member, index })).sort((a, b) => a.member.ns - b.member.ns || a.index - b.index);
	const values = sorted.map((entry) => entry.member.ns);
	const one = partition(values, 1, 1);
	if (one === null || !(one.sse > 0)) return null;
	const evaluate = (k: 2 | 3): { levels: Level[]; stddevs: number[]; explained: number; labels: number[] } | null => {
		const found = partition(values, k, THRESHOLDS.levels_min_level_runs);
		if (found === null) return null;
		const split = parts(sorted, found.starts);
		const levels = split.map((part) => levelOf(part.map((entry) => entry.member), n));
		const stddevs = split.map((part) => stddev(part.map((entry) => entry.member.ns)));
		const labels = new Array<number>(n).fill(0);
		split.forEach((part, level) => {
			for (const entry of part) labels[entry.index] = level;
		});
		return { levels, stddevs, explained: 1 - found.sse / one.sse, labels };
	};
	const two = evaluate(2);
	const three = evaluate(3);
	const qualifies = (candidate: typeof two, k: 2 | 3): boolean =>
		candidate !== null &&
		candidate.explained >= (k === 3 ? THRESHOLDS.levels_min_variance_explained_three : THRESHOLDS.levels_min_variance_explained) &&
		candidate.levels.every((level) => level.share >= THRESHOLDS.levels_min_share) &&
		separated(candidate.levels, candidate.stddevs) &&
		Number.isFinite(candidate.explained);
	const twoExplained = two?.explained ?? 0;
	let chosen: { k: 2 | 3; found: NonNullable<typeof two> } | null = null;
	if (three !== null && qualifies(three, 3) && three.explained - twoExplained >= THRESHOLDS.levels_min_third_gain) chosen = { k: 3, found: three };
	else if (two !== null && qualifies(two, 2)) chosen = { k: 2, found: two };
	if (chosen === null) return null;
	if (!isTrulyInterleaved(chosen.found.labels, chosen.k)) return null;
	return {
		started_at: (members[0] as Observation).started_at,
		ended_at: (members[n - 1] as Observation).started_at,
		k: chosen.k,
		levels: chosen.found.levels,
		variance_explained: chosen.found.explained,
		variance_explained_two: twoExplained,
		interleaved: true,
	};
}

// ---- cloud_step ----

export interface StepSegment {
	runs: number;
	median_ns: number;
	mad_ns: number;
	first_run: string;
	last_run: string;
	first_run_started_at: string;
	newest_run_started_at: string;
}

export interface CloudStep {
	started_at: string;
	ended_at: string;
	direction: "faster" | "slower";
	pct_change: number;
	variance_explained: number;
	before: StepSegment;
	after: StepSegment;
}

function stepSegment(members: readonly Observation[]): StepSegment {
	const values = members.map((member) => member.ns);
	const first = members[0] as Observation;
	const last = members[members.length - 1] as Observation;
	return {
		runs: values.length,
		median_ns: median(values),
		mad_ns: mad(values),
		first_run: first.run,
		last_run: last.run,
		first_run_started_at: first.started_at,
		newest_run_started_at: last.started_at,
	};
}

/**
 * Whether a group's time-ordered counted Runs undergo a sustained contiguous
 * mid-group step-change (A..A -> B..B) with every split fact unchanged.
 * Finds the contiguous split minimizing within-segment SSE where both sides
 * have at least step_min_segment_runs counted Runs, medians differ by at least
 * step_min_relative and by more than step_mad_multiple times the larger MAD,
 * the split explains at least step_min_variance_explained of the variance, and
 * nearest-median regime classification has at most 1 transition across time
 * (rejecting interleaved multimodal hosts and recovered spikes).
 */
export function detectCloudStep(members: readonly Observation[]): CloudStep | null {
	const n = members.length;
	const minSide = THRESHOLDS.step_min_segment_runs;
	if (n < 2 * minSide) return null;
	const values = members.map((member) => member.ns);
	const totalSse = sseOf(values);
	if (!(totalSse > 0)) return null;

	// Prefix sums (shifted by the middle value) for O(n) exact split scan.
	const shift = values[Math.floor(n / 2)] as number;
	const sums = new Float64Array(n + 1);
	const squares = new Float64Array(n + 1);
	for (let i = 0; i < n; i++) {
		const y = (values[i] as number) - shift;
		sums[i + 1] = (sums[i] as number) + y;
		squares[i + 1] = (squares[i] as number) + y * y;
	}
	const cost = (from: number, to: number): number => {
		const count = to - from;
		const sum = (sums[to] as number) - (sums[from] as number);
		return Math.max(0, (squares[to] as number) - (squares[from] as number) - (sum * sum) / count);
	};

	let bestSplit = -1;
	let bestSse = Number.POSITIVE_INFINITY;
	for (let s = minSide; s <= n - minSide; s++) {
		const sse = cost(0, s) + cost(s, n);
		if (sse < bestSse) {
			bestSse = sse;
			bestSplit = s;
		}
	}
	if (bestSplit < 0 || !Number.isFinite(bestSse)) return null;
	const explained = 1 - bestSse / totalSse;
	if (!Number.isFinite(explained) || explained < THRESHOLDS.step_min_variance_explained) return null;

	const left = members.slice(0, bestSplit);
	const right = members.slice(bestSplit);
	const before = stepSegment(left);
	const after = stepSegment(right);
	if (!(before.median_ns > 0)) return null;
	const delta = after.median_ns - before.median_ns;
	const relative = Math.abs(delta) / before.median_ns;
	if (!(relative >= THRESHOLDS.step_min_relative)) return null;
	if (!(Math.abs(delta) > THRESHOLDS.step_mad_multiple * Math.max(before.mad_ns, after.mad_ns))) return null;

	// Contiguity purity guard: each side must overwhelmingly sit closer to its own median
	// than the other side's (resilient to an occasional stray outlier while still rejecting interleaved hosts).
	let leftPure = 0;
	for (let i = 0; i < bestSplit; i++) {
		const value = values[i] as number;
		if (Math.abs(value - before.median_ns) <= Math.abs(value - after.median_ns)) leftPure++;
	}
	let rightPure = 0;
	for (let i = bestSplit; i < n; i++) {
		const value = values[i] as number;
		if (Math.abs(value - after.median_ns) < Math.abs(value - before.median_ns)) rightPure++;
	}
	if (leftPure / left.length < THRESHOLDS.step_min_purity || rightPure / right.length < THRESHOLDS.step_min_purity) return null;

	const pct = (delta / before.median_ns) * 100;
	if (!Number.isFinite(pct)) return null;
	return {
		started_at: after.first_run_started_at,
		ended_at: after.newest_run_started_at,
		direction: delta < 0 ? "faster" : "slower",
		pct_change: pct,
		variance_explained: explained,
		before,
		after,
	};
}

// ---- transient_spike ----

export interface TransientSpike {
	started_at: string;
	ended_at: string;
	direction: "faster" | "slower";
	pct_change: number;
	z_score: number;
	robust_z_score: number;
	spike: { runs: number; median_ns: number; run_ids: string[] };
	baseline: { runs: number; median_ns: number; mad_ns: number; stddev_ns: number };
}

/**
 * Full-timeline scan within one group for isolated anomalous contiguous bursts
 * (1 to spike_max_burst_runs consecutive Runs) that subsequently recovered
 * back to normal baseline (at least spike_min_flank_runs normal Runs
 * immediately before AND after each burst). Must only be called on groups not
 * already explained by interleaved multimodal_levels or cloud_step.
 */
export function detectTransientSpikes(members: readonly Observation[]): TransientSpike[] {
	const n = members.length;
	const flank = THRESHOLDS.spike_min_flank_runs;
	const maxLen = THRESHOLDS.spike_max_burst_runs;
	if (n < THRESHOLDS.spike_min_runs || n < 2 * flank + 1) return [];

	interface Candidate {
		start: number;
		end: number;
		len: number;
		score: number;
	}
	const candidates: Candidate[] = [];

	for (let start = flank; start <= n - flank - 1; start++) {
		const maxEnd = Math.min(n - flank - 1, start + maxLen - 1);
		for (let end = start; end <= maxEnd; end++) {
			const len = end - start + 1;
			if (n - len < THRESHOLDS.spike_min_baseline_runs) continue;
			const outside: number[] = [];
			for (let i = 0; i < n; i++) if (i < start || i > end) outside.push((members[i] as Observation).ns);
			const baseMed = median(outside);
			if (!(baseMed > 0)) continue;
			const baseMad = mad(outside);
			const baseStd = stddev(outside);
			const effectiveStd = baseStd > 0 ? baseStd : baseMed * THRESHOLDS.zero_sd_scale_floor;
			const robustScale = baseMad > 0 ? THRESHOLDS.mad_scale * baseMad : effectiveStd;
			if (robustScale / baseMed > THRESHOLDS.spike_max_baseline_cv) continue;

			const firstVal = (members[start] as Observation).ns;
			const sign = Math.sign(firstVal - baseMed);
			if (sign === 0) continue;

			const isAnomalyOnSide = (value: number): boolean => {
				const delta = value - baseMed;
				if (Math.sign(delta) !== sign) return false;
				const rel = Math.abs(delta) / baseMed;
				const rz = Math.abs(delta) / robustScale;
				return rel >= THRESHOLDS.spike_min_relative && rz >= THRESHOLDS.spike_min_robust_z;
			};

			// Every Run inside [start, end] must be anomalous on the same side of baseline.
			let allBurstAnomalous = true;
			let maxRel = 0;
			for (let i = start; i <= end; i++) {
				const val = (members[i] as Observation).ns;
				if (!isAnomalyOnSide(val)) {
					allBurstAnomalous = false;
					break;
				}
				const rel = Math.abs(val - baseMed) / baseMed;
				if (rel > maxRel) maxRel = rel;
			}
			if (!allBurstAnomalous) continue;

			const isAnomalyAnySide = (value: number): boolean => {
				const delta = Math.abs(value - baseMed);
				return delta / baseMed >= THRESHOLDS.spike_min_relative && delta / robustScale >= THRESHOLDS.spike_min_robust_z;
			};

			// Immediate flanking Runs before and after must be normal (not anomalous on either side),
			// guaranteeing true recovery AND maximal contiguous burst boundaries.
			let flanksNormal = true;
			for (let i = start - flank; i < start; i++) {
				if (isAnomalyAnySide((members[i] as Observation).ns)) {
					flanksNormal = false;
					break;
				}
			}
			if (!flanksNormal) continue;
			for (let i = end + 1; i <= end + flank; i++) {
				if (isAnomalyAnySide((members[i] as Observation).ns)) {
					flanksNormal = false;
					break;
				}
			}
			if (!flanksNormal) continue;

			candidates.push({ start, end, len, score: maxRel });
		}
	}

	if (candidates.length === 0) return [];

	// Greedily pick non-overlapping maximal bursts (prefer longer burst, then larger magnitude, then earlier start).
	candidates.sort((a, b) => b.len - a.len || b.score - a.score || a.start - b.start);
	const chosen: Candidate[] = [];
	for (const candidate of candidates) {
		const overlaps = chosen.some((other) => !(candidate.end + flank < other.start || candidate.start - flank > other.end));
		if (!overlaps) chosen.push(candidate);
	}
	chosen.sort((a, b) => a.start - b.start);

	// Recompute clean baseline excluding all selected bursts and verify every strict threshold.
	const inBurst = new Set<number>();
	for (const c of chosen) for (let i = c.start; i <= c.end; i++) inBurst.add(i);
	const baselineValues: number[] = [];
	for (let i = 0; i < n; i++) if (!inBurst.has(i)) baselineValues.push((members[i] as Observation).ns);
	if (baselineValues.length < THRESHOLDS.spike_min_baseline_runs) return [];
	const baseMed = median(baselineValues);
	const baseMad = mad(baselineValues);
	const baseStd = stddev(baselineValues);
	if (!(baseMed > 0)) return [];
	const effectiveStd = baseStd > 0 ? baseStd : baseMed * THRESHOLDS.zero_sd_scale_floor;
	const robustScale = baseMad > 0 ? THRESHOLDS.mad_scale * baseMad : effectiveStd;
	if (robustScale / baseMed > THRESHOLDS.spike_max_baseline_cv) return [];

	const spikes: TransientSpike[] = [];
	for (const c of chosen) {
		const burstObs = members.slice(c.start, c.end + 1);
		const burstVals = burstObs.map((member) => member.ns);
		const spikeMed = median(burstVals);
		const delta = spikeMed - baseMed;
		const rel = Math.abs(delta) / baseMed;
		const z = Math.abs(delta) / effectiveStd;
		const robust = Math.abs(delta) / robustScale;
		const pct = (delta / baseMed) * 100;
		if (![pct, z, robust].every(Number.isFinite)) continue;
		if (!(rel >= THRESHOLDS.spike_min_relative && z >= THRESHOLDS.spike_min_z && robust >= THRESHOLDS.spike_min_robust_z)) continue;
		// Verify every Run in the burst still passes against the clean baseline.
		const sign = Math.sign(delta);
		const everyRunPasses = burstVals.every((val) => {
			const d = val - baseMed;
			return Math.sign(d) === sign && Math.abs(d) / baseMed >= THRESHOLDS.spike_min_relative && Math.abs(d) / robustScale >= THRESHOLDS.spike_min_robust_z;
		});
		if (!everyRunPasses) continue;
		spikes.push({
			started_at: (burstObs[0] as Observation).started_at,
			ended_at: (burstObs[burstObs.length - 1] as Observation).started_at,
			direction: delta < 0 ? "faster" : "slower",
			pct_change: pct,
			z_score: z,
			robust_z_score: robust,
			spike: {
				runs: burstObs.length,
				median_ns: spikeMed,
				run_ids: burstObs.map((member) => member.run),
			},
			baseline: {
				runs: baselineValues.length,
				median_ns: baseMed,
				mad_ns: baseMad,
				stddev_ns: baseStd,
			},
		});
	}
	return spikes;
}

// ---- cloud_drift ----

export interface Drift {
	started_at: string;
	ended_at: string;
	window: "tail" | "newest_run";
	direction: "faster" | "slower";
	pct_change: number;
	z_score: number;
	robust_z_score: number;
	recent: { runs: number; median_ns: number; run_ids: string[] };
	baseline: { runs: number; median_ns: number; mad_ns: number; stddev_ns: number; first_run: string; last_run: string };
}

function windowTest(baseline: readonly Observation[], recent: readonly Observation[], minZ: number, window: Drift["window"]): Drift | null {
	const base = baseline.map((member) => member.ns);
	const tail = recent.map((member) => member.ns);
	const center = median(base);
	const spread = stddev(base);
	const deviation = mad(base);
	if (!(center > 0)) return null;
	const delta = median(tail) - center;
	const relative = Math.abs(delta) / center;
	const minRelative = spread > 0 ? THRESHOLDS.drift_min_relative : THRESHOLDS.drift_zero_sd_min_relative;
	if (!(relative >= minRelative)) return null;
	const effectiveSpread = spread > 0 ? spread : center * THRESHOLDS.zero_sd_scale_floor;
	const z = Math.abs(delta) / effectiveSpread;
	const robustScale = deviation > 0 ? THRESHOLDS.mad_scale * deviation : effectiveSpread;
	const robust = Math.abs(delta) / robustScale;
	const passes = window === "tail" ? z > minZ && robust > minZ : z >= minZ && robust >= minZ;
	if (!passes) return null;
	if (!tail.every((value) => (delta > 0 ? value > center : value < center))) return null;
	if (window === "newest_run" && !(delta > 0 ? (tail[0] as number) > Math.max(...base) : (tail[0] as number) < Math.min(...base))) return null;
	const pct = (delta / center) * 100;
	if (![pct, z, robust].every(Number.isFinite)) return null;
	return {
		started_at: (recent[0] as Observation).started_at,
		ended_at: (recent[recent.length - 1] as Observation).started_at,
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
 * Recent tail shift within one group, dated with the tail's first and newest
 * Run timestamps. Only called when neither interleaved multimodal_levels nor
 * cloud_step already explains the group.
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
	region: string | null;
	availability_zone_id: string | null;
	leader: ValueEntry;
	runner_up: ValueEntry;
	advantage: number;
	candidates: number;
	instance_types: string[];
	/** Every compared candidate Series' id (used to compute the dated span from their newest Run timestamps). */
	candidate_series_ids: string[];
}

function isZoneSensitive(derivation: SeriesEconomics): boolean {
	const { service, params } = derivation.series;
	if (service !== null && (service === S3_EXPRESS_SERVICE || service.startsWith(`${S3_EXPRESS_SERVICE}_`) || /_az\b/.test(service))) {
		return true;
	}
	if (params.scope === "same_az" || params.scope === "cross_az") return true;
	return derivation.profile.transfer !== null;
}

export function detectBestValue(derivations: readonly SeriesEconomics[]): BestValue[] {
	const sets = new Map<string, { region: string | null; zoneId: string | null; members: SeriesEconomics[] }>();
	for (const derivation of derivations) {
		if (!derivation.covered) continue;
		if (derivation.group_run_count < THRESHOLDS.best_value_min_runs) continue;
		const { series } = derivation;
		const rawZone = typeof series.target.availability_zone_id === "string" ? series.target.availability_zone_id : null;
		const region = derivation.region ?? regionOfZoneId(rawZone);
		if (series.target.provider === "aws" && region === null) continue;
		const zoneSensitive = isZoneSensitive(derivation);
		if (zoneSensitive && rawZone === null) continue;
		const zoneScope = zoneSensitive ? rawZone : null;
		const key = canonicalJson({
			benchmark: series.benchmark,
			params: series.params,
			build: series.build,
			service: series.service,
			provider: series.target.provider,
			region,
			availability_zone_id: zoneScope,
		});
		const bucket = sets.get(key);
		if (bucket === undefined) sets.set(key, { region, zoneId: zoneScope, members: [derivation] });
		else bucket.members.push(derivation);
	}
	const found: BestValue[] = [];
	for (const key of [...sets.keys()].sort(compareText)) {
		const bucket = sets.get(key) as { region: string | null; zoneId: string | null; members: SeriesEconomics[] };
		const members = bucket.members.slice().sort((a, b) => compareSeries(a.series, b.series));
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
			const runner = ranked.find((entry) => entry.instance_type !== leader.instance_type);
			if (runner === undefined) continue;
			const advantage = runner.value / leader.value;
			if (Number.isFinite(advantage) && advantage >= THRESHOLDS.best_value_min_advantage) {
				found.push({
					metric,
					unit: leader.figure.unit,
					region: bucket.region,
					availability_zone_id: bucket.zoneId,
					leader,
					runner_up: runner,
					advantage,
					candidates: entries.length,
					instance_types: types,
					candidate_series_ids: entries.map((entry) => entry.series.series.id),
				});
			}
			break;
		}
	}
	return found;
}
