/**
 * Method economics, version 1: unit economics for every Series, each figure
 * citing the AWS prices it was made from.
 *
 *     const evidence = await gather(files, runs, fetchBlob);   // the only I/O: dump blobs by hash
 *     const file = derive({ runs, prices, evidence });         // pure
 *     writeFileSync(out, serialize(file));
 *
 * Its input is Method runs v1's Derivations (the figures of every Series),
 * the daily price files (prices/<yyyy>/<mm>/<dd>/aws.json, each as loaded,
 * with its path and the SHA-256 of its bytes, which the file records, so a
 * reader can tell the prices cited from any other file at that path), the
 * EBS volume each Run of a disk benchmark's newest group recorded in its
 * dump (gather(), evidence.ts), and, optionally, the files of other Methods
 * (ops, requests), which it reads only to say which of them derived each
 * Series. Nothing else: no clock, no network, no schedule.
 *
 * For each Series: the newest split-fact group (the group of its newest
 * counted Run) and that group's median time per repetition and bytes per
 * second, as runs v1 gives them; the On-Demand price of the Series' instance
 * type in the Region of its Availability Zone, from the newest price file
 * that holds it; for a disk benchmark on an EBS volume (its root volume or
 * an attached one), the volume's price too, as its Runs recorded the volume;
 * and from those, the ratios that apply to its benchmark (a price
 * per GB/s, per 10,000 IOPS, per million operations, per GB transferred).
 * A price no file holds (an instance type a file was not cut for, a product
 * an older rule set did not select) is reported as not covered, with why,
 * never guessed.
 *
 * Same inputs, same bytes: every list is sorted in byte order, the price
 * files by their own fetch time, whatever order they come in.
 */

import type { DerivationsFile as OpsFile, SeriesDerivation as OpsSeries } from "../../ops/v1/index";
import { canonicalJson, compareText } from "../../run";
import type { DerivationsFile as RunsFile, SeriesDerivation as RunsSeries } from "../../runs/v1/output";
import { type CitedRun, compareSeries, type SeriesIdentity } from "../../series";
import { type Basis, basisOf } from "./basis";
import { cpuOfGroup, isEbsDisk, type ObservedCpu, type VolumeEvidence, type VolumeSource, volumeOfGroup } from "./evidence";
import {
	bucketRegionOf,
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
	type UnitRatios,
	unitRatiosFromHourly,
	uncovered,
	type VolumeSpec,
	volumeMonthly,
} from "./ratios";

export type { Citation, LoadedPriceFile, PriceFileLike } from "./prices";
export { bucketRegionOf, HOME_S3_REGION, loadPriceFile, SHA256, sha256Of } from "./prices";
export type { Basis } from "./basis";
export { usesOpsBasis } from "./basis";
export type { CpuSections, CpuSource, CpuTopology, Gathered, GatherOptions, ObservedCpu, ObservedVolume, RunCpu, RunVolume, VolumeEvidence, VolumeSections, VolumeSource } from "./evidence";
export { cpuOfGroup, cpuOfRun, cpuText, gather, isEbsDisk, volumeOfGroup, volumeOfRun } from "./evidence";
export type { Figure, Profile, UnitBasis, UnitRatios, VolumeSpec } from "./ratios";
export { unitRatiosFromHourly } from "./ratios";

export interface MethodName {
	name: "economics";
	version: 1;
}

