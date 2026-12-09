/**
 * The drawers' Series files: which Series the drawers of `/` (the timetable, every machine's cell
 * and every cross-region destination's) and of `/regions` (every matrix's cells) open, and what of
 * each Series' own file (v1/series/<id>.json) they read.
 *
 * The tree's readers (scripts/fetch-tree.ts, and scripts/read-api-tree.ts through it) fetch those
 * files into the tree, at the places their links in the Series list give; the build
 * (scripts/build.ts) trims each to what the drawers read (trimSeries) and writes them together as
 * one static file of the site, assets/drawers-<hash>.json, which `/` and `/regions` fetch once,
 * same-origin, after they load (src/home/loader.ts). Both sides ask drawerSeries, so the files
 * fetched are the files the pack wants, and nothing drifts between the two.
 *
 * Nothing here runs in the browser.
 */

import { type SiteData, siteData } from ".";
import { CORE_COST_KEYS } from "./corecost";
import { COST_UNITS } from "./timetable";
import { type SeriesRow, type Tree, treePath } from "./tree";
import { windowedTree, windowInfo } from "./windows";

/** What a Series' own file says it is (its `schema`). */
export const SERIES_SCHEMA = "ledgermath.api.series/1";

type Loose = Record<string, any>;
type Cell = { id: string; url: string } | { absent: string } | null | undefined;

/**
 * The Series whose drawers `/` and `/regions` open, each once, in the Series list's order: every
 * cell of the timetable (each machine's, and each destination's of a cross-region row) and of the
 * region matrices. Taken from siteData's own tables, so it is exactly what the pages link.
 */
export function drawerSeries(data: Pick<SiteData, "series" | "timetable" | "regions">): SeriesRow[] {
	const ids = new Set<string>();
	const add = (cell: Cell) => {
		if (cell && "id" in cell) ids.add(cell.id);
	};
	for (const row of data.timetable) {
		row.cells.forEach(add);
		for (const cells of row.destinations?.cells ?? []) cells.forEach(add);
	}
	for (const matrix of data.regions.matrices) for (const cells of matrix.cells) cells.forEach(add);
	return data.series.filter((row) => ids.has(row.id));
}

/**
 * The tables whose drawers open Series files, in every window TREE gives (./windows.ts): a window's
 * cell may pick another Series than another window's (the one with the most counted Runs in it),
 * and the pack holds each. The Series are the whole list's rows: a Series file is of every Run.
 */
export function drawerData(tree: Pick<Tree, "base" | "index" | "seriesList" | "prices" | "paths" | "dir" | "windows" | "findings">): Pick<SiteData, "series" | "timetable" | "regions"> {
	const datas = windowInfo(tree).available.map((w) => siteData(w === "all" ? (tree as Tree) : windowedTree(tree as Tree, w)));
	const first = datas[datas.length - 1]!;
	return { series: tree.seriesList.series, timetable: datas.flatMap((d) => d.timetable), regions: { ...first.regions, matrices: datas.flatMap((d) => d.regions.matrices) } };
}

/**
 * The drawers' Series files of TREE: each Series drawerSeries names, with its file's address (its
 * row's `url` in the Series list, never built) and its place in the tree (treePath).
 */
export function drawerFiles(tree: Pick<Tree, "base" | "index" | "seriesList" | "prices" | "paths" | "dir" | "windows" | "findings">, data: Pick<SiteData, "series" | "timetable" | "regions"> = drawerData(tree)): { row: SeriesRow; url: string; path: string }[] {
	return drawerSeries(data).map((row) => ({ row, url: row.url, path: treePath(row.url, tree.base, { file: tree.paths.seriesList, path: `series (${row.id}).url` }) }));
}

/** What of the tree's publication a Series file must agree with besides its row: the newest price file's path in the tree (index.json's prices.newest.path). */
export type Publication = { priceFile?: string };

/** The Publication a table of contents gives: its newest price file's path, when it gives one. */
export function publicationOf(index: { prices?: { newest?: object } }): Publication {
	const path = (index.prices?.newest as Loose | undefined)?.path;
	return typeof path === "string" ? { priceFile: path } : {};
}

