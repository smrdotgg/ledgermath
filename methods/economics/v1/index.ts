/**
 * Method economics, version 1: unit economics for every Series, each figure
 * citing the AWS prices it was made from.
 *
 *     const file = derive({ runs, prices, volumes });   // pure
 *     writeFileSync(out, serialize(file));
 *
 * Its input is Method runs v1's Derivations (the figures of every Series),
 * the daily price files (prices/<yyyy>/<mm>/<dd>/aws.json, each as loaded,
 * with its path and the SHA-256 of its bytes, which the file records, so a
 * reader can tell the prices cited from any other file at that path), the
 * EBS volumes the disk benchmarks name (the schedule's), and, optionally,
 * the files of other Methods (ops, requests), which it reads only to say
 * which of them derived each Series. Nothing else: no clock, no network.
 *
 * For each Series: the newest split-fact group (the group of its newest
 * counted Run) and that group's median time per repetition and bytes per
 * second, as runs v1 gives them; the On-Demand price of the Series' instance
 * type in the Region of its Availability Zone, from the newest price file
 * that holds it; for a disk benchmark on an attached volume, the volume's
 * price too; and from those, the ratios that apply to its benchmark (a price
 * per GB/s, per 10,000 IOPS, per million operations, per GB transferred).
 * A price no file holds (an instance type a file was not cut for, a product
 * an older rule set did not select) is reported as not covered, with why,
 * never guessed.
 *
 * Same inputs, same bytes: every list is sorted in byte order, the price
 * files by their own fetch time, whatever order they come in.
 */

import { canonicalJson, compareText } from "../../run";
import type { DerivationsFile as RunsFile, SeriesDerivation as RunsSeries } from "../../runs/v1/output";
import { type CitedRun, compareSeries, type SeriesIdentity } from "../../series";
import {
	citationOf,
	type IndexedPriceFile,
	instanceHourly,
	internetEgress,
	intraRegionTransfer,
	type LoadedPriceFile,
	newestFirst,
	regionOfZoneId,
	s3ExpressData,
	s3ExpressRequest,
	s3StandardRequest,
} from "./prices";
import {
	type Figure,
	figure,
	GP3_INCLUDED_IOPS,
	GP3_INCLUDED_THROUGHPUT_MIB_S,
	HOURS_PER_MONTH,
	IO2_TIERS,
	OPERATIONS_PER_REPETITION,
	type Profile,
	profileOf,
	S3_EXPRESS_SERVICE,
	uncovered,
	type VolumeSpec,
	volumeMonthly,
} from "./ratios";

export type { Citation, LoadedPriceFile, PriceFileLike } from "./prices";
export { loadPriceFile, SHA256, sha256Of } from "./prices";
export type { Figure, Profile, VolumeSpec } from "./ratios";

export interface MethodName {
	name: "economics";
	version: 1;
}

