/**
 * The cost basis of a unit cost: one physical core, or the whole box.
 *
 * Method economics v1 prices a single-threaded CPU or memory benchmark (its profile's
 * single_threaded_cpu) on three bases: the whole box (`figures` in a row, `ratios` in a Series
 * file), one physical core (`per_physical_core`) and one vCPU (`per_vcpu`). The Data API gives the
 * per-core and per-vCPU figures of such a Series, and the box's CPU topology (`cpu`), in the Series
 * list's row, in each window's row (v1/windows/<w>.json) and in the Series' own file; it gives
 * `per_physical_core: null` for every other Series (disk, network, S3, multi-threaded). A tree
 * written before the API gave them has none of the three keys.
 *
 * Every table cell shows one unit cost: the per-core figure when the API gives one for the row's
 * cost key, else the whole box's. A single-threaded Series whose per-core figure is not covered
 * (no single CPU topology over the window's Runs) shows the whole box's, and says so. Nothing here
 * computes a figure: each one is the API's.
 *
 * Plain TypeScript, with no imports but types, so a page's chunk may import it.
 */

import type { CostKey } from "./timetable";

type Loose = Record<string, any>;

/** The cost keys economics v1 also gives per physical core and per vCPU. */
export const CORE_COST_KEYS: readonly CostKey[] = ["usd_per_gb_s", "usd_per_1m_ops", "compute_usd_per_1m_ops"];

/** The box's CPU topology, as the API gives it: vCPUs, physical cores, and threads per core (SMT). */
export type CpuTopology = { vcpus: number; cores: number; smt: number };

/**
 * What a cell carries of a single-threaded CPU Series' unit cost on each basis: the row's cost key
 * per physical core, per vCPU and for the whole box, each null where economics v1 gives none, and
 * the box's CPU topology (null when the Runs recorded no single one).
 */
export type CoreCost = { core: number | null; vcpu: number | null; box: number | null; cpu: CpuTopology | null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** A topology as the API gives it ({vcpus, physical_cores, threads_per_core}), or null when it gives none or not that. */
export function topologyOf(cpu: unknown): CpuTopology | null {
	if (!cpu || typeof cpu !== "object") return null;
	const c = cpu as Loose;
	const vcpus = count(c.vcpus);
	const cores = count(c.physical_cores);
	const smt = count(c.threads_per_core);
	return vcpus !== null && cores !== null && smt !== null ? { vcpus, cores, smt } : null;
}

/**
 * The cost of KEY on each basis, from economics v1 as a row of the Series list or of a window
 * gives it (ECON): undefined when the API gives no per-core figures for the Series (a disk,
 * network, S3 or multi-threaded Series; a tree written before them) or KEY has none.
 */
export function coreCostOf(econ: unknown, key: CostKey | null | undefined): CoreCost | undefined {
	if (!key || !CORE_COST_KEYS.includes(key) || !econ || typeof econ !== "object") return undefined;
	const e = econ as Loose;
	const core = e.per_physical_core;
	if (!core || typeof core !== "object") return undefined;
	const vcpu = e.per_vcpu && typeof e.per_vcpu === "object" ? (e.per_vcpu as Loose) : {};
	return { core: num(core[key]), vcpu: num(vcpu[key]), box: e.covered ? num(e.figures?.[key]) : null, cpu: topologyOf(e.cpu) };
}

/** The hourly price of one physical core, from economics v1 as a row gives it (ECON): null when it gives none, or not covered. */
export function coreHourOf(econ: unknown): number | null {
	const core = econ && typeof econ === "object" ? (econ as Loose).per_physical_core : null;
	return core && typeof core === "object" ? num((core as Loose).usd_per_hour) : null;
}

/**
 * A basis' figure of KEY (per_physical_core or per_vcpu, as the API or the drawers pack gives it):
 * the pack leaves out usd_per_1m_ops where it is compute_usd_per_1m_ops, the one figure the API
 * gives under both names (src/data/drawers.ts), so it is read back from there.
 */
export function basisFigure(basis: unknown, key: string): unknown {
	if (!basis || typeof basis !== "object") return undefined;
	const b = basis as Loose;
	return b[key] !== undefined ? b[key] : key === "usd_per_1m_ops" ? b.compute_usd_per_1m_ops : undefined;
}

/** The figure a cell shows and sorts by: the per-core one when there is one, else the whole box's. */
export const shownCost = (box: number | null, core: CoreCost | undefined): number | null => core?.core ?? box;

/** Whether a cell's figure is per physical core (else the whole box's). */
export const onCore = (core: CoreCost | undefined): core is CoreCost & { core: number } => core?.core != null;

/** "SMT 2:1": threads per core, said. */
export const smtSaid = (cpu: CpuTopology) => `SMT ${cpu.smt}:1`;

/** "48 cores · 96 vCPUs (SMT 2:1)", or "64 cores (1 vCPU = 1 core)" on a box without SMT. */
export function topologySaid(cpu: CpuTopology): string {
	const cores = `${cpu.cores} ${cpu.cores === 1 ? "core" : "cores"}`;
	return cpu.smt > 1 ? `${cores} · ${cpu.vcpus} vCPUs (${smtSaid(cpu)})` : `${cores} (1 vCPU = 1 core)`;
}

/** Why a single-threaded Series shows the whole box's cost in a cell (its per-core figure not covered), as a list row lets us say it. */
export function noCoreWhy(core: CoreCost): string {
	return core.cpu === null ? "its Runs here recorded no single CPU topology (missing, or different across their groups)" : "economics v1 gives no per-core figure for these Runs";
}
