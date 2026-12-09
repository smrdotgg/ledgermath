// src/home/histogram.ts: where a histogram's range (P99, P99.9, Max) cuts its axis, what that
// leaves drawn and left off, and ticks that stay readable on a narrow axis. Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { formatDuration } from "../data";
import { axisTicks, BODY, type Bar, barsOf, bodyOf, clip, cutOf, decadeTicks, domainOf, labelShare, linearTicks, logTicks, type Mark, placeMarks, quantileBar, range, rangesOf, setRange, shareOf, type Tick, viewOf } from "./histogram";

const ms = 1e6;
// The us-east-2 → us-east-2 S3 throughput cell the request came from: P50 168.8 ms … max 340.4 ms.
const MARKS: Mark[] = [
	{ name: "P50", ns: 168.8 * ms },
	{ name: "P90", ns: 170.9 * ms },
	{ name: "P95", ns: 170.9 * ms },
	{ name: "P99", ns: 185.6 * ms },
	{ name: "P99.9", ns: 311.6 * ms },
];
const BARS: Bar[] = [
	{ lo: 166 * ms, hi: 168 * ms, count: 400 },
	{ lo: 168 * ms, hi: 172 * ms, count: 9000 },
	{ lo: 172 * ms, hi: 184 * ms, count: 500 },
	{ lo: 184 * ms, hi: 192 * ms, count: 80 },
	{ lo: 192 * ms, hi: 256 * ms, count: 15 },
	{ lo: 256 * ms, hi: 320 * ms, count: 4 },
	{ lo: 320 * ms, hi: 352 * ms, count: 1 },
];
const withoutP999 = MARKS.filter((m) => m.name !== "P99.9");

describe("rangesOf", () => {
	test("P99, P99.9 and Max where both percentiles are published", () => {
		expect(rangesOf(MARKS).map(([r]) => r)).toEqual(["p99", "p99_9", "max"]);
		expect(rangesOf(MARKS).map(([, name]) => name)).toEqual(["P99", "P99.9", "Max"]);
	});
	test("no P99.9 without its percentile", () => {
		expect(rangesOf(withoutP999).map(([r]) => r)).toEqual(["p99", "max"]);
	});
	test("Max alone without P99", () => {
		expect(rangesOf([{ name: "P50", ns: 1 }]).map(([r]) => r)).toEqual(["max"]);
	});
});

describe("cutOf", () => {
	test("each range's percentile", () => {
		expect(cutOf(MARKS, "p99")).toBe(185.6 * ms);
		expect(cutOf(MARKS, "p99_9")).toBe(311.6 * ms);
		expect(cutOf(MARKS, "max")).toBeUndefined();
	});
	test("P99.9 on a tally without it falls back to Max", () => {
		expect(cutOf(withoutP999, "p99_9")).toBeUndefined();
		expect(cutOf(withoutP999, "p99")).toBe(185.6 * ms);
	});
});