export const METHOD: MethodName = { name: "economics", version: 1 };

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series of Method runs, version 1, as LedgerMath defines it (not this Method). A Series whose target is not an AWS " +
		"instance in an Availability Zone whose Region can be read, or whose instance type no price file prices, is listed as not covered, with why.",
	basis:
		"The group of the Series' newest counted Run (runs version 1's split-fact groups), and that group's 50th percentiles across its counted Runs: " +
		"the time per repetition in nanoseconds and, where the benchmark observed bytes per repetition, the bytes per second. Each figure is made " +
		"from these medians, and cites the Runs behind them.",
	prices:
		"Each price is the newest price file's that holds it, the files ordered by when each was fetched: a price is found by AWS's own attributes " +
		"(product family, Region, instance type or volume type, group, usage type, unit), whatever rule set the file was cut with. A price no file " +
		"holds is not covered, and the figures that need it say which price and why. Every figure cites each price it used: the price file's path, " +
		"the SKU, the rate code, the USD price as AWS wrote it, AWS's unit, and the rule that selected the SKU. The Method's file records the " +
		"SHA-256 of each price file it read (price_files), and the data API serves those files, byte for byte, at v1/prices/<yyyy-mm-dd>.json.",
	volume:
		"For a disk benchmark whose disk param names an attached EBS volume: the volume's type, size, IOPS and throughput as the schedule given " +
		"to the Method names them (source: schedule), which every volume figure is made from. The Runs do not record a volume's provisioning, so " +
		"a schedule that changes a volume reprices its Series' Runs, old ones too, at the next derivation; the volume a figure used is always beside it.",
	usd_per_hour: "The On-Demand price per hour of the Series' instance type in its Region: Linux, shared tenancy, no pre-installed software, no licence, no capacity reservation.",
	volume_usd_per_month:
		"For a disk benchmark whose disk is an attached EBS volume: the volume's storage (its GiB at the price per GB-month) plus its provisioned IOPS and " +
		"throughput above what its type includes. gp3 includes 3,000 IOPS and 125 MiB/s, and its throughput price per GiBps-month is divided by 1,024 for " +
		"each MiB/s. io2 includes none, and prices the first 32,000 IOPS of a volume, the next 32,000, and every IOPS above 64,000 at three rates.",
	volume_usd_per_hour: "The volume's price per month divided by 730 hours.",
	total_usd_per_hour:
		"What the box costs while the benchmark runs: the instance's price per hour, plus the attached volume's per hour for a benchmark on one. Every " +
		"ratio below is made from it. The root volume and the instance store are not priced apart: an instance store is in the instance's price.",
	usd_per_gb_s:
		"For a benchmark whose bytes per second is a sustained rate (memory read and write, a sequential disk read, an S3 or network throughput): " +
		"the total price per hour divided by the bytes per second in units of 10^9: what one GB/s of that rate costs for an hour.",
	usd_per_tb_transferred: "Beside it: the total price per hour × (10^12 / the bytes per second) / 3,600, what the box's time costs to move 10^12 bytes at that rate.",
	usd_per_10k_iops:
		"For a benchmark whose repetition is one I/O to a disk (a sequential io_uring read aside, and a disk_write with sync none, whose writes the page cache " +
		"absorbs, so its rate is the page cache's and not the device's): IOPS is 10^9 / the time per repetition in nanoseconds, " +
		"and this is the total price per hour divided by (IOPS / 10,000).",
	usd_per_10k_iops_month: "The same, per month: the total price per hour × 730 / (IOPS / 10,000).",
	compute_usd_per_1m_ops:
		"For a benchmark whose repetition is a fixed number of operations (a system call, a hash, a sort, 10,000 critical sections of a mutex, a disk I/O) " +
		"and for an S3 request benchmark: what the box's time costs per million operations, (the total price per hour / 3,600) × (the time per " +
		"repetition in nanoseconds / the operations per repetition / 10^9) × 10^6.",
	usd_per_1m_ops:
		"For an S3 request benchmark: AWS's price for a million of its requests, GET and HEAD at the Tier2 price, PUT at the Tier1 price, of S3 Express " +
		"One Zone for that Service and of S3 Standard otherwise; the box's time is apart, in compute_usd_per_1m_ops. For any other benchmark the box's time is the whole cost, so it is compute_usd_per_1m_ops.",
	transfer_usd_per_gb:
		"What AWS charges per GB for the bytes a benchmark moves: between Availability Zones, twice the price per GB of data transferred within the " +
		"Region (it is charged out of one zone and into the other); within one Availability Zone, between instances over private addresses, 0; to " +
		"or from S3 Express One Zone, its price per GB of object retrieval (GET) or upload (PUT). Not shown where no such charge applies.",
	internet_egress_usd_per_gb:
		"Beside a benchmark that moves data over a network, for reference: the first paid tier of data transfer out of the Region to the internet, " +
		"the tier beginning lowest among those priced above zero.",
	covered: "A figure that applies but cannot be made (a price no file holds, no counted Run, a division that would not give a finite number) is not covered, with why; a figure that does not apply to the benchmark is null.",
};

/** Another Method's file, read only for which Series it derived. */
export interface OtherDerivations {
	method: { name: string; version: number };
	derivations: ReadonlyArray<{ series: { id: string } }>;
}

export interface EconomicsInput {
	/** Method runs v1's Derivations. */
	runs: RunsFile;
	/** Every price file to read, as loaded, each with its path. */
	prices: readonly LoadedPriceFile[];
	/** The attached EBS volumes, by the name a disk benchmark's `disk` param gives them. */
	volumes?: Readonly<Record<string, VolumeSpec>>;
	/** Other Methods' files (ops, requests), read only for which Series each derived. */
	others?: readonly OtherDerivations[];
}

