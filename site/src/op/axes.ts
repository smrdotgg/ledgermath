// The time axes of an operation page's charts (./charts.tsx) and a showdown's (../compare/Page.tsx),
// pure, so that the tests and scripts/check-figures.ts can draw the same ticks without rendering.
// Every chart plots the times its table says: a benchmark whose repetition holds many parts (mutex:
// 10,000 critical sections) is plotted per part, as its cells and titles say it, never per repetition.
import { formatDuration } from "../data";
import { type OpData, type OpRow } from "../data/ops";
import { logShare } from "../home/format";
import { decadeTicks, linearTicks } from "../home/histogram";
import { type DayPoint } from "./files";
import { PERCENTILES, SPREAD } from "./said";

/** NS (a row's figure: a time per operation, or per repetition) as the time per one of what the row's table says it per. */
export const perOne = (op: Pick<OpData, "perCount">, ns: number) => ns / (op.perCount?.count ?? 1);

/** A log axis padded around [LO, HI], and at most about six of its ticks; round linear ones on an axis too narrow for two. */
export function logAxis(lo: number, hi: number) {
	const l0 = Math.log10(lo);
	const l1 = Math.log10(Math.max(hi, lo * 1.0001));
	const pad = Math.max((l1 - l0) * 0.08, 0.05);
	const a = l0 - pad;
	const b = l1 + pad;
	let ticks = decadeTicks(10 ** a, 10 ** b);
	if (ticks.length < 3) ticks = decadeTicks(10 ** a, 10 ** b, [1, 1.5, 2, 3, 4, 5, 6, 7, 8, 9]);
	if (ticks.length < 2) ticks = linearTicks(10 ** a, 10 ** b, 4);
	if (ticks.length > 7) ticks = decadeTicks(10 ** a, 10 ** b, [1]);
	if (ticks.length > 7) ticks = ticks.filter((_, i) => i % 2 === 0);
	return { at: (v: number) => logShare(v, a, b), ticks };
}
export type LogAxis = ReturnType<typeof logAxis>;

/** A time tick's label: three significant figures and the unit (drawing only, as every tick). */
export const tickDuration = (ns: number) => {
	const d = formatDuration(ns, { significant: 3 });
	return `${d.short} ${d.unit}`;
};

/** A point of the tail or spread chart: NS the row's figure as the tree gives it (for its title), V the time it is plotted at. */
export type TailPoint = { name: string; ns: number; v: number; i: number };

/**
 * The tail chart's lines and axis for ROWS: each row's percentiles, P50 to P99.9; or, where no row
 * has them (a benchmark that times a loop), runs v1's spread across Runs (P5, P50, P95). OPOF gives
 * a row's own benchmark where the rows are of several (a showdown).
 */
export function tailPlot(op: OpData, rows: readonly OpRow[], opOf?: (row: OpRow) => OpData) {
	const spread = rows.every((row) => !row.q);
	const names: readonly string[] = spread ? SPREAD : PERCENTILES;
	const lines = rows
		.map((row) => {
			const own = opOf?.(row) ?? op;
			const values = spread ? (row.runs ? [row.runs[0], row.runs[1], row.runs[2]] : []) : (row.q ?? []);
			const points = values.flatMap((ns, i): TailPoint[] => (ns !== null && ns !== undefined && ns > 0 ? [{ name: names[i]!, ns, v: perOne(own, ns), i }] : []));
			return { row, points };
		})
		.filter((l) => l.points.length > 0);
	const all = lines.flatMap((l) => l.points.map((p) => p.v));
	const axis = all.length ? logAxis(Math.min(...all), Math.max(...all)) : null;
	return { spread, names, lines, axis };
}

/** A point of the history chart: NS the Run's figure as the tree gives it (for its title), V the time it is plotted at. */
export type HistoryPoint = Omit<DayPoint, "v"> & { ns: number; v: number };

/** The history chart's lines (each Series' newest counted Runs, from historyOf) and its bounds: oldest and newest, and the time axis. */
export function historyPlot(op: Pick<OpData, "perCount">, series: readonly { row: OpRow; points: readonly DayPoint[] }[]) {
	const lines = series
		.filter((l) => l.points.length > 0)
		.map((l) => ({ row: l.row, points: l.points.map((p): HistoryPoint => ({ at: p.at, started: p.started, ns: p.v, v: perOne(op, p.v) })) }));
	const pts = lines.flatMap((l) => l.points);
	if (pts.length === 0) return { lines, bounds: null };
	const t0 = Math.min(...pts.map((p) => p.at));
	const t1 = Math.max(...pts.map((p) => p.at));
	const first = pts.find((p) => p.at === t0)!;
	const last = pts.find((p) => p.at === t1)!;
	return { lines, bounds: { t0, t1, first, last, y: logAxis(Math.min(...pts.map((p) => p.v)), Math.max(...pts.map((p) => p.v))) } };
}
