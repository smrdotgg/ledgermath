// What the three diagnostic views of /regions draw, from one matrix's figures (values[from][to],
// null for a dash): the 21 pairs of Regions each way round, each Region's cross-region mean as the
// origin (its row) and as the destination (its column), and the diagonal against the rest of its
// row. These are the page's own arithmetic on the cells it shows, made in the reader's browser for
// a view: no Method derives them and the API does not publish them. A figure that is not a
// positive number counts as missing (every view draws on a log scale).
import type { Measure } from "./said";
import { higherIsFaster } from "./scale";

export type Grid = readonly (readonly (number | null)[])[];

const ok = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const mean = (vs: readonly number[]) => (vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null);

/** How uneven two figures are: the greater over the lesser, never below 1. */
export const asymmetry = (x: number, y: number) => Math.max(x / y, y / x);

/** One unordered pair of Regions (A before B in the page's order), with its figure each way. */
export type Pair = { a: number; b: number; ab: number; ba: number; ratio: number };

/** The pairs with a figure both ways, and how many pairs there are in all (n·(n−1)/2). */
export function pairs(g: Grid): { pairs: Pair[]; total: number } {
	const n = g.length;
	const out: Pair[] = [];
	for (let a = 0; a < n; a++)
		for (let b = a + 1; b < n; b++) {
			const ab = g[a]?.[b];
			const ba = g[b]?.[a];
			if (ok(ab) && ok(ba)) out.push({ a, b, ab, ba, ratio: asymmetry(ab, ba) });
		}
	return { pairs: out, total: (n * (n - 1)) / 2 };
}

/** One Region as the origin (its row: the EC2 machine, the caller) and as the destination (its column: the bucket, the listener), each the mean over the other Regions, itself left out. */
export type Side = { region: number; row: number | null; rowN: number; col: number | null; colN: number; ratio: number | null };

export function givenReceived(g: Grid): Side[] {
	const n = g.length;
	return Array.from({ length: n }, (_, r) => {
		const row: number[] = [];
		const col: number[] = [];
		for (let o = 0; o < n; o++) {
			if (o === r) continue;
			const out = g[r]?.[o];
			const into = g[o]?.[r];
			if (ok(out)) row.push(out);
			if (ok(into)) col.push(into);
		}
		const rm = mean(row);
		const cm = mean(col);
		return { region: r, row: rm, rowN: row.length, col: cm, colN: col.length, ratio: rm !== null && cm !== null ? rm / cm : null };
	});
}

/** One Region's diagonal against the rest of its row: the same-Region figure, and the mean, least and greatest of the cross-Region ones. */
export type Diagonal = { region: number; same: number | null; mean: number | null; min: number | null; max: number | null; n: number; penalty: number | null };

/** How many times slower the cross-Region mean is than the same-Region figure (below 1 when it is faster), oriented by speed: for throughput same ÷ cross, for a latency cross ÷ same. */
export const penalty = (measure: Measure, same: number, cross: number) => (higherIsFaster(measure) ? same / cross : cross / same);

export function diagonal(g: Grid, measure: Measure): Diagonal[] {
	const n = g.length;
	return Array.from({ length: n }, (_, r) => {
		const same = g[r]?.[r];
		const cross: number[] = [];
		for (let o = 0; o < n; o++) if (o !== r && ok(g[r]?.[o])) cross.push(g[r]![o]!);
		const m = mean(cross);
		const s = ok(same) ? same : null;
		return {
			region: r,
			same: s,
			mean: m,
			min: cross.length ? Math.min(...cross) : null,
			max: cross.length ? Math.max(...cross) : null,
			n: cross.length,
			penalty: s !== null && m !== null ? penalty(measure, s, m) : null,
		};
	});
}

/** A multiplier as the views say it: "4.2× slower", "14× slower", "1.3× faster", "same". */
export function times(p: number): string {
	const slower = p >= 1;
	const x = slower ? p : 1 / p;
	if (x < 1.05) return "same";
	return `${x < 10 ? x.toFixed(1) : Math.round(x)}× ${slower ? "slower" : "faster"}`;
}

