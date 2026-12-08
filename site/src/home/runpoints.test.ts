// src/home/runpoints.ts: a drawer's Runs (its newest points, and the months of Runs its window needs
// beyond them) and each Run's figure for the row; and src/home/groupview.ts's unit cost of a Group
// over every Run. Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { allTimeGroupCost } from "./groupview";
import { inBounds, mergedPoints, monthsNeeded, ofGroup, pointValue, runPoints } from "./runpoints";

type Loose = Record<string, any>;

const at = (day: number) => `2026-${day > 30 ? "12" : "11"}-${String(day > 30 ? day - 30 : day).padStart(2, "0")}T00:00:00Z`;
const point = (day: number, group: string, v = 100 + day): Loose => ({ run: `r${day}`, started_at: at(day), counted: true, group, time_per_repetition_ns: v });
const MONTHS = [
	{ month: "2026-11", url: "https://api.ledgermath.com/v1/series/abc/2026-11.json", oldest_run_started_at: at(1), newest_run_started_at: at(30) },
	{ month: "2026-12", url: "https://api.ledgermath.com/v1/series/abc/2026-12.json", oldest_run_started_at: at(31), newest_run_started_at: at(38) },
];
/** A Series that went A → B → A: 38 Runs, its newest points the last 6 (December's 33rd to 38th day). */
const all = Array.from({ length: 38 }, (_, i) => point(i + 1, i < 10 ? "A" : i < 20 ? "B" : "A"));
const FILE: Loose = { runs: 38, months: MONTHS, derivations: { runs_v1: { newest_points: all.slice(-6) } } };
const monthFile = (m: string, ps: Loose[]) => ({ month: m, derivations: { runs_v1: { points: ps } } });
const NOV = monthFile("2026-11", all.slice(0, 30));
const DEC = monthFile("2026-12", all.slice(30));

describe("monthsNeeded", () => {
	test("is each month holding a Run older than the newest points that overlaps the window, by the address the file gives", () => {
		expect(monthsNeeded(FILE, "runs_v1", null)).toEqual([MONTHS[0]!.url, MONTHS[1]!.url]);
		expect(monthsNeeded(FILE, "runs_v1", { start: at(25), end: at(38) })).toEqual([MONTHS[0]!.url, MONTHS[1]!.url]);
		expect(monthsNeeded(FILE, "runs_v1", { start: at(31), end: at(38) })).toEqual([MONTHS[1]!.url]);
	});
	test("is none when the newest points are every Run, or the window starts after the oldest of them", () => {
		expect(monthsNeeded({ ...FILE, runs: 6 }, "runs_v1", null)).toEqual([]);
		expect(monthsNeeded({ ...FILE, months: [MONTHS[0]] }, "runs_v1", { start: at(33), end: at(38) })).toEqual([]);
		expect(monthsNeeded({ runs: 38, derivations: {} }, "runs_v1", null)).toEqual([]);
	});
});

describe("mergedPoints", () => {
	test("gives every Run of the newest points and the months once, oldest first", () => {
		const merged = mergedPoints(FILE, "runs_v1", [DEC, NOV]);
		expect(merged.map((p) => p.run)).toEqual(all.map((p) => p.run));
		expect(mergedPoints(FILE, "runs_v1", [null, undefined]).map((p) => p.run)).toEqual(all.slice(-6).map((p) => p.run));
	});
	test("in a window that reaches back, the Runs it holds; a Group's are its Runs wherever they fall (A → B → A)", () => {
		const merged = inBounds(mergedPoints(FILE, "runs_v1", [NOV, DEC]), { start: at(5), end: at(38) });
		expect(merged.length).toBe(34);
		const a = ofGroup(runPoints(merged, { method: "runs_v1" }, {}), "A");
		expect(a.length).toBe(24);
		expect(a.every((p) => p.group === "A")).toBe(true);
		expect(ofGroup(runPoints(merged, { method: "runs_v1" }, {}), "B").map((p) => p.group)).toEqual(Array(10).fill("B"));
	});
});

describe("pointValue", () => {
	test("is runs v1's time per repetition, ops v1's own P50 of the row's metric, and a requests Method's own P50 of the total; null for a Run not counted", () => {
		expect(pointValue({ counted: true, time_per_repetition_ns: 5 }, { method: "runs_v1" }, {})).toBe(5);
		const ops = { counted: true, metrics: { get_latency: { p50_ns: 9 }, put_latency: { p50_ns: 7 } } };
		expect(pointValue(ops, { method: "ops_v1" }, { metric: "put_latency" })).toBe(7);
		expect(pointValue(ops, { method: "ops_v1" }, {})).toBe(9);
		expect(pointValue({ counted: true, succeeded: 50, phases: { total: { p50: 3 } } }, { method: "requests_v2" }, {})).toBe(3);
		expect(pointValue({ counted: true, succeeded: 0, phases: { total: { p50: 3 } } }, { method: "requests_v1" }, {})).toBeNull();
		expect(pointValue({ counted: false, time_per_repetition_ns: 5 }, { method: "runs_v1" }, {})).toBeNull();
	});
});

describe("allTimeGroupCost", () => {
	const d = { windows: { "365d": { by_group: { A: { counted_runs: 6 }, B: { counted_runs: 3 } } }, "30d": { by_group: { B: { counted_runs: 2 } } } } };
	const econ = { group_id: "B", group_run_count: 4, ratios: { usd_per_gb_s: { covered: true, value: 0.5 } }, windows: { "365d": { by_group: { A: { figures: { usd_per_gb_s: 0.7 } }, B: { figures: { usd_per_gb_s: 0.6 } } } }, "30d": { by_group: { B: { figures: { usd_per_gb_s: 0.4 } } } } } };
	test("is the ratio when economics v1 derived it from the Group over the same Runs", () => {
		expect(allTimeGroupCost(d, econ, "B", { counted_runs: 4 }, "usd_per_gb_s")).toBe(0.5);
	});
	test("else the Group's figure in the longest window that holds every one of its Runs", () => {
		expect(allTimeGroupCost(d, econ, "A", { counted_runs: 6 }, "usd_per_gb_s")).toBe(0.7);
	});
	test("else none: no window holds the same Runs", () => {
		expect(allTimeGroupCost(d, econ, "A", { counted_runs: 9 }, "usd_per_gb_s")).toBeNull();
		expect(allTimeGroupCost(d, { ...econ, group_run_count: 5 }, "B", { counted_runs: 4 }, "usd_per_gb_s")).toBeNull();
		expect(allTimeGroupCost(d, undefined, "A", { counted_runs: 6 }, "usd_per_gb_s")).toBeNull();
	});
});
