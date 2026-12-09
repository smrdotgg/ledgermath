/**
 * Method economics, version 1: which unit-economics ratios a Series has, and
 * the arithmetic of each.
 *
 * Every figure is a plain IEEE-754 double made by the formula its definition
 * states, in that order, and checked finite: a division that would give
 * NaN or Infinity gives a figure that is not covered, with why, instead.
 */

import type { ParamValue } from "../../run";
import { bucketRegionOf, type Citation, citationOf, ebsIops, ebsStorage, ebsThroughput, type IndexedPriceFile, type Lookup, mibPerThroughputUnit, type PriceRow } from "./prices";

/** Normalized average month in hours (365 × 24 / 12 = 730) used to convert monthly EBS prices into comparable hourly rates; AWS prorates actual calendar-month seconds. */
export const HOURS_PER_MONTH = 730;

/** gp3's baseline, included in its storage price: IOPS and throughput are charged only above it. */
export const GP3_INCLUDED_IOPS = 3000;
export const GP3_INCLUDED_THROUGHPUT_MIB_S = 125;

/** io2's IOPS tiers: the first 32,000 IOPS of a volume, the next 32,000, and every IOPS above 64,000. */
export const IO2_TIERS: ReadonlyArray<{ group: "EBS IOPS" | "EBS IOPS Tier 2" | "EBS IOPS Tier 3"; from: number; to: number }> = [
	{ group: "EBS IOPS", from: 0, to: 32000 },
	{ group: "EBS IOPS Tier 2", from: 32000, to: 64000 },
	{ group: "EBS IOPS Tier 3", from: 64000, to: Number.POSITIVE_INFINITY },
];

/** The EBS volume types whose prices volumeMonthly reads. */
export const PRICED_VOLUME_TYPES: readonly string[] = ["gp3", "io2"];

/** An EBS volume's provisioning, as a Run recorded it: its type (AWS's VolumeType), size, and where AWS gives them, IOPS and throughput. */
export interface VolumeSpec {
	type: string;
	size_gib: number;
	/** Where AWS gives one (gp3, io2; omitted on throughput-optimized/magnetic types such as st1). */
	iops?: number;
	/** Where AWS gives one (gp3). */
	throughput_mib_s?: number;
}

/** A figure: its value and unit, the formula it was made by, and every price it used. Or, when it applies but cannot be made, why. */
export type Figure =
	| { covered: true; value: number; unit: string; formula: string; citations: Citation[] }
	| { covered: false; reason: string };

export const uncovered = (reason: string): Figure => ({ covered: false, reason });

/** A covered figure, or one not covered when the value is not a finite number. */
export function figure(value: number, unit: string, formula: string, citations: readonly Citation[]): Figure {
	if (!Number.isFinite(value)) return uncovered(`${formula} does not give a finite number`);
	return { covered: true, value, unit, formula, citations: dedupe(citations) };
}

/** Citations in the order first used, each once. */
function dedupe(citations: readonly Citation[]): Citation[] {
	const seen = new Set<string>();
	const kept: Citation[] = [];
	for (const citation of citations) {
		const key = `${citation.price_file}\u0000${citation.rate_code}`;
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(citation);
	}
	return kept;
}

/** The S3 request a benchmark makes, by the tier AWS prices it in. */
export type S3Request = { tier: "Tier1" | "Tier2"; verb: "GET" | "HEAD" | "PUT" };

/** What kind of transfer charge a Series' bytes incur. */
export type TransferKind = "cross_az" | "same_az" | "s3_express_retrieval" | "s3_express_upload" | "s3_inter_region";

/** Which ratios apply to a Series, read from its benchmark, params and service. */
export interface Profile {
	/** Bytes per second is a sustained rate worth a price per GB/s. */
	bandwidth: boolean;
	/** One repetition is one I/O to the device, so 10^9 / time per repetition is IOPS: not a disk_write with sync none, whose writes the page cache absorbs. */
	iops: boolean;
	/** One repetition is a fixed number of operations, so the box's time per operation has a price. */
	per_operation: boolean;
	/** Operations in one repetition. */
	operations_per_repetition: number;
	/** The S3 request each repetition makes, when it makes one. */
	s3_request: S3Request | null;
	transfer: TransferKind | null;
	/** The benchmark moves data over a network, so the Region's internet egress price is shown beside it. */
	network: boolean;
	/** The name of the disk the benchmark used, when it names one. */
	disk: string | null;
	/** A single-threaded CPU compute benchmark whose unit economics also have per-physical-core and per-vCPU bases. */
	single_threaded_cpu: boolean;
}

