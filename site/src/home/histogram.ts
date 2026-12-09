// A latency histogram's range and its axis: where the reader's range choice (P99, P99.9 or Max)
// cuts the x axis, which bins and marks that leaves, how many observations it leaves off, and
// ticks that stay readable however narrow the axis gets. For the drawer's histogram
// (./Inspector.tsx) and the operation pages' overlay (../op/charts.tsx). Pure, but for the one
// choice of range the tab holds for both.

import { createSignal } from "solid-js";
import { binLower, binWidth } from "../../../methods/requests/v1/numbers";
import { logShare } from "./format";

/** How far right a histogram reaches: to the bin holding P99, to the one holding P99.9, or to its last bin. */
export type Range = "p99" | "p99_9" | "max";
export type Mark = { name: string; ns: number };
export type Bar = { lo: number; hi: number; count: number };

/** Each range and the mark that names it (Max has none). */
export const RANGES: readonly [Range, string][] = [
	["p99", "P99"],
	["p99_9", "P99.9"],
	["max", "Max"],
];

/**
 * The reader's range, held once for the tab: every drawer and the operation pages' overlay read and
 * set it, so a choice made in one carries to the next. P0.1–P99.9 (p99_9) until chosen, so the
 * drawer opens zoomed on the middle 99.8%. A histogram without the chosen percentile shows Max, and
 * the choice stays.
 */
export const [range, setRange] = createSignal<Range>("p99_9");

/** The body each range keeps, trimmed symmetrically: P1–P99, P0.1–P99.9, or every bin. */
export const BODY: Record<Range, { low: [string, number] | null; label: string; title: string }> = {
	p99: { low: ["P1", 0.01], label: "P1–P99", title: "The middle 98%: bins from the one holding P1 to the one holding P99" },
	p99_9: { low: ["P0.1", 0.001], label: "P0.1–P99.9", title: "The middle 99.8%: bins from the one holding P0.1 to the one holding P99.9" },
	max: { low: null, label: "Max", title: "Every bin, from the fastest op to the slowest" },
};

/** The index of the bar holding the SHARE quantile of BARS' observations (0 for none). */
export function quantileBar(bars: readonly Bar[], share: number): number {
	const total = bars.reduce((n, b) => n + b.count, 0);
	if (!(total > 0)) return 0;
	const target = share * total;
	let cum = 0;
	for (let i = 0; i < bars.length; i++) {
		cum += bars[i]!.count;
		if (cum > target) return i;
	}
	return bars.length - 1;
}

/**
 * The body a range shows: bars from the one holding the low quantile (BODY[range].low) to the one
 * holding the high mark, and how many observations each tail leaves off. Max, or a tally without the
 * high mark, keeps every bar (matching viewOf and rangesOf).
 */
export function bodyOf(bars: readonly Bar[], marks: readonly Mark[], range: Range): { range: Range; bars: Bar[]; marks: Mark[]; below: number; above: number; lowName: string | null; highName: string | null; lowNs: number | null } {
	const cut = cutOf(marks, range);
	if (cut === undefined || bars.length === 0) return { range: "max", bars: [...bars], marks: [...marks], below: 0, above: 0, lowName: null, highName: null, lowNs: null };
	const low = BODY[range].low!;
	const first = quantileBar(bars, low[1]);
	let last = bars.length - 1;
	while (last > first && bars[last]!.lo > cut) last--;
	let below = 0;
	let above = 0;
	for (let i = 0; i < first; i++) below += bars[i]!.count;
	for (let i = last + 1; i < bars.length; i++) above += bars[i]!.count;
	const lowNs = bars[first]!.lo;
	const highName = RANGES.find(([r]) => r === range)![1];
	const kept = marks.filter((m) => m.ns >= lowNs && m.ns <= cut && !(range === "p99" && m.name === "P99.9"));
	return { range, bars: bars.slice(first, last + 1), marks: kept, below, above, lowName: low[0], highName, lowNs };
}

/** A mark placed above the plot: its row (0 at the top) and whether its label sits left of its line. */
export type Placed = Mark & { at: number; row: number; flip: boolean };

/**
 * Labels for MARKS at shares AT along a plot WIDTH px wide that never overlap: each label sits right
 * of its line, or left of it where it would run past the right edge (provided flipping keeps it on
 * or right of 0), in the first row where it is clear of every label already there by GAP px. CHAR is
 * the width of a character of the label's font. Returns the marks placed and how many rows they take.
 */
