// A drawer's window × Group arithmetic, which ./Groups.tsx shows: which Groups the reader's window of
// a Series holds, each one's span, the split facts that changed from the Group before it, and its
// figures; and the findings of Method findings v2 that overlap the window. Every figure is the Series
// file's (layout 4's windows and by_group, each Method's Groups for every Run, economics v1's
// windows), as the drawers pack keeps it (src/data/drawers.ts); nothing is computed but which Group
// is which. A Group is its Runs wherever they fall (point.group === id), so a Series that went
// A → B → A shows two Groups. Plain TypeScript, so the tests read it.
import type { CostKey, TimetableCell, TimetableRow } from "../data";
import { basisFigure, type CpuTopology, topologyOf } from "../data/corecost";
import { type SiteWindow, WINDOW_LABELS } from "../data/windows";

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

/**
 * One set of Runs' figures as a drawer shows them: P50, P99, P99.9 (per operation, else per
 * repetition), the rate, the unit cost and its basis (per physical core, else the whole box's), the Runs.
 */
export type Figures = { p50: number | null; p99: number | null; p999: number | null; rate: number | null; cost: number | null; basis: "core" | "box"; runs: number };

/** The figures of ENTRY (a window, a window's Group, or a Group of every Run) for the cell's Method, as the Series file gives them. */
export function figuresOf(entry: Loose | undefined, cell: Pick<TimetableCell, "method">, metric: string | undefined, cost: number | null, basis: "core" | "box" = "box"): Figures {
	const runs = (entry?.counted_runs ?? entry?.pool?.runs ?? 0) as number;
	if (!entry) return { p50: null, p99: null, p999: null, rate: null, cost, basis, runs: 0 };
	if (cell.method === "ops_v1") {
		const metrics = (entry.pool?.metrics ?? {}) as Loose;
		const m = (metric ? metrics[metric] : undefined) ?? metrics[Object.keys(metrics).sort()[0] ?? ""];
		return { p50: m?.p50_ns ?? null, p99: m?.p99_ns ?? null, p999: m?.p99_9_ns ?? null, rate: entry.pool?.bytes_per_second?.p50 ?? null, cost, basis, runs };
	}
	if (cell.method === "requests_v1" || cell.method === "requests_v2") {
		const t = entry.pool?.phases?.total as Loose | undefined;
		return { p50: t?.p50 ?? null, p99: t?.p99 ?? null, p999: t?.["p99.9"] ?? null, rate: null, cost, basis, runs };
	}
	const p = entry.percentiles as Loose | undefined;
	return { p50: p?.time_per_repetition_ns?.p50 ?? null, p99: null, p999: null, rate: p?.bytes_per_second?.p50 ?? null, cost, basis, runs };
}

/**
 * A single-threaded CPU Series' unit cost on each basis in a window, as its Series file gives it:
 * the row's cost key per physical core, per vCPU and for the whole box, and the hourly price of
 * each; the box's CPU topology; the formulas of the per-core hourly price and cost (over every Run
 * only: the pack keeps a window's figures alone); and, when the per-core cost is not covered, the
 * API's reason. Every figure the API's (../data/corecost.ts).
 */
export type CostBases = {
	core: number | null;
	vcpu: number | null;
	box: number | null;
	coreHour: number | null;
	vcpuHour: number | null;
	boxHour: number | null;
	cpu: CpuTopology | null;
	why: string | null;
	coreHourFormula: string | null;
	coreFormula: string | null;
};

/** A figure's value: the pack's number, or the API's covered Figure's; null when not covered or not given. */
const valueOf = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : x && typeof x === "object" && (x as Loose).covered === true && typeof (x as Loose).value === "number" ? (x as Loose).value : null);
const reasonOf = (x: unknown): string | null => (x && typeof x === "object" && typeof (x as Loose).reason === "string" ? (x as Loose).reason : null);
const formulaOf = (x: unknown): string | null => (x && typeof x === "object" && (x as Loose).covered === true && typeof (x as Loose).formula === "string" ? (x as Loose).formula : null);

/**
 * The cost bases of KEY in window W of F, a Series file (the drawers pack's, or the API's whole):
 * null when the file gives the Series no per-core figures there (not a single-threaded CPU
 * Series, or a file or window written before the API gave them), so its cost is the whole box's.
 */
