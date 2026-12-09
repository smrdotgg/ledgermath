/**
 * /findings: Method findings v1's findings, as the tree gives them, shaped for the page's cards
 * (src/findings/Page.tsx) at build time (scripts/findings-page.ts writes them into the page's
 * chunk) and read back by `bun run check` (scripts/check-figures.ts, checkFindingsFigures).
 *
 * Where they come from, in this order:
 *  1. the tree's list of findings, v1/findings.json (tree.findings): every finding listed, with
 *     the figures it was read from;
 *  2. else the table of contents' findings.list: the first few, each with its summary alone (a
 *     tree fetched without v1/findings.json);
 *  3. else none (the test fixture, written before the API gave findings).
 *
 * Every word and figure a card shows is the finding's own: its kind, its severity, its summary
 * verbatim, and the figures it was read from (figuresOf), each a change of unit at most, with the
 * exact value in its title when the text rounds it (./figures). Its Series' benchmark, build,
 * Service, machine type and zone are its row's in the Series list (joined by series_id), else the
 * finding's own. A cited Run links its Run file where a Series file the tree holds gives that Run's
 * address (`evidence`), and is named by its id otherwise: nothing here builds an address.
 *
 * Plain TypeScript, importing only types from ./tree, so the page's chunk can import it.
 */

import { formatCount, formatDuration, formatUsd, plain, roundSignificant, shift } from "./figures";
import type { FindingKind, FindingsFile, IndexFinding, SeriesRow, Severity, Tree } from "./tree";
import { overlaps, type WindowBounds } from "./windows";

/** The page's address. */
export const FINDINGS_PATH = "/findings";
/** Where the documentation explains the rules of Method findings VERSION. */
export const findingsDocs = (version: 1 | 2) => `/docs/methods#method-findings-version-${version}`;

/** The kinds, in the order of the page's tabs, each with its tab's name and what its rule finds. */
export const KIND_TABS: readonly { kind: FindingKind; tab: string; rule: string }[] = [
	{ kind: "cloud_step", tab: "Cloud Steps", rule: "within one group, every split fact unchanged, a sustained contiguous step change between two regimes" },
	{ kind: "cloud_drift", tab: "Cloud Drift", rule: "within one group, every split fact unchanged, the newest Runs moved away from the Runs before them" },
	{ kind: "transient_spike", tab: "Transient Spikes", rule: "within one group, an isolated anomalous burst that subsequently recovered back to baseline" },
	{ kind: "code_or_kernel_shift", tab: "Code / Kernel Shifts", rule: "the median moved where the binary or the kernel changed" },
	{ kind: "multimodal_levels", tab: "Multimodal Hosts", rule: "one group's Runs sit at interleaved levels no recorded fact tells apart" },
	{ kind: "best_value", tab: "Best Value", rule: "the instance type with the lowest economics v1 price per unit of work" },
];
/** The severities, in the Method's order. */
export const SEVERITY_ORDER: readonly Severity[] = ["high", "medium", "info"];

/** One figure a finding was read from: its name, as the card shows it, and its exact value when the text rounds it. */
export type FindingFigure = { label: string; text: string; title: string | null };
/** A Run a finding cites: its id, and its Run file's address when a Series file of the tree gives it. */
export type CitedRun = { id: string; href: string | null };

export type FindingCard = {
	id: string;
	kind: FindingKind;
	severity: Severity;
	/** The finding's summary, verbatim. */
	summary: string;
	seriesId: string;
	/** The finding's own `url`: its Series' file. */
	seriesUrl: string;
	/** The Series' benchmark, and its operation page when the site has one; null when neither the Series list nor the finding names it. */
	benchmark: string | null;
	opPath: string | null;
	/** The Series' build, Service, machine type and zone, those it has, in that order. */
	context: string[];
	figures: FindingFigure[];
	/** The Runs it cites, as many as the card shows, and how many more it cites. */
	runs: CitedRun[];
	runsMore: number;
	/** Other Series' files it was read from (a best_value's runner-up). */
	related: { label: string; href: string }[];
	/** When what it found began and ended (Method findings v2 dates every finding), or null when the finding gives no date. */
	startedAt: string | null;
	endedAt: string | null;
};

export type FindingsData = {
	/** Where the cards come from: see the comment at the top. */
	source: "file" | "index" | "none";
	/** The version of Method findings the list is of. */
	version: 1 | 2;
	/** The address of v1/findings.json, when the table of contents gives it. */
	url: string | null;
	/** How many findings the API counts (listed or not), and how many cards there are. */
	total: number;
	cards: FindingCard[];
	/** The cards' counts by kind and by severity. */
	byKind: Record<FindingKind, number>;
	bySeverity: Record<Severity, number>;
	/** Facts about what the page leaves out, one line each (nothing when it shows every finding). */
	notes: string[];
};

