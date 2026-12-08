// The windows of a layout 4 tree as the site reads them (./windows.ts): which windows there are and
// the one the site opens on, each window's Series and figures, the flags beside a P50, and what a
// drawer makes of a Series' Groups in a window (src/home/groupview.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERATED_AT, layout4SeriesFile, picks, writeLayout4Tree } from "../../fixtures/layout4";
import { factsChanged, factsChangedAcross, windowView } from "../home/groupview";
import { trimSeries } from "./drawers";
import { siteData } from "./index";
import type { TimetableCell } from "./timetable";
import { readTree } from "./tree";
import { findingsBySeries, flagsOf, overlaps, rowFlags, treeFlags, windowedTree, windowInfo, windowOfValue, windowTitle } from "./windows";

type Loose = Record<string, any>;

const work = mkdtempSync(join(tmpdir(), "site-windows-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const l3 = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const l4 = readTree(writeLayout4Tree(join(work, "l4")));
const pick = picks(l4.seriesList.series);

describe("windowInfo", () => {
	test("a tree without window catalogs: every Run alone, and the site opens on it", () => {
		expect(windowInfo(l3)).toEqual({ default: "all", available: ["all"], bounds: { all: null }, generatedAt: null });
	});

	test("a layout 4 tree: its four windows and every Run, opening on 30 days, each window ending at the catalogs' generated_at", () => {
		const info = windowInfo(l4);
		expect(info.default).toBe("30d");
		expect(info.available).toEqual(["1d", "7d", "30d", "365d", "all"]);
		expect(info.generatedAt).toBe(GENERATED_AT);
		for (const w of ["1d", "7d", "30d", "365d"] as const) expect(info.bounds[w]!.end).toBe(GENERATED_AT);
		expect(Date.parse(info.bounds["30d"]!.end!) - Date.parse(info.bounds["30d"]!.start!)).toBe(30 * 86_400_000);
		expect(windowTitle(info, "30d")).toMatch(/^Runs that started in the last 30 days: 2026-10-20 to 2026-11-19$/);
		expect(windowTitle(info, "all")).toBe("Every Run");
	});

	test("an address names a window only when the tree gives it", () => {
		expect(windowOfValue("7d", windowInfo(l4))).toBe("7d");
		expect(windowOfValue("7d", windowInfo(l3))).toBeNull();
		expect(windowOfValue("90d", windowInfo(l4))).toBeNull();
		expect(windowOfValue(null, windowInfo(l4))).toBeNull();
	});
});

describe("overlaps", () => {
	const bounds = { start: "2026-11-01T00:00:00Z", end: "2026-11-30T00:00:00Z" };
	test("a span overlaps a window when it starts before its end and ends after its start, both inclusive", () => {
		expect(overlaps({ started_at: "2026-10-01T00:00:00Z", ended_at: "2026-11-01T00:00:00Z" }, bounds)).toBe(true);
		expect(overlaps({ started_at: "2026-11-30T00:00:00Z", ended_at: "2026-12-05T00:00:00Z" }, bounds)).toBe(true);
		expect(overlaps({ started_at: "2026-10-01T00:00:00Z", ended_at: "2026-10-31T23:59:59Z" }, bounds)).toBe(false);
		expect(overlaps({ started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z" }, bounds)).toBe(false);
	});
	test("every span overlaps every Run, and a span without dates every window", () => {
		expect(overlaps({ started_at: "2020-01-01T00:00:00Z", ended_at: "2020-01-02T00:00:00Z" }, null)).toBe(true);
		expect(overlaps({}, bounds)).toBe(true);
	});
});

describe("windowedTree", () => {
	test("every Run: the tree's rows as they are, with their flags", () => {
		const all = windowedTree(l3, "all");
		expect(all.seriesList.series.map((r) => r.runs)).toEqual(l3.seriesList.series.map((r) => r.runs));
	});

	test("a window: each row's Runs and figures the catalog's, and no row of a Series with no Run in it", () => {
		const cat = l4.windows!["1d"]!;
		const one = windowedTree(l4, "1d");
		const ran = cat.series.filter((s) => s.runs > 0).map((s) => s.id);
		expect(one.seriesList.series.map((r) => r.id).sort()).toEqual(ran.sort());
		const step = one.seriesList.series.find((r) => r.id === pick.step.id)!;
		const want = (cat.series.find((s) => s.id === pick.step.id)!.derivations as Loose).runs_v1;
		expect((step.derivations.runs_v1 as Loose).percentiles.time_per_repetition_ns.p50).toBe(want.percentiles.time_per_repetition_ns.p50);
		expect(step.runs).toBe(1);
		// The window's figures reach the timetable unchanged.
		const cell = siteData(one).timetable.flatMap((row) => row.cells).find((c): c is TimetableCell => !!c && "id" in c && c.id === pick.step.id);
		expect(cell?.p50).toBe(want.percentiles.time_per_repetition_ns.p50);
	});

	test("refuses a window the tree holds no catalog of", () => {
		expect(() => windowedTree(l3, "30d")).toThrow(/no catalog of the 30d window/);
	});
});

describe("the flags beside a P50", () => {
	const in30 = treeFlags(l4, "30d");
	test("a cloud step: one Step flag with its change, of its Group and finding", () => {
		const [flag, ...rest] = in30.get(pick.step.id)!;
		expect(flag).toMatchObject({ k: "step", t: "Step +31%", f: "bbbbbbbbbbb1", g: "A" });
		expect(flag!.h).toContain("Cloud step, group A (high)");
		expect(rest).toEqual([]);
	});
	test("a transient spike, a shift and a drift: each its own flag", () => {
		expect(in30.get(pick.spike.id)![0]).toMatchObject({ k: "spike", t: "Spike" });
		expect(in30.get(pick.shift.id)![0]).toMatchObject({ k: "shift", t: "Shift" });
		expect(in30.get(pick.drift.id)![0]).toMatchObject({ k: "drift", t: "Drift" });
	});
	test("levels no fact tells apart: Bimodal, with each level's median and share in its title", () => {
		const modes = in30.get(pick.modes.id)!.find((f) => f.k === "modes")!;
		expect(modes.t).toBe("Bimodal");
		expect(modes.h).toMatch(/\(60%, 9 Runs\) vs .* \(40%, 6 Runs\)/);
	});
	test("no finding but more than one Group: a quiet groups flag; one Group: none", () => {
		expect(flagsOf([], ["A", "B"], "the last 30 days")).toEqual([
			{ k: "groups", t: "2 groups", h: expect.stringContaining("2 groups of Runs in the last 30 days (A, B)"), n: ["A", "B"] },
		]);
		expect(flagsOf([], ["A"], "the last 30 days")).toEqual([]);
	});
	test("one escalated flag at most, the most telling, naming the others in its title; no groups flag beside it", () => {
		const step = { id: "s", kind: "cloud_step", group: "A", pct_change: 25, ended_at: "2026-11-02" };
		const drift = { id: "d", kind: "cloud_drift", group: "A", ended_at: "2026-11-03" };
		const flags = flagsOf([drift, step], ["A", "B"], "the last 7 days");
		expect(flags.map((f) => f.k)).toEqual(["step"]);
		expect(flags[0]!.h).toContain("Also in the last 7 days: Drift.");
	});
	test("a finding outside the window flags nothing: the old step shows in 365 days and every Run alone", () => {
		expect(in30.get(pick.old.id)?.some((f) => f.k === "step") ?? false).toBe(false);
		expect(treeFlags(l4, "365d").get(pick.old.id)![0]!.k).toBe("step");
		expect(treeFlags(l4, "all").get(pick.old.id)![0]!.k).toBe("step");
	});
	test("best value flags no P50, and a list of findings v1 flags nothing", () => {
		expect(findingsBySeries(l4.findings, null).has(pick.value.id)).toBe(false);
		expect(findingsBySeries({ ...l4.findings!, schema: "ledgermath.api.findings/1" } as never, null).size).toBe(0);
	});
	test("each row of a window's tree carries its flags", () => {
		const row = windowedTree(l4, "30d").seriesList.series.find((r) => r.id === pick.step.id)!;
		expect(rowFlags(row)).toEqual(in30.get(pick.step.id));
	});
});

describe("a drawer's window × Group view", () => {
	const findings = (l4.findings!.findings as Loose[]).filter((f) => f.series_id === pick.step.id);
	const index = l4.seriesList.series.indexOf(pick.step);
	const file = trimSeries(layout4SeriesFile(pick.step, index, pick.step.id, findings));
	const cell = { method: "runs_v1" } as TimetableCell;
	const row = { metric: undefined, cost: null } as never;

	test("A → B → A: two Groups, A's Runs from either side of B one Group", () => {
		const points = (file.derivations.runs_v1.newest_points as Loose[]).map((p) => p.group);
		expect(points).toEqual(["A", "A", "B", "B", "A", "A"]);
		const v = windowView(file, cell, row, "30d");
		expect(v.groups.map((g) => g.id)).toEqual(["A", "B"]);
		expect(v.groups[0]!.figures.runs).toBe(4);
		expect(v.groups[1]!.figures.runs).toBe(2);
	});
	test("each Group says the split facts that changed from the one before it; Provenance names them all", () => {
		const v = windowView(file, cell, row, "30d");
		expect(v.groups[0]!.changed).toBeNull();
		expect(v.groups[1]!.changed).toEqual(["binary", "runner"]);
		expect(factsChangedAcross(file.derivations.runs_v1.groups)).toEqual(["binary", "runner"]);
		expect(factsChanged({ kernel: "a", binary: "x" }, { kernel: "b", binary: "x", zz: 1 })).toEqual(["kernel", "zz"]);
	});
	test("each Group's figures are the window's by_group, the window's total its own", () => {
		const v = windowView(file, cell, row, "30d");
		const w = file.derivations.runs_v1.windows["30d"];
		expect(v.total.p50).toBe(w.percentiles.time_per_repetition_ns.p50);
		expect(v.groups[1]!.figures.p50).toBe(w.by_group.B.percentiles.time_per_repetition_ns.p50);
		expect(v.bounds).toEqual({ start: w.start, end: w.end });
	});
	test("the findings that overlap the window, and only those", () => {
		expect(windowView(file, cell, row, "30d").findings.map((f) => f.kind)).toEqual(["cloud_step"]);
		const old = l4.seriesList.series.indexOf(pick.old);
		const oldFile = trimSeries(layout4SeriesFile(pick.old, old, pick.step.id, (l4.findings!.findings as Loose[]).filter((f) => f.series_id === pick.old.id)));
		expect(windowView(oldFile, cell, row, "30d").findings).toEqual([]);
		expect(windowView(oldFile, cell, row, "365d").findings.map((f) => f.kind)).toEqual(["cloud_step"]);
		expect(windowView(oldFile, cell, row, "all").findings.map((f) => f.kind)).toEqual(["cloud_step"]);
	});
	test("every Run: the Method's Groups of every Run", () => {
		const v = windowView(file, cell, row, "all");
		expect(v.bounds).toBeNull();
		expect(v.groups.map((g) => g.id)).toEqual(file.derivations.runs_v1.groups.map((g: Loose) => g.id));
	});
});