/** Single-threaded CPU unit-economics ratios on a per-physical-core or per-vCPU basis. */
export interface UnitRatios {
	usd_per_hour: Figure;
	usd_per_gb_s: Figure | null;
	usd_per_tb_transferred: Figure | null;
	compute_usd_per_1m_ops: Figure | null;
	usd_per_1m_ops: Figure | null;
}

/** The basis figures needed to derive per-physical-core and per-vCPU ratios. */
export interface UnitBasis {
	time_per_repetition_ns: number | null;
	bytes_per_second: number | null;
	operations_per_repetition: number;
}

/** Benchmarks whose bytes per second is a sustained rate. */
const BANDWIDTH: ReadonlySet<string> = new Set(["memory_read", "memory_write", "memory_stream", "compressed_memory_read", "compress", "disk_read_sequential", "s3_throughput", "s3_put_throughput", "net_throughput"]);
/** Benchmarks whose repetition is one I/O to a disk. */
const IOPS: ReadonlySet<string> = new Set(["disk_read_random", "disk_read_latency", "disk_write", "disk_write_latency", "disk_read_io_uring", "disk_write_io_uring"]);
/** Benchmarks whose repetition is a fixed number of operations of the box's own (the disk benchmarks are added by name below). */
const PER_OPERATION: ReadonlySet<string> = new Set(["syscall", "hash", "sort", "mutex", "memory_latency", "context_switch"]);
/** Operations per repetition where it is not one: a mutex repetition is 10,000 critical sections. */
export const OPERATIONS_PER_REPETITION: Readonly<Record<string, number>> = Object.freeze({ mutex: 10000 });
/** The S3 request benchmarks, by the request each repetition makes. */
const S3_REQUESTS: Readonly<Record<string, S3Request>> = Object.freeze({
	http_get: { tier: "Tier2", verb: "GET" },
	http_head: { tier: "Tier2", verb: "HEAD" },
	http_put: { tier: "Tier1", verb: "PUT" },
});
const NETWORK: ReadonlySet<string> = new Set(["net_rtt", "net_throughput", "net_region_mesh", "tcp_echo", "http_get", "http_head", "http_put", "s3_throughput", "s3_put_throughput"]);
/** Benchmarks that talk to S3 and incur inter-Region transfer when the bucket and client live in different AWS Regions. */
const S3_BENCHMARKS: ReadonlySet<string> = new Set(["s3_throughput", "s3_put_throughput", "http_get", "http_head", "http_put"]);
/** CPU-compute-bound benchmarks that run single-threaded when params.threads is absent or 1. Excludes memory-bandwidth-bound benchmarks, whose DRAM channels do not scale linearly per core. */
const SINGLE_THREADED_CPU: ReadonlySet<string> = new Set([
	"syscall",
	"hash",
	"compress",
	"sort",
	"memory_latency",
]);

/** The name of the Service that is S3 Express One Zone. */
export const S3_EXPRESS_SERVICE = "s3_express";

