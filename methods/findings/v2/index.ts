/**
 * Method findings, version 2: full-timeline dated findings, as a ranked list,
 * each carrying ISO-8601 UTC started_at and ended_at timestamps from the
 * underlying Run points and each checkable against the Derivations it was read
 * from.
 *
 *     const file = derive({ runs, economics });   // pure
 *     writeFileSync(out, serialize(file));
 *
 * Six kinds of finding, each by a fixed rule (detect.ts):
 *
 * - code_or_kernel_shift: a Series' median moved when its binary or kernel
 *   changed (a new split-fact group), dated to the after group's counted Runs.
 * - cloud_step: within one group, every split fact unchanged, a sustained
 *   contiguous step-change from one regime to another, staying detected as
 *   further Runs arrive.
 * - cloud_drift: within one group not explained by cloud_step or interleaved
 *   multimodal_levels, its newest Runs moved away from those before them.
 * - transient_spike: within one group not explained by cloud_step or
 *   interleaved multimodal_levels, an isolated anomalous contiguous burst
 *   (1 to 8 Runs) that subsequently recovered back to normal baseline.
 * - multimodal_levels: one group's Runs sit at two or three separate levels
 *   that genuinely interleave in time, with no recorded fact telling them
 *   apart.
 * - best_value: of the Series that share a benchmark, params and build, the
 *   instance type whose price per unit of work is lowest, dated from the
 *   compared Series' newest Runs.
 *
 * Same inputs, same bytes: nothing random, every list sorted.
 */

import { createHash } from "node:crypto";

import { canonicalJson, compareText, type ParamValue } from "../../run";
import type { Citation, EconomicsFile } from "../../economics/v1/index";
import type { DerivationsFile as OpsFile, SeriesDerivation as OpsSeries } from "../../ops/v1/index";
import type { DerivationsFile as RunsFile, SeriesDerivation } from "../../runs/v1/output";
import type { SeriesIdentity, SeriesTarget } from "../../series";
import {
	type BestValue,
	byGroup,
	type CloudStep,
	detectBestValue,
	detectCloudStep,
	detectDrift,
	detectLevels,
	detectShifts,
	detectTransientSpikes,
	type Drift,
	type Levels,
	observations,
	type Shift,
	THRESHOLDS,
	type TransientSpike,
	type ValueEntry,
} from "./detect";

export { THRESHOLDS } from "./detect";

export interface MethodName {
	name: "findings";
	version: 2;
}

export const METHOD: MethodName = { name: "findings", version: 2 };