/** An asymmetry as the views say it: "×1.24". */
export const ratioSaid = (r: number) => `×${r.toFixed(2)}`;

/** A pair's accent, by its asymmetry as the page says it (to two places): below ×1.25, to ×1.5, beyond. */
export function tier(r: number): "lo" | "mid" | "hi" {
	const said = Math.round(r * 100) / 100;
	return said >= 1.5 ? "hi" : said >= 1.25 ? "mid" : "lo";
}

// ---------------------------------------------------------------- scales, ticks and labels for the charts

/** A log scale from [lo, hi] onto [a, b]. */
export function logScale(lo: number, hi: number, a: number, b: number) {
	const [l0, l1] = [Math.log(lo), Math.log(hi)];
	return (v: number) => (l1 === l0 ? (a + b) / 2 : a + ((Math.log(v) - l0) / (l1 - l0)) * (b - a));
}

/** A log domain around [lo, hi]: padded by a little on each side, and widened to a factor of 2 at least so that one figure still has room. */
export function logDomain(lo: number, hi: number, pad = 0.06): [number, number] {
	let [l0, l1] = [Math.log(lo), Math.log(hi)];
	if (l1 - l0 < Math.LN2) {
		const c = (l0 + l1) / 2;
		[l0, l1] = [c - Math.LN2 / 2, c + Math.LN2 / 2];
	}
	const d = (l1 - l0) * pad;
	return [Math.exp(l0 - d), Math.exp(l1 + d)];
}

/** Round figures within [lo, hi] for a log axis: 1, 2 and 5 of each decade, thinned to at most MAX, or more steps when too few. */
export function logTicks(lo: number, hi: number, max = 6): number[] {
	const within = (steps: readonly number[]) => {
		const out: number[] = [];
		for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++)
			for (const m of steps) {
				const v = Number((m * 10 ** e).toPrecision(12));
				if (v >= lo && v <= hi) out.push(v);
			}
		return out;
	};
	let ticks = within([1, 2, 5]);
	if (ticks.length < 3) ticks = within([1, 1.5, 2, 3, 4, 5, 6, 7, 8, 9]);
	if (ticks.length > max) {
		// Powers of ten alone, when the domain holds two of them; a narrow one (3.39 to 7.37) holds none.
		const tens = within([1]);
		if (tens.length >= 2) ticks = tens;
	}
	if (ticks.length > max) {
		const stride = Math.ceil(ticks.length / Math.max(1, max));
		ticks = ticks.filter((_, i) => i % stride === 0);
	}
	return ticks.length ? ticks : [lo, hi];
}

/** The pair of PAIRS that is A and B, or null when the matrix shown has no figure for it both ways. */
export const pairAt = (ps: readonly Pair[], key: { a: number; b: number } | null) => (key && ps.find((p) => p.a === key.a && p.b === key.b)) || null;

/** The index of the point of POINTS nearest (x, y) within R, or -1: which mark a pointer means where marks overlap. */
export function nearest(points: readonly (readonly [number, number])[], x: number, y: number, r = 14): number {
	let best = -1;
	let d = r * r;
	points.forEach(([px, py], i) => {
		const e = (px - x) ** 2 + (py - y) ** 2;
		if (e <= d) [best, d] = [i, e];
	});
	return best;
}

export type Box = { x: number; y: number; w: number; h: number };
const hits = (p: Box, q: Box) => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;

/** A label to place: the point it names, its text's width and height, and how much it matters (the greater first). */
export type LabelWant = { key: string; x: number; y: number; w: number; h: number; rank: number };
/** A placed label: where its text is drawn and its box; LEAD, set when it sits far from its point, is the point a leader line runs to. */
export type Placed = { key: string; x: number; y: number; anchor: "start" | "end" | "middle"; box: Box; lead?: [number, number] };