export function profileOf(benchmark: string, params: Readonly<Record<string, ParamValue>>, service: string | null, clientRegion: string | null = null): Profile {
	const access = params.access;
	const disk = typeof params.disk === "string" ? params.disk : null;
	const ioUring = benchmark === "disk_read_io_uring";
	const bandwidth = BANDWIDTH.has(benchmark) || (ioUring && access === "sequential");
	// disk_write with sync none times a pwrite the page cache absorbs: the page cache's rate, not the device's IOPS.
	const buffered = benchmark === "disk_write" && params.sync === "none";
	const iops = IOPS.has(benchmark) && !(ioUring && access === "sequential") && !buffered;
	const perOperation = PER_OPERATION.has(benchmark) || benchmark.startsWith("disk_");
	const s3Request = Object.hasOwn(S3_REQUESTS, benchmark) ? (S3_REQUESTS[benchmark] as S3Request) : null;
	const bucketRegion = S3_BENCHMARKS.has(benchmark) ? bucketRegionOf(service, clientRegion) : null;
	const isCrossRegionS3 = bucketRegion !== null && clientRegion !== null && bucketRegion !== clientRegion;
	let transfer: TransferKind | null = null;
	if ((benchmark === "net_rtt" || benchmark === "net_throughput") && (params.scope === "cross_az" || params.scope === "same_az")) transfer = params.scope;
	else if (isCrossRegionS3) transfer = "s3_inter_region";
	else if (service === S3_EXPRESS_SERVICE && (benchmark === "http_get" || benchmark === "s3_throughput")) transfer = "s3_express_retrieval";
	else if (service === S3_EXPRESS_SERVICE && (benchmark === "http_put" || benchmark === "s3_put_throughput")) transfer = "s3_express_upload";
	const threads = params.threads;
	const singleThreadedCpu = (SINGLE_THREADED_CPU.has(benchmark) && (threads === undefined || threads === 1)) || (benchmark === "mutex" && threads === 1);
	return {
		bandwidth,
		iops,
		per_operation: perOperation,
		operations_per_repetition: Object.hasOwn(OPERATIONS_PER_REPETITION, benchmark) ? (OPERATIONS_PER_REPETITION[benchmark] as number) : 1,
		s3_request: s3Request,
		transfer,
		network: NETWORK.has(benchmark),
		disk,
		single_threaded_cpu: singleThreadedCpu,
	};
}

/**
 * Single-threaded CPU unit-economics ratios on a per-physical-core or per-vCPU
 * basis, derived from a unit hourly rate Figure (already divided by physical
 * cores or vCPUs) and the medians of a group or sliding window.
 */
export function unitRatiosFromHourly(profile: Profile, unitHourly: Figure, basis: UnitBasis, missingBasisPrefix: string): UnitRatios {
	const cite = unitHourly.covered ? unitHourly.citations : [];
	const hourlyFormula = unitHourly.covered ? unitHourly.formula : "";
	const withHourly = (make: (hourly: number) => Figure): Figure => (unitHourly.covered ? make(unitHourly.value) : uncovered(unitHourly.reason));
	const needs = (value: number | null, what: string, make: (value: number, hourly: number) => Figure): Figure =>
		value === null ? uncovered(`${missingBasisPrefix} ${what}`) : withHourly((hourly) => make(value, hourly));
	const bps = basis.bytes_per_second;
	const t = basis.time_per_repetition_ns;
	const ops = basis.operations_per_repetition;
	const usdPerGbS = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) => figure(hourly / (rate / 1e9), "USD per hour per GB/s", `(${hourlyFormula}) ÷ (${rate} bytes per second ÷ 10^9)`, cite))
		: null;
	const usdPerTb = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) =>
				figure((hourly * (1e12 / rate)) / 3600, "USD per 10^12 bytes", `(${hourlyFormula}) × (10^12 ÷ ${rate} bytes per second) ÷ 3600 seconds`, cite),
			)
		: null;
	const compute = profile.per_operation
		? needs(t, "a time per repetition", (time, hourly) =>
				figure(
					(hourly / 3600) * (time / ops / 1e9) * 1e6,
					"USD per 10^6 operations",
					`((${hourlyFormula}) ÷ 3600 seconds) × (${time} ns ÷ ${ops} operations per repetition ÷ 10^9) × 10^6`,
					cite,
				),
			)
		: null;
	return {
		usd_per_hour: unitHourly,
		usd_per_gb_s: usdPerGbS,
		usd_per_tb_transferred: usdPerTb,
		compute_usd_per_1m_ops: compute,
		usd_per_1m_ops: compute,
	};
}

/** A Lookup's row, or the reason it has none. */
function rowOf(found: Lookup): PriceRow | string {
	return found.found ? found.row : found.reason;
}