/** What every figure of a Series is made from. */
export interface Basis {
	time_per_repetition_ns: number | null;
	bytes_per_second: number | null;
	operations_per_repetition: number;
	/** 10^9 × operations per repetition / time per repetition. */
	operations_per_second: number | null;
	/** 10^9 / time per repetition, for a benchmark whose repetition is one I/O. */
	iops: number | null;
}

export interface Ratios {
	usd_per_hour: Figure;
	volume_usd_per_month: Figure | null;
	volume_usd_per_hour: Figure | null;
	total_usd_per_hour: Figure;
	usd_per_gb_s: Figure | null;
	usd_per_tb_transferred: Figure | null;
	usd_per_10k_iops: Figure | null;
	usd_per_10k_iops_month: Figure | null;
	usd_per_1m_ops: Figure | null;
	compute_usd_per_1m_ops: Figure | null;
	transfer_usd_per_gb: Figure | null;
	internet_egress_usd_per_gb: Figure | null;
}

export interface SeriesEconomics {
	method: MethodName;
	series: SeriesIdentity;
	/** The Runs behind the basis: the newest group's counted Runs, as runs v1 cites them. */
	runs: CitedRun[];
	/** The Region of the target's Availability Zone, or null. */
	region: string | null;
	/** The newest group: the group of the Series' newest counted Run, or null when no Run counts. */
	group_id: string | null;
	/** Counted Runs in the whole Series. */
	series_run_count: number;
	/** Counted Runs in the newest group: the Runs behind the basis. */
	group_run_count: number;
	/** The other Methods given that derived this Series too. */
	derived_by: Array<{ name: string; version: number }>;
	profile: Profile;
	/** The attached volume the benchmark used, when it used one, as the schedule gave it: what its volume figures are made from. */
	volume: SeriesVolume | null;
	basis: Basis;
	/** Whether the instance's price is covered: false when no file holds it, with why. */
	covered: boolean;
	reason: string | null;
	ratios: Ratios;
}

/** An attached volume as a Series used it: its name (the disk param), its spec, and where the spec was read (the schedule given to the Method). */
export type SeriesVolume = VolumeSpec & { name: string; source: "schedule" };

export interface PriceFileRead {
	path: string;
	/** sha256:<hex> of the file's bytes, as read. */
	sha256: string;
	fetched_at: string;
	rules: { name: string; version: number };
	region: string;
	instance_types: string[];
}

export interface RegionReference {
	region: string;
	internet_egress_usd_per_gb: Figure;
	cross_az_transfer_usd_per_gb: Figure;
}

export interface EconomicsFile {
	schema: "ledgermath.derivations/1";
	method: MethodName;
	definitions: Record<string, string>;
	/** The fixed numbers of AWS's pricing rules the figures use. */
	constants: {
		hours_per_month: number;
		gp3_included_iops: number;
		gp3_included_throughput_mib_s: number;
		/** io2's IOPS tiers; `to` null for the last, which has no end. */
		io2_tiers: Array<{ group: string; from: number; to: number | null }>;
		operations_per_repetition: Record<string, number>;
	};
	/** The price files read, newest first. */
	price_files: PriceFileRead[];
	/** The attached volumes given, by name. */
	volumes: Array<VolumeSpec & { name: string }>;
	/** Each Region of a Series: its prices for data out to the internet and between Availability Zones. */
	regions: RegionReference[];
	derivations: SeriesEconomics[];
}

/** The basis of a Series: its newest group's medians, and the Runs behind them. */
function basisOf(series: RunsSeries, profile: Profile): { basis: Basis; group: string | null; groupRuns: number; seriesRuns: number; runs: CitedRun[] } {
	let newest: string | null = null;
	for (const point of series.points) if (point.counted && point.time_per_repetition_ns !== null) newest = point.group;
	const seriesRuns = series.percentiles.time_per_repetition_ns?.count ?? 0;
	const group = newest === null ? undefined : series.groups.find((candidate) => candidate.id === newest);
	const time = group?.percentiles.time_per_repetition_ns ?? null;
	const bytes = group?.percentiles.bytes_per_second ?? null;
	const t = time?.p50 ?? null;
	const ops = profile.operations_per_repetition;
	const cited = new Map(series.runs.map((run) => [run.id, run]));
	const runs = (time?.runs ?? []).flatMap((id) => {
		const run = cited.get(id);
		return run === undefined ? [] : [run];
	});
	const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;
	const finite = (value: number): number | null => (Number.isFinite(value) ? value : null);
	return {
		basis: {
			time_per_repetition_ns: t,
			bytes_per_second: bytes?.p50 ?? null,
			operations_per_repetition: ops,
			operations_per_second: positive(t) ? finite((1e9 * ops) / t) : null,
			iops: profile.iops && positive(t) ? finite(1e9 / t) : null,
		},
		group: newest,
		groupRuns: time?.count ?? 0,
		seriesRuns,
		runs,
	};
}