describe("clip", () => {
	test("Max draws every bin and mark", () => {
		const v = clip(BARS, MARKS, cutOf(MARKS, "max"));
		expect(v.bars).toEqual(BARS);
		expect(v.marks).toEqual(MARKS);
		expect(v.hidden).toBe(0);
	});
	test("P99 ends with the bin holding P99, whole, and hides P99.9's mark", () => {
		const v = clip(BARS, MARKS, cutOf(MARKS, "p99"));
		expect(v.bars.at(-1)).toEqual({ lo: 184 * ms, hi: 192 * ms, count: 80 });
		expect(v.bars).toHaveLength(4);
		expect(v.marks.map((m) => m.name)).toEqual(["P50", "P90", "P95", "P99"]);
		expect(v.hidden).toBe(15 + 4 + 1);
	});
	test("P99.9 ends with the bin holding P99.9 and keeps its mark", () => {
		const v = clip(BARS, MARKS, cutOf(MARKS, "p99_9"));
		expect(v.bars.at(-1)).toEqual({ lo: 256 * ms, hi: 320 * ms, count: 4 });
		expect(v.marks.map((m) => m.name)).toEqual(["P50", "P90", "P95", "P99", "P99.9"]);
		expect(v.hidden).toBe(1);
	});
	test("every drawn bar and mark lies within the drawn bins", () => {
		for (const range of ["p99", "p99_9", "max"] as const) {
			const v = clip(BARS, MARKS, cutOf(MARKS, range));
			const hi = v.bars.at(-1)!.hi;
			for (const m of v.marks) expect(m.ns).toBeLessThanOrEqual(hi);
			expect(v.hidden + v.bars.reduce((n, b) => n + b.count, 0)).toBe(BARS.reduce((n, b) => n + b.count, 0));
		}
	});
	test("a cut on a bin's lower edge keeps that bin", () => {
		const v = clip(BARS, [], 184 * ms);
		expect(v.bars.at(-1)!.lo).toBe(184 * ms);
	});
	test("one bin: drawn whatever the range", () => {
		const one: Bar[] = [{ lo: 100, hi: 110, count: 7 }];
		const marks: Mark[] = [
			{ name: "P99", ns: 105 },
			{ name: "P99.9", ns: 109 },
		];
		const v = clip(one, marks, cutOf(marks, "p99"));
		expect(v.bars).toEqual(one);
		expect(v.marks.map((m) => m.name)).toEqual(["P99"]);
		expect(v.hidden).toBe(0);
	});
	test("a cut below the first bin still draws the first", () => {
		const v = clip(BARS, [], 1);
		expect(v.bars).toEqual([BARS[0]!]);
		expect(v.hidden).toBe(BARS.slice(1).reduce((n, b) => n + b.count, 0));
	});
});

describe("ticks", () => {
	test("linear: round steps inside the axis", () => {
		expect(linearTicks(0, 100)).toEqual([0, 20, 40, 60, 80, 100]);
		expect(linearTicks(5, 5)).toEqual([5]);
	});
	test("log: decades and 2× and 5× each on a wide axis", () => {
		expect(decadeTicks(0.8e3, 25e3)).toEqual([1e3, 2e3, 5e3, 1e4, 2e4]);
		expect(logTicks(0.8e3, 25e3)).toEqual([1e3, 2e3, 5e3, 1e4, 2e4]);
	});
	test("log: an axis cut at P99, 168 to 186 ms padded, never goes without ticks", () => {
		// The widest LatencyHistogram pads around a narrow view: 2% of a decade either side.
		const lo = 10 ** (Math.log10(168 * ms) - 0.02);
		const hi = 10 ** (Math.log10(186 * ms) + 0.02);
		expect(decadeTicks(lo, hi)).toEqual([]);
		const ticks = logTicks(lo, hi);
		expect(ticks.length).toBeGreaterThanOrEqual(3);
		for (const t of ticks) {
			expect(t).toBeGreaterThanOrEqual(lo);
			expect(t).toBeLessThanOrEqual(hi);
		}
	});
	test("log: the uncut axis of the request's cell has more than its one decade tick", () => {
		const lo = 10 ** (Math.log10(166 * ms) - 0.02);
		const hi = 10 ** (Math.log10(352 * ms) + 0.02);
		expect(decadeTicks(lo, hi)).toEqual([200 * ms]);
		expect(logTicks(lo, hi).length).toBeGreaterThanOrEqual(3);
	});
	test("log: every narrow axis across nine decades has at least two ticks inside it", () => {
		for (let l = 0; l < 9; l += 0.0137) {
			const lo = 10 ** l;
			const hi = lo * 1.05;
			const ticks = logTicks(lo, hi);
			expect(ticks.length).toBeGreaterThanOrEqual(2);
			for (const t of ticks) expect(t >= lo && t <= hi).toBe(true);
		}
	});
});

describe("the tab's range", () => {
	test("P0.1–P99.9 (p99_9) until chosen; a choice holds for every reader of it", () => {
		expect(range()).toBe("p99_9");
		setRange("p99");
		expect(range()).toBe("p99");
		setRange("max");
		expect(range()).toBe("max");
		setRange("p99_9");
	});
});