/** The Methods whose summary a Series list row and its file both give, and a drawer shows. */
const SUMMARISED = ["runs_v1", "ops_v1", "requests_v1", "requests_v2"];

const groupCount = (groups: unknown): unknown => (Array.isArray(groups) ? groups.length : groups);

/**
 * Why the summary in FILE's derivations is not the one ROW's give, or null: each Method both name
 * counts the same Runs (counted, failed, groups), and gives the same medians (runs v1's
 * percentiles, the pool's tallies), and each economics v1 figure the row gives is the value of
 * the file's ratio of that name. A file cached at the edge from an earlier publication of the same
 * Runs differs here, if nowhere else.
 */
function summaryProblem(file: Loose, row: Loose): string | null {
	const ours = (row.derivations ?? {}) as Loose;
	const theirs = (file.derivations ?? {}) as Loose;
	const differs = (a: unknown, b: unknown) => a !== undefined && b !== undefined && a !== b;
	for (const name of SUMMARISED) {
		const r = ours[name];
		const f = theirs[name];
		if (!r || typeof r !== "object" || !f || typeof f !== "object") continue;
		for (const key of ["counted_runs", "failed_runs"]) if (differs(r[key], f[key])) return `its ${name} ${key} is not the Series list's: it is of another publication`;
		if (differs(groupCount(r.groups), groupCount(f.groups))) return `its ${name} groups are not the Series list's: it is of another publication`;
		for (const [metric, t] of Object.entries((r.percentiles ?? {}) as Loose)) {
			if (differs(t?.p50, f.percentiles?.[metric]?.p50)) return `its ${name} median of ${metric} is not the Series list's: it is of another publication`;
		}
		for (const [section, key] of [["metrics", "p50_ns"], ["phases", "p50"]] as const) {
			for (const [tally, t] of Object.entries((r.pool?.[section] ?? {}) as Loose)) {
				if (differs(t?.[key], f.pool?.[section]?.[tally]?.[key])) return `its ${name} median of ${tally} is not the Series list's: it is of another publication`;
			}
		}
		if (differs(r.pool?.bytes_per_second?.p50, f.pool?.bytes_per_second?.p50)) return `its ${name} median bytes per second is not the Series list's: it is of another publication`;
	}
	const figures = ours.economics_v1?.figures;
	const ratios = theirs.economics_v1?.ratios;
	if (figures && typeof figures === "object" && ratios && typeof ratios === "object") {
		for (const [key, value] of Object.entries(figures as Loose)) {
			if (typeof value !== "number") continue;
			const ratio = (ratios as Loose)[key];
			if (ratio && typeof ratio === "object" && typeof ratio.value === "number" && ratio.value !== value) return `its economics v1 ${key} is not the Series list's: it is of another publication`;
		}
	}
	// A single-threaded CPU Series' cost per physical core and per vCPU (./corecost.ts), where both give it.
	for (const basis of ["per_physical_core", "per_vcpu"]) {
		const listed = ours.economics_v1?.[basis];
		const given = theirs.economics_v1?.[basis];
		if (!listed || typeof listed !== "object" || !given || typeof given !== "object") continue;
		for (const [key, value] of Object.entries(listed as Loose)) {
			if (typeof value !== "number") continue;
			const ratio = (given as Loose)[key];
			if (ratio && typeof ratio === "object" && typeof ratio.value === "number" && ratio.value !== value) return `its economics v1 ${basis} ${key} is not the Series list's: it is of another publication`;
		}
	}
	return null;
}

/**
 * Why JSON is not the Series file of ROW as the Series list gives it, or null when it is: it must
 * say it is a Series file, be ROW's (its id and address), and be of the same publication (its
 * newest Run is ROW's, and so are its count of Runs, each Method's counts and medians, and its
 * economics figures; and the price file its economics v1 ratios cite is the tree's newest,
 * PUBLICATION.priceFile, when that is given), so that a drawer never shows figures the table
 * beside it does not. A file refused is fetched from the API by its drawer instead: refusing one
 * of the right publication costs a fetch, keeping one of another shows wrong figures.
 */
