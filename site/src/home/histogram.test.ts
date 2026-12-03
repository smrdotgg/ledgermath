// src/home/histogram.ts: where a histogram's range (P99, P99.9, Max) cuts its axis, what that
// leaves drawn and left off, and ticks that stay readable on a narrow axis. Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { formatDuration } from "../data";
import { axisTicks, type Bar, barsOf, clip, cutOf, decadeTicks, domainOf, labelShare, linearTicks, logTicks, type Mark, range, rangesOf, setRange, shareOf, type Tick, viewOf } from "./histogram";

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
	test("Max until chosen; a choice holds for every reader of it", () => {
		expect(range()).toBe("max");
		setRange("p99");
		expect(range()).toBe("p99");
		setRange("max");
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
