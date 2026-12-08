// Core-aware unit costs (./corecost.ts): which basis a cell shows (per physical core for a
// single-threaded CPU Series the API prices on it, else the whole box), how every table and drawer
// says it, and that a tree written before the API gave the bases, a window without them, an I/O or
// multi-threaded Series, and a window of mixed CPU topologies all fall back to the whole box's cost.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MIXED_TOPOLOGY } from "../../fixtures/layout4";
import { basesSaid, costSaid, costShown } from "../home/format";
import { costBases, windowView } from "../home/groupview";
import { profileCells, profileSortValue } from "../machines/said";
import { catalogCells } from "../math/math";
import { figureSortValue, rowCells } from "../op/said";
import { basisFigure, type CoreCost, coreCostOf, shownCost, topologyOf, topologySaid } from "./corecost";
import { trimSeries } from "./drawers";
import { opData } from "./ops";
import { cellOf, TIMETABLE_ROWS, type TimetableCell } from "./timetable";
import { readTree, type SeriesRow, type Tree, type WindowCatalog } from "./tree";
import { windowedTree } from "./windows";

type Loose = Record<string, any>;

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const hashOn = (type: string) => tree.seriesList.series.find((r) => r.benchmark === "hash" && r.target.instance_type === type && r.params.algorithm === "sha256")!;
const diskOn = (type: string) => tree.seriesList.series.find((r) => r.benchmark === "disk_read_random" && r.target.instance_type === type)!;
const HASH = TIMETABLE_ROWS.find((r) => r.key === "hash-sha256")!;
const NVME_READ = { ...TIMETABLE_ROWS.find((r) => r.key === "hash-sha256")!, benchmark: "disk_read_random", params: {}, cost: "usd_per_10k_iops" as const };

const SMT = { vcpus: 96, physical_cores: 48, threads_per_core: 2 };
const NO_SMT = { vcpus: 64, physical_cores: 64, threads_per_core: 1 };
const BOX = 0.0000591;
const CORE = 0.00000123;
const VCPU = 0.000000615;

/** ROW with economics v1 as the Series list gives it: its box figures, and BASES (cpu, per_physical_core, per_vcpu) when given. */
function priced(row: SeriesRow, key: string, box: number | null, bases?: Loose): SeriesRow {
	const out = structuredClone(row);
	(out.derivations as Loose).economics_v1 = {
		method: { name: "economics", version: 1 },
		covered: true,
		figures: { usd_per_hour: 4.08, total_usd_per_hour: 4.08, usd_per_gb_s: null, usd_per_10k_iops: null, usd_per_1m_ops: null, compute_usd_per_1m_ops: null, transfer_usd_per_gb: null, [key]: box },
		...(bases ?? {}),
	};
	return out;
}
const unit = (hour: number | null, value: number | null) => ({ usd_per_hour: hour, usd_per_gb_s: null, usd_per_1m_ops: value, compute_usd_per_1m_ops: value });
const smtBases = { cpu: SMT, per_physical_core: unit(0.085, CORE), per_vcpu: unit(0.0425, VCPU) };
const noSmtBases = { cpu: NO_SMT, per_physical_core: unit(0.0425, CORE), per_vcpu: unit(0.0425, CORE) };
const mixedBases = { cpu: null, per_physical_core: unit(null, null), per_vcpu: unit(null, null) };
const ioBases = { cpu: SMT, per_physical_core: null, per_vcpu: null };