/** At most this many of a level's Runs are named on its card; the rest are counted. */
export const RUNS_PER_LEVEL = 3;

type Loose = Record<string, unknown>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);

/** A figure at SIGNIFICANT digits, with every digit in its title when that rounds it. */
function fixed(label: string, value: number, significant: number, unit = "", sign = false): FindingFigure {
	const full = plain(value);
	const short = roundSignificant(full, significant);
	const plus = sign && value > 0 ? "+" : "";
	return { label, text: `${plus}${short}${unit}`, title: short === full ? null : `${plus}${full}${unit}` };
}

/** A duration given in nanoseconds, in its own unit (./figures), with every digit in its title when that rounds it. */
export function durationText(ns: number): { text: string; title: string | null } {
	const d = formatDuration(ns);
	return { text: `${d.short} ${d.unit}`, title: d.rounded ? `${d.full} ${d.unit}` : null };
}

/** A price in US dollars, to 4 significant digits, as the summary writes it, with every digit in its title when that rounds it. */
export function usdText(value: number): { text: string; title: string | null } {
	const u = formatUsd(plain(value), { significant: 4 });
	return { text: `$${u.short}`, title: u.rounded ? `$${u.full}` : null };
}

/** A group's counted Runs, as a card says them: its letter, its Runs, its median. */
function groupFigure(label: string, group: unknown): FindingFigure | null {
	if (!isObj(group) || !isNum(group.runs) || !isNum(group.median_ns)) return null;
	const d = durationText(group.median_ns);
	const letter = isStr(group.group) ? `group ${group.group} · ` : "";
	return { label, text: `${letter}${formatCount(group.runs).full} Runs · median ${d.text}`, title: d.title };
}

const word = (label: string, value: unknown): FindingFigure | null => (isStr(value) ? { label, text: value, title: null } : null);

/** The figures FINDING was read from, as its card shows them, by its kind (findings.schema.json): those with the schema's type. */
export function figuresOf(finding: Loose): FindingFigure[] {
	const out: (FindingFigure | null)[] = [];
	const pct = () => (isNum(finding.pct_change) ? fixed("Change", finding.pct_change, 3, " %", true) : null);
	switch (finding.kind) {
		case "cloud_step":
			out.push(
				pct(),
				word("Direction", finding.direction),
				word("Group", finding.group),
				groupFigure("Before", finding.before),
				groupFigure("After", finding.after),
				isNum(finding.variance_explained)
					? (() => {
							const full = shift(plain(finding.variance_explained), 2);
							const short = roundSignificant(full, 3);
							return { label: "Variance explained", text: `${short} %`, title: short === full ? null : `${full} %` };
						})()
					: null,
			);
			break;
		case "cloud_drift":
			out.push(
				pct(),
				word("Direction", finding.direction),
				isNum(finding.z_score) ? fixed("z", finding.z_score, 3) : null,
				isNum(finding.robust_z_score) ? fixed("Robust z", finding.robust_z_score, 3) : null,
				word("Window", finding.window),
				word("Group", finding.group),
				groupFigure("Recent", isObj(finding.recent) ? { runs: finding.recent.runs, median_ns: finding.recent.median_ns } : null),
				groupFigure("Baseline", isObj(finding.baseline) ? { runs: finding.baseline.runs, median_ns: finding.baseline.median_ns } : null),
			);
			break;
		case "transient_spike":
			out.push(
				pct(),
				word("Direction", finding.direction),
				isNum(finding.z_score) ? fixed("z", finding.z_score, 3) : null,
				isNum(finding.robust_z_score) ? fixed("Robust z", finding.robust_z_score, 3) : null,
				word("Group", finding.group),
				groupFigure("Spike", isObj(finding.spike) ? { runs: finding.spike.runs, median_ns: finding.spike.median_ns } : null),
				groupFigure("Baseline", isObj(finding.baseline) ? { runs: finding.baseline.runs, median_ns: finding.baseline.median_ns } : null),
			);
			break;
		case "code_or_kernel_shift":
			out.push(
				word("Cause", finding.cause),
				pct(),
				word("Direction", finding.direction),
				groupFigure("Before", finding.before),
				groupFigure("After", finding.after),
				strings(finding.changed_facts).length ? { label: "Changed facts", text: strings(finding.changed_facts).join(", "), title: null } : null,
			);
			break;
		case "multimodal_levels": {
			out.push(word("Group", finding.group), isNum(finding.runs) ? { label: "Runs", text: formatCount(finding.runs).full, title: null } : null);
			const levels = Array.isArray(finding.levels) ? finding.levels.filter(isObj) : [];
			levels.forEach((level, i) => {
				if (!isNum(level.median_ns) || !isNum(level.runs)) return;
				const d = durationText(level.median_ns);
				out.push({ label: `Level ${i + 1}`, text: `median ${d.text} · ${formatCount(level.runs).full} Runs`, title: d.title });
			});
			if (typeof finding.interleaved === "boolean") out.push({ label: "Interleaved", text: finding.interleaved ? "yes" : "no", title: null });
			if (isNum(finding.variance_explained)) {
				const full = shift(plain(finding.variance_explained), 2);
				const short = roundSignificant(full, 3);
				out.push({ label: "Variance explained", text: `${short} %`, title: short === full ? null : `${full} %` });
			}
			break;
		}
		case "best_value": {
			out.push(word("Metric", finding.metric), word("Unit", finding.unit));
			for (const [label, side] of [
				["Leader", finding.leader],
				["Runner-up", finding.runner_up],
			] as const) {
				if (!isObj(side) || !isStr(side.instance_type) || !isNum(side.value)) continue;
				const u = usdText(side.value);
				out.push({ label, text: `${side.instance_type} · ${u.text}`, title: u.title });
			}
			if (isNum(finding.advantage)) out.push(fixed("Advantage", finding.advantage, 3, "×"));
			const types = strings(finding.instance_types);
			if (types.length) out.push({ label: "Instance types", text: types.join(", "), title: null });
			break;
		}
	}
	return out.filter((f): f is FindingFigure => f !== null);
}

