/**
 * Sliding windows on the site: which windows a tree gives, the tree as one window sees it, and the
 * flags a figure's P50 carries in a window (an anomaly Method findings v2 found in it, or more than
 * one Group of Runs).
 *
 * The API's layout 4 publishes four fixed sliding windows (1d, 7d, 30d, 365d) anchored to the
 * newest Run (scripts/lib/api-windows.ts): v1/windows/<window>.json gives, for every Series, each
 * Method's figures over the Runs that started in it, and the Groups among them. The site adds
 * "all": every Run, the Series list's own figures. A tree written before layout 4 (the test
 * fixture) gives "all" alone.
 *
 * windowedTree is the tree as a window sees it: the Series list with each row's figures replaced by
 * the window's, and the Series with no Run in the window left out. Everything the pages show is
 * made from it by the same functions that make it from the whole tree (src/data: siteData and the
 * page builders), so a window's page is the all-time page's, figure for figure, over fewer Runs:
 * nothing here computes a statistic. Every row also carries its flags (flagsOf), copied into the
 * cells the pages render.
 *
 * Plain TypeScript, importing only types from ./tree, so a page's chunk may import it.
 */

import { formatCount, formatDuration, formatMoment, plain, roundSignificant, shift } from "./figures";
import type { FindingsFile, SeriesRow, Tree, WindowCatalog, WindowName } from "./tree";

/** Every window the site offers, shortest first: the API's four, then every Run. */
export const SITE_WINDOWS = ["1d", "7d", "30d", "365d", "all"] as const;
export type SiteWindow = (typeof SITE_WINDOWS)[number];
/** The window the site opens on when the tree gives it. */
export const PREFERRED_WINDOW: SiteWindow = "30d";

/** How a window is named on a button, and in a sentence. */
export const WINDOW_LABELS: Record<SiteWindow, { short: string; long: string }> = {
	"1d": { short: "1d", long: "the last day" },
	"7d": { short: "7d", long: "the last 7 days" },
	"30d": { short: "30d", long: "the last 30 days" },
	"365d": { short: "365d", long: "the last 365 days" },
	all: { short: "all", long: "every Run" },
};

/** A window's bounds, as its catalog gives them (inclusive); null for "all". */
export type WindowBounds = { start: string | null; end: string | null };

/** What the window switch's button of W says in its title: the window's bounds, or every Run. */
export function windowTitle(info: Pick<WindowInfo, "bounds">, w: SiteWindow): string {
	const b = info.bounds[w];
	return b && b.start && b.end ? `Runs that started in ${WINDOW_LABELS[w].long}: ${b.start.slice(0, 10)} to ${b.end.slice(0, 10)}` : "Every Run";
}

/** What the pages know of the windows: which the tree gives, which the build rendered, and each one's bounds. */
export type WindowInfo = {
	/** The window the build rendered every page in, and the switch starts on. */
	default: SiteWindow;
	/** The windows the tree gives, in SITE_WINDOWS' order: "all" always, the API's when the tree holds their catalog. */
	available: SiteWindow[];
	/** Each available window's bounds (null for "all"). */
	bounds: Partial<Record<SiteWindow, WindowBounds | null>>;
	/** When the windows end: the catalogs' generated_at; null when the tree gives none. */
	generatedAt: string | null;
};

/** The windows TREE gives, and the one the site opens on: PREFERRED_WINDOW when its catalog is in the tree, else "all". */
export function windowInfo(tree: Pick<Tree, "windows">): WindowInfo {
	const catalogs = tree.windows ?? {};
	const api = SITE_WINDOWS.filter((w): w is WindowName => w !== "all" && catalogs[w as WindowName] !== undefined);
	const available: SiteWindow[] = [...api, "all"];
	const bounds: WindowInfo["bounds"] = { all: null };
	for (const w of api) bounds[w] = { start: catalogs[w]!.start, end: catalogs[w]!.end };
	const generatedAt = api.length > 0 ? (catalogs[api[0]!]!.generated_at ?? null) : null;
	return { default: available.includes(PREFERRED_WINDOW) ? PREFERRED_WINDOW : "all", available, bounds, generatedAt };
}

