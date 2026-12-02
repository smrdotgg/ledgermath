/**
 * Method findings, version 1: what the figures show that a reader should
 * know, as a ranked list of findings, each checkable against the Derivations
 * it was read from.
 *
 *     const file = derive({ runs, economics });   // pure
 *     writeFileSync(out, serialize(file));
 *
 * Its input is Method runs v1's Derivations and, optionally, Method economics
 * v1's (for best_value) and other Methods' files, which it names among its
 * inputs and does not read further. Four kinds of finding, each by a fixed
 * rule (detect.ts):
 *
 * - code_or_kernel_shift: a Series' median moved when its binary or kernel
 *   changed (a new split-fact group), by more than its noise.
 * - cloud_drift: within one group, every split fact unchanged, its newest
 *   Runs moved away from those before them.
 * - multimodal_levels: one group's Runs sit at two or three separate levels
 *   that no recorded fact tells apart.
 * - best_value: of the Series that share a benchmark, params and build, the
 *   instance type whose price per unit of work is lowest.
 *
 * Each finding has an id (the first 12 hex digits of the SHA-256 of its
 * kind, Series and what tells it apart from another finding of that kind and
 * Series, as canonical JSON), a severity, and a summary in words a reader of
 * the data alone can follow. Same inputs, same bytes: nothing random, every
 * list sorted.
 */

import { createHash } from "node:crypto";

import { canonicalJson, compareText, type ParamValue } from "../../run";
import type { Citation, EconomicsFile } from "../../economics/v1/index";
import type { DerivationsFile as RunsFile, SeriesDerivation } from "../../runs/v1/output";
import type { SeriesIdentity, SeriesTarget } from "../../series";
import { type BestValue, byGroup, type Drift, detectBestValue, detectDrift, detectLevels, detectShifts, type Levels, observations, type Shift, THRESHOLDS, type ValueEntry } from "./detect";

export { THRESHOLDS } from "./detect";

export interface MethodName {
	name: "findings";
	version: 1;
}

export const METHOD: MethodName = { name: "findings", version: 1 };

export const KINDS = ["code_or_kernel_shift", "cloud_drift", "multimodal_levels", "best_value"] as const;
export type Kind = (typeof KINDS)[number];
export type Severity = "high" | "medium" | "info";
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { high: 0, medium: 1, info: 2 };

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series of Method runs, version 1, as LedgerMath defines it (not this Method), read from its counted Runs' times per repetition in time order and its " +
		"split-fact groups; and, for best_value, every Series Method economics, version 1, prices. A finding is made by a fixed rule from those figures alone, " +
		"with nothing random, so anyone can make it again from them and check it.",
	code_or_kernel_shift:
		"For each group of a Series but the first, against the group of the counted Run just before the group's first counted Run: found when the binary, the kernel " +
		"or both differ between the two, and none of cpuid, lscpu, sys_cpu or the sample count does (a change of hardware or of the measurement); both groups have at " +
		"least 3 counted Runs; the median time per repetition moved by at least 5%, and by more than twice the larger of the two groups' median absolute deviations. " +
		"pct_change is (after − before) / before × 100: below 0 is faster.",
	cloud_drift:
		"Within one group, every split fact unchanged, with n ≥ 6 counted Runs: the tail is the newest min(4, ⌊n / 3⌋) Runs and the baseline the Runs before them. " +
		"Found when the tail's median moved from the baseline's by at least 5%, by more than 2 baseline standard deviations (z_score) and by more than 2 of the " +
		"baseline's median absolute deviations × 1.4826 (robust_z_score; its standard deviation when that is 0), every tail Run on the same side of the baseline's " +
		"median. When the tail does not, the newest Run alone against every Run before it, at z-scores of at least 4 and beyond the least or greatest of them. Not " +
		"when the baseline itself sits at several levels (as multimodal_levels finds them): Runs landing on one of them are no drift. Not when a baseline's standard deviation is 0.",
	multimodal_levels:
		"Within one group with at least 6 counted Runs, not one where cloud_drift is found: the partition of the Runs' times into k = 2 or 3 levels of at least 2 Runs " +
		"each with the least sum of squared deviations from each level's mean, found exactly over the sorted times. It qualifies when adjacent levels' medians " +
		"differ by at least 10% of the lower, the gap between adjacent levels (the least of the upper less the greatest of the lower) exceeds twice the larger of " +
		"their median absolute deviations, and the levels explain at least 80% of the variance (1 − their sum of squares / the group's). Three levels are chosen " +
		"only when they qualify and explain at least 12% more of it than two do; otherwise two, when they qualify. interleaved is true when the levels alternate in time.",
	best_value:
		"Of the Series Method economics, version 1, prices that share a benchmark, params, build, Service and provider: the first of usd_per_gb_s, usd_per_10k_iops " +
		"and compute_usd_per_1m_ops covered on at least 2 instance types, its lowest value (the leader) and the lowest on another instance type (the runner-up), " +
		"with their price citations; advantage is the runner-up's value / the leader's.",
	severity:
		"code_or_kernel_shift and cloud_drift: high at a change of 20% or more, medium at 10% or more, info below; the newest Run alone is info. multimodal_levels: " +
		"high when the levels alternate and the highest is at least 25% above the lowest, medium when they alternate, info when they follow one another in time. " +
		"best_value: high at an advantage of 2 or more, medium at 1.25 or more, info below.",
	order:
		"By severity (high, medium, info), then kind (code_or_kernel_shift, cloud_drift, multimodal_levels, best_value), then size (the change's magnitude, the " +
		"highest level's ratio to the lowest, the advantage), largest first, then id.",
	id: "The first 12 lower-case hex digits of the SHA-256 of canonical JSON (members sorted by name, no white space) of the finding's kind, its Series' id, and what tells it from another finding of that kind on that Series.",
};