export function seriesFileProblem(json: unknown, row: Pick<SeriesRow, "id" | "url" | "runs"> & { newest_run_started_at?: unknown; derivations?: unknown }, publication: Publication = {}): string | null {
	if (!json || typeof json !== "object" || Array.isArray(json)) return "it is not a JSON object";
	const file = json as Loose;
	if (file.schema !== SERIES_SCHEMA) return `its schema is not ${SERIES_SCHEMA}`;
	if (file.id !== row.id) return "its id is not the Series list's";
	if (file.url !== row.url) return "its address is not the one the Series list gives";
	if (file.runs !== row.runs) return "its count of Runs is not the Series list's: it is of another publication";
	if (row.newest_run_started_at !== undefined && file.newest_run_started_at !== row.newest_run_started_at) return "its newest Run is not the Series list's: it is of another publication";
	if (!file.derivations || typeof file.derivations !== "object") return "it has no derivations";
	const summary = summaryProblem(file, row as Loose);
	if (summary) return summary;
	if (publication.priceFile !== undefined) {
		for (const [key, ratio] of Object.entries((file.derivations.economics_v1?.ratios ?? {}) as Loose)) {
			const cited = Array.isArray(ratio?.citations) ? ratio.citations[0]?.price_file : undefined;
			if (cited !== undefined && cited !== publication.priceFile) return `its economics v1 ${key} cites the price file ${cited}, not the tree's newest, ${publication.priceFile}: it is of another publication`;
		}
	}
	return null;
}

const pick = (from: unknown, keys: readonly string[]): Loose => {
	const out: Loose = {};
	if (!from || typeof from !== "object") return out;
	for (const key of keys) if (key in (from as Loose)) out[key] = (from as Loose)[key];
	return out;
};

/**
 * What a drawer reads of one tally: an ops v1 metric (…_ns) or a requests phase. Not its histogram,
 * unless the Series is one whose histograms the pack keeps (trimSeries).
 */
const TALLY = ["count", "runs", "p50", "p90", "p95", "p99", "p99.9", "min", "max", "p50_ns", "p90_ns", "p95_ns", "p99_ns", "p99_9_ns", "min_ns", "max_ns"];
/** What a drawer reads of one of a Method's newest points (Inspector's NewestRuns and OverTime, Provenance's newest Run). */
const POINT = ["run", "started_at", "evidence", "counted", "failure", "group", "path_taken", "time_per_repetition_ns", "bytes_per_second", "succeeded", "failed", "failures"];
/**
 * What a drawer reads of a Method's Derivation besides its groups, pool and points. Not its
 * split_on (what tells groups apart: a third of the pack, and no drawer shows it).
 */
const DERIVATION = ["method", "counted_runs", "failed_runs"];
/** The economics v1 ratios a row may show (COST_UNITS' keys), and what of each. */
const RATIOS = Object.keys(COST_UNITS);
const RATIO = ["covered", "value", "unit", "formula"];

/** What of a CPU topology a drawer reads. */
const CPU = ["vcpus", "physical_cores", "threads_per_core"];
/** The bases economics v1 also prices a single-threaded CPU Series on. */
const BASES = ["per_physical_core", "per_vcpu"] as const;
/** The figures of a basis a drawer reads: its hourly price, and the cost keys a row may show that the API gives on it. */
const UNIT_KEYS = ["usd_per_hour", ...RATIOS.filter((k) => (CORE_COST_KEYS as readonly string[]).includes(k))];

/** A figure as a window's basis gives it in the pack: its value, null when it is not covered. */
const compactFigure = (r: unknown): unknown => (r && typeof r === "object" ? ((r as Loose).covered && typeof (r as Loose).value === "number" ? (r as Loose).value : null) : r);

/**
 * A basis' ratios (per_physical_core, per_vcpu) as the pack keeps them: null as the API gives it
 * (not a single-threaded CPU Series); else each of UNIT_KEYS the API gives a figure of, through
 * KEEP, but usd_per_1m_ops where it is compute_usd_per_1m_ops (the API's per-core and per-vCPU
 * ratios give the one figure under both names: ./corecost.ts, basisFigure, reads it back); and the
 * reason its hourly price is not covered, when it is not. Keys the API gives null are left out.
 */