/** What a window-aware page renders (src/windows.tsx's Windowed): its figures, and the window they are of. */
export type Shown<T> = { value: T; window: SiteWindow };

/**
 * What a window-aware page shows when the reader's window is W: BAKED, of INFO's default window,
 * where W is the default or has no pack; W's pack once HELD holds it; until then LAST, the figures
 * on screen with their own window, and `load` the pack to fetch. The figures and their window come
 * as one, so what a page says of its window is of the figures it shows. LAST again, the same object,
 * where nothing changed.
 */
export function shownIn<T>(info: Pick<WindowInfo, "default">, w: SiteWindow, packs: Record<string, string>, held: Record<string, unknown>, baked: T, last: Shown<T>): { shown: Shown<T>; load: string | null } {
	const same = (value: T, window: SiteWindow): Shown<T> => (last.value === value && last.window === window ? last : { value, window });
	const url = w === info.default ? undefined : packs[w];
	if (!url) return { shown: same(baked, info.default), load: null };
	if (held[url] !== undefined) return { shown: same(held[url] as T, w), load: null };
	return { shown: last, load: url };
}

/** The window a value names, if it is one INFO gives; null otherwise. */
export function windowOfValue(value: string | null | undefined, info: Pick<WindowInfo, "available"> | null): SiteWindow | null {
	if (!value || !info) return null;
	return (info.available as readonly string[]).includes(value) ? (value as SiteWindow) : null;
}

/** Whether a dated span [started, ended] overlaps BOUNDS (both inclusive); always true for "all" (null bounds). */
export function overlaps(span: { started_at?: string | null; ended_at?: string | null }, bounds: WindowBounds | null | undefined): boolean {
	if (!bounds || bounds.start === null || bounds.end === null) return true;
	if (!span.started_at || !span.ended_at) return true;
	const s = Date.parse(span.started_at);
	const e = Date.parse(span.ended_at);
	const ws = Date.parse(bounds.start);
	const we = Date.parse(bounds.end);
	if (![s, e, ws, we].every(Number.isFinite)) return true;
	return s <= we && e >= ws;
}

// ---------------------------------------------------------------- flags beside a P50

/**
 * A flag beside a figure's P50: an escalated anomaly (a cloud step, a transient spike, a code or
 * kernel shift, a cloud drift), levels no recorded fact tells apart (multimodal), or quietly, more
 * than one Group of Runs. `t` is its words, `h` its title (its figures, rounded: /findings gives every digit), `f`
 * the finding it is of, `g` the Group it is of, `n` its Groups (a "groups" flag).
 */
export type FlagKind = "step" | "spike" | "shift" | "drift" | "modes" | "groups";
export type Flag = { k: FlagKind; t: string; h: string; f?: string; g?: string; n?: string[] };

/** Which finding kind each escalated flag is of, most telling first: the one flag of these a P50 shows. */
const ESCALATED: readonly { kind: string; flag: FlagKind; name: string }[] = [
	{ kind: "cloud_step", flag: "step", name: "Step" },
	{ kind: "transient_spike", flag: "spike", name: "Spike" },
	{ kind: "code_or_kernel_shift", flag: "shift", name: "Shift" },
	{ kind: "cloud_drift", flag: "drift", name: "Drift" },
];