/**
 * The ids of the Runs FINDING cites, as its card names them, and how many more it cites: a drift's
 * recent Runs and its baseline's first and last; RUNS_PER_LEVEL of each level's, those whose Run
 * file EVIDENCE gives first, then in the finding's order.
 */
export function citedRunIds(finding: Loose, evidence: ReadonlyMap<string, string> = new Map()): { ids: string[]; more: number } {
	const seen = new Set<string>();
	let more = 0;
	const add = (given: string[], cap = Infinity) => {
		let taken = 0;
		const ids = [...given.filter((id) => evidence.has(id)), ...given.filter((id) => !evidence.has(id))];
		for (const id of ids) {
			if (seen.has(id)) continue;
			if (taken >= cap) {
				more += 1;
				continue;
			}
			seen.add(id);
			taken += 1;
		}
	};
	if (finding.kind === "cloud_drift") {
		if (isObj(finding.recent)) add(strings(finding.recent.run_ids));
		if (isObj(finding.baseline)) add([finding.baseline.first_run, finding.baseline.last_run].filter(isStr));
	} else if (finding.kind === "cloud_step") {
		if (isObj(finding.before)) add([finding.before.first_run, finding.before.last_run].filter(isStr));
		if (isObj(finding.after)) add([finding.after.first_run, finding.after.last_run].filter(isStr));
	} else if (finding.kind === "transient_spike") {
		if (isObj(finding.spike)) add(strings(finding.spike.run_ids));
	} else if (finding.kind === "multimodal_levels" && Array.isArray(finding.levels)) {
		for (const level of finding.levels) if (isObj(level)) add(strings(level.run_ids), RUNS_PER_LEVEL);
	}
	return { ids: [...seen], more };
}

/** The words of a card's context line: its Series' build, Service, machine type and zone, those it has. */
function contextOf(row: SeriesRow | undefined, finding: Loose): string[] {
	const build = row?.build ?? (isStr(finding.build) ? finding.build : null);
	const service = row ? row.service : isStr(finding.service) ? finding.service : null;
	const target = row?.target ?? (isObj(finding.target) ? (finding.target as SeriesRow["target"]) : null);
	const aws = target?.provider === "aws";
	return [
		build ? `${build} build` : null,
		service,
		aws ? (target?.instance_type ?? null) : (target?.provider ?? null),
		aws ? (target?.availability_zone_id ?? null) : null,
	].filter((w): w is string => !!w);
}

const zero = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/**
 * The page's cards, from TREE: see the comment at the top. OP_BENCHMARKS are the benchmarks the
 * site has an operation page for; EVIDENCE gives a Run file's address by the Run's id, from the
 * Series files the tree holds (scripts/findings-page.ts's runEvidence).
 */