function unitRatios(from: unknown, keep: (r: Loose) => unknown): Loose | null {
	if (!from || typeof from !== "object") return null;
	const f = from as Loose;
	const out: Loose = {};
	for (const key of UNIT_KEYS) {
		const r = f[key];
		if (r === null || r === undefined) continue;
		if (key === "usd_per_1m_ops" && JSON.stringify(r) === JSON.stringify(f.compute_usd_per_1m_ops)) continue;
		const kept = typeof r === "object" ? keep(r as Loose) : r;
		if (kept !== null && kept !== undefined) out[key] = kept;
	}
	const hourly = f.usd_per_hour;
	if (hourly && typeof hourly === "object" && hourly.covered === false && typeof hourly.reason === "string") out.reason = hourly.reason;
	return out;
}

/** What trimSeries keeps or leaves out of one Series file, and says it left out. */
type Trim = {
	/** Whether the file's pooled histograms are kept; when not, those left out are counted in `deferred`. */
	histograms: boolean;
	deferred: number;
	/** Each split fact's values, by fact, and the short id each was given: the first value of a fact 0, the next 1, … */
	facts: Map<string, Map<string, number>>;
};

const tallies = (from: unknown, trim: Trim): Loose =>
	Object.fromEntries(
		Object.entries((from && typeof from === "object" ? from : {}) as Loose).map(([name, t]) => {
			const out = pick(t, TALLY);
			if (t && typeof t === "object" && Array.isArray((t as Loose).histogram)) {
				if (trim.histograms) out.histogram = (t as Loose).histogram;
				else trim.deferred++;
			}
			return [name, out];
		}),
	);

function point(p: unknown): Loose {
	const out = pick(p, POINT);
	const from = (p ?? {}) as Loose;
	// A requests Run's own P50 (Inspector's NewestRuns, the operation page's daily history).
	const total = from.phases?.total;
	if (total && typeof total === "object" && "p50" in total) out.phases = { total: { p50: total.p50 } };
	// An ops Run's own P50 of each metric (the operation page's daily history, src/op/charts.tsx).
	if (from.metrics && typeof from.metrics === "object") {
		out.metrics = Object.fromEntries(Object.entries(from.metrics as Loose).map(([name, m]) => [name, pick(m, ["p50_ns"])]));
	}
	return out;
}

const SPAN = ["runs", "counted_runs", "failed_runs", "first_run_started_at", "oldest_run_started_at", "newest_run_started_at"];
const P50 = (from: unknown) => (from && typeof from === "object" ? pick(from, ["p50"]) : from);

/** One set of Runs' counts, span and figures as a drawer's Groups read them (src/home/Groups.tsx, figuresOf). */
function compact(name: string, x: unknown): Loose {
	const from = (x ?? {}) as Loose;
	const out = pick(from, SPAN);
	if (from.percentiles && typeof from.percentiles === "object") out.percentiles = Object.fromEntries(Object.entries(from.percentiles as Loose).map(([k, v]) => [k, P50(v)]));
	const pool = from.pool as Loose | undefined;
	if (pool && typeof pool === "object") {
		if (name === "ops_v1")
			out.pool = {
				...pick(pool, ["runs"]),
				...(pool.bytes_per_second !== undefined ? { bytes_per_second: P50(pool.bytes_per_second) } : {}),
				metrics: Object.fromEntries(Object.entries((pool.metrics ?? {}) as Loose).map(([m, t]) => [m, pick(t, ["p50_ns", "p99_ns", "p99_9_ns"])])),
			};
		else out.pool = { ...pick(pool, ["runs"]), ...(pool.phases?.total ? { phases: { total: pick(pool.phases.total, ["p50", "p99", "p99.9"]) } } : {}) };
	}
	return out;
}

/**
 * A split fact's value as the pack gives it: a short id, the same for the same value of the fact
 * (whole, not a prefix) in every Group of the Series, another for another. Only whether two Groups'
 * values differ is read (src/home/groupview.ts, factsChanged), and ids keep exactly that.
 */