describe("quantileBar", () => {
	const tailed: Bar[] = [
		{ lo: 100 * ms, hi: 110 * ms, count: 5 },
		{ lo: 110 * ms, hi: 120 * ms, count: 10 },
		{ lo: 120 * ms, hi: 168 * ms, count: 85 },
		{ lo: 168 * ms, hi: 172 * ms, count: 9800 },
		{ lo: 172 * ms, hi: 184 * ms, count: 80 },
		{ lo: 184 * ms, hi: 192 * ms, count: 15 },
		{ lo: 192 * ms, hi: 320 * ms, count: 4 },
		{ lo: 320 * ms, hi: 352 * ms, count: 1 },
	];
	test("finds the bar holding the P0.1 and P1 quantiles (10,000 observations)", () => {
		// 0.1% of 10,000 = 10: bar 0 has 5 (cum 5), bar 1 has 10 (cum 15 > 10) -> index 1.
		expect(quantileBar(tailed, 0.001)).toBe(1);
		// 1% of 10,000 = 100: bars 0..2 sum to exactly 100 (cum 100, not > 100), bar 3 holds the 101st -> index 3.
		expect(quantileBar(tailed, 0.01)).toBe(3);
	});
	test("empty, zero-count, single-bar, and share=1 edge cases", () => {
		expect(quantileBar([], 0.01)).toBe(0);
		expect(quantileBar([{ lo: 1, hi: 2, count: 0 }], 0.01)).toBe(0);
		expect(quantileBar([{ lo: 1, hi: 2, count: 5 }], 0.01)).toBe(0);
		expect(quantileBar(tailed, 1)).toBe(tailed.length - 1);
	});
});

describe("bodyOf", () => {
	// 10,000 observations with both a fast left tail (5 + 10 + 85 = 100 below 168 ms) and a slow right tail.
	const tailed: Bar[] = [
		{ lo: 100 * ms, hi: 110 * ms, count: 5 },
		{ lo: 110 * ms, hi: 120 * ms, count: 10 },
		{ lo: 120 * ms, hi: 168 * ms, count: 85 },
		{ lo: 168 * ms, hi: 172 * ms, count: 9800 },
		{ lo: 172 * ms, hi: 184 * ms, count: 80 },
		{ lo: 184 * ms, hi: 192 * ms, count: 15 },
		{ lo: 192 * ms, hi: 320 * ms, count: 4 },
		{ lo: 320 * ms, hi: 352 * ms, count: 1 },
	];
	const total = tailed.reduce((n, b) => n + b.count, 0);

	test("BODY defines labels and low quantiles for each range", () => {
		expect(BODY.p99.label).toBe("P1–P99");
		expect(BODY.p99.low).toEqual(["P1", 0.01]);
		expect(BODY.p99_9.label).toBe("P0.1–P99.9");
		expect(BODY.p99_9.low).toEqual(["P0.1", 0.001]);
		expect(BODY.max.label).toBe("Max");
		expect(BODY.max.low).toBeNull();
	});

	test("Max keeps every bar and mark with nothing hidden", () => {
		const v = bodyOf(tailed, MARKS, "max");
		expect(v.range).toBe("max");
		expect(v.bars).toEqual(tailed);
		expect(v.marks).toEqual(MARKS);
		expect(v.below).toBe(0);
		expect(v.above).toBe(0);
		expect(v.lowName).toBeNull();
		expect(v.highName).toBeNull();
		expect(v.lowNs).toBeNull();
	});

	test("P1–P99 trims both tails, reports hidden counts, and drops P99.9's mark", () => {
		const v = bodyOf(tailed, MARKS, "p99");
		expect(v.range).toBe("p99");
		expect(v.bars[0]).toEqual(tailed[3]);
		expect(v.bars.at(-1)).toEqual(tailed[5]);
		expect(v.below).toBe(5 + 10 + 85);
		expect(v.above).toBe(4 + 1);
		expect(v.below + v.bars.reduce((n, b) => n + b.count, 0) + v.above).toBe(total);
		expect(v.lowName).toBe("P1");
		expect(v.highName).toBe("P99");
		expect(v.lowNs).toBe(168 * ms);
		expect(v.marks.map((m) => m.name)).toEqual(["P50", "P90", "P95", "P99"]);
	});

	test("P0.1–P99.9 trims both tails, keeps P99.9's mark, and conserves total observations", () => {
		const v = bodyOf(tailed, MARKS, "p99_9");
		expect(v.range).toBe("p99_9");
		expect(v.bars[0]).toEqual(tailed[1]);
		expect(v.bars.at(-1)).toEqual(tailed[6]);
		expect(v.below).toBe(5);
		expect(v.above).toBe(1);
		expect(v.below + v.bars.reduce((n, b) => n + b.count, 0) + v.above).toBe(total);
		expect(v.lowName).toBe("P0.1");
		expect(v.highName).toBe("P99.9");
		expect(v.lowNs).toBe(110 * ms);
		expect(v.marks.map((m) => m.name)).toEqual(["P50", "P90", "P95", "P99", "P99.9"]);
	});

	test("P0.1–P99.9 on a tally without P99.9 falls back cleanly to Max (matching viewOf)", () => {
		const v = bodyOf(tailed, withoutP999, "p99_9");
		expect(v.range).toBe("max");
		expect(v.bars).toEqual(tailed);
		expect(v.marks).toEqual(withoutP999);
		expect(v.below).toBe(0);
		expect(v.above).toBe(0);
		expect(v.lowName).toBeNull();
		expect(v.highName).toBeNull();
		expect(v.lowNs).toBeNull();
	});

	test("empty bars return Max with nothing hidden at any range", () => {
		for (const r of ["p99", "p99_9", "max"] as const) {
			const v = bodyOf([], MARKS, r);
			expect(v.range).toBe("max");
			expect(v.bars).toEqual([]);
			expect(v.below).toBe(0);
			expect(v.above).toBe(0);
		}
	});

	test("one bin and tied P99/P99.9: keeps the bin and hides P99.9 at P1–P99", () => {
		const one: Bar[] = [{ lo: 100, hi: 110, count: 7 }];
		const marks: Mark[] = [
			{ name: "P50", ns: 105 },
			{ name: "P99", ns: 108 },
			{ name: "P99.9", ns: 108 },
		];
		const v = bodyOf(one, marks, "p99");
		expect(v.range).toBe("p99");
		expect(v.bars).toEqual(one);
		expect(v.below).toBe(0);
		expect(v.above).toBe(0);
		expect(v.marks.map((m) => m.name)).toEqual(["P50", "P99"]);
	});
});

