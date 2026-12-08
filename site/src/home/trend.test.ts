// src/home/trend.ts: the Over time chart's lines (which Runs each machine's line draws) and the axes
// they share. Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { ofGroup, type RunPoint } from "./runpoints";
import { machineLines, pathOf, plotOf } from "./trend";

const DAY = 86_400_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const run = (i: number, v: number, group: string | null, step = DAY): RunPoint => {
	const at = T0 + i * step;
	return { at, started: new Date(at).toISOString(), v, group };
};
/** A Series that went A → B → A: 30 Runs, B's ten twice as slow. */
const ABA = Array.from({ length: 30 }, (_, i) => run(i, i >= 10 && i < 20 ? 200 : 100, i >= 10 && i < 20 ? "B" : "A"));
/** Another machine's Series, with Groups of its own. */
const OTHER = Array.from({ length: 30 }, (_, i) => run(i, 50, i < 15 ? "A" : "B"));

describe("machineLines: what All machines draws", () => {
	const machines = ["m6i.large", "c7g.large"];
	const files = [{ id: "inspected" }, { id: "other" }];
	const pointsOf = (f: { id: string }) => (f.id === "other" ? OTHER : ABA);

	test("draws the inspected machine's Runs of the Group picked alone, as the chart of it alone does", () => {
		const lines = machineLines(machines, files, 0, ABA, "A", pointsOf);
		const inspected = lines.find((l) => l.selected)!;
		expect(inspected.index).toBe(0);
		expect(inspected.points).toEqual(ofGroup(ABA, "A"));
		expect(inspected.points.some((p) => p.group === "B")).toBe(false);
		// The axes leave out Group B's slower Runs too.
		expect(plotOf(lines.map((l) => l.points), { all: true, median: null, scale: "linear" })!.raw.hi).toBe(100);
	});

	test("draws another machine's every Run (its Groups are its own), and the inspected one's last", () => {
		const lines = machineLines(machines, files, 0, ABA, "A", pointsOf);
		expect(lines.map((l) => l.index)).toEqual([1, 0]);
		expect(lines[0]!.points).toEqual(OTHER);
		expect(machineLines(machines, files, 0, ABA, null, pointsOf)[1]!.points).toEqual(ABA);
	});

	test("skips a machine whose file is not held, or whose line has no Run", () => {
		expect(machineLines(machines, [null, files[1]!], 0, ABA, "A", pointsOf).map((l) => l.index)).toEqual([1]);
		expect(machineLines(machines, files, 0, ABA, "C", pointsOf).map((l) => l.index)).toEqual([1]);
	});
});

describe("plotOf: the axes", () => {
	test("is null without a Run", () => {
		expect(plotOf([], { all: false, median: null, scale: "auto" })).toBeNull();
		expect(plotOf([[], []], { all: true, median: null, scale: "auto" })).toBeNull();
	});

	test("one machine: time runs oldest to newest; the y-axis reaches 15% either side of the median", () => {
		const p = plotOf([ABA], { all: false, median: 100, scale: "auto" })!;
		expect(p.time.min).toBe(ABA[0]!);
		expect(p.time.max).toBe(ABA[29]!);
		expect(p.x(ABA[0]!.at)).toBe(0);
		expect(p.x(ABA[29]!.at)).toBe(1);
		expect(p.domain).toEqual({ lo: 85, hi: 200 });
		expect(p.log).toBe(false);
		expect(p.y(200)).toBe(0);
		expect(p.y(85)).toBe(1);
	});

	test("one Run sits in the middle of the time axis", () => {
		const p = plotOf([[ABA[0]!]], { all: false, median: null, scale: "auto" })!;
		expect(p.x(ABA[0]!.at)).toBe(0.5);
	});

	test("all machines: log when they span 3× or more, unless the reader picked linear", () => {
		expect(plotOf([ABA, OTHER], { all: true, median: null, scale: "auto" })!.log).toBe(true);
		expect(plotOf([ABA, OTHER], { all: true, median: null, scale: "linear" })!.log).toBe(false);
		expect(plotOf([ABA], { all: true, median: null, scale: "auto" })!.log).toBe(false);
		expect(plotOf([ABA], { all: true, median: null, scale: "log" })!.log).toBe(true);
	});
});

describe("a year of Runs", () => {
	test("1,460 dots (365 days, 4 Runs a day) are placed in well under 100 ms: the axes once, each dot in constant time", () => {
		const year = Array.from({ length: 365 * 4 }, (_, i) => run(i, 100 + (i % 7), i < 700 ? "A" : "B", DAY / 4));
		const other = year.map((p) => ({ ...p, v: p.v * 4 }));
		const started = performance.now();
		const lines = machineLines(["a", "b"], [year, other], 0, year, null, (f) => f);
		for (const all of [false, true]) {
			const plot = plotOf(all ? lines.map((l) => l.points) : [year], { all, median: null, scale: "auto" })!;
			for (const l of lines) pathOf(l.points, plot, 1000, 100);
			let sum = 0;
			for (const l of lines) for (const p of l.points) sum += plot.x(p.at) + plot.y(p.v);
			expect(Number.isFinite(sum)).toBe(true);
		}
		const took = performance.now() - started;
		expect(took).toBeLessThan(100);
	});
});