function factId(trim: Trim, fact: string, value: unknown): number {
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? "undefined";
	let values = trim.facts.get(fact);
	if (!values) trim.facts.set(fact, (values = new Map()));
	let id = values.get(text);
	if (id === undefined) values.set(text, (id = values.size));
	return id;
}

function group(name: string, g: unknown, trim: Trim): Loose {
	const from = (g ?? {}) as Loose;
	const facts = from.facts && typeof from.facts === "object" ? Object.fromEntries(Object.entries(from.facts as Loose).map(([k, v]) => [k, factId(trim, k, v)])) : undefined;
	return { ...pick(from, ["id"]), ...(facts ? { facts } : {}), ...compact(name, from) };
}

function derivation(name: string, d: unknown, trim: Trim): Loose | undefined {
	if (!d || typeof d !== "object") return undefined;
	const from = d as Loose;
	const out = pick(from, DERIVATION);
	// The Groups of every Run (src/home/Groups.tsx): each one's id, span, counts, figures and the
	// split facts that tell it from the others, each fact a short id of its whole value (only whether two differ is read).
	if (Array.isArray(from.groups)) out.groups = from.groups.map((g: unknown) => group(name, g, trim));
	else if (typeof from.groups === "number") out.groups = from.groups;
	// Each window of the Series and its Groups (layout 4): their counts and figures, no histograms.
	if (from.windows && typeof from.windows === "object") {
		out.windows = Object.fromEntries(
			Object.entries(from.windows as Loose).map(([w, x]) => [
				w,
				{
					...compact(name, x),
					...pick(x, ["start", "end", "groups"]),
					by_group: Object.fromEntries(Object.entries(((x as Loose)?.by_group ?? {}) as Loose).map(([id, g]) => [id, compact(name, g)])),
				},
			]),
		);
	}
	// Every point the API gives (it holds a Method's newest NEWEST_RUNS, scripts/lib/api.ts): the
	// Over time chart draws them all.
	if (Array.isArray(from.newest_points)) out.newest_points = from.newest_points.map(point);
	if (from.pool && typeof from.pool === "object") {
		const pool = from.pool as Loose;
		if (name === "ops_v1") out.pool = { ...pick(pool, ["bytes_per_second"]), ...(pool.metrics ? { metrics: tallies(pool.metrics, trim) } : {}) };
		else out.pool = { ...pick(pool, ["requests", "failed", "failures"]), ...(pool.phases ? { phases: tallies(pool.phases, trim) } : {}) };
	}
	return out;
}

/** What of a month of a Series' Runs a drawer reads from the Series file's list of them: which month, its address, its span. */
const MONTH = ["month", "url", "oldest_run_started_at", "newest_run_started_at"];

/** What trimSeries says it left out, on the file it gives: its pooled histograms, which a drawer fetches with the Series' own file from the API (src/home/loader.ts, whole). */
export const DEFERRED_HISTOGRAMS = "histograms";

/**
 * Of a Series file, what the drawers of `/` and `/regions` read (src/home/Inspector.tsx and
 * ./Provenance.tsx), and the operation pages' charts (src/op/charts.tsx, src/op/Page.tsx), which
 * take a file from the pack when the tab holds it, and nothing else: its id, address, count of Runs and their span, what fixed it (benchmark, build,
 * target, Service, params), the code path it took (path_taken, which picks Provenance's excerpt), and its months (each one's
 * address and span: a drawer fetches those its window needs beyond the newest points); of each Method that gives a drawer its figures (runs v1, ops v1,
 * requests v1 and v2) its counts, Groups (each one's id, span, figures and split facts, each fact a short id of its value), pool (its tallies,
 * without their histograms unless HISTOGRAMS: a file without them says so, deferred: ["histograms"], and the drawer that draws one fetches the
 * Series' own file), every newest point (without its samples; of its own tallies, only the P50s) and each window's counts and
 * figures and its Groups' (layout 4); of economics v1 the ratios a row may show, with the price file their first citation
 * names, and each window's figures and its Groups'; of a single-threaded CPU Series (per_physical_core given) also the box's
 * hourly price, its CPU topology, and its hourly price and ratios per physical core (over every Run with their formulas, or why not
 * covered) and per vCPU, over every Run and in each window (else each a number, null ones and the duplicate usd_per_1m_ops left out, and why the hourly price is not covered); and of findings v2 each finding's id, kind, severity, dates, Group and the compact structured figures src/home/findingText.ts reads (dropping `summary` when valid, keeping `summary` as fallback for unknown or incomplete findings). The tests hold the drawers to it
 * (src/data/drawers.test.ts).
 */