describe("placeMarks", () => {
	const CHAR = 6.7;
	const GAP = 8;
	/** Verifies that no two labels on the same row come within GAP px of each other. */
	const overlapsOnRow = (placed: ReturnType<typeof placeMarks>["placed"], width: number) => {
		const byRow = new Map<number, [number, number][]>();
		for (const m of placed) {
			const x = m.at * width;
			const w = m.name.length * CHAR;
			const span: [number, number] = m.flip ? [x - 4 - w, x] : [x, x + 4 + w];
			const list = byRow.get(m.row) ?? [];
			for (const [a, b] of list) if (!(span[1] + GAP <= a || span[0] >= b + GAP)) return true;
			list.push(span);
			byRow.set(m.row, list);
		}
		return false;
	};

	test("empty marks return no placed marks and 1 row", () => {
		expect(placeMarks([], 800)).toEqual({ placed: [], rows: 1 });
	});

	test("well-spaced marks sit on row 0 without flipping", () => {
		const { placed, rows } = placeMarks(
			[
				{ name: "P50", ns: 1, at: 0.1 },
				{ name: "P90", ns: 2, at: 0.35 },
				{ name: "P99", ns: 3, at: 0.65 },
			],
			800,
		);
		expect(rows).toBe(1);
		expect(placed.every((m) => m.row === 0 && !m.flip)).toBe(true);
		expect(overlapsOnRow(placed, 800)).toBe(false);
	});

	test("clustered marks (as in Max view) stack onto non-overlapping rows", () => {
		const d = domainOf(BARS, MARKS, false);
		const marks = MARKS.map((m) => ({ ...m, at: shareOf(m.ns, d, false) }));
		const { placed, rows } = placeMarks(marks, 400);
		expect(rows).toBeGreaterThan(1);
		expect(placed).toHaveLength(MARKS.length);
		expect(overlapsOnRow(placed, 400)).toBe(false);
	});

	test("co-located marks with identical at values take distinct rows", () => {
		const { placed, rows } = placeMarks(
			[
				{ name: "P90", ns: 100, at: 0.4 },
				{ name: "P95", ns: 100, at: 0.4 },
				{ name: "P99", ns: 100, at: 0.4 },
			],
			800,
		);
		expect(rows).toBe(3);
		expect(placed.map((m) => m.row)).toEqual([0, 1, 2]);
		expect(overlapsOnRow(placed, 800)).toBe(false);
	});

	test("mark near the right edge flips left and stays clear of neighbours", () => {
		const { placed } = placeMarks(
			[
				{ name: "P99", ns: 1, at: 0.92 },
				{ name: "P99.9", ns: 2, at: 0.99 },
			],
			400,
		);
		const p999 = placed.find((m) => m.name === "P99.9")!;
		expect(p999.flip).toBe(true);
		expect(overlapsOnRow(placed, 400)).toBe(false);
	});

	test("mark near 0 or on a very narrow width never flips past x < 0", () => {
		const narrow = placeMarks([{ name: "P99.9", ns: 1, at: 0.5 }], 40);
		expect(narrow.placed[0]!.flip).toBe(false);
		const atZero = placeMarks([{ name: "P50", ns: 1, at: 0 }], 800);
		expect(atZero.placed[0]!.flip).toBe(false);
		for (const width of [20, 40, 100, 300, 800]) {
			const { placed } = placeMarks(
				[
					{ name: "P50", ns: 1, at: 0.01 },
					{ name: "P90", ns: 2, at: 0.5 },
					{ name: "P99.9", ns: 3, at: 0.99 },
				],
				width,
			);
			for (const m of placed) if (m.flip) expect(m.at * width - 4 - m.name.length * CHAR).toBeGreaterThanOrEqual(0);
			expect(overlapsOnRow(placed, width)).toBe(false);
		}
	});
});

