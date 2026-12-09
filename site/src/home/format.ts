// How the timetable says its figures: through ../data's helpers, which change a figure's unit
// exactly on its decimal text and give every digit beside the rounded form (`full`, for a title).
// The one figure the page makes itself is P99 ÷ P50 of two percentiles one Method published for
// the same Series, shown beside them; everything else is a change of unit. Below them, how "Latest
// runs" (./Page.tsx) says a round: its counts and its age.
import { type CostKey, COST_UNITS, formatCount, formatDuration, formatDurationPerUnit, formatRate, plain, roundSignificant, type Shown, type TimetableRow, trim } from "../data";
import { type CoreCost, type CpuTopology, noCoreWhy, onCore, smtSaid } from "../data/corecost";

/** A time in nanoseconds as the row says it: per operation, or per one of a repetition's power-of-ten parts (mutex). */
export function duration(ns: number, row: Pick<TimetableRow, "perCount">, significant = 4): Shown {
	return row.perCount ? formatDurationPerUnit(ns, row.perCount, { significant }) : formatDuration(ns, { significant });
}

/** "4.181 ms", and its title: every digit, and the figure as the data give it. */
export const said = (s: Shown) => `${s.short} ${s.unit}`;
export const exactly = (s: Shown) => `${s.full} ${s.unit} (the data: ${s.source})`;

export const rate = (bps: number) => formatRate(bps);

/** A dollar figure economics v1 gives as a number, to three significant digits, and every digit. */
export function usd(value: number): { short: string; full: string } {
	const full = plain(value);
	return { short: trim(roundSignificant(full, 3)), full };
}

export function costSaid(key: CostKey, value: number) {
	const u = usd(value);
	return { short: `$${u.short}`, unit: COST_UNITS[key].short, title: `$${u.full} ${COST_UNITS[key].long}` };
}

/** The benchmarks whose usd_per_gb_s is EC2 machine time beside an AWS charge per GB the bytes may also carry (S3 Express, cross-AZ transfer). */
export const DATA_FEE_BENCHMARKS: ReadonlySet<string> = new Set(["s3_throughput", "s3_put_throughput", "net_throughput"]);

/** A unit cost's per-TB line: its figure and unit in sight, every digit and what it adds up in its title. */
export type PerTb = { short: string; unit: string; title: string };

/** Binary GB (GiB, 2^30 bytes) in one decimal TB (10^12 bytes): AWS bills S3 Express and data transfer per GiB. */
const GIB_PER_TB = 1e12 / 1024 ** 3;

/**
 * What 10^12 bytes moved cost, for a throughput Series of DATA_FEE_BENCHMARKS whose unit cost is
 * usd_per_gb_s (USD_PER_GB_S, EC2 machine time): that figure ÷ 3,600 × 1,000 (a change of unit,
 * economics v1's usd_per_tb_transferred), plus the AWS charge per binary GB economics v1 gives
 * beside it (FEE: transfer_usd_per_gb) × (10^12 ÷ 2^30) where it is above zero. So an S3 Express
 * row says its total with the Express fee, and an S3 Standard row says it is EC2 time alone: the
 * two are read in one unit. Null for any other benchmark or cost key.
 */
export function perTbSaid(benchmark: string, service: string | null, key: CostKey | null, usdPerGbS: number | null, fee: number | null | undefined): PerTb | null {
	if (!DATA_FEE_BENCHMARKS.has(benchmark) || key !== "usd_per_gb_s" || usdPerGbS === null) return null;
	const ec2 = usdPerGbS / 3.6;
	const express = service === "s3_express";
	const s3 = benchmark.startsWith("s3_");
	const charge = express ? `S3 Express One Zone ${benchmark === "s3_put_throughput" ? "upload" : "retrieval"} charge` : "data transfer charge";
	const requests = s3 ? " S3 request charges are not included." : "";
	const machine = `$${usd(ec2).full} per TB (10^12 bytes) of EC2 machine time (usd_per_gb_s ÷ 3,600 × 1,000)`;
	if (typeof fee === "number" && fee > 0) {
		const feePerTb = fee * GIB_PER_TB;
		const total = ec2 + feePerTb;
		return {
			short: `$${usd(total).short}`,
			unit: `/TB with ${express ? "Express" : "transfer"} fee`,
			title: `$${usd(total).full} per TB: ${machine} + $${usd(feePerTb).full} per TB ${charge} (transfer_usd_per_gb × 10^12 ÷ 2^30, AWS's binary GB).${requests}`,
		};
	}
	if (express) return { short: `$${usd(ec2).short}`, unit: "/TB EC2 + Express fee", title: `${machine}. Economics v1 gives no price for the ${charge}, which comes on top.${requests}` };
	return { short: `$${usd(ec2).short}`, unit: "/TB EC2", title: `${machine} alone${typeof fee === "number" ? `; the ${charge} is $0` : ""}.${requests}` };
}

/** What a cost key's unit is, in full, on a basis that is not the whole box's (COST_UNITS' words, the box's time the machine's). */
export const basisLong = (key: CostKey) => COST_UNITS[key].long.replace("of the box's time", "of the machine's time");

/** The unit a per-core cost is said in, beside its value: "/1M ops·core". */
export const coreUnit = (key: CostKey) => `${COST_UNITS[key].short}·core`;

/** "48 cores, 96 vCPUs" or "64 cores": the box a whole-box cost is of. */
const boxOf = (cpu: CpuTopology) => (cpu.smt > 1 ? `${cpu.cores} cores, ${cpu.vcpus} vCPUs` : `${cpu.cores} ${cpu.cores === 1 ? "core" : "cores"}`);