export const KINDS = ["code_or_kernel_shift", "cloud_step", "cloud_drift", "transient_spike", "multimodal_levels", "best_value"] as const;
export type Kind = (typeof KINDS)[number];
export type Severity = "high" | "medium" | "info";
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { high: 0, medium: 1, info: 2 };

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series of Method runs v1, read from counted Run times, start timestamps in time order, and split-fact groups. " +
		"When Method ops v1 observes positive bytes per second for a Series, every counted Run uses ops v1's equivalent time per repetition. " +
		"This keeps exit-0 and exit-4 Runs on one statistic. " +
		"For best_value, also reads every Series priced by Method economics v1. " +
		"Every finding carries UTC started_at and ended_at timestamps from its underlying Runs so any window can select overlapping findings. " +
		"Every finding follows a fixed deterministic rule, so anyone can reproduce it.",
	code_or_kernel_shift:
		"Compares each group after the first against the group of the counted Run immediately before it. " +
		"Fires when binary, kernel, or both changed while cpuid, lscpu, sys_cpu, and sample count stayed equal, and both groups have at least 3 counted Runs. " +
		"The median time per repetition must shift by at least 5% and by more than twice the larger group's median absolute deviation. " +
		"Dated with started_at and ended_at from the after group's first and newest counted Runs. " +
		"pct_change is (after − before) / before × 100, where negative values are faster.",
	cloud_step:
		"Scans one group's full time-ordered counted Runs (unchanged split facts, not interleaved multimodal_levels) for a sustained contiguous step change. " +
		"Both before and after segments need at least 4 counted Runs, with medians differing by at least 10% and over twice the larger segment's MAD. " +
		"The split must explain at least 80% of variance, and at least 90% of each segment's Runs must sit closer to their own median. " +
		"Stays detected as further Runs arrive in the post-step regime. " +
		"Dated with started_at and ended_at from the post-step regime's first and newest counted Runs.",
	cloud_drift:
		"Within one group (unchanged split facts, not cloud_step or interleaved multimodal_levels) with n ≥ 6 counted Runs, the tail is the newest min(4, ⌊n / 3⌋) Runs. " +
		"Fires when the tail median shifts from the prior baseline by at least 5%, over 2 baseline standard deviations (z_score), and over 2 robust standard deviations (MAD × 1.4826). " +
		"When MAD is 0, robust_z_score uses baseline standard deviation, and every tail Run must fall on the same side of the baseline median. " +
		"Otherwise, checks the newest Run alone against all prior Runs at z-scores of at least 4 and outside the prior min or max. " +
		"When baseline standard deviation is 0, requires at least a 15% relative shift and scales z-scores by 1% of the baseline median. " +
		"Dated with started_at and ended_at from the tail's first and newest Runs.",
	transient_spike:
		"Scans one group's full timeline (unchanged split facts, not cloud_step or interleaved multimodal_levels, at least 8 counted Runs) for isolated bursts of 1 to 8 Runs. " +
		"Requires at least 2 normal Runs before and after the burst and at least 6 baseline Runs outside bursts. " +
		"Every burst Run must deviate from the baseline median on the same side by at least 15% and 4 robust standard deviations. " +
		"The burst median must reach at least 3 standard deviations and 4 robust standard deviations, with baseline relative robust spread at most 25%. " +
		"When baseline standard deviation is 0, scales z-scores by 1% of the baseline median while keeping the 15% relative threshold. " +
		"Dated with started_at and ended_at from the burst's first and last Runs.",
	multimodal_levels:
		"Within one group with at least 15 counted Runs, partitions Run times into k = 2 or 3 levels minimizing sum of squared deviations. " +
		"Each level needs at least 4 Runs and at least 15% of the group's Runs. " +
		"Adjacent medians must differ by at least 15% of the lower and by at least 5 times their pooled within-level spread. " +
		"The gap between adjacent levels must also exceed twice the larger MAD. " +
		"Two levels must explain at least 85% of variance, and three levels need at least 92% and a 12% gain over two. " +
		"At least two levels must appear in 2 or more separate contiguous episodes (contiguous steps report as cloud_step instead). " +
		"Dated with started_at and ended_at from the group's first and newest counted Runs.",
	best_value:
		"Compares priced economics v1 Series sharing a benchmark, params, build, Service, provider, and Region (and Availability Zone for zone-pinned Services such as s3_express). " +
		"Requires at least 3 counted Runs in the newest group of each compared Series. " +
		"Picks the first of usd_per_gb_s, usd_per_10k_iops, or compute_usd_per_1m_ops covered on at least 2 instance types. " +
		"Reports leader, runner_up, citations, and advantage (runner_up / leader) only when advantage is at least 1.05. " +
		"Dated with started_at and ended_at from the oldest and newest of the compared Series' newest Run timestamps.",
	severity:
		"code_or_kernel_shift and cloud_drift are high at 20% or more, medium at 10% or more, and info below (single newest Run is always info). " +
		"cloud_step is high at 25% or more and medium below. " +
		"transient_spike is high at 35% or more and medium below. " +
		"multimodal_levels is high at 25% spread or more and medium below. " +
		"best_value is high at advantage 2 or more, medium at 1.25 or more, and info below.",
	order:
		"By severity (high, medium, info), then kind (code_or_kernel_shift, cloud_step, cloud_drift, transient_spike, multimodal_levels, best_value), then size " +
		"(the change's magnitude, the highest level's ratio to the lowest, the advantage), largest first, then id.",
	id:
		"The first 12 lowercase hex digits of the SHA-256 of canonical JSON (sorted keys, no whitespace) for the finding's kind, Series ID, and distinguishing fields.",
};

interface FindingBase {
	id: string;
	kind: Kind;
	severity: Severity;
	started_at: string;
	ended_at: string;
	series_id: string;
	benchmark: string;
	params: Record<string, ParamValue>;
	build: string;
	service: string | null;
	target: SeriesTarget;
	summary: string;
}

export interface ShiftFinding extends FindingBase, Shift {
	kind: "code_or_kernel_shift";
}

export interface StepFinding extends FindingBase, CloudStep {
	kind: "cloud_step";
	group: string;
}

export interface DriftFinding extends FindingBase, Drift {
	kind: "cloud_drift";
	group: string;
}

