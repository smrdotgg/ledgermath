// A latency histogram's range and its axis: where the reader's range choice (P99, P99.9 or Max)
// cuts the x axis, which bins and marks that leaves, how many observations it leaves off, and
// ticks that stay readable however narrow the axis gets. Pure, for the drawer's histogram
// (./Inspector.tsx) and the operation pages' overlay (../op/charts.tsx).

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