describe("coreCostOf: the cost of a row's key on each basis", () => {
	const econ = (bases: Loose | undefined) => (priced(hashOn("c8i.2xlarge"), "compute_usd_per_1m_ops", BOX, bases).derivations as Loose).economics_v1;
	test("on a box with SMT: per physical core, per vCPU, the whole box and the topology", () => {
		expect(coreCostOf(econ(smtBases), "compute_usd_per_1m_ops")).toEqual({ core: CORE, vcpu: VCPU, box: BOX, cpu: { vcpus: 96, cores: 48, smt: 2 } });
	});
	test("none for an I/O, disk, S3, network or multi-threaded Series (per_physical_core null)", () => {
		expect(coreCostOf(econ(ioBases), "compute_usd_per_1m_ops")).toBeUndefined();
	});
	test("none on a tree written before the API gave the bases", () => {
		expect(coreCostOf(econ(undefined), "compute_usd_per_1m_ops")).toBeUndefined();
	});
	test("none for a key the API gives no per-core figure of", () => {
		expect(coreCostOf(econ(smtBases), "usd_per_10k_iops")).toBeUndefined();
		expect(coreCostOf(econ(smtBases), null)).toBeUndefined();
	});
	test("a window of mixed topologies: the bases' figures null, the box's kept", () => {
		expect(coreCostOf(econ(mixedBases), "compute_usd_per_1m_ops")).toEqual({ core: null, vcpu: null, box: BOX, cpu: null });
	});
	test("the figure shown: per core when there is one, else the box's", () => {
		expect(shownCost(BOX, { core: CORE, vcpu: VCPU, box: BOX, cpu: null })).toBe(CORE);
		expect(shownCost(BOX, { core: null, vcpu: null, box: BOX, cpu: null })).toBe(BOX);
		expect(shownCost(BOX, undefined)).toBe(BOX);
	});
	test("a topology only of whole counts above zero", () => {
		expect(topologyOf({ vcpus: 8, physical_cores: 4, threads_per_core: 2, source: "lscpu" })).toEqual({ vcpus: 8, cores: 4, smt: 2 });
		expect(topologyOf({ vcpus: 8, physical_cores: 0, threads_per_core: 2 })).toBeNull();
		expect(topologyOf(null)).toBeNull();
		expect(topologySaid({ vcpus: 96, cores: 48, smt: 2 })).toBe("48 cores · 96 vCPUs (SMT 2:1)");
		expect(topologySaid({ vcpus: 64, cores: 64, smt: 1 })).toBe("64 cores (1 vCPU = 1 core)");
	});
	test("a basis' usd_per_1m_ops read back from compute_usd_per_1m_ops where the pack leaves it out", () => {
		expect(basisFigure({ compute_usd_per_1m_ops: 2 }, "usd_per_1m_ops")).toBe(2);
		expect(basisFigure({ compute_usd_per_1m_ops: 2, usd_per_1m_ops: 3 }, "usd_per_1m_ops")).toBe(3);
		expect(basisFigure({ compute_usd_per_1m_ops: 2 }, "usd_per_gb_s")).toBeUndefined();
	});
});