export function placeMarks(marks: readonly (Mark & { at: number })[], width: number, char = 6.7, gap = 8): { placed: Placed[]; rows: number } {
	const rows: [number, number][][] = [];
	const placed: Placed[] = [];
	for (const m of [...marks].sort((a, b) => a.at - b.at)) {
		const w = m.name.length * char;
		const x = m.at * width;
		const flip = x + 4 + w > width && x - 4 - w >= 0;
		const span: [number, number] = flip ? [x - 4 - w, x] : [x, x + 4 + w];
		let row = rows.findIndex((r) => r.every(([a, b]) => span[1] + gap <= a || span[0] >= b + gap));
		if (row < 0) {
			rows.push([]);
			row = rows.length - 1;
		}
		rows[row]!.push(span);
		placed.push({ ...m, row, flip });
	}
	return { placed, rows: Math.max(rows.length, 1) };
}

/** A tally's histogram, `[bin, count]` pairs, as bars over the values each bin holds; none for a tally without one. */
export const barsOf = (bins: unknown): Bar[] => (Array.isArray(bins) ? (bins as [number, number][]).map(([bin, count]) => ({ lo: binLower(bin), hi: binLower(bin) + binWidth(bin), count })) : []);

/** The ranges MARKS allow, with their names: P99 and P99.9 where that mark is published, and Max always. */
export const rangesOf = (marks: readonly Mark[]): [Range, string][] => RANGES.filter(([r, name]) => r === "max" || marks.some((m) => m.name === name));

/** Where RANGE cuts the axis among MARKS: the mark's value, or undefined for Max or a mark not published (which shows Max). */
export const cutOf = (marks: readonly Mark[], range: Range): number | undefined => {
	const name = RANGES.find(([r]) => r === range)![1];
	return marks.find((m) => m.name === name)?.ns;
};

/**
 * BARS up to CUT: every bin that starts at or below it, so the bin holding the cut is drawn whole;
 * never fewer than the first. MARKS up to it. HIDDEN counts the observations in the bins left off.
 */
export function clip(bars: readonly Bar[], marks: readonly Mark[], cut: number | undefined): { bars: Bar[]; marks: Mark[]; hidden: number } {
	if (cut === undefined) return { bars: [...bars], marks: [...marks], hidden: 0 };
	const shown = bars.filter((b, i) => i === 0 || b.lo <= cut);
	let hidden = 0;
	for (let i = shown.length; i < bars.length; i++) hidden += bars[i]!.count;
	return { bars: shown, marks: marks.filter((m) => m.ns <= cut), hidden };
}

/**
 * What one tally's histogram draws at RANGE: the range shown (RANGE, or Max where the tally lacks its
 * mark), the bars and marks clip leaves, and the observations it hides. At P99, P99.9's mark is off
 * the plot even where it equals P99: which marks show follows the range, not only the cut.
 */
export function viewOf(bars: readonly Bar[], marks: readonly Mark[], range: Range): { range: Range; bars: Bar[]; marks: Mark[]; hidden: number } {
	const cut = cutOf(marks, range);
	const shown: Range = cut === undefined ? "max" : range;
	const v = clip(bars, marks, cut);
	return { range: shown, bars: v.bars, marks: shown === "p99" ? v.marks.filter((m) => m.name !== "P99.9") : v.marks, hidden: v.hidden };
}

export type Domain = { lo: number; hi: number };

/**
 * The x axis over BARS and MARKS, padded 4% either side. A log axis starts at 1 ns at the least (a
 * 0 ns bin or mark sits at its left edge); a linear one keeps 0, so a 0 ns mark lands on the axis.
 */
export function domainOf(bars: readonly Bar[], marks: readonly Mark[], log: boolean): Domain {
	let lo = bars[0]?.lo ?? marks[0]?.ns ?? 0;
	let hi = bars.at(-1)?.hi ?? lo;
	for (const m of marks) {
		lo = Math.min(lo, m.ns);
		hi = Math.max(hi, m.ns);
	}
	if (log) {
		const l0 = Math.log10(Math.max(lo, 1));
		const l1 = Math.log10(Math.max(hi, lo, 1));
		const pad = Math.max((l1 - l0) * 0.04, 0.002);
		return { lo: 10 ** (l0 - pad), hi: 10 ** (l1 + pad) };
	}
	const pad = (hi - lo) * 0.04 || Math.max(Math.abs(lo) * 0.05, 1);
	return { lo: Math.max(0, lo - pad), hi: hi + pad };
}