export function findingsData(tree: Pick<Tree, "index" | "seriesList"> & { findings?: FindingsFile | null }, opBenchmarks: readonly string[], evidence: ReadonlyMap<string, string> = new Map()): FindingsData {
	const linked = tree.index.findings;
	const file = tree.findings ?? null;
	const listed: Loose[] = file ? file.findings : (linked?.list ?? []);
	const source: FindingsData["source"] = file ? "file" : linked?.list?.length ? "index" : "none";
	const rows = new Map(tree.seriesList.series.map((row) => [row.id, row]));
	const cards = listed.map((finding): FindingCard => {
		const f = finding as IndexFinding & Loose;
		const row = rows.get(f.series_id);
		const benchmark = row?.benchmark ?? (isStr(f.benchmark) ? f.benchmark : null);
		const cited = citedRunIds(f, evidence);
		const runnerUp = isObj(f.runner_up) && isStr(f.runner_up.series_id) ? rows.get(f.runner_up.series_id) : undefined;
		return {
			id: f.id,
			kind: f.kind,
			severity: f.severity,
			summary: f.summary,
			seriesId: f.series_id,
			seriesUrl: f.url,
			benchmark,
			opPath: benchmark && opBenchmarks.includes(benchmark) ? `/op/${benchmark}` : null,
			context: contextOf(row, f),
			figures: figuresOf(f),
			runs: cited.ids.map((id) => ({ id, href: evidence.get(id) ?? null })),
			runsMore: cited.more,
			related: runnerUp ? [{ label: "Runner-up Series JSON", href: runnerUp.url }] : [],
			startedAt: isStr(f.started_at) ? f.started_at : null,
			endedAt: isStr(f.ended_at) ? f.ended_at : null,
		};
	});
	const byKind = zero(KIND_TABS.map((t) => t.kind));
	const bySeverity = zero(SEVERITY_ORDER);
	for (const card of cards) {
		byKind[card.kind] += 1;
		bySeverity[card.severity] += 1;
	}
	const total = file ? file.count + file.left_out : (linked?.count ?? 0);
	const isV2 = file ? file.schema === "ledgermath.api.findings/2" : (linked?.url?.endsWith("/v1/findings-v2.json") ?? false);
	const fileName = isV2 ? "v1/findings-v2.json" : "v1/findings.json";
	const derivKey = isV2 ? "derivations.findings_v2" : "derivations.findings_v1";
	const notes: string[] = [];
	if (file && file.left_out > 0) notes.push(`${formatCount(file.left_out).full} of the ${formatCount(total).full} findings are left out of ${fileName}, each too long for its limit on one finding, or past its limit on the whole file: each is in its Series' file, under ${derivKey}.`);
	if (source === "index" && cards.length < total) notes.push(`These are the first ${formatCount(cards.length).full} of the ${formatCount(total).full} findings, as the table of contents lists them: ${fileName} lists every one.`);
	return { source, version: isV2 ? 2 : 1, url: linked?.url ?? null, total, cards, byKind, bySeverity, notes };
}

/**
 * The cards KIND (or every kind, "all"), SEVERITY (or "all") and BENCHMARK (or "all") show, in rank
 * order; of those, with BOUNDS, the cards whose dates overlap the window (a card without dates is in every window).
 */
export function filterCards(cards: readonly FindingCard[], kind: FindingKind | "all", severity: Severity | "all", benchmark: string, bounds: WindowBounds | null = null): FindingCard[] {
	return cards.filter((c) => (kind === "all" || c.kind === kind) && (severity === "all" || c.severity === severity) && (benchmark === "all" || c.benchmark === benchmark) && overlaps({ started_at: c.startedAt, ended_at: c.endedAt }, bounds));
}

/** The benchmarks the cards name, in the order they first appear (rank order). */
export function cardBenchmarks(cards: readonly FindingCard[]): string[] {
	return [...new Set(cards.flatMap((c) => (c.benchmark ? [c.benchmark] : [])))];
}

/** What the page says when the filters match no card: whether the data give none of the kind, or the other filters hid them. */
export function emptyNote(data: Pick<FindingsData, "cards" | "source" | "byKind">, kind: FindingKind | "all", windowed = false): string {
	if (data.cards.length === 0) return data.source === "none" ? "The tree this site was built from gives no findings." : "The data give no finding.";
	if (windowed) return `No ${kind === "all" ? "finding" : `${kind} finding`} in this window matches these filters.`;
	const name = kind === "all" ? "finding" : `${kind} finding`;
	return kind !== "all" && data.byKind[kind] === 0 ? `The data give no ${name}.` : `No ${name} matches these filters.`;
}

/** A card's line of what it is of, as one string: its benchmark, then its context. */
export const contextLine = (card: Pick<FindingCard, "benchmark" | "context">) => [card.benchmark, ...card.context].filter(Boolean).join(" · ");

/** A cited Run as its card shows it: the first 8 characters of its id. */
export const runLabel = (id: string) => id.slice(0, 8);