/**
 * Places labels beside their points, the most important first, each at the first of right, left,
 * above, below and the four corners, GAP from its point and then 1.8 × GAP (and, when FAR, rings
 * further out still, joined to the point by a leader), where it overlaps no label already placed, no
 * point of OBSTACLES and stays within BOUNDS; a label with no such place is left out. A label's box
 * is its text's, centred on its point's height.
 */
export function placeLabels(wants: readonly LabelWant[], bounds: Box, obstacles: readonly Box[] = [], gap = 6, far = false): Placed[] {
	const placed: Placed[] = [];
	for (const w of [...wants].sort((p, q) => q.rank - p.rank)) {
		const tries: [number, number, Placed["anchor"]][] = [];
		for (const g of (far ? [1, 1.8, 3, 4.5, 6.5, 9, 12, 16, 21, 27] : [1, 1.8]).map((k) => k * gap)) {
			const d = g * 0.7;
			tries.push(
				[w.x + g, w.y - w.h / 2, "start"],
				[w.x - g - w.w, w.y - w.h / 2, "end"],
				[w.x - w.w / 2, w.y - g - w.h, "middle"],
				[w.x - w.w / 2, w.y + g, "middle"],
				[w.x + d, w.y - d - w.h, "start"],
				[w.x - d - w.w, w.y - d - w.h, "end"],
				[w.x + d, w.y + d, "start"],
				[w.x - d - w.w, w.y + d, "end"],
			);
		}
		for (const [i, [bx, by, anchor]] of tries.entries()) {
			const box = { x: bx, y: by, w: w.w, h: w.h };
			const inside = box.x >= bounds.x && box.y >= bounds.y && box.x + box.w <= bounds.x + bounds.w && box.y + box.h <= bounds.y + bounds.h;
			if (!inside || placed.some((p) => hits(p.box, box)) || obstacles.some((o) => hits(o, box))) continue;
			placed.push({ key: w.key, x: anchor === "start" ? bx : anchor === "end" ? bx + w.w : bx + w.w / 2, y: by + w.h / 2, anchor, box, ...(i >= 16 ? { lead: [w.x, w.y] as [number, number] } : {}) });
			break;
		}
	}
	return placed;
}

/** A point to name: its key, where it is, and its name in full and short. */
export type Named = { key: string; x: number; y: number; full: string; short: string };

/**
 * Names for points by placeLabels: each its full name where that fits beside it and its short name,
 * beside it or further out on a leader, where only that does; or else every point its short name,
 * whichever names more of them. Each placed label
 * carries the TEXT it shows; WIDTH measures a text, H is a label's height.
 */
export function placeNames(points: readonly Named[], width: (s: string) => number, h: number, bounds: Box, obstacles: readonly Box[] = [], gap = 6): (Placed & { text: string })[] {
	const want = (p: Named, text: string): LabelWant => ({ key: p.key, x: p.x, y: p.y, w: width(text), h, rank: 1 });
	const named = (ls: Placed[], text: (key: string) => string) => ls.map((l) => ({ ...l, text: text(l.key) }));
	const byKey = new Map(points.map((p) => [p.key, p]));
	const full = placeLabels(points.map((p) => want(p, p.full)), bounds, obstacles, gap);
	const done = new Set(full.map((l) => l.key));
	const rest = placeLabels(points.filter((p) => !done.has(p.key)).map((p) => want(p, p.short)), bounds, [...obstacles, ...full.map((l) => l.box)], gap, true);
	const mixed = [...named(full, (k) => byKey.get(k)!.full), ...named(rest, (k) => byKey.get(k)!.short)];
	if (mixed.length === points.length) return mixed;
	const short = named(placeLabels(points.map((p) => want(p, p.short)), bounds, obstacles, gap, true), (k) => byKey.get(k)!.short);
	return short.length > mixed.length ? short : mixed;
}