/** Where V lands on D, as a share from 0 to 1 (anything outside D at its nearer edge). */
export const shareOf = (v: number, d: Domain, log: boolean): number => (log ? logShare(v, Math.log10(d.lo), Math.log10(d.hi)) : Math.min(1, Math.max(0, (v - d.lo) / (d.hi - d.lo))));

/** Nice round numbers between LO and HI for a linear axis: 1, 2 or 5 times a power of ten apart. */
export function linearTicks(lo: number, hi: number, want = 5): number[] {
	const span = hi - lo;
	if (!(span > 0)) return [lo];
	const raw = span / want;
	const p = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
	const out: number[] = [];
	for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Number(v.toPrecision(12)));
	return out;
}

/** Each of STEPS times each power of ten between LO and HI. */
export function decadeTicks(lo: number, hi: number, steps: readonly number[] = [1, 2, 5]): number[] {
	const out: number[] = [];
	for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
		for (const m of steps) {
			const v = m * 10 ** e;
			if (v >= lo && v <= hi) out.push(Number(v.toPrecision(12)));
		}
	}
	return out;
}

/**
 * Ticks for a log axis from LO to HI: decades and 2× and 5× each; on an axis too narrow for three
 * of those (a histogram cut at P99 can span 168 to 186 ms), the linear axis's round numbers.
 */
export function logTicks(lo: number, hi: number): number[] {
	const out = decadeTicks(lo, hi);
	return out.length >= 3 ? out : linearTicks(lo, hi);
}

/**
 * A tick label's width as a share of the narrowest axis it is drawn on: a drawer's on a 390 px phone,
 * about 300 px, at about 6.5 px a character of .6875rem.
 */
export const labelShare = (label: string) => (label.length * 6.5 + 6) / 300;

export type Tick = { v: number; at: number; label: string };

/** Whether a tick's label, centred on it, stays inside the axis. */
const inside = (t: Tick) => t.at - labelShare(t.label) / 2 >= 0 && t.at + labelShare(t.label) / 2 <= 1;
/** Whether B's label, centred, starts clear of A's (A left of B). */
const clear = (a: Tick, b: Tick) => b.at - a.at >= (labelShare(a.label) + labelShare(b.label)) / 2 + 0.01;

/** Ever sparser round numbers for a linear axis's ticks. */
const linearSets = (lo: number, hi: number) => [10, 8, 6, 5, 4, 3, 2].map((want) => linearTicks(lo, hi, want));

/** Ever sparser candidates for a log axis's ticks: decades with 2× and 5× (or the narrow axis's round numbers), then decades, every second decade, every third…, then round numbers. */
function logSets(lo: number, hi: number): number[][] {
	const decades = decadeTicks(lo, hi, [1]);
	const sets = [logTicks(lo, hi)];
	for (let k = 1; k <= decades.length; k++) sets.push(decades.filter((v) => Math.round(Math.log10(v)) % k === 0));
	return [...sets, ...linearSets(lo, hi)];
}

/**
 * Ticks for an axis over D, each with LABEL's label: the densest candidate set whose labels, centred,
 * all stay inside the axis (those that would not are left off), clear each other and differ from
 * each other, with at least two; failing every set, the densest one that, thinned left to right
 * (dropping a tick whose label is not clear of the last kept or repeats one), still leaves two;
 * failing that, the densest set thinned. However many decades D spans and however narrow the axis,
 * no label is clipped, none overlaps another and no two read the same.
 */
export function axisTicks(d: Domain, log: boolean, label: (v: number) => string): Tick[] {
	const sets = log ? logSets(d.lo, d.hi) : linearSets(d.lo, d.hi);
	const ticksOf = (set: number[]) => set.map((v) => ({ v, at: shareOf(v, d, log), label: label(v) })).filter(inside);
	const distinct = (ts: Tick[]) => new Set(ts.map((t) => t.label)).size === ts.length;
	for (const set of sets) {
		const ts = ticksOf(set);
		if (ts.length >= 2 && distinct(ts) && ts.every((t, i) => i === 0 || clear(ts[i - 1]!, t))) return ts;
	}
	const thinned = (set: number[]) => {
		const kept: Tick[] = [];
		for (const t of ticksOf(set)) if (kept.length === 0 || (clear(kept.at(-1)!, t) && !kept.some((k) => k.label === t.label))) kept.push(t);
		return kept;
	};
	for (const set of sets) {
		const kept = thinned(set);
		if (kept.length >= 2) return kept;
	}
	return thinned(sets[0]!);
}