export function trimSeries(file: Loose, { histograms = false }: { histograms?: boolean } = {}): Loose {
	const trim: Trim = { histograms, deferred: 0, facts: new Map() };
	const out = pick(file, ["id", "url", "runs", "oldest_run_started_at", "newest_run_started_at", "benchmark", "build", "target", "service", "params", "path_taken"]);
	if (Array.isArray(file.months)) out.months = file.months.map((m: unknown) => pick(m, MONTH));
	const derivations: Loose = {};
	const from = (file.derivations ?? {}) as Loose;
	for (const name of ["runs_v1", "ops_v1", "requests_v1", "requests_v2"]) {
		const d = derivation(name, from[name], trim);
		if (d) derivations[name] = d;
	}
	const econ = from.economics_v1 as Loose | undefined;
	const ratios = econ?.ratios;
	// A single-threaded CPU Series (the API gives it per_physical_core): its cost on each basis, and the hourly prices they are of.
	const single = !!econ?.per_physical_core && typeof econ.per_physical_core === "object";
	if (ratios && typeof ratios === "object") {
		const kept: Loose = {};
		for (const key of single ? ["usd_per_hour", ...RATIOS] : RATIOS) {
			if (!(key in ratios)) continue;
			const r = ratios[key];
			kept[key] = r && typeof r === "object" ? { ...pick(r, RATIO), ...(Array.isArray(r.citations) ? { citations: r.citations.slice(0, 1).map((c: unknown) => pick(c, ["price_file"])) } : {}) } : r;
		}
		// Which Group its ratios are of, over how many Runs (src/home/groupview.ts, allTimeGroupCost).
		derivations.economics_v1 = { ratios: kept, ...pick(econ, ["group_id", "group_run_count"]) };
		// The cost on each basis over every Run (src/home/groupview.ts, costBases; Provenance): the box's
		// topology; per physical core, the hourly price and ratios with their formulas (or why not
		// covered), without their citations; per vCPU, each a number (none when not covered).
		if (econ && "per_physical_core" in econ) {
			derivations.economics_v1.cpu = econ.cpu && typeof econ.cpu === "object" ? pick(econ.cpu, CPU) : null;
			derivations.economics_v1.per_physical_core = unitRatios(econ.per_physical_core, (r) => pick(r, ["covered", "value", "formula", "reason"]));
			derivations.economics_v1.per_vcpu = unitRatios(econ.per_vcpu, compactFigure);
		}
	}
	// economics v1's figures in each window and of each Group in it (layout 4); of a single-threaded
	// CPU Series' window also its topology and its cost per physical core and per vCPU, each a
	// number (null when not covered), with why the hourly price is not covered when it is not.
	const ew = econ?.windows;
	if (ew && typeof ew === "object" && derivations.economics_v1) {
		const figures = (x: unknown) => pick((x as Loose)?.figures, single ? ["usd_per_hour", ...RATIOS] : RATIOS);
		derivations.economics_v1.windows = Object.fromEntries(
			Object.entries(ew as Loose).map(([w, x]) => {
				const out: Loose = { figures: figures(x), by_group: Object.fromEntries(Object.entries(((x as Loose)?.by_group ?? {}) as Loose).map(([id, g]) => [id, { figures: pick((g as Loose)?.figures, RATIOS) }])) };
				if (x && typeof x === "object" && "per_physical_core" in x) {
					out.cpu = (x as Loose).cpu && typeof (x as Loose).cpu === "object" ? pick((x as Loose).cpu, CPU) : null;
					for (const basis of BASES) out[basis] = unitRatios((x as Loose)[basis], compactFigure);
				}
				return [w, out];
			}),
		);
	}
	// Method findings v2's findings of the Series (a drawer's findings strip), keeping only compact structured figures.
	const found = from.findings_v2?.findings;
	if (Array.isArray(found)) derivations.findings_v2 = { findings: found.map(trimFinding) };
	out.derivations = derivations;
	if (trim.deferred > 0) out.deferred = [DEFERRED_HISTOGRAMS];
	return out;
}