describe("a timetable cell's unit cost", () => {
	const cell = (bases: Loose | undefined, box: number | null = BOX) => cellOf(HASH, priced(hashOn("c8i.2xlarge"), "compute_usd_per_1m_ops", box, bases));
	test("SMT 2:1: the per-core figure, its unit and title naming every basis", () => {
		const c = cell(smtBases);
		expect(c.cost).toBe(CORE);
		const s = costShown("compute_usd_per_1m_ops", c.cost!, c.core);
		expect(s).toEqual({
			short: "$0.00000123",
			unit: "/1M ops·core",
			title: "$0.00000123 per physical core · $0.000000615 per vCPU (SMT 2:1) · $0.0000591 whole box of 48 cores, 96 vCPUs: USD per 10^6 operations of the machine's time (economics v1, compute_usd_per_1m_ops)",
			basis: "core",
		});
	});
	test("no SMT (1 vCPU = 1 core): the per-vCPU figure never repeated", () => {
		const c = cell(noSmtBases);
		expect(c.cost).toBe(CORE);
		const s = costShown("compute_usd_per_1m_ops", c.cost!, c.core);
		expect(s.unit).toBe("/1M ops·core");
		expect(s.title).toBe("$0.00000123 per core (1 vCPU = 1 core) · $0.0000591 whole box of 64 cores: USD per 10^6 operations of the machine's time (economics v1, compute_usd_per_1m_ops)");
		expect(s.title.match(/0\.00000123/g)).toHaveLength(1);
	});
	test("an I/O Series: the whole box's, said as it always was", () => {
		const c = cellOf(NVME_READ, priced(diskOn("i4i.2xlarge"), "usd_per_10k_iops", 0.25, ioBases));
		expect(c.cost).toBe(0.25);
		expect(c.core).toBeUndefined();
		expect(costShown("usd_per_10k_iops", 0.25, c.core)).toEqual({ ...costSaid("usd_per_10k_iops", 0.25), basis: "box" });
	});
	test("a window of mixed topologies: the whole box's, named so and why, never per core", () => {
		const c = cell(mixedBases);
		expect(c.cost).toBe(BOX);
		const s = costShown("compute_usd_per_1m_ops", c.cost!, c.core);
		expect(s.basis).toBe("box");
		expect(s.unit).toBe("/1M ops");
		expect(s.title).toStartWith("$0.0000591 whole box: USD per 10^6 operations of the box's time");
		expect(s.title).toContain("No per-core figure: its Runs here recorded no single CPU topology");
		expect(s.title).not.toContain("per physical core");
	});
	test("a legacy tree (no cpu, per_physical_core, per_vcpu): the whole box's, unchanged", () => {
		const c = cell(undefined);
		expect(c.cost).toBe(BOX);
		expect("core" in c).toBe(false);
		expect(costShown("compute_usd_per_1m_ops", BOX, c.core)).toEqual({ ...costSaid("compute_usd_per_1m_ops", BOX), basis: "box" });
	});
	test("not covered on any basis: no figure", () => {
		const c = cellOf(HASH, { ...priced(hashOn("c8i.2xlarge"), "compute_usd_per_1m_ops", null, mixedBases) });
		expect(c.cost).toBeNull();
	});
});

describe("the operation pages, the showdowns and the machine pages say the same", () => {
	const rows = [priced(hashOn("c8i.2xlarge"), "compute_usd_per_1m_ops", BOX, smtBases), priced(hashOn("c8a.2xlarge"), "compute_usd_per_1m_ops", BOX * 2, noSmtBases), priced(hashOn("m5.large"), "compute_usd_per_1m_ops", BOX * 3, mixedBases), priced(hashOn("c6i.8xlarge"), "compute_usd_per_1m_ops", BOX * 4)];
	const op = opData("hash", rows, "us-east-2");
	const row = (type: string) => op.rows.find((r) => r.type === type && r.p.algorithm !== "crc32")!;
	test("each row's cell its basis' figure, and it sorts among figures of its unit and basis only", () => {
		const smt = rowCells(op, row("c8i.2xlarge")).cost;
		expect(smt).toMatchObject({ short: "$0.00000123", unit: "/1M ops·core" });
		expect(rowCells(op, row("m5.large")).cost).toMatchObject({ unit: "/1M ops" });
		expect(rowCells(op, row("c6i.8xlarge")).cost).toMatchObject({ unit: "/1M ops", title: costSaid("compute_usd_per_1m_ops", BOX * 4).title });
		expect(figureSortValue(op, row("c8i.2xlarge"), "cost")).toEqual({ group: "/1M ops·core", by: CORE });
		expect(figureSortValue(op, row("c8a.2xlarge"), "cost")).toEqual({ group: "/1M ops·core", by: CORE });
		expect(figureSortValue(op, row("m5.large"), "cost")).toEqual({ group: "/1M ops", by: BOX * 3 });
	});
	test("a machine page's row: the timetable cell's words", () => {
		const cell = cellOf(HASH, rows[0]!);
		const profile = { ...HASH, cell, linked: true } as unknown as Parameters<typeof profileCells>[0];
		expect(profileCells(profile).cost).toEqual({ short: "$0.00000123", unit: "/1M ops·core", title: costShown("compute_usd_per_1m_ops", CORE, cell.core).title });
		expect(profileSortValue(profile, "cost")).toEqual({ group: "/1M ops·core", by: CORE });
	});
	test("the scratchpad's catalog: the cell's title and unit", () => {
		const cell = cellOf(HASH, rows[0]!);
		const s = costShown("compute_usd_per_1m_ops", cell.cost!, cell.core);
		const cells = catalogCells({ costKey: "compute_usd_per_1m_ops", cost: cell.cost, costUnit: { short: s.unit, long: "x" }, costTitle: s.title, costBasis: "core", p50: null, p99: null, rate: null } as never);
		expect(cells.cost).toEqual({ text: "$0.00000123 /1M ops·core", title: s.title });
	});
});