describe("viewOf", () => {
	test("a tally without a histogram: no bars and none hidden, at any range", () => {
		for (const bins of [undefined, null, []]) {
			expect(barsOf(bins)).toEqual([]);
			for (const r of ["p99", "p99_9", "max"] as const) {
				const v = viewOf(barsOf(bins), MARKS, r);
				expect(v.bars).toEqual([]);
				expect(v.hidden).toBe(0);
			}
		}
	});
	test("P99.9 chosen on a tally without it shows Max", () => {
		const v = viewOf(BARS, withoutP999, "p99_9");
		expect(v.range).toBe("max");
		expect(v.bars).toEqual(BARS);
		expect(v.hidden).toBe(0);
	});
	test("at P99, P99.9's mark is off the plot even where it equals P99", () => {
		const same: Mark[] = [
			{ name: "P50", ns: 100 },
			{ name: "P99", ns: 180 },
			{ name: "P99.9", ns: 180 },
		];
		const bars: Bar[] = [
			{ lo: 96, hi: 112, count: 900 },
			{ lo: 176, hi: 192, count: 100 },
		];
		expect(viewOf(bars, same, "p99").marks.map((m) => m.name)).toEqual(["P50", "P99"]);
		expect(viewOf(bars, same, "p99_9").marks.map((m) => m.name)).toEqual(["P50", "P99", "P99.9"]);
		expect(viewOf(bars, same, "max").marks.map((m) => m.name)).toEqual(["P50", "P99", "P99.9"]);
	});
});

describe("domainOf", () => {
	const zero: Bar[] = [{ lo: 0, hi: 1, count: 12 }];
	const zeroMarks: Mark[] = ["P50", "P90", "P95", "P99", "P99.9"].map((name) => ({ name, ns: 0 }));
	test("linear: a single 0 ns bin keeps its marks and bar on the axis", () => {
		const d = domainOf(zero, zeroMarks, false);
		expect(d.lo).toBeLessThanOrEqual(0);
		for (const v of [...zeroMarks.map((m) => m.ns), 0, 1]) {
			const at = shareOf(v, d, false);
			expect(at >= 0 && at <= 1).toBe(true);
		}
		expect(shareOf(0, d, false)).toBe(0);
	});
	test("linear: every value 0 ns still makes an axis", () => {
		const d = domainOf([{ lo: 0, hi: 0, count: 3 }], zeroMarks, false);
		expect(d.hi).toBeGreaterThan(d.lo);
		expect(shareOf(0, d, false)).toBe(0);
	});
	test("log: starts at 1 ns at the least, a 0 ns mark at its left edge", () => {
		const d = domainOf(zero, zeroMarks, true);
		expect(d.lo).toBeGreaterThan(0);
		expect(shareOf(0, d, true)).toBe(0);
	});
	test("every drawn mark of the request's cell lies inside the axis, at every range and scale", () => {
		for (const log of [true, false])
			for (const r of ["p99", "p99_9", "max"] as const) {
				const v = viewOf(BARS, MARKS, r);
				const d = domainOf(v.bars, v.marks, log);
				for (const m of v.marks) {
					const at = shareOf(m.ns, d, log);
					expect(at > 0 && at < 1).toBe(true);
				}
			}
	});
});

