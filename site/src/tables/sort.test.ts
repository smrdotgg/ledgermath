import { describe, expect, test } from "bun:test";
import { compareValues, flip, grouped, isMissing, nextOrder, type Order, runsSortValue, sortRows, type SortValue, leadingFigure, textSortValues } from "./sort";

type Row = { name: string; v: SortValue };
const rows: Row[] = [
	{ name: "a", v: 3 },
	{ name: "b", v: null },
	{ name: "c", v: 1 },
	{ name: "d", v: 3 },
	{ name: "e", v: Number.NaN },
	{ name: "f", v: 2 },
	{ name: "g", v: undefined },
	{ name: "h", v: Number.POSITIVE_INFINITY },
];
const names = (order: Order<"v"> | null) => sortRows(rows, order, (r) => r.v).map((r) => r.name);

describe("a click on a head", () => {
	test("sorts by its column in its first direction, and a second click turns it round", () => {
		expect(nextOrder(null, "p50", "ascending")).toEqual({ key: "p50", dir: "ascending" });
		expect(nextOrder(null, "rate", "descending")).toEqual({ key: "rate", dir: "descending" });
		expect(nextOrder({ key: "p50", dir: "ascending" }, "p50", "ascending")).toEqual({ key: "p50", dir: "descending" });
		expect(nextOrder({ key: "p50", dir: "descending" }, "p50", "ascending")).toEqual({ key: "p50", dir: "ascending" });
	});
	test("on another column sorts by that one in its own first direction, whichever way the last one ran", () => {
		expect(nextOrder({ key: "p50", dir: "descending" }, "rate", "descending")).toEqual({ key: "rate", dir: "descending" });
		expect(nextOrder({ key: "rate", dir: "ascending" }, "p50", "ascending")).toEqual({ key: "p50", dir: "ascending" });
	});
	test("flip", () => {
		expect(flip("ascending")).toBe("descending");
		expect(flip("descending")).toBe("ascending");
	});
});

describe("the rows in an order", () => {
	test("with no order, the rows' own (a copy)", () => {
		const out = sortRows(rows, null, (r) => r.v);
		expect(out).toEqual(rows);
		expect(out).not.toBe(rows);
	});
	test("a dash (null, undefined, a number that is not finite) last both ways, in the rows' own order", () => {
		expect(names({ key: "v", dir: "ascending" })).toEqual(["c", "f", "a", "d", "b", "e", "g", "h"]);
		expect(names({ key: "v", dir: "descending" })).toEqual(["a", "d", "f", "c", "b", "e", "g", "h"]);
	});
	test("ties keep the rows' own order both ways", () => {
		const asc = names({ key: "v", dir: "ascending" });
		const desc = names({ key: "v", dir: "descending" });
		expect(asc.indexOf("a")).toBeLessThan(asc.indexOf("d"));
		expect(desc.indexOf("a")).toBeLessThan(desc.indexOf("d"));
	});
	test("words in the reader's order; numbers by size, not as words", () => {
		const words = [{ w: "c8i.2xlarge" }, { w: "C6i" }, { w: "a1" }, { w: "" }];
		expect(sortRows(words, { key: "w", dir: "ascending" }, (r) => r.w).map((r) => r.w)).toEqual(["", "a1", "C6i", "c8i.2xlarge"]);
		const nums = [{ n: 10 }, { n: 9 }, { n: 100 }];
		expect(sortRows(nums, { key: "n", dir: "ascending" }, (r) => r.n).map((r) => r.n)).toEqual([9, 10, 100]);
	});
	test("zero is a figure, not a dash", () => {
		expect(isMissing(0)).toBe(false);
		expect(isMissing("")).toBe(false);
		expect(isMissing(null)).toBe(true);
		expect(isMissing(undefined)).toBe(true);
		expect(isMissing(Number.NaN)).toBe(true);
		expect(isMissing(Number.NEGATIVE_INFINITY)).toBe(true);
		const zero = [{ v: 1 }, { v: null }, { v: 0 }];
		expect(sortRows(zero, { key: "v", dir: "ascending" }, (r) => r.v).map((r) => r.v)).toEqual([0, 1, null]);
	});
	test("compareValues", () => {
		expect(compareValues(1, 2)).toBeLessThan(0);
		expect(compareValues(2, 1)).toBeGreaterThan(0);
		expect(compareValues("a", "b")).toBeLessThan(0);
		expect(compareValues(3, 3)).toBe(0);
	});
	test("does not change the rows given", () => {
		const before = rows.map((r) => r.name).join();
		names({ key: "v", dir: "descending" });
		expect(rows.map((r) => r.name).join()).toBe(before);
	});
});

describe("a Runs cell", () => {
	test("sorts by its counted Runs, then fewer failed first, never past another count", () => {
		expect(runsSortValue(6, 0)).toBe(6);
		expect(runsSortValue(6, 83)).toBeLessThan(runsSortValue(6, 1));
		expect(runsSortValue(6, 1)).toBeLessThan(runsSortValue(6, 0));
		expect(runsSortValue(6, 1_000_000)).toBeGreaterThan(runsSortValue(5, 0));
	});
});