export const METHOD: MethodName = { name: "economics", version: 1 };

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series of Method runs, version 1, as LedgerMath defines it (not this Method). " +
		"A Series is marked not covered with a reason if it is non-AWS, its Region is unreadable, or no price file prices its instance type.",
	basis:
		"Uses the split-fact group of the Series' newest counted Run from Method runs v1. " +
		"Takes that group's 50th percentiles across counted Runs for time per repetition in nanoseconds and, when observed, bytes per second. " +
		"For a sustained-bandwidth Series in Method ops v1, uses ops v1's newest positive-throughput group when it is newer or counts more Runs. " +
		"Every figure uses these medians and cites the Runs behind them.",
	prices:
		"Each price comes from the newest price file that holds it, ordered by fetch time. " +
		"Prices match AWS attributes (product family, Region, instance or volume type, group, usage type, unit) regardless of rule set version. " +
		"Missing prices mark dependent figures as not covered with the missing price and reason. " +
		"Every figure cites each price file path, SKU, rate code, raw AWS USD price, AWS unit, and selecting rule. " +
		"The Method's file records each price file's SHA-256 (price_files), and the data API serves them byte for byte at v1/prices/<yyyy-mm-dd>.json.",
	volume:
		"Applies to disk benchmarks whose disk param names an EBS volume (root_volume or an attached volume, not instance_store). " +
		"Records the volume type, size, IOPS, and throughput from counted Runs of the newest group, which all volume figures use. " +
		"Each before-dump holds EC2 volume descriptions (ec2_volumes), instance info (ec2_instance, naming the root device), and disk setup (provision). " +
		"An attached volume matches the ready provision entry for the disk param, looked up in ec2_volumes by volume ID. " +
		"Each Run's spec comes from ec2_volumes (what AWS bills). " +
		"The declared provision spec is used only when ec2_volumes is unreadable, or when ec2_volumes lacks throughput while matching type, size, and IOPS. " +
		"A spec is complete when size is above 0, IOPS is above 0 for gp3 and io2, and throughput is above 0 for gp3. " +
		"Every counted Run must record the exact same complete spec. " +
		"source is ec2_volumes when every Run came from ec2_volumes, or provision otherwise. " +
		"If any counted Run lacks a spec or two Runs disagree, volume is null and volume-dependent figures are not covered (instance pricing still applies).",
	volume_by_group:
		"Each group's recorded EBS volume spec, keyed by runs v1's group letter. " +
		"Populated for every group of an EBS Series (null if missing, disagreeing, or non-AWS), and empty for non-EBS Series.",
	usd_per_hour: "The On-Demand hourly price of the Series' instance type in its Region: Linux, shared tenancy, no pre-installed software, no license, no capacity reservation.",
	volume_usd_per_month:
		"For disk benchmarks on an EBS volume (root or attached), sums storage (GiB times price per GB-month) plus extra provisioned IOPS and throughput. " +
		"gp3 includes 3,000 IOPS and 125 MiB/s, dividing its GiBps-month throughput price by 1,024 per MiB/s. " +
		"io2 includes no baseline IOPS and prices up to 32,000 IOPS, the next 32,000, and above 64,000 at three tiered rates. " +
		"Other volume types are not covered. " +
		"Null for non-disk benchmarks and instance store, which is included in the instance price.",
	volume_usd_per_hour:
		"Monthly EBS volume price divided by a normalized 730-hour average month (365 × 24 / 12) for comparable hourly rates. " +
		"AWS prorates actual calendar-month seconds.",
	total_usd_per_hour:
		"What the machine costs per hour while running the benchmark: instance hourly price plus, for EBS disk benchmarks, the volume hourly price. " +
		"For instance-store and non-disk benchmarks, this equals the instance hourly price alone. " +
		"Every ratio below builds from this figure.",
	usd_per_gb_s:
		"Hourly machine cost per GB/s (10^9 bytes/s) measured over the benchmark's sample window: total_usd_per_hour divided by GB/s. " +
		"Short windows on burstable instances measure burst bandwidth, not sustained baseline capacity. " +
		"On S3 Series, this covers EC2 client compute alone. " +
		"It excludes S3 request fees, S3 Express data charges in transfer_usd_per_gb, inter-Region S3 transfer, and storage. " +
		"On net_throughput, this prices the client EC2 instance alone, so a dedicated equal-sized peer receiver doubles machine cost.",
	usd_per_tb_transferred:
		"Machine cost to transfer 10^12 bytes: total_usd_per_hour × (10^12 / bytes per second) / 3,600. " +
		"On S3 Series, this covers EC2 client compute alone and excludes S3 request, data, inter-Region transfer, and storage charges. " +
		"On net_throughput, this prices the client EC2 instance alone (an equal-sized peer receiver doubles machine cost).",
	usd_per_10k_iops:
		"For single-I/O disk benchmarks (excluding sequential io_uring reads and disk_write with sync none, which measure page cache): IOPS is 10^9 / time per repetition in nanoseconds. " +
		"Computes total_usd_per_hour divided by (IOPS / 10,000).",
	usd_per_10k_iops_month: "Monthly version of usd_per_10k_iops using a normalized 730-hour average month (365 × 24 / 12): total_usd_per_hour × 730 / (IOPS / 10,000).",
	compute_usd_per_1m_ops:
		"Applies to fixed-operation benchmarks (syscall, hash, sort, mutex at 10,000 critical sections, memory_latency, context_switch, disk I/O) and S3 request benchmarks. " +
		"Computes machine cost per million operations: (total_usd_per_hour / 3,600) × (time_per_repetition_ns / operations_per_repetition / 10^9) × 10^6.",
	usd_per_1m_ops:
		"For S3 request benchmarks, gives AWS's price per million requests in the bucket's Region: GET and HEAD at Tier2, PUT at Tier1. " +
		"Machine compute time is reported separately in compute_usd_per_1m_ops. " +
		"For all other benchmarks, machine time is the full cost, so this equals compute_usd_per_1m_ops.",
	transfer_usd_per_gb:
		"AWS per-GB data transfer charge for bytes moved by the benchmark. " +
		"Cross-AZ traffic costs twice the intra-Region per-GB rate, while same-AZ private traffic costs 0. " +
		"Same-Region S3 Express One Zone uses its per-GB retrieval (GET) or upload (PUT) charge. " +
		"Cross-Region S3 traffic is marked not covered until price files include inter-Region S3 transfer rates. " +
		"Null where no transfer charge applies.",
	internet_egress_usd_per_gb:
		"Reference rate beside network benchmarks: the first paid tier of data transfer out of the Region to the internet (lowest tier above zero).",
	cpu:
		"For an AWS Series, reports vcpus, physical_cores, and threads_per_core as recorded by every counted Run of the newest group. " +
		"Reads from before-dump section lscpu first, falling back to ec2_instance CpuOptions (CoreCount and ThreadsPerCore) when lscpu is missing or incomplete. " +
		"Every counted Run must record the same valid topology where vcpus equals physical_cores × threads_per_core. " +
		"source is lscpu when every Run used lscpu, or ec2_instance otherwise. " +
		"Null when any counted Run lacks topology, two Runs disagree, or the Series is non-AWS.",
	cpu_by_group:
		"Each group's recorded CPU topology, keyed by runs v1's group letter. " +
		"Populated for the newest group of every AWS Series and every group of single-threaded CPU Series (null if missing, disagreeing, or non-AWS).",
	per_physical_core:
		"For single-threaded CPU compute benchmarks (profile.single_threaded_cpu true), prices unit economics on one physical core (instance hourly price / physical_cores). " +
		"Cites the same EC2 price row and reports usd_per_hour plus applicable usd_per_gb_s, usd_per_tb_transferred, compute_usd_per_1m_ops, and usd_per_1m_ops. " +
		"Null for memory-bandwidth, multi-threaded, disk, network, S3, and probe benchmarks.",
	per_vcpu:
		"For single-threaded CPU compute benchmarks (profile.single_threaded_cpu true), prices unit economics on one vCPU (instance hourly price / vcpus), citing the same EC2 price row. " +
		"On non-SMT instances (threads_per_core is 1, so vcpus equals physical_cores), values equal per_physical_core. " +
		"Null for memory-bandwidth, multi-threaded, disk, network, S3, and probe benchmarks.",
	covered:
		"A figure that applies but cannot be computed (missing price, no counted Run, or non-finite division) is marked not covered with a reason. " +
		"A figure that does not apply to the benchmark is null.",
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
	/** What each Run of the newest group of a Series on an EBS disk recorded of its volume, as gather() read it; none gathered, none recorded. */
	evidence?: VolumeEvidence;
	/** Method ops v1's Derivations, when present, for sustained-bandwidth Series whose newest group has positive ops v1 throughput. */
	ops?: OpsFile | null;
	/** Other Methods' files (ops, requests), read only for which Series each derived. */
	others?: readonly OtherDerivations[];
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
	/** The EBS volume the benchmark measured, when it measured one, as its Runs recorded it: what its volume figures are made from. Null when any counted Run of the newest group recorded none, or two recorded different specs. */
	volume: SeriesVolume | null;
	/** Each group's recorded EBS volume spec, keyed by runs v1's group letter (null when missing, disagreeing, or non-AWS; empty for non-EBS Series). */
	volume_by_group: Record<string, SeriesVolume | null>;
	/** The instance's CPU topology as every counted Run of the newest group recorded it (lscpu primary, ec2_instance fallback). Null when missing, disagreeing, or non-AWS. */
	cpu: ObservedCpu | null;
	/** Each group's recorded CPU topology, keyed by runs v1's group letter (null when missing, disagreeing, or non-AWS). */
	cpu_by_group: Record<string, ObservedCpu | null>;
	basis: Basis;
	/** Whether the instance's price is covered: false when no file holds it, with why. */
	covered: boolean;
	reason: string | null;
	ratios: Ratios;
	/** Single-threaded CPU unit economics on a per-physical-core basis (instanceHourly / physical_cores); null when profile.single_threaded_cpu is false. */
	per_physical_core: UnitRatios | null;
	/** Single-threaded CPU unit economics on a per-vCPU basis (instanceHourly / vcpus); null when profile.single_threaded_cpu is false. */
	per_vcpu: UnitRatios | null;
}