/** The reason a figure that needs another is not covered: the other's reason. */
const because = (f: Figure): Figure => (f.covered ? f : uncovered(f.reason));

function lookupFigure(found: ReturnType<typeof instanceHourly>, scale: number, unit: string, formula: (price: number) => string): Figure {
	if (!found.found) return uncovered(found.reason);
	return figure(found.row.price_usd * scale, unit, formula(found.row.price_usd), [citationOf(found.row)]);
}

function deriveSeries(
	series: RunsSeries,
	files: readonly IndexedPriceFile[],
	volumes: Readonly<Record<string, VolumeSpec>>,
	derivedBy: ReadonlyMap<string, Array<{ name: string; version: number }>>,
): SeriesEconomics {
	const identity = series.series;
	const { target } = identity;
	const profile = profileOf(identity.benchmark, identity.params, identity.service);
	const { basis, group, groupRuns, seriesRuns, runs } = basisOf(series, profile);
	const instanceType = target.provider === "aws" ? (target.instance_type ?? null) : null;
	const region = target.provider === "aws" ? regionOfZoneId(target.availability_zone_id) : null;
	const volume: SeriesVolume | null = profile.disk !== null && Object.hasOwn(volumes, profile.disk) ? { name: profile.disk, ...(volumes[profile.disk] as VolumeSpec), source: "schedule" } : null;

	let instance: Figure;
	if (target.provider !== "aws") instance = uncovered(`the Series ran on provider ${target.provider}, and only AWS's prices are read`);
	else if (instanceType === null) instance = uncovered("the Series' Runs could not read their instance type");
	else if (region === null) instance = uncovered(`the Region of Availability Zone ID ${target.availability_zone_id ?? "(none recorded)"} cannot be read`);
	else instance = lookupFigure(instanceHourly(files, region, instanceType), 1, "USD per hour", (price) => `the On-Demand Linux price of ${instanceType} in ${region}, ${price} per hour`);

	let volumeMonth: Figure | null = null;
	let volumeHour: Figure | null = null;
	if (volume !== null) {
		volumeMonth = region === null ? uncovered("the Region of the Series' Availability Zone cannot be read") : volumeMonthly(files, region, volume.name, volume);
		volumeHour = volumeMonth.covered
			? figure(volumeMonth.value / HOURS_PER_MONTH, "USD per hour", `(${volumeMonth.formula}) ÷ ${HOURS_PER_MONTH} hours`, volumeMonth.citations)
			: because(volumeMonth);
	}
	let total: Figure;
	if (!instance.covered) total = because(instance);
	else if (volumeHour !== null && !volumeHour.covered) total = because(volumeHour);
	else if (volumeHour !== null && volumeHour.covered) {
		total = figure(instance.value + volumeHour.value, "USD per hour", "the instance's price per hour + the volume's price per hour", [...instance.citations, ...volumeHour.citations]);
	} else total = figure(instance.value, "USD per hour", "the instance's price per hour", instance.citations);

	const t = basis.time_per_repetition_ns;
	const bps = basis.bytes_per_second;
	const withTotal = (make: (hourly: number) => Figure): Figure => (total.covered ? make(total.value) : because(total));
	const needs = (value: number | null, what: string, make: (value: number, hourly: number) => Figure): Figure =>
		value === null ? uncovered(`no counted Run of the newest group gives ${what}`) : withTotal((hourly) => make(value, hourly));
	const cite = total.covered ? total.citations : [];

	const usdPerGbS = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) => figure(hourly / (rate / 1e9), "USD per hour per GB/s", `${hourly} per hour ÷ (${rate} bytes per second ÷ 10^9)`, cite))
		: null;
	const usdPerTb = profile.bandwidth
		? needs(bps, "bytes per second", (rate, hourly) =>
				figure((hourly * (1e12 / rate)) / 3600, "USD per 10^12 bytes", `${hourly} per hour × (10^12 ÷ ${rate} bytes per second) ÷ 3600 seconds`, cite),
			)
		: null;
	const iops = basis.iops;
	const usdPer10kIops = profile.iops
		? needs(iops, "a time per repetition", (rate, hourly) => figure(hourly / (rate / 10000), "USD per hour per 10,000 IOPS", `${hourly} per hour ÷ (${rate} IOPS ÷ 10,000)`, cite))
		: null;
	const usdPer10kIopsMonth = profile.iops
		? needs(iops, "a time per repetition", (rate, hourly) =>
				figure((hourly * HOURS_PER_MONTH) / (rate / 10000), "USD per month per 10,000 IOPS", `${hourly} per hour × ${HOURS_PER_MONTH} hours ÷ (${rate} IOPS ÷ 10,000)`, cite),
			)
		: null;
	const ops = basis.operations_per_repetition;
	const compute =
		profile.per_operation || profile.s3_request !== null
			? needs(t, "a time per repetition", (time, hourly) =>
					figure(
						(hourly / 3600) * (time / ops / 1e9) * 1e6,
						"USD per 10^6 operations",
						`(${hourly} per hour ÷ 3600 seconds) × (${time} ns ÷ ${ops} operations per repetition ÷ 10^9) × 10^6`,
						cite,
					),
				)
			: null;
	let perMillion: Figure | null = compute;
	if (profile.s3_request !== null) {
		const { tier, verb } = profile.s3_request;
		const express = identity.service === S3_EXPRESS_SERVICE;
		const kind = express ? "S3 Express One Zone" : "S3 Standard";
		perMillion =
			region === null
				? uncovered("the Region of the Series' Availability Zone cannot be read")
				: lookupFigure((express ? s3ExpressRequest : s3StandardRequest)(files, region, tier), 1e6, "USD per 10^6 requests", (price) => `${kind}'s ${tier} price (${verb}), ${price} per request × 10^6`);
	}

	let transfer: Figure | null = null;
	if (profile.transfer !== null) {
		if (profile.transfer === "same_az") transfer = figure(0, "USD per GB", "data transferred between instances in one Availability Zone over private addresses is free", []);
		else if (region === null) transfer = uncovered("the Region of the Series' Availability Zone cannot be read");
		else if (profile.transfer === "cross_az") {
			const found = intraRegionTransfer(files, region);
			transfer = found.found
				? figure(2 * found.row.price_usd, "USD per GB", `2 × ${found.row.price_usd} per GB transferred between Availability Zones (out of one, into the other)`, [citationOf(found.row)])
				: uncovered(found.reason);
		} else {
			const kind = profile.transfer === "s3_express_retrieval" ? "Retrieval" : "Upload";
			transfer = lookupFigure(s3ExpressData(files, region, kind), 1, "USD per GB", (price) => `S3 Express One Zone's price per GB of object ${kind.toLowerCase()}, ${price}`);
		}
	}
	const egress = profile.network
		? region === null
			? uncovered("the Region of the Series' Availability Zone cannot be read")
			: lookupFigure(internetEgress(files, region), 1, "USD per GB", (price) => `the first paid tier of data out of ${region} to the internet, ${price} per GB`)
		: null;

	return {
		method: METHOD,
		series: identity,
		runs,
		region,
		group_id: group,
		series_run_count: seriesRuns,
		group_run_count: groupRuns,
		derived_by: derivedBy.get(identity.id) ?? [],
		profile,
		volume,
		basis,
		covered: instance.covered,
		reason: instance.covered ? null : instance.reason,
		ratios: {
			usd_per_hour: instance,
			volume_usd_per_month: volumeMonth,
			volume_usd_per_hour: volumeHour,
			total_usd_per_hour: total,
			usd_per_gb_s: usdPerGbS,
			usd_per_tb_transferred: usdPerTb,
			usd_per_10k_iops: usdPer10kIops,
			usd_per_10k_iops_month: usdPer10kIopsMonth,
			usd_per_1m_ops: perMillion,
			compute_usd_per_1m_ops: compute,
			transfer_usd_per_gb: transfer,
			internet_egress_usd_per_gb: egress,
		},
	};
}

