// What Code & config (./Provenance.tsx) says of a cost in the drawer's window (./groupview.ts,
// priceMath), on a layout 4 tree (fixtures/layout4.ts: economics v1 made up): a per-core formula
// only where the window's cost is per physical core; in a window of mixed CPU topologies (m5.large's
// SHA-256 in 7 and 30 days) the whole box's formula and the API's reason, never the per-core
// formula of every Run.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIXED_TOPOLOGY, writeLayout4Tree } from "../../fixtures/layout4";
import { trimSeries } from "../data/drawers";
import { readTree, treePath } from "../data/tree";
import type { TimetableCell } from "../data";
import { basisCostSaid, basisCostText } from "./format";
import { priceMath, windowView } from "./groupview";

type Loose = Record<string, any>;

const work = mkdtempSync(join(tmpdir(), "site-pricemath-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const dir = writeLayout4Tree(join(work, "l4"));
const l4 = readTree(dir);
const hashOn = (type: string) => l4.seriesList.series.find((r) => r.benchmark === "hash" && r.target.instance_type === type && r.params.algorithm === "sha256")!;
const fileOf = (type: string): Loose => {
	const row = hashOn(type);
	return JSON.parse(readFileSync(join(dir, treePath(row.url, l4.base, { file: "test", path: row.id })), "utf8"));
};
const KEY = "compute_usd_per_1m_ops" as const;

describe("Code & config's price in the drawer's window", () => {
	// The API's whole file, and the drawers pack's (window formulas left out).
	for (const [which, file] of [
		["the API's Series file", fileOf("m5.large")],
		["the drawers pack's", trimSeries(fileOf("m5.large"))],
	] as const) {
		describe(`m5.large SHA-256, ${which}`, () => {
			const econ = file.derivations.economics_v1 as Loose;
			const allCore = econ.per_physical_core.compute_usd_per_1m_ops;

			test("every Run: the per-core formula, then the whole box's, and the summary per core", () => {
				const p = priceMath(file, KEY, "all");
				expect(p.lines.map((l) => l.label)).toEqual(["Price per physical core", "Price, whole box"]);
				expect(p.lines[0]!.formula).toBe(allCore.formula);
				expect(p.cost).toEqual({ value: allCore.value, basis: "core" });
				expect(p.why).toBeNull();
			});

			for (const w of ["7d", "30d"] as const) {
				test(`${w}, mixed CPU topologies: no per-core formula, the whole box's formula of every Run, and the API's reason`, () => {
					const p = priceMath(file, KEY, w);
					expect(p.lines.map((l) => l.label)).toEqual(["Price, whole box (every Run)"]);
					expect(p.lines.some((l) => l.label.startsWith("Price per physical core"))).toBe(false);
					expect(p.lines.some((l) => l.formula === allCore.formula)).toBe(false);
					expect(p.cost?.basis).toBe("box");
					expect(p.why).toBe(MIXED_TOPOLOGY);
				});
			}

			test("1d and 365d, one topology: the per-core formula, labelled as of every Run", () => {
				for (const w of ["1d", "365d"] as const) {
					if (!econ.windows?.[w]) continue;
					const p = priceMath(file, KEY, w);
					expect(p.lines.map((l) => l.label)).toEqual(["Price per physical core (every Run)", "Price, whole box (every Run)"]);
					expect(p.cost?.basis).toBe("core");
					expect(p.why).toBeNull();
				}
			});
		});
	}

	test("a window written before the bases: whole box, and why", () => {
		const file = structuredClone(fileOf("m5.large"));
		const w = file.derivations.economics_v1.windows["365d"];
		delete w.per_physical_core;
		delete w.per_vcpu;
		delete w.cpu;
		const p = priceMath(file, KEY, "365d");
		expect(p.lines.map((l) => l.label)).toEqual(["Price, whole box (every Run)"]);
		expect(p.why).toBe("this window's figures give none");
	});

	test("a Series not priced per core (legacy economics on c6i.8xlarge): one plain price line, no reason", () => {
		const p = priceMath(fileOf("c6i.8xlarge"), KEY, "7d");
		expect(p.single).toBe(false);
		expect(p.lines.map((l) => l.label)).toEqual(["Price (every Run)"]);
		expect(p.why).toBeNull();
	});
});

describe("the Groups strip of a single-threaded CPU Series (Groups.tsx, FigureLine)", () => {
	const file = trimSeries(fileOf("c8i.2xlarge"));
	const cell = { method: "runs_v1", core: { core: 1, vcpu: 0.5, box: 4, cpu: null } } as unknown as TimetableCell;
	const row = { metric: undefined, cost: KEY } as const;

	test("a Group's cost is the whole box's, and says so in sight; the window's total beside it is per core", () => {
		const v = windowView(file, cell, row, "all");
		expect(v.total.basis).toBe("core");
		expect(basisCostText(basisCostSaid(KEY, v.total.cost!, v.total.basis, true))).toEndWith("/1M ops·core");
		const priced = v.groups.filter((g) => g.figures.cost !== null);
		expect(priced.length).toBeGreaterThan(0);
		for (const g of priced) {
			expect(g.figures.basis).toBe("box");
			const said = basisCostSaid(KEY, g.figures.cost!, g.figures.basis, cell.core !== undefined);
			expect(basisCostText(said)).toMatch(/^\$[\d.]+ \/1M ops whole box$/);
		}
	});
});