const FINDING_BASE = ["id", "kind", "severity", "started_at", "ended_at", "group"] as const;
const SHIFT_CAUSES = new Set(["binary", "kernel", "binary_and_kernel"]);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDir = (v: unknown): v is "faster" | "slower" => v === "faster" || v === "slower";
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/**
 * One finding of Method findings v2 as the drawers pack keeps it: its identity, kind, severity,
 * dates, Group, and the compact structured fields src/home/findingText.ts reads, dropping heavy
 * evidence and prose (`summary`). Keeps `summary` (and `after.group` when present) as a fallback
 * when `kind` is unrecognized or any required structured field is missing or invalid.
 */
function trimFinding(raw: unknown): Loose {
	const f = (raw ?? {}) as Loose;
	const base = pick(f, FINDING_BASE);
	const fallback = (): Loose => ({
		...base,
		...(typeof f.after?.group === "string" ? { after: { group: f.after.group } } : {}),
		...pick(f, ["summary"]),
	});
	switch (f.kind) {
		case "multimodal_levels": {
			const levels = Array.isArray(f.levels)
				? f.levels
						.filter((l: unknown): l is Loose => !!l && typeof l === "object" && isNum((l as Loose).median_ns) && isNum((l as Loose).runs))
						.map((l) => ({ median_ns: l.median_ns, runs: l.runs }))
				: [];
			return levels.length >= 2 ? { ...base, levels } : fallback();
		}
		case "cloud_step": {
			if (!isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.before?.median_ns) || !isNum(f.after?.median_ns)) return fallback();
			return {
				...base,
				pct_change: f.pct_change,
				direction: f.direction,
				before: pick(f.before, ["median_ns", "runs"]),
				after: pick(f.after, ["group", "median_ns", "runs"]),
			};
		}
		case "cloud_drift": {
			if (!isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.baseline?.median_ns) || !isNum(f.recent?.median_ns) || (f.window !== "newest_run" && !isNum(f.recent?.runs))) return fallback();
			return {
				...base,
				...pick(f, ["pct_change", "direction", "window"]),
				recent: pick(f.recent, ["median_ns", "runs"]),
				baseline: pick(f.baseline, ["median_ns", "runs"]),
			};
		}
		case "transient_spike": {
			if (!isNum(f.pct_change) || !isNum(f.spike?.median_ns) || !isNum(f.spike?.runs) || !isNum(f.baseline?.median_ns)) return fallback();
			return {
				...base,
				...pick(f, ["pct_change", "direction"]),
				spike: pick(f.spike, ["median_ns", "runs"]),
				baseline: pick(f.baseline, ["median_ns", "runs"]),
			};
		}
		case "code_or_kernel_shift": {
			if (!isStr(f.cause) || !SHIFT_CAUSES.has(f.cause) || !isNum(f.pct_change) || !isDir(f.direction) || !isNum(f.before?.median_ns) || !isNum(f.after?.median_ns)) return fallback();
			return {
				...base,
				cause: f.cause,
				pct_change: f.pct_change,
				direction: f.direction,
				before: pick(f.before, ["group", "median_ns", "runs"]),
				after: pick(f.after, ["group", "median_ns", "runs"]),
			};
		}
		case "best_value": {
			if (!isNum(f.advantage) || !isNum(f.leader?.value) || !isNum(f.runner_up?.value) || !isStr(f.leader?.instance_type) || !isStr(f.runner_up?.instance_type)) return fallback();
			return {
				...base,
				...pick(f, isStr(f.metric) ? ["metric"] : ["unit"]),
				advantage: f.advantage,
				leader: pick(f.leader, ["instance_type", "value"]),
				runner_up: pick(f.runner_up, ["instance_type", "value"]),
			};
		}
		default:
			return fallback();
	}
}