export function costBases(f: Loose | null | undefined, key: CostKey | null | undefined, w: SiteWindow): CostBases | null {
	const econ = f?.derivations?.economics_v1 as Loose | undefined;
	if (!econ || !key) return null;
	const at = w === "all" ? econ : (econ.windows?.[w] as Loose | undefined);
	const core = at?.per_physical_core as Loose | null | undefined;
	if (!at || !core || typeof core !== "object") return null;
	const vcpu = (at.per_vcpu && typeof at.per_vcpu === "object" ? at.per_vcpu : {}) as Loose;
	const box = (w === "all" ? econ.ratios : at.figures) as Loose | undefined;
	const value = valueOf(basisFigure(core, key));
	return {
		core: value,
		vcpu: valueOf(basisFigure(vcpu, key)),
		box: valueOf(box?.[key]),
		coreHour: valueOf(core.usd_per_hour),
		vcpuHour: valueOf(vcpu.usd_per_hour),
		boxHour: valueOf(box?.usd_per_hour),
		cpu: topologyOf(at.cpu),
		why: value === null ? (reasonOf(core) ?? reasonOf(core.usd_per_hour) ?? reasonOf(basisFigure(core, key)) ?? "economics v1 gives no per-core figure for these Runs") : null,
		coreHourFormula: w === "all" ? formulaOf(core.usd_per_hour) : null,
		coreFormula: w === "all" ? formulaOf(basisFigure(core, key)) : null,
	};
}

/** One formula of Code & config's price: what it prices, and economics v1's formula. */
export type PriceLine = { label: string; formula: string };

/**
 * What Code & config (./Provenance.tsx) says of the cost of KEY, from F (a Series file, the drawers
 * pack's or the API's whole), with the drawer in window W: the figure its summary gives, over every
 * Run, on the basis the window's cost is on (COST); the formulas of the cost over every Run (the API
 * gives none per window) on that basis, then the whole box's (LINES), each label saying "every Run"
 * in a window that is not; and, for a single-threaded CPU Series (SINGLE: the file gives it per
 * physical core over every Run) whose window gives no per-core figure (mixed CPU topologies, a
 * window written before the bases), why (WHY), so that no per-core formula stands for a cost that
 * is the whole box's.
 */
export type PriceMath = { cost: { value: number; basis: "core" | "box" } | null; lines: PriceLine[]; why: string | null; single: boolean };

export function priceMath(f: Loose | null | undefined, key: CostKey | null | undefined, w: SiteWindow): PriceMath {
	const econ = f?.derivations?.economics_v1 as Loose | undefined;
	if (!econ || !key) return { cost: null, lines: [], why: null, single: false };
	const single = !!econ.per_physical_core && typeof econ.per_physical_core === "object";
	const bases = costBases(f, key, w);
	const onCore = bases?.core != null;
	const core = single ? basisFigure(econ.per_physical_core, key) : null;
	const box = econ.ratios?.[key];
	const every = w === "all" ? "" : ` (${WINDOW_LABELS.all.long})`;
	const lines: PriceLine[] = [];
	const coreFormula = onCore ? formulaOf(core) : null;
	if (coreFormula) lines.push({ label: `Price per physical core${every}`, formula: coreFormula });
	const boxFormula = formulaOf(box);
	if (boxFormula) lines.push({ label: `${single ? "Price, whole box" : "Price"}${every}`, formula: boxFormula });
	const coreValue = onCore ? valueOf(core) : null;
	const boxValue = valueOf(box);
	const cost = coreValue !== null ? { value: coreValue, basis: "core" as const } : boxValue !== null ? { value: boxValue, basis: "box" as const } : null;
	const why = single && !onCore ? (bases?.why ?? (w === "all" ? "economics v1 gives no per-core figure for these Runs" : "this window's figures give none")) : null;
	return { cost, lines, why, single };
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

/** What the drawer shows of the window: its bounds, its figures, its cost on each basis (a single-threaded CPU Series'), its Groups, its findings. */
export type WindowView = { window: SiteWindow; bounds: { start: string; end: string } | null; total: Figures; bases: CostBases | null; groups: GroupView[]; findings: Loose[] };

/** The window W of the cell's Series, from its file F (see the comment at the top). */
export function windowView(f: Loose, cell: TimetableCell, row: Pick<TimetableRow, "metric" | "cost">, w: SiteWindow): WindowView {
	const d = (f.derivations?.[cell.method] ?? {}) as Loose;
	const all = (Array.isArray(d.groups) ? d.groups : []) as Loose[];
	const factsOf = new Map(all.map((g) => [g.id as string, g.facts as Loose | undefined]));
	const econ = f.derivations?.economics_v1 as Loose | undefined;
	const costKey = row.cost as CostKey | null | undefined;
	const wd = w === "all" ? undefined : (d.windows?.[w] as Loose | undefined);
	const ew = w === "all" ? undefined : (econ?.windows?.[w] as Loose | undefined);
	const boxCost = costKey ? (w === "all" ? (econ?.ratios?.[costKey]?.covered ? (econ.ratios[costKey].value as number) : null) : (ew?.figures?.[costKey] ?? null)) : null;
	// The window's cost per physical core where the API gives one (the cell's figure), else the whole box's. A Group's is the whole box's: the API gives no per-core figure of a Group.
	const bases = costBases(f, costKey, w);
	const totalCost = bases?.core ?? boxCost;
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
		total: figuresOf(wd ?? d, cell, row.metric, totalCost, bases?.core != null ? "core" : "box"),
		bases,
		groups,
		findings,
	};
}