/** Which other Methods derived each Series, sorted by name and version. */
function derivedByIndex(others: readonly OtherDerivations[]): Map<string, Array<{ name: string; version: number }>> {
	const index = new Map<string, Map<string, { name: string; version: number }>>();
	for (const other of others) {
		const name = { name: other.method.name, version: other.method.version };
		for (const derivation of other.derivations) {
			const id = derivation.series.id;
			const methods = index.get(id) ?? new Map<string, { name: string; version: number }>();
			methods.set(canonicalJson(name), name);
			index.set(id, methods);
		}
	}
	return new Map(
		[...index].map(([id, methods]) => [id, [...methods.values()].sort((a, b) => compareText(a.name, b.name) || a.version - b.version)]),
	);
}

function regionReference(files: readonly IndexedPriceFile[], region: string): RegionReference {
	const egress = internetEgress(files, region);
	const intra = intraRegionTransfer(files, region);
	return {
		region,
		internet_egress_usd_per_gb: egress.found
			? figure(egress.row.price_usd, "USD per GB", `the first paid tier of data out of ${region} to the internet, ${egress.row.price_usd} per GB`, [citationOf(egress.row)])
			: uncovered(egress.reason),
		cross_az_transfer_usd_per_gb: intra.found
			? figure(2 * intra.row.price_usd, "USD per GB", `2 × ${intra.row.price_usd} per GB transferred between Availability Zones (out of one, into the other)`, [citationOf(intra.row)])
			: uncovered(intra.reason),
	};
}