interface FindingBase {
	id: string;
	kind: Kind;
	severity: Severity;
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

export interface DriftFinding extends FindingBase, Drift {
	kind: "cloud_drift";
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

export type Finding = ShiftFinding | DriftFinding | LevelsFinding | ValueFinding;

/** Another Method's file, named among the inputs. */
export interface OtherDerivations {
	method: { name: string; version: number };
}

export interface FindingsInput {
	runs: RunsFile;
	economics?: EconomicsFile | null;
	others?: readonly OtherDerivations[];
}

export interface FindingsFile {
	schema: "ledgermath.derivations/1";
	method: MethodName;
	definitions: Record<string, string>;
	thresholds: typeof THRESHOLDS;
	/** The Methods whose files were given. */
	inputs: Array<{ name: string; version: number }>;
	/** Every finding, in rank order. */
	findings: Finding[];
	/** For each Series a finding names, the ids of its findings in rank order. */
	by_series: Record<string, string[]>;
}

/** The first 12 hex digits of the SHA-256 of what identifies a finding, as canonical JSON. */
export function findingId(key: Record<string, unknown>): string {
	return createHash("sha256").update(canonicalJson(key)).digest("hex").slice(0, 12);
}

// ---- words ----

/**
 * What no words a summary takes from a Series (its params, benchmark, build,
 * Service, instance type, zone) may hold: anything a reader of the published
 * words alone cannot follow, whatever a Run's params say. A program's option
 * (--quick), an issue or pull request, an ADR, a README, a numbered section,
 * the dev log, the repository on GitHub, a function, a source, document or
 * JSON file, and the files LedgerMath's repository holds at its root with no
 * extension (a path needs a /, which no word here may hold, and a file a .,
 * which only an instance type may).
 */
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

/** Whether words a summary takes from a Series can be followed by a reader of the published words alone (UNFOLLOWABLE). */
const followable = (text: string): boolean => !UNFOLLOWABLE.some((pattern) => pattern.test(text));

/** A param value safe to name in a summary: a number, a boolean, or a short word that cannot be read as a path, a file, an option or an issue. */
function wordable(value: ParamValue): boolean {
	if (typeof value !== "string") return Number.isFinite(value as number) || typeof value === "boolean";
	return /^[A-Za-z0-9_+:-]{1,64}$/.test(value) && !value.startsWith("-") && !value.includes("--") && !/^adr/i.test(value) && followable(value);
}

/** The params a summary names: those whose values are words (wordable), not timeouts and budgets (names ending _ms or _seconds), each name and value together followable (not "pr 5"), in name order. */
function paramsText(params: Readonly<Record<string, ParamValue>>): string {
	return Object.keys(params)
		.sort(compareText)
		.filter((name) => /^[a-z][a-z0-9_]*$/.test(name) && !/_(ms|seconds)$/.test(name) && wordable(params[name] as ParamValue) && followable(`${name} ${String(params[name])}`))
		.map((name) => `${name} ${String(params[name])}`)
		.join(", ");
}

/** An instance type as a summary names it: lower-case letters, digits, . and -, followable; otherwise in words. */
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

/** A time in nanoseconds with four significant digits, in ns, µs, ms or s. */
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
/** Dollars with four significant digits; below a thousandth of a dollar in exponent form, so every small figure reads alike. */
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

function base(series: SeriesIdentity): Omit<FindingBase, "id" | "kind" | "severity" | "summary"> {
	return { series_id: series.id, benchmark: series.benchmark, params: series.params, build: series.build, service: series.service, target: series.target };
}

function shiftFinding(series: SeriesIdentity, shift: Shift): ShiftFinding {
	const summary =
		`${seriesText(series)}: ${pctText(shift.pct_change)} ${shift.direction} after its ${CAUSE_WORDS[shift.cause]} changed, from group ${shift.before.group} to group ` +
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

function driftFinding(series: SeriesIdentity, group: string, drift: Drift): DriftFinding {
	const recent = drift.window === "tail" ? `the newest ${runsText(drift.recent.runs)} of group ${group} are` : `the newest Run of group ${group} is`;
	const before = drift.window === "tail" ? `the ${runsText(drift.baseline.runs)} before them` : `the ${runsText(drift.baseline.runs)} before it`;
	const summary =
		`${seriesText(series)}: ${recent} ${pctText(drift.pct_change)} ${drift.direction} than ${before}, with no recorded fact changing. Median time per ` +
		`repetition ${timeText(drift.recent.median_ns)} against ${timeText(drift.baseline.median_ns)} (z ${drift.z_score.toFixed(1)}, robust z ${drift.robust_z_score.toFixed(1)}).`;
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

/** How far the highest level is above the lowest, as a ratio. */
function levelsSpread(levels: Levels): number {
	const low = (levels.levels[0] as Levels["levels"][number]).median_ns;
	const high = (levels.levels[levels.levels.length - 1] as Levels["levels"][number]).median_ns;
	return high / low;
}

function levelsFinding(series: SeriesIdentity, group: string, runs: number, levels: Levels): LevelsFinding {
	const spread = levelsSpread(levels);
	const list = levels.levels.map((level) => `${timeText(level.median_ns)} (${runsText(level.runs)})`).join(", ");
	const how = levels.interleaved
		? "The levels alternate from Run to Run, so the group's percentiles mix them."
		: "The levels follow one another in time.";
	const summary = `${seriesText(series)}: the ${runsText(runs)} of group ${group} sit at ${levels.k} levels of time per repetition, ${list}, which no recorded fact tells apart. ${how}`;
	return {
		id: findingId({ kind: "multimodal_levels", series_id: series.id, group }),
		kind: "multimodal_levels",
		severity: levels.interleaved ? (spread >= 1.25 ? "high" : "medium") : "info",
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

function valueFinding(best: BestValue): ValueFinding {
	const series = best.leader.series.series;
	const params = paramsText(series.params);
	const build = wordable(series.build) ? `, ${series.build} build` : "";
	const service = series.service !== null && wordable(series.service) ? `, against ${series.service}` : "";
	const benchmark = wordable(series.benchmark) ? series.benchmark : "a benchmark";
	const summary =
		`${benchmark}${params === "" ? "" : ` (${params})`}${build}${service}: of ${best.instance_types.length} instance types priced, ${instanceTypeText(best.leader.instance_type)} has the ` +
		`lowest ${METRIC_WORDS[best.metric]}, ${usdText(best.leader.value)}, ${best.advantage.toFixed(2)} times less than ${instanceTypeText(best.runner_up.instance_type)} at ${usdText(best.runner_up.value)}.`;
	return {
		id: findingId({ kind: "best_value", series_id: series.id, benchmark: series.benchmark, params: series.params, build: series.build, service: series.service, metric: best.metric }),
		kind: "best_value",
		severity: best.advantage >= 2 ? "high" : best.advantage >= 1.25 ? "medium" : "info",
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

/** A finding's size, for its rank within its severity and kind. */
function sizeOf(finding: Finding): number {
	switch (finding.kind) {
		case "code_or_kernel_shift":
		case "cloud_drift":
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

/** The findings of one Series of runs v1. */
function seriesFindings(derivation: SeriesDerivation): Finding[] {
	const found: Finding[] = [];
	const series = derivation.series;
	for (const shift of detectShifts(derivation)) found.push(shiftFinding(series, shift));
	const groups = byGroup(observations(derivation));
	for (const group of [...groups.keys()].sort(compareText)) {
		const members = groups.get(group) as ReturnType<typeof observations>;
		const drift = detectDrift(members);
		if (drift !== null) {
			found.push(driftFinding(series, group, drift));
			continue;
		}
		const levels = detectLevels(members);
		if (levels !== null) found.push(levelsFinding(series, group, members.length, levels));
	}
	return found;
}

/**
 * The findings of runs v1's Derivations and, when given, economics v1's.
 * Pure: the same inputs give the same result.
 */
export function derive(input: FindingsInput): FindingsFile {
	const findings: Finding[] = input.runs.derivations.flatMap(seriesFindings);
	if (input.economics) for (const best of detectBestValue(input.economics.derivations)) findings.push(valueFinding(best));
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
	const inputs = [input.runs.method, ...(input.economics ? [input.economics.method] : []), ...(input.others ?? []).map((other) => other.method)]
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
