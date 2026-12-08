// A drawer's window × Group arithmetic, which ./Groups.tsx shows: which Groups the reader's window of
// a Series holds, each one's span, the split facts that changed from the Group before it, and its
// figures; and the findings of Method findings v2 that overlap the window. Every figure is the Series
// file's (layout 4's windows and by_group, each Method's Groups for every Run, economics v1's
// windows), as the drawers pack keeps it (src/data/drawers.ts); nothing is computed but which Group
// is which. A Group is its Runs wherever they fall (point.group === id), so a Series that went
// A → B → A shows two Groups. Plain TypeScript, so the tests read it.
import type { CostKey, TimetableCell, TimetableRow } from "../data";
import type { SiteWindow } from "../data/windows";

type Loose = Record<string, any>;

/** The split facts a Group is told apart by, in the order they are said; any other after them, by name. */
export const FACTS: readonly string[] = ["binary", "kernel", "image", "cpuid", "lscpu", "sys_cpu", "packages", "runner", "samples", "process"];

const inOrder = (keys: Iterable<string>) => {
	const all = [...new Set(keys)];
	return [...FACTS.filter((k) => all.includes(k)), ...all.filter((k) => !FACTS.includes(k)).sort()];
};

/** The facts that differ between two Groups' facts, in FACTS' order. */
export function factsChanged(a: Loose | undefined, b: Loose | undefined): string[] {
	if (!a || !b) return [];
	return inOrder([...Object.keys(a), ...Object.keys(b)]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

/** Every fact that changed from one Group to the next, across GROUPS in their order: what Provenance names. */
export function factsChangedAcross(groups: readonly Loose[]): string[] {
	const out = new Set<string>();
	for (let i = 1; i < groups.length; i++) for (const k of factsChanged(groups[i - 1]?.facts, groups[i]?.facts)) out.add(k);
	return inOrder(out);
}

/** A list of words as a sentence says it: "binary, kernel and runner". */
export const listSaid = (words: readonly string[]) => (words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);

/** One set of Runs' figures as a drawer shows them: P50, P99, P99.9 (per operation, else per repetition), the rate, the unit cost, the Runs. */
export type Figures = { p50: number | null; p99: number | null; p999: number | null; rate: number | null; cost: number | null; runs: number };

/** The figures of ENTRY (a window, a window's Group, or a Group of every Run) for the cell's Method, as the Series file gives them. */
export function figuresOf(entry: Loose | undefined, cell: Pick<TimetableCell, "method">, metric: string | undefined, cost: number | null): Figures {
	const runs = (entry?.counted_runs ?? entry?.pool?.runs ?? 0) as number;
	if (!entry) return { p50: null, p99: null, p999: null, rate: null, cost, runs: 0 };
	if (cell.method === "ops_v1") {
		const metrics = (entry.pool?.metrics ?? {}) as Loose;
		const m = (metric ? metrics[metric] : undefined) ?? metrics[Object.keys(metrics).sort()[0] ?? ""];
		return { p50: m?.p50_ns ?? null, p99: m?.p99_ns ?? null, p999: m?.p99_9_ns ?? null, rate: entry.pool?.bytes_per_second?.p50 ?? null, cost, runs };
	}
	if (cell.method === "requests_v1" || cell.method === "requests_v2") {
		const t = entry.pool?.phases?.total as Loose | undefined;
		return { p50: t?.p50 ?? null, p99: t?.p99 ?? null, p999: t?.["p99.9"] ?? null, rate: null, cost, runs };
	}
	const p = entry.percentiles as Loose | undefined;
	return { p50: p?.time_per_repetition_ns?.p50 ?? null, p99: null, p999: null, rate: p?.bytes_per_second?.p50 ?? null, cost, runs };
}

/**
 * The unit cost of Group ID over every Run (ENTRY, its figures in D's Groups), as economics v1 gives
 * it: its ratio, when economics v1 derived it from that Group (group_id) over the same Runs; else the
 * figures of the Group in the longest window that holds every one of its Runs (its counted Runs there
 * the same as over every Run: the same Runs, so the same figure). Null when neither gives it.
 */
export function allTimeGroupCost(d: Loose, econ: Loose | undefined, id: string, entry: Loose | undefined, costKey: CostKey): number | null {
	if (!econ || !entry) return null;
	const runs = entry.counted_runs ?? entry.pool?.runs;
	const ratio = econ.ratios?.[costKey];
	if (econ.group_id === id && ratio?.covered && typeof ratio.value === "number" && (econ.group_run_count === undefined || econ.group_run_count === runs)) return ratio.value;
	if (typeof runs !== "number") return null;
	for (const w of ["365d", "30d", "7d", "1d"]) {
		const inWindow = d.windows?.[w]?.by_group?.[id] as Loose | undefined;
		const figure = econ.windows?.[w]?.by_group?.[id]?.figures?.[costKey];
		if (inWindow && (inWindow.counted_runs ?? inWindow.pool?.runs) === runs && typeof figure === "number") return figure;
	}
	return null;
}

/** One Group as the strip shows it. */
export type GroupView = { id: string; first: string | null; newest: string | null; changed: string[] | null; figures: Figures };

/** What the drawer shows of the window: its bounds, its figures, its Groups, its findings. */
export type WindowView = { window: SiteWindow; bounds: { start: string; end: string } | null; total: Figures; groups: GroupView[]; findings: Loose[] };

/** The window W of the cell's Series, from its file F (see the comment at the top). */
export function windowView(f: Loose, cell: TimetableCell, row: Pick<TimetableRow, "metric" | "cost">, w: SiteWindow): WindowView {
	const d = (f.derivations?.[cell.method] ?? {}) as Loose;
	const all = (Array.isArray(d.groups) ? d.groups : []) as Loose[];
	const factsOf = new Map(all.map((g) => [g.id as string, g.facts as Loose | undefined]));
	const econ = f.derivations?.economics_v1 as Loose | undefined;
	const costKey = row.cost as CostKey | null | undefined;
	const wd = w === "all" ? undefined : (d.windows?.[w] as Loose | undefined);
	const ew = w === "all" ? undefined : (econ?.windows?.[w] as Loose | undefined);
	const totalCost = costKey ? (w === "all" ? (econ?.ratios?.[costKey]?.covered ? (econ.ratios[costKey].value as number) : null) : (ew?.figures?.[costKey] ?? null)) : null;
	const ids: string[] = wd ? ((wd.groups ?? []) as string[]) : all.map((g) => g.id as string);
	const groups = ids.map((id, i): GroupView => {
		const entry = wd ? (wd.by_group?.[id] as Loose | undefined) : all.find((g) => g.id === id);
		const gCost = costKey ? (ew ? (ew.by_group?.[id]?.figures?.[costKey] ?? null) : allTimeGroupCost(d, econ, id, entry, costKey)) : null;
		return {
			id,
			first: entry?.first_run_started_at ?? entry?.oldest_run_started_at ?? null,
			newest: entry?.newest_run_started_at ?? null,
			changed: i === 0 ? null : factsChanged(factsOf.get(ids[i - 1]!), factsOf.get(id)),
			figures: figuresOf(entry, cell, row.metric, gCost),
		};
	});
	const findings = ((f.derivations?.findings_v2?.findings ?? []) as Loose[]).filter((x) => {
		if (!wd || !wd.start || !wd.end) return true;
		return Date.parse(x.started_at) <= Date.parse(wd.end) && Date.parse(x.ended_at) >= Date.parse(wd.start);
	});
	return {
		window: w,
		bounds: wd?.start && wd?.end ? { start: wd.start, end: wd.end } : null,
		total: figuresOf(wd ?? d, cell, row.metric, totalCost),
		groups,
		findings,
	};
}