type Loose = Record<string, any>;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A duration of the finding's (runs v1's time per repetition), as a title says it: rounded to 4 digits, the unit's. */
const ns = (v: unknown): string => {
	if (!isNum(v)) return "?";
	const d = formatDuration(v);
	return `${d.short} ${d.unit}`;
};
/** A day as a title says it: 2026-11-20. */
const day = (iso: unknown): string => {
	if (typeof iso !== "string") return "?";
	try {
		return formatMoment(iso).date;
	} catch {
		return iso.slice(0, 10);
	}
};
/** A change in percent, signed, to three significant digits (the finding's card on /findings gives every digit). */
const pctFull = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${roundSignificant(plain(Math.abs(v)), 3)}%`;
/** A change in percent, signed, to two significant digits: the pill's words. */
const pctShort = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${roundSignificant(plain(Math.abs(v)), 2)}%`;
/** A level's share of the Runs (0 to 1), in percent, to three significant digits. */
const sharePct = (v: unknown) => (isNum(v) ? `${roundSignificant(shift(plain(v), 2), 3)}%` : "?");
const groupWord = (f: Loose) => (typeof f.group === "string" ? `, group ${f.group}` : "");
const span = (f: Loose) => (day(f.started_at) === day(f.ended_at) ? `on ${day(f.started_at)}` : `from ${day(f.started_at)} to ${day(f.ended_at)}`);
const PER_REP = "(time per repetition, runs v1)";

/** The title of an escalated finding: what it found, with the figures it was read from. */
function findingTitle(f: Loose): string {
	const pct = isNum(f.pct_change) ? pctFull(f.pct_change) : "?";
	const dir = f.direction === "faster" ? "faster" : f.direction === "slower" ? "slower" : "";
	switch (f.kind) {
		case "cloud_step":
			return `Cloud step${groupWord(f)} (${f.severity}): the median moved ${pct} ${dir} on ${day(f.after?.first_run_started_at ?? f.started_at)}, from ${ns(f.before?.median_ns)} over ${formatCount(f.before?.runs ?? 0).full} Runs to ${ns(f.after?.median_ns)} over ${formatCount(f.after?.runs ?? 0).full} Runs ${PER_REP}. Finding ${f.id}, ${span(f)}.`;
		case "transient_spike":
			return `Transient spike${groupWord(f)} (${f.severity}): ${formatCount(f.spike?.runs ?? 0).full} Runs ${span(f)} ran ${pct} ${dir} (median ${ns(f.spike?.median_ns)} against a baseline of ${ns(f.baseline?.median_ns)} ${PER_REP}), then recovered. Finding ${f.id}.`;
		case "code_or_kernel_shift": {
			const cause = f.cause === "binary_and_kernel" ? "binary and kernel" : String(f.cause ?? "build");
			return `Code or kernel shift (${f.severity}): the ${cause} changed between group ${f.before?.group ?? "?"} and group ${f.after?.group ?? "?"}, and the median moved ${pct} ${dir}, from ${ns(f.before?.median_ns)} to ${ns(f.after?.median_ns)} ${PER_REP}. Finding ${f.id}, ${span(f)}.`;
		}
		case "cloud_drift":
			return `Cloud drift${groupWord(f)} (${f.severity}): the newest ${formatCount(f.recent?.runs ?? 0).full} Runs moved ${pct} ${dir} from the ${formatCount(f.baseline?.runs ?? 0).full} before them (median ${ns(f.recent?.median_ns)} against ${ns(f.baseline?.median_ns)} ${PER_REP}). Finding ${f.id}, ${span(f)}.`;
		default:
			return `${f.kind} (${f.severity}). Finding ${f.id}.`;
	}
}

/** The words of a multimodal finding's flag and its title: its levels' medians and shares. */
function modesFlag(f: Loose): Flag {
	const levels = (Array.isArray(f.levels) ? f.levels : []) as Loose[];
	const k = levels.length || (isNum(f.k) ? f.k : 2);
	const parts = levels.map((l) => `${ns(l.median_ns)} (${sharePct(l.share)}, ${formatCount(l.runs ?? 0).full} Runs)`);
	const runs = isNum(f.runs) ? ` across ${formatCount(f.runs).full} Runs` : "";
	const h = `${k === 2 ? "Bimodal" : `${k} levels`}${groupWord(f)} (${f.severity}): ${parts.join(" vs ")}${runs} ${PER_REP}, interleaved, no recorded fact tells them apart: one P50 does not describe these Runs. Finding ${f.id}, ${span(f)}.`;
	return { k: "modes", t: k === 2 ? "Bimodal" : `${k} levels`, h, f: f.id, ...(typeof f.group === "string" ? { g: f.group } : {}) };
}

