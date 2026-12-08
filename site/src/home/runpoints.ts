// A drawer's Runs, one point each (./Inspector.tsx: Over time and Recent runs): the newest points the
// Series file gives (each Method's newest NEWEST_RUNS, scripts/lib/api.ts), and, for a window that
// reaches further back, the points of the months of the Series' Runs it overlaps, which the Series
// file lists with their addresses and spans (months) and the drawer fetches (./loader.ts, take).
// Each Run once. And each point's figure for the row: what the Method measured of that one Run.
// Plain TypeScript, so the tests read it.
import type { TimetableCell, TimetableRow } from "../data";

type Loose = Record<string, any>;

/** A window's bounds, inclusive; null for every Run. */
export type Bounds = { start: string; end: string } | null;

const time = (iso: unknown): number => (typeof iso === "string" ? Date.parse(iso) : Number.NaN);

/**
 * The addresses of the months of FILE's Runs that METHOD's points in BOUNDS need beyond its newest
 * points: each month the file lists (its own `url`, never built) that holds a Run older than the
 * oldest newest point and overlaps BOUNDS. None when the newest points are every Run.
 */
export function monthsNeeded(file: Loose | null | undefined, method: string, bounds: Bounds): string[] {
	if (!file) return [];
	const months = (Array.isArray(file.months) ? file.months : []) as Loose[];
	if (months.length === 0) return [];
	const newest = (file.derivations?.[method]?.newest_points ?? []) as Loose[];
	if (typeof file.runs === "number" && newest.length >= file.runs) return [];
	const held = newest.reduce((min, p) => Math.min(min, time(p.started_at)), Number.POSITIVE_INFINITY);
	const lo = bounds ? time(bounds.start) : Number.NEGATIVE_INFINITY;
	const hi = bounds ? time(bounds.end) : Number.POSITIVE_INFINITY;
	return months.flatMap((m) => {
		if (typeof m.url !== "string") return [];
		const oldest = time(m.oldest_run_started_at);
		const newestOf = time(m.newest_run_started_at);
		// A month without its span is fetched: whether it is needed cannot be told.
		if (Number.isNaN(oldest) || Number.isNaN(newestOf)) return [m.url as string];
		return oldest < held && newestOf >= lo && oldest <= hi ? [m.url as string] : [];
	});
}

/** Every point of METHOD that FILE's newest points and the MONTHS fetched give, each Run once, oldest first. */
export function mergedPoints(file: Loose | null | undefined, method: string, months: readonly (Loose | null | undefined)[] = []): Loose[] {
	const byRun = new Map<string, Loose>();
	const add = (p: Loose) => {
		if (!p || typeof p !== "object") return;
		byRun.set(typeof p.run === "string" ? p.run : String(p.started_at), p);
	};
	for (const m of months) for (const p of (m?.derivations?.[method]?.points ?? []) as Loose[]) add(p);
	for (const p of (file?.derivations?.[method]?.newest_points ?? []) as Loose[]) add(p);
	return [...byRun.values()].sort((a, b) => time(a.started_at) - time(b.started_at));
}

/** The points of PS that started in BOUNDS (all for every Run). */
export const inBounds = (ps: readonly Loose[], bounds: Bounds): Loose[] => {
	if (!bounds) return [...ps];
	const lo = time(bounds.start);
	const hi = time(bounds.end);
	return ps.filter((p) => {
		const at = time(p.started_at);
		return at >= lo && at <= hi;
	});
};

/**
 * What one Run measured, as the row's figure: runs v1's time per repetition; ops v1's own P50 of the
 * row's metric (else of its first metric by name); a requests Method's own P50 of the total. Null
 * for a Run that was not counted or measured none.
 */
export function pointValue(p: Loose, cell: Pick<TimetableCell, "method">, row: Pick<TimetableRow, "metric">): number | null {
	if (!p?.counted) return null;
	if (cell.method === "ops_v1") {
		const metrics = (p.metrics ?? {}) as Loose;
		const m = (row.metric ? metrics[row.metric] : undefined) ?? metrics[Object.keys(metrics).sort()[0] ?? ""];
		return typeof m?.p50_ns === "number" ? m.p50_ns : null;
	}
	if (cell.method === "requests_v1" || cell.method === "requests_v2") {
		const v = p.phases?.total?.p50;
		return typeof v === "number" && (p.succeeded ?? 1) > 0 ? v : null;
	}
	return typeof p.time_per_repetition_ns === "number" ? p.time_per_repetition_ns : null;
}

/** What the Over time chart reads of a point. */
export type RunPoint = { at: number; started: string; v: number; group: string | null };

/** The points of PS the chart draws for the cell's Method: those with a figure, oldest first. */
export function runPoints(ps: readonly Loose[], cell: Pick<TimetableCell, "method">, row: Pick<TimetableRow, "metric">): RunPoint[] {
	return ps
		.flatMap((p) => {
			const v = pointValue(p, cell, row);
			return v === null ? [] : [{ at: time(p.started_at), started: p.started_at as string, v, group: typeof p.group === "string" ? p.group : null }];
		})
		.sort((a, b) => a.at - b.at);
}

/** The points of PS of GROUP (all for null): the selected Group's line and its dots are drawn from this one filter. */
export const ofGroup = <P extends { group?: unknown }>(ps: readonly P[], group: string | null): P[] => (group === null ? [...ps] : ps.filter((p) => p.group === group));