export interface SpikeFinding extends FindingBase, TransientSpike {
	kind: "transient_spike";
	group: string;
}

export interface LevelsFinding extends FindingBase, Levels {
	kind: "multimodal_levels";
	group: string;
	runs: number;
}

export interface ValueSide {
	series_id: string;
	instance_type: string;
	availability_zone_id: string | null;
	value: number;
	group_id: string | null;
	series_run_count: number;
	group_run_count: number;
	formula: string;
	citations: Citation[];
}

export interface ValueFinding extends FindingBase {
	kind: "best_value";
	metric: BestValue["metric"];
	unit: string;
	leader: ValueSide;
	runner_up: ValueSide;
	advantage: number;
	candidates: number;
	instance_types: string[];
}

export type Finding = ShiftFinding | StepFinding | DriftFinding | SpikeFinding | LevelsFinding | ValueFinding;

export interface OtherDerivations {
	method: { name: string; version: number };
}

export interface FindingsInput {
	runs: RunsFile;
	ops?: OpsFile | null;
	economics?: EconomicsFile | null;
	others?: readonly OtherDerivations[];
}

export interface FindingsFile {
	schema: "ledgermath.derivations/1";
	method: MethodName;
	definitions: Record<string, string>;
	thresholds: typeof THRESHOLDS;
	inputs: Array<{ name: string; version: number }>;
	findings: Finding[];
	by_series: Record<string, string[]>;
}

export function findingId(key: Record<string, unknown>): string {
	return createHash("sha256").update(canonicalJson(key)).digest("hex").slice(0, 12);
}

// ---- words ----