/**
 * A Series' flags in a window: its findings v2 that overlap the window (FINDINGS, already
 * filtered), and its Groups in the window (GROUPS: their IDs when the window gives them, else
 * their count). At most one escalated flag (ESCALATED's order, then the newest), naming the others
 * in its title; a multimodal one; and, when neither escalated flag explains it, more than one
 * Group as a quiet "N groups".
 */
export function flagsOf(findings: readonly Loose[], groups: readonly string[] | number, where: string): Flag[] {
	const out: Flag[] = [];
	const escalated = ESCALATED.flatMap((e) =>
		findings
			.filter((f) => f.kind === e.kind)
			.sort((a, b) => String(b.ended_at ?? "").localeCompare(String(a.ended_at ?? "")))
			.map((f) => ({ e, f })),
	);
	const lead = escalated[0];
	if (lead) {
		const others = escalated.slice(1).map((x) => x.e.name);
		const pct = isNum(lead.f.pct_change) && lead.e.flag === "step" ? ` ${pctShort(lead.f.pct_change)}` : "";
		const also = others.length > 0 ? ` Also in ${where}: ${[...new Set(others)].join(", ")}.` : "";
		out.push({ k: lead.e.flag, t: `${lead.e.name}${pct}`, h: `${findingTitle(lead.f)}${also}`, f: lead.f.id, ...(typeof lead.f.group === "string" ? { g: lead.f.group } : typeof lead.f.after?.group === "string" ? { g: lead.f.after.group } : {}) });
	}
	const modes = findings.find((f) => f.kind === "multimodal_levels");
	if (modes) out.push(modesFlag(modes));
	const n = typeof groups === "number" ? groups : groups.length;
	if (!lead && n > 1) {
		const ids = typeof groups === "number" ? [] : [...groups];
		const named = ids.length > 0 ? ` (${ids.join(", ")})` : "";
		out.push({ k: "groups", t: `${formatCount(n).full} groups`, h: `${formatCount(n).full} groups of Runs in ${where}${named}: a split fact (the binary, the kernel, the image, the CPU, the runner, …) changed between them, so this P50 pools Runs of different setups.`, ...(ids.length > 0 ? { n: ids } : {}) });
	}
	return out;
}

/** Method findings v2's findings of TREE (v1/findings-v2.json), by Series, those overlapping BOUNDS; empty for a list of findings v1. */
export function findingsBySeries(findings: FindingsFile | null | undefined, bounds: WindowBounds | null): Map<string, Loose[]> {
	const by = new Map<string, Loose[]>();
	if (!findings || findings.schema !== "ledgermath.api.findings/2") return by;
	for (const f of findings.findings as Loose[]) {
		if (f.kind === "best_value" || !overlaps(f, bounds)) continue;
		const list = by.get(f.series_id) ?? [];
		list.push(f);
		by.set(f.series_id, list);
	}
	return by;
}

/** The words a flag's title uses for window W. */
export const windowWords = (w: SiteWindow) => (w === "all" ? "every Run" : WINDOW_LABELS[w].long);

// ---------------------------------------------------------------- the tree as a window sees it

/** The Methods whose window figures replace the row's, by the name the row and the catalog give them. */
const WINDOWED = ["runs_v1", "requests_v1", "ops_v1", "requests_v2", "probes_v1"] as const;

/**
 * A row's economics v1 (D) as window W gives it: its figures, and a single-threaded CPU Series'
 * topology and cost per physical core and per vCPU (./corecost.ts), the window's. A window that
 * gives no per-core figures (a catalog written before the API gave them) leaves the row none, so
 * that its cells show the window's whole-box cost, never the row's per-core cost of every Run.
 */
function windowedEconomics(d: Loose, w: Loose): Loose {
	const { cpu: _cpu, per_physical_core: _core, per_vcpu: _vcpu, ...rest } = d;
	const bases = "per_physical_core" in w ? { cpu: w.cpu ?? null, per_physical_core: w.per_physical_core ?? null, per_vcpu: w.per_vcpu ?? null } : {};
	return { ...rest, covered: w.covered, figures: w.figures, ...bases };
}