describe("axisTicks", () => {
	const label = (v: number) => `${formatDuration(v, { significant: 3 }).short} ${formatDuration(v).unit}`;
	/** Problems with TICKS: a label clipped at an edge, or two that overlap, on the narrowest axis. */
	const problems = (ticks: Tick[]) => {
		const out: string[] = [];
		for (const t of ticks) if (t.at - labelShare(t.label) / 2 < 0 || t.at + labelShare(t.label) / 2 > 1) out.push(`${t.label} clipped at ${t.at}`);
		for (let i = 1; i < ticks.length; i++) {
			const [a, b] = [ticks[i - 1]!, ticks[i]!];
			if (b.at - labelShare(b.label) / 2 < a.at + labelShare(a.label) / 2) out.push(`${a.label} and ${b.label} overlap`);
		}
		const seen = new Set<string>();
		for (const t of ticks) {
			if (seen.has(t.label)) out.push(`${t.label} twice`);
			seen.add(t.label);
		}
		return out;
	};
	test("log across nine decades: a handful of ticks, none clipped or overlapping", () => {
		const d = domainOf([{ lo: 1, hi: 2, count: 1 }, { lo: 1e9, hi: 1.1e9, count: 1 }], [], true);
		const ticks = axisTicks(d, true, label);
		expect(ticks.length).toBeGreaterThanOrEqual(2);
		expect(ticks.length).toBeLessThanOrEqual(6);
		expect(problems(ticks)).toEqual([]);
	});
	test("a tick at the axis's edge is left off rather than clipped", () => {
		// 0 to 1 µs, linear: 0 ns sits on the left edge and 1 µs near the right.
		const d = { lo: 0, hi: 1000 };
		const ticks = axisTicks(d, false, label);
		expect(ticks.some((t) => t.v === 0)).toBe(false);
		expect(ticks.length).toBeGreaterThanOrEqual(2);
		expect(problems(ticks)).toEqual([]);
	});
	test("the request's cell, at every range and scale: at least two ticks, none clipped or overlapping", () => {
		for (const log of [true, false])
			for (const r of ["p99", "p99_9", "max"] as const) {
				const v = viewOf(BARS, MARKS, r);
				const ticks = axisTicks(domainOf(v.bars, v.marks, log), log, label);
				expect(ticks.length).toBeGreaterThanOrEqual(2);
				expect(problems(ticks)).toEqual([]);
			}
	});
	test("a single-bin histogram around 100 ns: no two ticks read the same", () => {
		const ticks = axisTicks(domainOf([{ lo: 100, hi: 101, count: 5 }], [], true), true, label);
		expect(ticks.length).toBeGreaterThanOrEqual(2);
		expect(new Set(ticks.map((t) => t.label)).size).toBe(ticks.length);
		expect(problems(ticks)).toEqual([]);
	});
	test("log from 461 ms to 1.57 s: the edges trim 500 ms and 1.5 s, and round numbers still leave several ticks", () => {
		const ticks = axisTicks({ lo: 461e6, hi: 1.57e9 }, true, label);
		expect(ticks.map((t) => t.label)).toEqual(["600 ms", "800 ms", "1 s", "1.2 s"]);
		expect(problems(ticks)).toEqual([]);
	});
	test("every axis from one to nine decades wide, and every narrow one: none clipped or overlapping", () => {
		for (let l = 0; l < 9; l += 0.0937)
			for (const width of [1.05, 1.5, 10, 1e3, 1e6, 1e9]) {
				for (const log of [true, false]) {
					const ticks = axisTicks(domainOf([{ lo: 10 ** l, hi: 10 ** l * width, count: 1 }], [], log), log, label);
					expect(problems(ticks)).toEqual([]);
					expect(ticks.length).toBeGreaterThanOrEqual(2);
				}
			}
	});
});