const UNFOLLOWABLE: readonly RegExp[] = [
	/(?<![\w-])--[A-Za-z]/,
	/(?<![\w&/#])#\d+\b|\b(?:issue|pull request|PR)s?\s+#?\d+/i,
	/\bADR[- ]?\d+/i,
	/\breadme\b/i,
	/\bsection\s+\d+/i,
	/\bdev[- ]log\b/i,
	/github\.com|\bsmrdotgg\b/i,
	/\(\)/,
	/(?<![\w./-])[\w./-]*[\w-]\.(?:py|ts|tsx|js|mjs|cjs|md|c|h|sh|toml|ya?ml|lock|json|jsonc)(?![\w-])/,
	/(?<![\w./-])(?:LICENSE|NOTICE)(?![\w-])/,
];

const followable = (text: string): boolean => !UNFOLLOWABLE.some((pattern) => pattern.test(text));

function wordable(value: ParamValue): boolean {
	if (typeof value !== "string") return Number.isFinite(value as number) || typeof value === "boolean";
	return /^[A-Za-z0-9_+:-]{1,64}$/.test(value) && !value.startsWith("-") && !value.includes("--") && !/^adr/i.test(value) && followable(value);
}

function paramsText(params: Readonly<Record<string, ParamValue>>): string {
	return Object.keys(params)
		.sort(compareText)
		.filter((name) => /^[a-z][a-z0-9_]*$/.test(name) && !/_(ms|seconds)$/.test(name) && wordable(params[name] as ParamValue) && followable(`${name} ${String(params[name])}`))
		.map((name) => `${name}=${String(params[name])}`)
		.join(", ");
}

const instanceTypeText = (type: unknown): string => (typeof type === "string" && /^[a-z0-9.-]{1,64}$/.test(type) && followable(type) ? type : "an unknown instance type");

function targetText(target: SeriesTarget): string {
	if (target.provider !== "aws") return `provider ${wordable(target.provider) ? target.provider : "(unnamed)"}`;
	const zone = typeof target.availability_zone_id === "string" && /^[a-z0-9-]{1,64}$/.test(target.availability_zone_id) && followable(target.availability_zone_id) ? `zone ${target.availability_zone_id}` : "an unrecorded zone";
	return `${instanceTypeText(target.instance_type)} in ${zone}`;
}

function seriesText(series: SeriesIdentity): string {
	const params = paramsText(series.params);
	const service = series.service !== null && wordable(series.service) ? `, against ${series.service}` : "";
	const build = wordable(series.build) ? `, ${series.build} build` : "";
	return `${wordable(series.benchmark) ? series.benchmark : "a benchmark"}${params === "" ? "" : ` (${params})`}${build}${service}, on ${targetText(series.target)}`;
}

export function timeText(ns: number): string {
	const scales: Array<[number, string]> = [
		[1e9, "s"],
		[1e6, "ms"],
		[1e3, "µs"],
	];
	for (const [scale, unit] of scales) if (Math.abs(ns) >= scale) return `${(ns / scale).toPrecision(4)} ${unit}`;
	return `${ns.toPrecision(4)} ns`;
}

const pctText = (pct: number): string => `${Math.abs(pct).toFixed(1)}%`;
const runsText = (n: number): string => `${n} ${n === 1 ? "Run" : "Runs"}`;
const usdText = (value: number): string => `$${Math.abs(value) < 1e-3 ? value.toExponential(3) : value.toPrecision(4)}`;

const CAUSE_WORDS: Readonly<Record<Shift["cause"], string>> = { binary: "binary", kernel: "kernel", binary_and_kernel: "binary and kernel" };

const METRIC_WORDS: Readonly<Record<BestValue["metric"], string>> = {
	usd_per_gb_s: "price per GB/s of sustained rate, per hour",
	usd_per_10k_iops: "price per 10,000 IOPS, per hour",
	compute_usd_per_1m_ops: "cost of the box's time per million operations",
};

function severityOfChange(pct: number): Severity {
	const size = Math.abs(pct);
	return size >= 20 ? "high" : size >= 10 ? "medium" : "info";
}

function base(series: SeriesIdentity): Omit<FindingBase, "id" | "kind" | "severity" | "started_at" | "ended_at" | "summary"> {
	return { series_id: series.id, benchmark: series.benchmark, params: series.params, build: series.build, service: series.service, target: series.target };
}

function shiftFinding(series: SeriesIdentity, shift: Shift): ShiftFinding {
	const summary =
		`${seriesText(series)}. ${pctText(shift.pct_change)} ${shift.direction} after its ${CAUSE_WORDS[shift.cause]} changed, from group ${shift.before.group} to group ` +
		`${shift.after.group}. The median time per repetition went from ${timeText(shift.before.median_ns)} across ${runsText(shift.before.runs)} to ` +
		`${timeText(shift.after.median_ns)} across ${runsText(shift.after.runs)}.`;
	return {
		id: findingId({ kind: "code_or_kernel_shift", series_id: series.id, before: shift.before.group, after: shift.after.group }),
		kind: "code_or_kernel_shift",
		severity: severityOfChange(shift.pct_change),
		...base(series),
		summary,
		...shift,
	};
}

function stepFinding(series: SeriesIdentity, group: string, step: CloudStep): StepFinding {
	const summary =
		`${seriesText(series)}. Sustained step change in group ${group} with no recorded fact changing: ${pctText(step.pct_change)} ${step.direction}. ` +
		`Median went from ${timeText(step.before.median_ns)} across ${runsText(step.before.runs)} to ${timeText(step.after.median_ns)} across ${runsText(step.after.runs)}.`;
	return {
		id: findingId({ kind: "cloud_step", series_id: series.id, group, change_run: step.after.first_run }),
		kind: "cloud_step",
		severity: Math.abs(step.pct_change) >= 25 ? "high" : "medium",
		...base(series),
		summary,
		group,
		...step,
	};
}

function driftFinding(series: SeriesIdentity, group: string, drift: Drift): DriftFinding {
	const recent = drift.window === "tail" ? `The newest ${runsText(drift.recent.runs)} of group ${group} are` : `The newest Run of group ${group} is`;
	const before = drift.window === "tail" ? `the ${runsText(drift.baseline.runs)} before them` : `the ${runsText(drift.baseline.runs)} before it`;
	const summary =
		`${seriesText(series)}. ${recent} ${pctText(drift.pct_change)} ${drift.direction} than ${before}, with no recorded fact changing. Median time per ` +
		`repetition is ${timeText(drift.recent.median_ns)} against ${timeText(drift.baseline.median_ns)} (z ${drift.z_score.toFixed(1)}, robust z ${drift.robust_z_score.toFixed(1)}).`;
	return {
		id: findingId({ kind: "cloud_drift", series_id: series.id, group, window: drift.window, newest: drift.recent.run_ids[drift.recent.run_ids.length - 1] }),
		kind: "cloud_drift",
		severity: drift.window === "newest_run" ? "info" : severityOfChange(drift.pct_change),
		...base(series),
		summary,
		group,
		...drift,
	};
}

function spikeFinding(series: SeriesIdentity, group: string, spike: TransientSpike): SpikeFinding {
	const summary =
		`${seriesText(series)}. Transient burst of ${runsText(spike.spike.runs)} in group ${group} ran ${pctText(spike.pct_change)} ${spike.direction} than the ` +
		`surrounding ${runsText(spike.baseline.runs)} before recovering. Median was ${timeText(spike.spike.median_ns)} against ${timeText(spike.baseline.median_ns)} ` +
		`(z ${spike.z_score.toFixed(1)}, robust z ${spike.robust_z_score.toFixed(1)}).`;
	return {
		id: findingId({ kind: "transient_spike", series_id: series.id, group, first_run: spike.spike.run_ids[0], last_run: spike.spike.run_ids[spike.spike.run_ids.length - 1] }),
		kind: "transient_spike",
		severity: Math.abs(spike.pct_change) >= 35 ? "high" : "medium",
		...base(series),
		summary,
		group,
		...spike,
	};
}

function levelsSpread(levels: Levels): number {
	const low = (levels.levels[0] as Levels["levels"][number]).median_ns;
	const high = (levels.levels[levels.levels.length - 1] as Levels["levels"][number]).median_ns;
	return high / low;
}

function levelsFinding(series: SeriesIdentity, group: string, runs: number, levels: Levels): LevelsFinding {
	const spread = levelsSpread(levels);
	const items = levels.levels.map((level) => `${timeText(level.median_ns)} (${runsText(level.runs)})`);
	const list = items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
	const summary =
		`${seriesText(series)}. The ${runsText(runs)} of group ${group} sit at ${levels.k} levels of time per repetition, with no recorded fact separating them. ` +
		`The levels are ${list}. The levels alternate from Run to Run, so the group's percentiles mix them.`;
	return {
		id: findingId({ kind: "multimodal_levels", series_id: series.id, group }),
		kind: "multimodal_levels",
		severity: spread >= 1.25 ? "high" : "medium",
		...base(series),
		summary,
		group,
		runs,
		...levels,
	};
}

function valueSide(entry: ValueEntry): ValueSide {
	const target = entry.series.series.target;
	return {
		series_id: entry.series.series.id,
		instance_type: entry.instance_type,
		availability_zone_id: target.availability_zone_id ?? null,
		value: entry.value,
		group_id: entry.series.group_id,
		series_run_count: entry.series.series_run_count,
		group_run_count: entry.series.group_run_count,
		formula: entry.figure.formula,
		citations: entry.figure.citations,
	};
}

function valueFinding(best: BestValue, startedAt: string, endedAt: string): ValueFinding {
	const series = best.leader.series.series;
	const params = paramsText(series.params);
	const build = wordable(series.build) ? `, ${series.build} build` : "";
	const service = series.service !== null && wordable(series.service) ? `, against ${series.service}` : "";
	const benchmark = wordable(series.benchmark) ? series.benchmark : "a benchmark";
	const scopeText =
		best.availability_zone_id !== null && /^[a-z0-9-]{1,64}$/.test(best.availability_zone_id) && followable(best.availability_zone_id)
			? ` in zone ${best.availability_zone_id}`
			: best.region !== null && /^[a-z0-9-]{1,64}$/.test(best.region) && followable(best.region)
				? ` in ${best.region}`
				: "";
	const summary =
		`${benchmark}${params === "" ? "" : ` (${params})`}${build}${service}${scopeText}. Of ${best.instance_types.length} priced instance types, ${instanceTypeText(best.leader.instance_type)} has the ` +
		`lowest ${METRIC_WORDS[best.metric]} at ${usdText(best.leader.value)}. That is ${best.advantage.toFixed(2)} times less than ${instanceTypeText(best.runner_up.instance_type)} at ${usdText(best.runner_up.value)}.`;
	return {
		id: findingId({ kind: "best_value", series_id: series.id, benchmark: series.benchmark, params: series.params, build: series.build, service: series.service, metric: best.metric }),
		kind: "best_value",
		severity: best.advantage >= 2 ? "high" : best.advantage >= 1.25 ? "medium" : "info",
		started_at: startedAt,
		ended_at: endedAt,
		...base(series),
		summary,
		metric: best.metric,
		unit: best.unit,
		leader: valueSide(best.leader),
		runner_up: valueSide(best.runner_up),
		advantage: best.advantage,
		candidates: best.candidates,
		instance_types: best.instance_types,
	};
}

function sizeOf(finding: Finding): number {
	switch (finding.kind) {
		case "code_or_kernel_shift":
		case "cloud_step":
		case "cloud_drift":
		case "transient_spike":
			return Math.abs(finding.pct_change);
		case "multimodal_levels":
			return levelsSpread(finding);
		case "best_value":
			return finding.advantage;
	}
}

export function compareFindings(a: Finding, b: Finding): number {
	return (
		SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
		KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
		sizeOf(b) - sizeOf(a) ||
		compareText(a.id, b.id)
	);
}

/** The findings of one Series of runs v1 (and, when given, ops v1). */
function seriesFindings(derivation: SeriesDerivation, opsSeries?: OpsSeries | null): Finding[] {
	const found: Finding[] = [];
	const series = derivation.series;
	for (const shift of detectShifts(derivation, opsSeries)) found.push(shiftFinding(series, shift));
	const groups = byGroup(observations(derivation, opsSeries));
	for (const group of [...groups.keys()].sort(compareText)) {
		const members = groups.get(group) as ReturnType<typeof observations>;
		// 1. Sustained contiguous step-change (90% segment purity on both sides rejects interleaved hosts).
		const step = detectCloudStep(members);
		if (step !== null) {
			found.push(stepFinding(series, group, step));
			continue;
		}
		// 2. Interleaved multimodal host takes precedence over transient_spike and cloud_drift.
		const levels = detectLevels(members);
		if (levels !== null) {
			found.push(levelsFinding(series, group, members.length, levels));
			continue;
		}
		// 3. Isolated recovered bursts on the full timeline.
		for (const spike of detectTransientSpikes(members)) found.push(spikeFinding(series, group, spike));
		// 4. Ongoing recent tail / newest_run drift.
		const drift = detectDrift(members);
		if (drift !== null) found.push(driftFinding(series, group, drift));
	}
	return found;
}

/**
 * The findings of runs v1's Derivations and, when given, economics v1's.
 * Pure: the same inputs give the same result.
 */
export function derive(input: FindingsInput): FindingsFile {
	const opsBySeries = new Map((input.ops?.derivations ?? []).map((derivation) => [derivation.series.id, derivation]));
	const findings: Finding[] = input.runs.derivations.flatMap((derivation) => seriesFindings(derivation, opsBySeries.get(derivation.series.id)));
	if (input.economics) {
		const newestBySeries = new Map<string, string>();
		for (const derivation of input.runs.derivations) {
			const obs = observations(derivation, opsBySeries.get(derivation.series.id));
			const newest = obs[obs.length - 1]?.started_at ?? derivation.points[derivation.points.length - 1]?.started_at;
			if (newest !== undefined) newestBySeries.set(derivation.series.id, newest);
		}
		for (const best of detectBestValue(input.economics.derivations)) {
			const times = best.candidate_series_ids
				.map((id) => newestBySeries.get(id))
				.filter((time): time is string => time !== undefined)
				.sort(compareText);
			if (times.length === 0) continue;
			findings.push(valueFinding(best, times[0] as string, times[times.length - 1] as string));
		}
	}
	findings.sort(compareFindings);
	const index = new Map<string, string[]>();
	const note = (seriesId: string, id: string): void => {
		const ids = index.get(seriesId) ?? [];
		if (!ids.includes(id)) ids.push(id);
		index.set(seriesId, ids);
	};
	for (const finding of findings) {
		note(finding.series_id, finding.id);
		if (finding.kind === "best_value") note(finding.runner_up.series_id, finding.id);
	}
	const bySeries: Record<string, string[]> = {};
	for (const id of [...index.keys()].sort(compareText)) bySeries[id] = index.get(id) as string[];
	const inputs = [
		input.runs.method,
		...(input.ops ? [input.ops.method] : []),
		...(input.economics ? [input.economics.method] : []),
		...(input.others ?? []).map((other) => other.method),
	]
		.map((method) => ({ name: method.name, version: method.version }))
		.filter((method, i, all) => all.findIndex((other) => other.name === method.name && other.version === method.version) === i)
		.sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
	return {
		schema: "ledgermath.derivations/1",
		method: METHOD,
		definitions: DEFINITIONS,
		thresholds: THRESHOLDS,
		inputs,
		findings,
		by_series: bySeries,
	};
}

/** The file's bytes: JSON, two-space indented, with a final newline. */
export function serialize(file: FindingsFile): string {
	return `${JSON.stringify(file, null, 2)}\n`;
}