describe("sliding windows", () => {
	const base = priced(hashOn("c8i.2xlarge"), "compute_usd_per_1m_ops", BOX, smtBases);
	const catalog = (econ: Loose): WindowCatalog => ({ window: "7d", start: "2026-11-12T00:00:00Z", end: "2026-11-19T00:00:00Z", generated_at: "2026-11-19T00:00:00Z", series: [{ id: base.id, runs: 3, groups: ["A", "B"], derivations: { runs_v1: (base.derivations as Loose).runs_v1, economics_v1: econ } }] }) as unknown as WindowCatalog;
	const windowed = (econ: Loose) => {
		const t: Tree = { ...tree, seriesList: { ...tree.seriesList, series: [base] }, windows: { "7d": catalog(econ) } } as Tree;
		return windowedTree(t, "7d").seriesList.series[0]!;
	};
	test("a window's bases replace the row's: mixed topology falls back to the whole box's", () => {
		const row = windowed({ covered: true, figures: { compute_usd_per_1m_ops: BOX * 1.1 }, ...mixedBases });
		const c = cellOf(HASH, row);
		expect(c.cost).toBe(BOX * 1.1);
		expect(c.core).toEqual({ core: null, vcpu: null, box: BOX * 1.1, cpu: null });
	});
	test("a window's own per-core figure where it gives one", () => {
		const row = windowed({ covered: true, figures: { compute_usd_per_1m_ops: BOX * 1.1 }, cpu: SMT, per_physical_core: unit(0.085, CORE * 1.1), per_vcpu: unit(0.0425, VCPU * 1.1) });
		expect(cellOf(HASH, row).cost).toBe(CORE * 1.1);
	});
	test("a window written before the bases: never the row's per-core figure of every Run, the window's whole box's", () => {
		const row = windowed({ covered: true, figures: { compute_usd_per_1m_ops: BOX * 1.1 } });
		const c = cellOf(HASH, row);
		expect(c.cost).toBe(BOX * 1.1);
		expect(c.core).toBeUndefined();
	});
});