const money = (value: number): string => `${value}`;

/**
 * What a volume costs a month: storage, and provisioned IOPS and throughput
 * above what the volume type includes. gp3 includes 3,000 IOPS and 125 MiB/s;
 * io2 includes none, and prices its IOPS in three tiers. AWS bills a
 * volume's GiB at its price per GB-month. Any other type is not covered, nor
 * is a size or IOPS not above 0, or a gp3 volume without a throughput above 0.
 */
export function volumeMonthly(files: readonly IndexedPriceFile[], region: string, name: string, volume: VolumeSpec): Figure {
	const where = `volume ${name} (${volume.type}, ${volume.size_gib} GiB${volume.iops === undefined ? "" : `, ${volume.iops} IOPS`}${volume.throughput_mib_s === undefined ? "" : `, ${volume.throughput_mib_s} MiB/s`})`;
	if (!PRICED_VOLUME_TYPES.includes(volume.type)) return uncovered(`${where}: the EBS volume type ${volume.type} is not one this Method prices (${PRICED_VOLUME_TYPES.join(" and ")} only)`);
	const positive = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
	if (!positive(volume.size_gib)) return uncovered(`${where}: size_gib is not a finite number above 0`);
	const volumeIops = volume.iops;
	if (!positive(volumeIops)) return uncovered(`${where}: iops is not a finite number above 0`);
	const throughputMibS = volume.throughput_mib_s;
	if (volume.type === "gp3" && !positive(throughputMibS)) return uncovered(`${where}: a gp3 volume's throughput_mib_s is not a finite number above 0`);
	const storage = rowOf(ebsStorage(files, region, volume.type));
	if (typeof storage === "string") return uncovered(storage);
	const citations: Citation[] = [citationOf(storage)];
	let total = volume.size_gib * storage.price_usd;
	const parts = [`${volume.size_gib} GiB × ${money(storage.price_usd)} per GB-month`];
	if (volume.type === "gp3") {
		const iops = Math.max(0, volumeIops - GP3_INCLUDED_IOPS);
		if (iops > 0) {
			const rate = rowOf(ebsIops(files, region, "gp3", "EBS IOPS"));
			if (typeof rate === "string") return uncovered(rate);
			citations.push(citationOf(rate));
			total += iops * rate.price_usd;
			parts.push(`(${volumeIops} − ${GP3_INCLUDED_IOPS}) IOPS × ${money(rate.price_usd)} per IOPS-month`);
		}
		const throughput = Math.max(0, (throughputMibS as number) - GP3_INCLUDED_THROUGHPUT_MIB_S);
		if (throughput > 0) {
			const rate = rowOf(ebsThroughput(files, region, "gp3"));
			if (typeof rate === "string") return uncovered(rate);
			citations.push(citationOf(rate));
			const per = mibPerThroughputUnit(rate);
			total += (throughput / per) * rate.price_usd;
			parts.push(`(${volume.throughput_mib_s} − ${GP3_INCLUDED_THROUGHPUT_MIB_S}) MiB/s${per === 1 ? "" : ` ÷ ${per}`} × ${money(rate.price_usd)} per ${rate.unit}`);
		}
	} else {
		for (const tier of IO2_TIERS) {
			const iops = Math.min(volumeIops, tier.to) - tier.from;
			if (iops <= 0) continue;
			const rate = rowOf(ebsIops(files, region, "io2", tier.group));
			if (typeof rate === "string") return uncovered(rate);
			citations.push(citationOf(rate));
			total += iops * rate.price_usd;
			parts.push(`${iops} IOPS (${tier.group}) × ${money(rate.price_usd)} per IOPS-month`);
		}
	}
	return figure(total, "USD per month", `${where}: ${parts.join(" + ")}`, citations);
}

/** A covered figure's value, or null. */
export const valueOf = (f: Figure | null): number | null => (f !== null && f.covered ? f.value : null);
export const citationsOf = (...figures: Array<Figure | null>): Citation[] => figures.flatMap((f) => (f !== null && f.covered ? f.citations : []));