/** An EBS volume as a Series measured it: its name (the disk param), its spec, and where its Runs' spec was read (evidence.ts). */
export type SeriesVolume = VolumeSpec & { name: string; source: VolumeSource };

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
	/** The distinct EBS volumes the Series measured, as their Runs recorded them, sorted by name, then spec. */
	volumes: Array<VolumeSpec & { name: string }>;
	/** Each Region of a Series: its prices for data out to the internet and between Availability Zones. */
	regions: RegionReference[];
	derivations: SeriesEconomics[];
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
	evidence: VolumeEvidence | undefined,
	derivedBy: ReadonlyMap<string, Array<{ name: string; version: number }>>,
	opsSeries?: OpsSeries,
): SeriesEconomics {
	const identity = series.series;
	const { target } = identity;
	const instanceType = target.provider === "aws" ? (target.instance_type ?? null) : null;
	const region = target.provider === "aws" ? regionOfZoneId(target.availability_zone_id) : null;
	const bucketRegion = bucketRegionOf(identity.service, region);
	const profile = profileOf(identity.benchmark, identity.params, identity.service, region);
	const { basis, group, groupRuns, seriesRuns, runs } = basisOf(series, profile, opsSeries);
	const ebs = isEbsDisk(profile.disk) ? profile.disk : null;
	const runIds = runs.map((run) => run.id);
	const measured = ebs === null || target.provider !== "aws" ? null : volumeOfGroup(ebs, runIds, evidence);
	const volume: SeriesVolume | null = ebs !== null && measured?.volume ? { name: ebs, ...measured.volume } : null;
	const volumeByGroup: Record<string, SeriesVolume | null> = {};
	const measuredCpu = target.provider !== "aws" ? null : cpuOfGroup(runIds, evidence);
	const cpu: ObservedCpu | null = measuredCpu?.cpu ?? null;
	const cpuByGroup: Record<string, ObservedCpu | null> = {};
	const groupsSorted = [...series.groups].sort((a, b) => compareText(a.id, b.id));
	for (const g of groupsSorted) {
		if (ebs !== null) {
			if (target.provider !== "aws") {
				volumeByGroup[g.id] = null;
			} else if (g.id === group) {
				volumeByGroup[g.id] = volume;
			} else {
				const gRunIds = g.percentiles.time_per_repetition_ns?.runs ?? [];
				const gMeasured = volumeOfGroup(ebs, gRunIds, evidence, `group ${g.id}`);
				volumeByGroup[g.id] = gMeasured.volume !== null ? { name: ebs, ...gMeasured.volume } : null;
			}
		}
		if (target.provider !== "aws") {
			cpuByGroup[g.id] = null;
		} else if (g.id === group) {
			cpuByGroup[g.id] = cpu;
		} else if (profile.single_threaded_cpu) {
			const gRunIds = g.percentiles.time_per_repetition_ns?.runs ?? [];
			cpuByGroup[g.id] = cpuOfGroup(gRunIds, evidence, `group ${g.id}`).cpu;
		} else {
			cpuByGroup[g.id] = null;
		}
	}

	let instance: Figure;
	if (target.provider !== "aws") instance = uncovered(`the Series ran on provider ${target.provider}, and only AWS's prices are read`);
	else if (instanceType === null) instance = uncovered("the Series' Runs could not read their instance type");
	else if (region === null) instance = uncovered(`the Region of Availability Zone ID ${target.availability_zone_id ?? "(none recorded)"} cannot be read`);
	else instance = lookupFigure(instanceHourly(files, region, instanceType), 1, "USD per hour", (price) => `the On-Demand Linux price of ${instanceType} in ${region}, ${price} per hour`);

	let volumeMonth: Figure | null = null;
	let volumeHour: Figure | null = null;
	if (ebs !== null) {
		if (target.provider !== "aws") volumeMonth = uncovered(`the Series ran on provider ${target.provider}, and only AWS's prices are read`);
		else if (volume === null) volumeMonth = uncovered(measured?.reason ?? `volume ${ebs}'s provisioning was not read`);
		else if (region === null) volumeMonth = uncovered("the Region of the Series' Availability Zone cannot be read");
		else
			volumeMonth = volumeMonthly(files, region, volume.name, {
				type: volume.type,
				size_gib: volume.size_gib,
				...(volume.iops === undefined ? {} : { iops: volume.iops }),
				...(volume.throughput_mib_s === undefined ? {} : { throughput_mib_s: volume.throughput_mib_s }),
			});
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
		const s3Region = bucketRegion ?? region;
		perMillion =
			target.provider !== "aws"
				? uncovered(`the Series ran on provider ${target.provider}, and only AWS's prices are read`)
				: s3Region === null
					? uncovered("the Region of the Series' Availability Zone cannot be read")
					: lookupFigure((express ? s3ExpressRequest : s3StandardRequest)(files, s3Region, tier), 1e6, "USD per 10^6 requests", (price) => `${kind}'s ${tier} price (${verb}), ${price} per request × 10^6`);
	}

	let transfer: Figure | null = null;
	if (profile.transfer !== null) {
		if (profile.transfer === "same_az") transfer = figure(0, "USD per GB", "data transferred between instances in one Availability Zone over private addresses is free", []);
		else if (profile.transfer === "s3_inter_region") transfer = uncovered("inter-Region S3 transfer is not priced in this price file");
		else if (region === null) transfer = uncovered("the Region of the Series' Availability Zone cannot be read");
		else if (profile.transfer === "cross_az") {
			const found = intraRegionTransfer(files, region);
			transfer = found.found
				? figure(2 * found.row.price_usd, "USD per GB", `2 × ${found.row.price_usd} per GB transferred between Availability Zones (out of one, into the other)`, [citationOf(found.row)])
				: uncovered(found.reason);
		} else {
			const kind = profile.transfer === "s3_express_retrieval" ? "Retrieval" : "Upload";
			const expressRegion = bucketRegion ?? region;
			transfer = lookupFigure(s3ExpressData(files, expressRegion, kind), 1, "USD per GB", (price) => `S3 Express One Zone's price per GB of object ${kind.toLowerCase()}, ${price}`);
		}
	}
	const egress = profile.network
		? region === null
			? uncovered("the Region of the Series' Availability Zone cannot be read")
			: lookupFigure(internetEgress(files, region), 1, "USD per GB", (price) => `the first paid tier of data out of ${region} to the internet, ${price} per GB`)
		: null;

	let perPhysicalCore: UnitRatios | null = null;
	let perVcpu: UnitRatios | null = null;
	if (profile.single_threaded_cpu) {
		let perCoreHourly: Figure;
		let perVcpuHourly: Figure;
		if (!instance.covered) {
			perCoreHourly = because(instance);
			perVcpuHourly = because(instance);
		} else if (cpu === null) {
			const cpuReason = measuredCpu?.reason ?? "CPU topology was not read";
			perCoreHourly = uncovered(cpuReason);
			perVcpuHourly = uncovered(cpuReason);
		} else {
			perCoreHourly = figure(instance.value / cpu.physical_cores, "USD per hour per physical core", `${instance.value} per hour ÷ ${cpu.physical_cores} physical_cores`, instance.citations);
			perVcpuHourly = figure(instance.value / cpu.vcpus, "USD per hour per vCPU", `${instance.value} per hour ÷ ${cpu.vcpus} vcpus`, instance.citations);
		}
		perPhysicalCore = unitRatiosFromHourly(profile, perCoreHourly, basis, "no counted Run of the newest group gives");
		perVcpu = unitRatiosFromHourly(profile, perVcpuHourly, basis, "no counted Run of the newest group gives");
	}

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
		volume_by_group: volumeByGroup,
		cpu,
		cpu_by_group: cpuByGroup,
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
		per_physical_core: perPhysicalCore,
		per_vcpu: perVcpu,
	};
}

