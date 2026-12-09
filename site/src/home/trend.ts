// The Over time chart's lines and axes (./Inspector.tsx, OverTime): which Runs each machine's line
// draws, and the time and value axes the lines share, worked out once per drawing, so that placing
// each of a year's dots is constant work. Plain TypeScript, so the tests read it.
import { logShare } from "./format";
import { ofGroup, type RunPoint } from "./runpoints";

/** The reader's y-axis scale under All machines: auto is log when the machines span 3× or more. */
export type Scale = "auto" | "log" | "linear";

/** One machine's line under All machines: its index among the machines, and its Runs drawn. */
export type Line<M> = { index: number; machine: M; selected: boolean; points: RunPoint[] };

/**
 * The lines All machines draws, one per machine whose file is held (FILES, by machine index): the
 * inspected machine's (ACTIVE) is its Runs SELECTED of GROUP alone, its line and its dots, as the
 * chart of it alone draws them; another machine's Series has Groups of its own, so its line is
 * every Run in the window (POINTSOF). A machine without a Run draws none. The inspected machine's
 * line comes last, so that it is painted on top.
 */
export function machineLines<M, F>(machines: readonly M[], files: readonly (F | null)[], active: number, selected: readonly RunPoint[], group: string | null, pointsOf: (file: F) => RunPoint[]): Line<M>[] {
	const out: Line<M>[] = [];
	files.forEach((f, index) => {
		if (f === null || machines[index] === undefined) return;
		const points = index === active ? ofGroup(selected, group) : pointsOf(f);
		if (points.length > 0) out.push({ index, machine: machines[index]!, selected: index === active, points });
	});
	return out.sort((a, b) => Number(a.selected) - Number(b.selected));
}

/** The chart's axes: the span of time and of values drawn, and where a Run falls on each (0 to 1, y downwards). */
export type Plot = {
	/** The lowest and highest value drawn. */
	raw: { lo: number; hi: number };
	/** The y-axis' bounds. */
	domain: { lo: number; hi: number };
	log: boolean;
	/** The oldest and newest Run drawn. */
	time: { min: RunPoint; max: RunPoint };
	x: (at: number) => number;
	y: (v: number) => number;
};

/**
 * The axes LINES share, in one pass over their Runs; null when they hold none. ALL (every machine):
 * the y-axis pads the values by 10% (and 12% of their middle), log by SCALE. One machine: the y-axis
 * reaches at least 15% either side of MEDIAN (else the middle value drawn), so that a steady
 * benchmark looks flat.
 */
export function plotOf(lines: readonly (readonly RunPoint[])[], options: { all: boolean; median: number | null; scale: Scale }): Plot | null {
	let min: RunPoint | null = null;
	let max: RunPoint | null = null;
	let lo = Number.POSITIVE_INFINITY;
	let hi = Number.NEGATIVE_INFINITY;
	for (const line of lines)
		for (const p of line) {
			if (min === null || p.at < min.at) min = p;
			if (max === null || p.at > max.at) max = p;
			if (p.v < lo) lo = p.v;
			if (p.v > hi) hi = p.v;
		}
	if (min === null || max === null) return null;
	let log = false;
	let domain: { lo: number; hi: number };
	if (options.all) {
		log = lo > 0 && (options.scale === "log" || (options.scale === "auto" && hi / lo >= 3));
		if (log) {
			const l0 = Math.log10(Math.max(lo, 1e-6));
			const l1 = Math.log10(Math.max(hi, 1e-6));
			const pad = Math.max((l1 - l0) * 0.1, 0.06);
			domain = { lo: 10 ** (l0 - pad), hi: 10 ** (l1 + pad) };
		} else {
			const mid = (lo + hi) / 2;
			const pad = Math.max((hi - lo) * 0.1, mid * 0.12);
			domain = { lo: Math.max(0, lo - pad), hi: hi + pad };
		}
	} else {
		let m = options.median;
		if (m === null) {
			const sorted = lines.flatMap((line) => line.map((p) => p.v)).sort((a, b) => a - b);
			m = sorted[Math.floor(sorted.length / 2)]!;
		}
		domain = { lo: Math.min(m * 0.85, lo), hi: Math.max(m * 1.15, hi) };
	}
	const t0 = min.at;
	const span = max.at - min.at;
	const x = span > 0 ? (at: number) => (at - t0) / span : () => 0.5;
	const d = domain;
	const l0 = Math.log10(d.lo);
	const l1 = Math.log10(d.hi);
	const y = log ? (v: number) => 1 - logShare(v, l0, l1) : (v: number) => 1 - (v - d.lo) / (d.hi - d.lo);
	return { raw: { lo, hi }, domain, log, time: { min, max }, x, y };
}

/** The SVG path of PTS on PLOT, in a W × H view box. */
export const pathOf = (pts: readonly RunPoint[], plot: Plot, w: number, h: number): string => pts.map((p, i) => `${i ? "L" : "M"}${(plot.x(p.at) * w).toFixed(1)} ${(plot.y(p.v) * h).toFixed(1)}`).join("");

/**
 * Whether POINTS (2 or more Runs) read the same, within 1% of their middle value (half-spread
 * ≤ 0.5%, so a histogram's bin quantisation — a steady disk reading one bin or its neighbour —
 * still counts as steady). Returns null for fewer than 2 points; otherwise the middle value MID,
 * the half-spread PCT in percent (0 when every Run reads the same, for "steady ±X.X%"), and
 * whether they are STEADY.
 */
export function steadySpread(points: readonly { v: number }[]): { steady: boolean; mid: number; pct: number } | null {
	if (points.length < 2) return null;
	let lo = Infinity;
	let hi = -Infinity;
	for (const p of points) {
		if (p.v < lo) lo = p.v;
		if (p.v > hi) hi = p.v;
	}
	const mid = (lo + hi) / 2;
	if (lo === hi) return { steady: true, mid, pct: 0 };
	if (!(mid > 0)) return { steady: false, mid, pct: Number.POSITIVE_INFINITY };
	const half = (hi - lo) / 2 / mid;
	return { steady: half <= 0.005, mid, pct: half * 100 };
}