describe("figures in different units", () => {
	// A unit cost per GB/s-hour and one per million requests: never interleaved, whichever the direction.
	const costs = [
		{ name: "req-cheap", v: grouped("/1M req", 0.4) },
		{ name: "gbs-mid", v: grouped("/GB/s·h", 0.2) },
		{ name: "req-dear", v: grouped("/1M req", 5) },
		{ name: "none", v: grouped("/GB/s·h", null) },
		{ name: "gbs-cheap", v: grouped("/GB/s·h", 0.01) },
		{ name: "gbs-dear", v: grouped("/GB/s·h", 3) },
		{ name: "dash", v: null },
	];
	const order = (dir: "ascending" | "descending") => sortRows(costs, { key: "v", dir }, (r) => r.v).map((r) => r.name);
	test("sort within their unit, the units in the order the rows first show them, both ways, dashes last", () => {
		expect(order("ascending")).toEqual(["req-cheap", "req-dear", "gbs-cheap", "gbs-mid", "gbs-dear", "none", "dash"]);
		expect(order("descending")).toEqual(["req-dear", "req-cheap", "gbs-dear", "gbs-mid", "gbs-cheap", "none", "dash"]);
	});
	test("a figure of a unit with no number is a dash, and so is one that is not finite", () => {
		expect(isMissing(grouped("/1M req", null))).toBe(true);
		expect(isMissing(grouped("/1M req", Number.POSITIVE_INFINITY))).toBe(true);
		expect(isMissing(grouped("/1M req", 0))).toBe(false);
	});
	test("a unit whose every figure is a dash takes no place among the units", () => {
		const rows = [{ v: grouped("a", null) }, { v: grouped("b", 2) }, { v: grouped("b", 1) }];
		expect(sortRows(rows, { key: "v", dir: "ascending" }, (r) => r.v).map((r) => r.v.by)).toEqual([1, 2, null]);
	});
});

describe("a column written as words (the documentation's tables)", () => {
	const g = grouped;
	test("by the figure each cell starts with, when every cell that is not a dash starts with one", () => {
		expect(textSortValues(["15.1%", "4.6%", "−0.5%", "0.0%"])).toEqual([g("%", 15.1), g("%", 4.6), g("%", -0.5), g("%", 0)]);
		expect(textSortValues(["about 141,000", "about 184,000"])).toEqual([g("", 141000), g("", 184000)]);
		expect(textSortValues(["57, from 2026-11-11", "58, from 2026-11-11"])).toEqual([g("", 57), g("", 58)]);
		expect(textSortValues(["1: 166,612 ns", "none"])).toEqual([g("", 1), null]);
		expect(textSortValues(["9.88", "", "137.12"])).toEqual([g("", 9.88), null, g("", 137.12)]);
	});
	test("a time of day by its hours and minutes, not its hour alone", () => {
		expect(leadingFigure("04:50, 10:50")).toEqual({ unit: "time of day", value: 290 });
		const boots = ["04:10, 10:10", "04:50, 10:50", "01:40, 13:40", "04:30, 10:30", "04:20", "23:05"];
		const rows = boots.map((b, i) => ({ b, v: textSortValues(boots)[i] }));
		const order = (dir: "ascending" | "descending") => sortRows(rows, { key: "v", dir }, (r) => r.v).map((r) => r.b);
		expect(order("ascending")).toEqual(["01:40, 13:40", "04:10, 10:10", "04:20", "04:30, 10:30", "04:50, 10:50", "23:05"]);
		expect(order("descending")).toEqual(["23:05", "04:50, 10:50", "04:30, 10:30", "04:20", "04:10, 10:10", "01:40, 13:40"]);
	});
	test("a measurement in its unit's base, ranges by their first figure, and times, rates and IOPS never compared with each other", () => {
		expect(leadingFigure("582.6 µs a read, 0.16% between samples")).toEqual({ unit: "time", value: 582600 });
		expect(leadingFigure("582.6 and 582.9 µs (two Runs), 0.15%")).toEqual({ unit: "time", value: 582600 });
		expect(leadingFigure("1054 to 1094 MiB/s (7.14 to 7.41 µs a read)")).toEqual({ unit: "rate", value: 1054 * 1048576 });
		expect(leadingFigure("199,996 IOPS (5.0001 µs)")).toEqual({ unit: "IOPS", value: 199996 });
		expect(leadingFigure("15 (26%): 140,995 to 141,152 ns")).toEqual({ unit: "", value: 15 });
		expect(leadingFigure("12 total")).toEqual({ unit: "", value: 12 });
		expect(leadingFigure("root volume")).toBeNull();
		// disk_read_io_uring's i4i.2xlarge column: two rates and two IOPS, a microsecond figure in each.
		const cells = ["125.0 MiB/s (249.9 µs a completion)", "3000 IOPS (333.3 µs)", "1356.3 MiB/s (1.42 GB/s; 23.04 µs)", "199,996 IOPS (5.0001 µs)", ""];
		const rows = cells.map((c, i) => ({ c, v: textSortValues(cells)[i] }));
		const order = (dir: "ascending" | "descending") => sortRows(rows, { key: "v", dir }, (r) => r.v).map((r) => r.c.split(" ")[0]);
		expect(order("ascending")).toEqual(["125.0", "1356.3", "3000", "199,996", ""]);
		expect(order("descending")).toEqual(["1356.3", "125.0", "199,996", "3000", ""]);
		// A time written in µs and one in ms compare as times.
		expect(textSortValues(["1.47 µs a write", "913.5 µs", "1.2 ms"]).map((v) => (v as { by: number }).by)).toEqual([1470, 913500, 1200000]);
	});
	test("else by its words, a dash still a dash", () => {
		expect(textSortValues(["m5.large", "c8i.2xlarge", "—"])).toEqual(["m5.large", "c8i.2xlarge", null]);
		expect(textSortValues(["12 GB", "Intel Ice Lake"])).toEqual(["12 GB", "Intel Ice Lake"]);
	});
});