/** Normalizes an earlier economics v1 derivation (pre-core-aware or pre-volume_by_group fields) into the current SeriesEconomics shape without inventing CPU topology or volume specs. */
export function normalizeSeriesEconomics(raw: SeriesEconomics): SeriesEconomics {
	const singleThreaded =
		typeof raw.profile?.single_threaded_cpu === "boolean"
			? raw.profile.single_threaded_cpu
			: profileOf(raw.series.benchmark, raw.series.params, raw.series.service, raw.region).single_threaded_cpu;
	const profile: Profile = { ...raw.profile, single_threaded_cpu: singleThreaded };
	const isEbs = isEbsDisk(profile.disk);
	const volumeByGroup: Record<string, SeriesVolume | null> =
		raw.volume_by_group !== undefined ? raw.volume_by_group : raw.group_id !== null && isEbs ? { [raw.group_id]: raw.volume ?? null } : {};
	const cpu: ObservedCpu | null = raw.cpu === undefined ? null : raw.cpu;
	const cpuByGroup: Record<string, ObservedCpu | null> =
		raw.cpu_by_group !== undefined ? raw.cpu_by_group : raw.group_id !== null ? { [raw.group_id]: cpu } : {};
	const legacyUnit = (): UnitRatios | null => {
		if (!singleThreaded) return null;
		const hourly = raw.ratios.usd_per_hour.covered
			? uncovered("CPU topology was not recorded by this economics v1 derivation")
			: because(raw.ratios.usd_per_hour);
		return unitRatiosFromHourly(profile, hourly, raw.basis, "no counted Run of the newest group gives");
	};
	return {
		...raw,
		profile,
		volume_by_group: volumeByGroup,
		cpu,
		cpu_by_group: cpuByGroup,
		per_physical_core: raw.per_physical_core === undefined ? legacyUnit() : raw.per_physical_core,
		per_vcpu: raw.per_vcpu === undefined ? legacyUnit() : raw.per_vcpu,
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
	const others = input.ops ? [...(input.others ?? []), input.ops] : (input.others ?? []);
	const derivedBy = derivedByIndex(others);
	const opsBySeries = new Map((input.ops?.derivations ?? []).map((derivation) => [derivation.series.id, derivation]));
	const derivations = input.runs.derivations
		.map((series) => deriveSeries(series, files, input.evidence, derivedBy, opsBySeries.get(series.series.id)))
		.sort((a, b) => compareSeries(a.series, b.series));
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
		volumes: volumesMeasured(derivations),
		regions: regions.map((region) => regionReference(files, region)),
		derivations,
	};
}