describe("the drawers pack and the drawer", () => {
	const fig = (value: number, formula: string) => ({ covered: true, value, unit: "USD", formula, citations: [{ price_file: "prices/2026/12/08/aws.json", rate_code: "X.Y.Z", price_usd: 4.08 }] });
	const no = { covered: false, reason: MIXED_TOPOLOGY };
	const coreFull = { usd_per_hour: fig(0.085, "4.08 per hour ÷ 48 physical_cores"), usd_per_gb_s: null, usd_per_tb_transferred: null, compute_usd_per_1m_ops: fig(CORE, "((4.08 per hour ÷ 48 physical_cores) ÷ 3600 seconds) × …"), usd_per_1m_ops: fig(CORE, "((4.08 per hour ÷ 48 physical_cores) ÷ 3600 seconds) × …") };
	const vcpuFull = { usd_per_hour: fig(0.0425, "4.08 per hour ÷ 96 vcpus"), usd_per_gb_s: null, usd_per_tb_transferred: null, compute_usd_per_1m_ops: fig(VCPU, "…"), usd_per_1m_ops: fig(VCPU, "…") };
	const mixedFull = { usd_per_hour: no, usd_per_gb_s: null, usd_per_tb_transferred: null, compute_usd_per_1m_ops: no, usd_per_1m_ops: no };
	const FILE: Loose = {
		id: "abc",
		url: "https://api.ledgermath.com/v1/series/abc.json",
		runs: 10,
		derivations: {
			runs_v1: { method: {}, counted_runs: 10, failed_runs: 0, groups: [], percentiles: {} },
			economics_v1: {
				method: { name: "economics", version: 1 },
				covered: true,
				group_id: "B",
				ratios: { usd_per_hour: fig(4.08, "4.08 per hour"), total_usd_per_hour: fig(4.08, "4.08 per hour"), compute_usd_per_1m_ops: fig(BOX, "box formula"), usd_per_10k_iops: null },
				cpu: { ...SMT, source: "lscpu" },
				cpu_by_group: { A: { ...SMT, source: "lscpu" }, B: { ...SMT, source: "lscpu" } },
				per_physical_core: coreFull,
				per_vcpu: vcpuFull,
				windows: {
					"30d": { covered: true, figures: { usd_per_hour: 4.08, compute_usd_per_1m_ops: BOX }, cpu: SMT, per_physical_core: coreFull, per_vcpu: vcpuFull, by_group: { A: { covered: true, figures: { compute_usd_per_1m_ops: BOX * 0.9 } } } },
					"7d": { covered: true, figures: { usd_per_hour: 4.08, compute_usd_per_1m_ops: BOX * 1.1 }, cpu: null, per_physical_core: mixedFull, per_vcpu: mixedFull, by_group: {} },
					"1d": { covered: true, figures: { usd_per_hour: 4.08, compute_usd_per_1m_ops: BOX * 1.2 }, by_group: {} },
				},
			},
		},
	};
	const t = trimSeries(FILE);
	const e = t.derivations.economics_v1;

	test("trimSeries keeps the bases compactly: topology, per-core formulas, per-vCPU and window numbers, a window's reason", () => {
		expect(e.cpu).toEqual(SMT);
		expect(e.cpu_by_group).toBeUndefined();
		expect(e.ratios.usd_per_hour).toEqual({ covered: true, value: 4.08, unit: "USD", formula: "4.08 per hour", citations: [{ price_file: "prices/2026/12/08/aws.json" }] });
		expect(e.per_physical_core).toEqual({ usd_per_hour: { covered: true, value: 0.085, formula: "4.08 per hour ÷ 48 physical_cores" }, compute_usd_per_1m_ops: { covered: true, value: CORE, formula: "((4.08 per hour ÷ 48 physical_cores) ÷ 3600 seconds) × …" } });
		expect(e.per_vcpu).toEqual({ usd_per_hour: 0.0425, compute_usd_per_1m_ops: VCPU });
		expect(e.windows["30d"]).toEqual({ figures: { usd_per_hour: 4.08, compute_usd_per_1m_ops: BOX }, cpu: SMT, per_physical_core: { usd_per_hour: 0.085, compute_usd_per_1m_ops: CORE }, per_vcpu: { usd_per_hour: 0.0425, compute_usd_per_1m_ops: VCPU }, by_group: { A: { figures: { compute_usd_per_1m_ops: BOX * 0.9 } } } });
		expect(e.windows["7d"]).toMatchObject({ cpu: null, per_physical_core: { reason: MIXED_TOPOLOGY }, per_vcpu: { reason: MIXED_TOPOLOGY } });
		expect("per_physical_core" in e.windows["1d"]).toBe(false);
		expect(JSON.stringify(t)).not.toContain("rate_code");
	});
	test("trimSeries leaves an I/O or multi-threaded Series' economics as it was, the bases null", () => {
		const io = structuredClone(FILE);
		io.derivations.economics_v1.per_physical_core = null;
		io.derivations.economics_v1.per_vcpu = null;
		for (const w of Object.values(io.derivations.economics_v1.windows) as Loose[]) {
			if ("per_physical_core" in w) {
				w.per_physical_core = null;
				w.per_vcpu = null;
			}
		}
		const x = trimSeries(io).derivations.economics_v1;
		expect(x.ratios.usd_per_hour).toBeUndefined();
		expect(x.per_physical_core).toBeNull();
		expect(x.windows["30d"].per_physical_core).toBeNull();
		expect(x.windows["30d"].figures).toEqual({ compute_usd_per_1m_ops: BOX });
	});
	test("trimSeries of a legacy file: no bases", () => {
		const legacy = structuredClone(FILE);
		for (const k of ["cpu", "cpu_by_group", "per_physical_core", "per_vcpu"]) delete legacy.derivations.economics_v1[k];
		legacy.derivations.economics_v1.windows = { "30d": { covered: true, figures: { compute_usd_per_1m_ops: BOX }, by_group: {} } };
		const x = trimSeries(legacy).derivations.economics_v1;
		expect(Object.keys(x).sort()).toEqual(["group_id", "ratios", "windows"]);
		expect(x.windows["30d"]).toEqual({ figures: { compute_usd_per_1m_ops: BOX }, by_group: {} });
	});

	for (const [name, file] of [
		["the pack's file", t],
		["the API's whole file", FILE],
	] as const) {
		describe(`costBases, from ${name}`, () => {
			test("every Run: each basis, the hourly prices, the topology and the per-core formulas", () => {
				expect(costBases(file, "compute_usd_per_1m_ops", "all")).toEqual({
					core: CORE,
					vcpu: VCPU,
					box: BOX,
					coreHour: 0.085,
					vcpuHour: 0.0425,
					boxHour: 4.08,
					cpu: { vcpus: 96, cores: 48, smt: 2 },
					why: null,
					coreHourFormula: "4.08 per hour ÷ 48 physical_cores",
					coreFormula: "((4.08 per hour ÷ 48 physical_cores) ÷ 3600 seconds) × …",
				});
			});
			test("a window: its figures, no formulas", () => {
				expect(costBases(file, "compute_usd_per_1m_ops", "30d")).toMatchObject({ core: CORE, vcpu: VCPU, box: BOX, boxHour: 4.08, coreFormula: null });
			});
			test("a window of mixed topologies: the box's, and the API's reason", () => {
				expect(costBases(file, "compute_usd_per_1m_ops", "7d")).toMatchObject({ core: null, vcpu: null, box: BOX * 1.1, cpu: null, why: MIXED_TOPOLOGY });
			});
			test("a window written before the bases: none", () => {
				expect(costBases(file, "compute_usd_per_1m_ops", "1d")).toBeNull();
			});
			test("usd_per_1m_ops, the same figure as compute_usd_per_1m_ops", () => {
				expect(costBases(file, "usd_per_1m_ops", "all")?.core).toBe(CORE);
			});
		});
	}

	test("the drawer's window: per core in total, a Group's the whole box's", () => {
		const cell = { id: "abc", url: FILE.url, method: "runs_v1" } as TimetableCell;
		const v30 = windowView(t, cell, { cost: "compute_usd_per_1m_ops" } as never, "30d");
		expect(v30.total).toMatchObject({ cost: CORE, basis: "core" });
		const wd = structuredClone(t);
		wd.derivations.runs_v1.windows = { "30d": { groups: ["A"], by_group: { A: { counted_runs: 4 } } } };
		expect(windowView(wd, cell, { cost: "compute_usd_per_1m_ops" } as never, "30d").groups[0]!.figures).toMatchObject({ cost: BOX * 0.9, basis: "box" });
		expect(windowView(t, cell, { cost: "compute_usd_per_1m_ops" } as never, "7d").total).toMatchObject({ cost: BOX * 1.1, basis: "box" });
		expect(windowView(t, cell, { cost: "compute_usd_per_1m_ops" } as never, "all").total).toMatchObject({ cost: CORE, basis: "core" });
	});

	test("the bases in a line, as a tooltip and the drawer say them", () => {
		const smt: CoreCost & { core: number } = { core: CORE, vcpu: VCPU, box: BOX, cpu: { vcpus: 96, cores: 48, smt: 2 } };
		expect(basesSaid(smt)).toBe("$0.00000123 per physical core · $0.000000615 per vCPU (SMT 2:1) · $0.0000591 whole box of 48 cores, 96 vCPUs");
		expect(basesSaid({ ...smt, vcpu: CORE, cpu: { vcpus: 64, cores: 64, smt: 1 } })).toBe("$0.00000123 per core (1 vCPU = 1 core) · $0.0000591 whole box of 64 cores");
	});
});