/**
 * The economics of every Series of runs v1's Derivations, from the price
 * files given. Pure: the same inputs give the same result, whatever order the
 * price files and other Methods' files come in.
 */
export function derive(input: EconomicsInput): EconomicsFile {
	const files = newestFirst(input.prices);
	const volumes = input.volumes ?? {};
	const derivedBy = derivedByIndex(input.others ?? []);
	const derivations = input.runs.derivations.map((series) => deriveSeries(series, files, volumes, derivedBy)).sort((a, b) => compareSeries(a.series, b.series));
	const regions = [...new Set(derivations.flatMap((derivation) => (derivation.region === null ? [] : [derivation.region])))].sort(compareText);
	return {
		schema: "ledgermath.derivations/1",
		method: METHOD,
		definitions: DEFINITIONS,
		constants: {
			hours_per_month: HOURS_PER_MONTH,
			gp3_included_iops: GP3_INCLUDED_IOPS,
			gp3_included_throughput_mib_s: GP3_INCLUDED_THROUGHPUT_MIB_S,
			io2_tiers: IO2_TIERS.map((tier) => ({ group: tier.group, from: tier.from, to: Number.isFinite(tier.to) ? tier.to : null })),
			operations_per_repetition: { ...OPERATIONS_PER_REPETITION },
		},
		price_files: files.map((file) => ({ path: file.path, sha256: file.sha256, fetched_at: file.fetched_at, rules: file.rules, region: file.region, instance_types: file.instance_types })),
		volumes: Object.keys(volumes)
			.sort(compareText)
			.map((name) => ({ name, ...(volumes[name] as VolumeSpec) })),
		regions: regions.map((region) => regionReference(files, region)),
		derivations,
	};
}

/** The attached EBS volumes a schedule names, by name: each target's `volumes`, the first of a name kept. */
export function volumesFromSchedule(schedule: { targets: ReadonlyArray<{ volumes?: ReadonlyArray<{ name: string } & VolumeSpec> }> }): Record<string, VolumeSpec> {
	const volumes: Record<string, VolumeSpec> = {};
	for (const target of schedule.targets) {
		for (const volume of target.volumes ?? []) {
			if (Object.hasOwn(volumes, volume.name)) continue;
			const spec: VolumeSpec = { type: volume.type, size_gib: volume.size_gib, iops: volume.iops };
			if (volume.throughput_mib_s !== undefined) spec.throughput_mib_s = volume.throughput_mib_s;
			volumes[volume.name] = spec;
		}
	}
	return volumes;
}

/** The file's bytes: JSON, two-space indented, with a final newline. */
export function serialize(file: EconomicsFile): string {
	return `${JSON.stringify(file, null, 2)}\n`;
}