/**
 * ROW as window catalog row CAT gives it: its Runs, and each Method's counts, Groups (their count,
 * as a row gives them) and figures the window's; its economics v1 figures the window's; its
 * findings the window's counts. What the window does not give (the Methods' words) stays the row's.
 */
function windowedRow(row: SeriesRow, cat: WindowCatalog["series"][number]): SeriesRow {
	const from = (cat.derivations ?? {}) as Loose;
	const was = row.derivations as Loose;
	const derivations: Loose = {};
	for (const [name, d] of Object.entries(was)) {
		const w = from[name] as Loose | undefined;
		if ((WINDOWED as readonly string[]).includes(name)) {
			if (!w) continue;
			const { groups, runs: _runs, method: _method, ...rest } = w;
			derivations[name] = { ...(d as Loose), ...rest, groups: Array.isArray(groups) ? groups.length : (groups ?? 0) };
		} else if (name === "economics_v1") {
			derivations[name] = w ? windowedEconomics(d as Loose, w) : d;
		} else if (name === "findings_v2" && w) {
			derivations[name] = { ...(d as Loose), count: w.count, by_severity: w.by_severity, by_kind: w.by_kind };
		} else {
			derivations[name] = d;
		}
	}
	return { ...row, runs: cat.runs, derivations: derivations as SeriesRow["derivations"], window_groups: cat.groups };
}

/** The flags of each Series of TREE in window W, by Series id. */
export function treeFlags(tree: Pick<Tree, "seriesList" | "findings" | "windows">, w: SiteWindow): Map<string, Flag[]> {
	const info = windowInfo(tree);
	const bounds = info.bounds[w] ?? null;
	const found = findingsBySeries(tree.findings, bounds);
	const catalog = w === "all" ? undefined : tree.windows?.[w as WindowName];
	const groupsOf = new Map((catalog?.series ?? []).map((s) => [s.id, s.groups]));
	const out = new Map<string, Flag[]>();
	for (const row of tree.seriesList.series) {
		const groups = w === "all" ? (((row.derivations as Loose).runs_v1?.groups as number | undefined) ?? 0) : (groupsOf.get(row.id) ?? []);
		const flags = flagsOf(found.get(row.id) ?? [], groups, windowWords(w));
		if (flags.length > 0) out.set(row.id, flags);
	}
	return out;
}

/**
 * TREE as window W sees it (see the comment at the top): for "all", the tree itself, its rows with
 * their flags; for one of the API's windows, its Series list with each row the window's and the
 * Series with no Run in it left out. Throws when the tree holds no catalog of W.
 */
export function windowedTree(tree: Tree, w: SiteWindow): Tree {
	const flags = treeFlags(tree, w);
	const flagged = (row: SeriesRow): SeriesRow => (flags.has(row.id) ? { ...row, flags: flags.get(row.id) } : row);
	if (w === "all") return { ...tree, seriesList: { ...tree.seriesList, series: tree.seriesList.series.map(flagged) } };
	const catalog = tree.windows?.[w as WindowName];
	if (!catalog) throw new Error(`the tree at ${tree.dir} holds no catalog of the ${w} window (v1/windows/${w}.json)`);
	const byId = new Map(catalog.series.map((s) => [s.id, s]));
	const series = tree.seriesList.series.flatMap((row) => {
		const cat = byId.get(row.id);
		return cat && cat.runs > 0 ? [flagged(windowedRow(row, cat))] : [];
	});
	return { ...tree, seriesList: { ...tree.seriesList, series } };
}

/** A row's flags, as windowedTree gives them; none for a row it did not flag. */
export const rowFlags = (row: SeriesRow): Flag[] | undefined => {
	const f = (row as Loose).flags;
	return Array.isArray(f) && f.length > 0 ? (f as Flag[]) : undefined;
};
