// The scratchpad's catalog (./catalog.ts) on a layout 4 tree (fixtures/layout4.ts: economics v1
// made up): box time of a single-threaded CPU operation the API prices per physical core costs one
// core's hourly price (per_physical_core's usd_per_hour), never the whole box's.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeLayout4Tree } from "../../fixtures/layout4";
import { siteData } from "../data";
import { readTree } from "../data/tree";
import { mathCatalog } from "./catalog";
import { rowResult } from "./math";

type Loose = Record<string, any>;

const work = mkdtempSync(join(tmpdir(), "site-math-catalog-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const l4 = readTree(writeLayout4Tree(join(work, "l4")));
const data = siteData(l4);
const GIB = 2 ** 30;

describe("box time of a volume, per physical core where the cost is", () => {
	const catalog = mathCatalog(data);
	const hash = catalog.find((o) => o.key === "hash-sha256")!;
	const econ = (l4.seriesList.series.find((s) => s.id === hash.seriesId)!.derivations as Loose).economics_v1 as Loose;

	test("SHA-256's cost is per physical core, and so is its hourly price: per_physical_core.usd_per_hour, not usd_per_hour", () => {
		expect(hash.costBasis).toBe("core");
		expect(econ.per_physical_core.usd_per_hour).toBeNumber();
		expect(econ.per_physical_core.usd_per_hour).toBeLessThan(econ.figures.usd_per_hour);
		expect(hash.usdPerHour).toBe(econ.per_physical_core.usd_per_hour);
		expect(hash.usdPerHourBasis).toBe("core");
	});

	test("1 GiB of SHA-256: one core's hourly price × the seconds at the median rate", () => {
		const r = rowResult({ op: "hash-sha256", mode: "volume", n: 1, unit: "GiB" }, catalog);
		const seconds = GIB / hash.rate!;
		expect(r.cost).toBeCloseTo((econ.per_physical_core.usd_per_hour * seconds) / 3600, 15);
		expect(r.cost).not.toBeCloseTo((econ.figures.usd_per_hour * seconds) / 3600, 12);
		expect(r.costFormula).toContain("of one physical core's time");
		expect(r.costFormula).not.toContain("box time");
	});

	test("the same volume priced per op agrees: compute_usd_per_1m_ops per core × the hashes in 1 GiB", () => {
		const r = rowResult({ op: "hash-sha256", mode: "volume", n: 1, unit: "GiB" }, catalog);
		// The per-core cost per 10⁶ hashes is of the median time per hash, the volume of the median rate: the two medians of the same Runs.
		const perHash = econ.per_physical_core.compute_usd_per_1m_ops / 1e6;
		const hashes = (GIB / hash.rate!) / (hash.p50! / 1e9);
		expect(r.cost! / (perHash * hashes)).toBeCloseTo(1, 6);
	});

	test("a cell without one core's hourly price (a legacy tree, or none given) falls back to the whole box's, said so", () => {
		const timetable = data.timetable.map((row) =>
			row.key !== "hash-sha256" ? row : { ...row, cells: row.cells.map((c) => (c && "id" in c ? (({ coreUsdPerHour: _, ...rest }) => rest)(c) : c)) },
		);
		const op = mathCatalog({ ...data, timetable }).find((o) => o.key === "hash-sha256")!;
		expect(op.usdPerHour).toBe(econ.figures.total_usd_per_hour);
		expect(op.usdPerHourBasis).toBeUndefined();
		expect(rowResult({ op: "hash-sha256", mode: "volume", n: 1, unit: "GiB" }, [op]).costFormula).toContain("of box time");
	});

	test("an operation priced on the whole box keeps the box's hourly price", () => {
		for (const op of catalog.filter((o) => o.costBasis !== "core" && o.seriesId !== null)) {
			expect(op.usdPerHourBasis).toBeUndefined();
			const e = (l4.seriesList.series.find((s) => s.id === op.seriesId)!.derivations as Loose).economics_v1 as Loose | undefined;
			expect(op.usdPerHour).toBe(e?.covered ? (e.figures.total_usd_per_hour ?? null) : null);
		}
	});
});