/** The distinct volumes the Series measured, each once, sorted by name, then type, size, IOPS and throughput. */
function volumesMeasured(derivations: readonly SeriesEconomics[]): Array<VolumeSpec & { name: string }> {
	const seen = new Map<string, VolumeSpec & { name: string }>();
	for (const { volume } of derivations) {
		if (volume === null) continue;
		const one: VolumeSpec & { name: string } = {
			name: volume.name,
			type: volume.type,
			size_gib: volume.size_gib,
			...(volume.iops === undefined ? {} : { iops: volume.iops }),
			...(volume.throughput_mib_s === undefined ? {} : { throughput_mib_s: volume.throughput_mib_s }),
		};
		seen.set(JSON.stringify([one.name, one.type, one.size_gib, one.iops ?? null, one.throughput_mib_s ?? null]), one);
	}
	return [...seen.values()].sort(
		(a, b) => compareText(a.name, b.name) || compareText(a.type, b.type) || a.size_gib - b.size_gib || (a.iops ?? -1) - (b.iops ?? -1) || (a.throughput_mib_s ?? -1) - (b.throughput_mib_s ?? -1),
	);
}

/** The file's bytes: JSON, two-space indented, with a final newline. */
export function serialize(file: EconomicsFile): string {
	return `${JSON.stringify(file, null, 2)}\n`;
}