/**
 * The bases of a single-threaded CPU Series' cost, in a line, its per-core figure first: on a box
 * with SMT, "$X per physical core · $Y per vCPU (SMT 2:1) · $Z whole box of 48 cores, 96 vCPUs";
 * without, where a vCPU is a core, "$X per core (1 vCPU = 1 core) · $Z whole box of 64 cores".
 * Every digit of each figure (usd's full).
 */
export function basesSaid(core: CoreCost & { core: number }): string {
	const smt = core.cpu !== null && core.cpu.smt > 1;
	const parts = [core.cpu !== null && core.cpu.smt === 1 ? `$${usd(core.core).full} per core (1 vCPU = 1 core)` : `$${usd(core.core).full} per physical core`];
	if (smt && core.vcpu !== null) parts.push(`$${usd(core.vcpu).full} per vCPU (${smtSaid(core.cpu!)})`);
	if (core.box !== null) parts.push(`$${usd(core.box).full} whole box${core.cpu ? ` of ${boxOf(core.cpu)}` : ""}`);
	return parts.join(" · ");
}

/** A drawer's unit cost, said: its figure, its unit, its title, and what follows the unit in sight ("whole box"; null when nothing). */
export type BasisCost = { short: string; unit: string; title: string; note: string | null };

/**
 * A drawer's unit cost of a set of Runs (a window's, a Group's), said: per physical core (BASIS
 * "core"), else the whole box's, named so in sight (NOTE) when the Series is a single-threaded CPU
 * one (SINGLE), whose table cell may be per core.
 */
export function basisCostSaid(key: CostKey, value: number, basis: "core" | "box", single: boolean): BasisCost {
	const u = usd(value);
	if (basis === "core") return { short: `$${u.short}`, unit: coreUnit(key), title: `$${u.full} per physical core: ${basisLong(key)}`, note: null };
	if (single) return { short: `$${u.short}`, unit: COST_UNITS[key].short, title: `$${u.full} whole box: ${COST_UNITS[key].long}`, note: "whole box" };
	return { ...costSaid(key, value), note: null };
}

/** What a drawer's unit cost says in sight: "$0.00000751 /1M ops whole box". */
export const basisCostText = (c: BasisCost) => `${c.short} ${c.unit}${c.note ? ` ${c.note}` : ""}`;

/** A cell's unit cost, said: its figure and unit, its title, and whether it is per physical core or the whole box's. */
export type CostShown = { short: string; unit: string; title: string; basis: "core" | "box" };

/**
 * The unit cost a cell shows (VALUE: the cell's cost, ../data/corecost's shownCost), said on its
 * basis. Per physical core where the API gives one (CORE): its unit says so ("/1M ops·core"), its
 * title every basis (basesSaid). A single-threaded Series without one says the whole box's, and
 * why; any other Series (and a tree written before the API gave the bases) as it always has.
 */
export function costShown(key: CostKey, value: number, core?: CoreCost): CostShown {
	const u = usd(value);
	if (onCore(core) && core.core === value) return { short: `$${u.short}`, unit: coreUnit(key), title: `${basesSaid(core)}: ${basisLong(key)}`, basis: "core" };
	if (core) return { short: `$${u.short}`, unit: COST_UNITS[key].short, title: `$${u.full} whole box: ${COST_UNITS[key].long}. No per-core figure: ${noCoreWhy(core)}`, basis: "box" };
	return { ...costSaid(key, value), basis: "box" };
}

/** P99 ÷ P50 (../data/ratio, which every P99/P50 cell and sort key takes it from). */
export { tail } from "../data/ratio";

/** Where a time lands on a log10 axis from 10^lo to 10^hi nanoseconds, as a share from 0 to 1 (drawing only). */
export const logShare = (ns: number, lo: number, hi: number) => Math.min(1, Math.max(0, (Math.log10(Math.max(ns, 1e-3)) - lo) / (hi - lo)));

/** "a minute" or "4 minutes", said of N units of time. */
const units = (n: number, unit: string, one: string) => (n === 1 ? `${one} ${unit}` : `${n} ${unit}s`);

/**
 * How long ago THEN was at NOW (both in milliseconds since the epoch), as a person says it:
 * "just now", minutes up to an hour, hours up to a day, then days, months and years. A moment
 * after NOW (a clock behind the server's) is "just now". Either not a moment (NaN, from a date
 * that is not one) says nothing: "".
 */
export function ago(then: number, now: number): string {
	if (!Number.isFinite(then) || !Number.isFinite(now)) return "";
	const minutes = Math.floor(Math.max(0, now - then) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${units(minutes, "minute", "a")} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${units(hours, "hour", "an")} ago`;
	const days = Math.floor(hours / 24);
	if (days < 45) return `${units(days, "day", "a")} ago`;
	if (days < 365) return `${units(Math.round(days / 30.4375), "month", "a")} ago`;
	return `${units(Math.max(1, Math.floor(days / 365.25)), "year", "a")} ago`;
}

/** "1 machine" or "1,234 machines": N of a thing, its noun agreeing with N. */
const counted = (n: number, noun: string) => `${formatCount(n).full} ${n === 1 ? noun : `${noun}s`}`;

/** A round's counts: its machines and its Runs, with passed and failed counts in its title. */
export function roundCounts(round: { boots: number; runs: number; failedRuns: number }): { text: string; title: string } {
	return {
		text: `${counted(round.boots, "machine")} · ${counted(round.runs, "Run")}`,
		title: `${formatCount(round.runs - round.failedRuns).full} of ${counted(round.runs, "Run")} passed; ${formatCount(round.failedRuns).full} failed`,
	};
}
