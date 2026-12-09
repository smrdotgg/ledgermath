/**
 * Method economics v1: every figure from runs v1's medians and the price
 * files, each citing the prices it used. Against the historical sample price
 * file of 2026-11-10 (rule set version 1), a price file made here as a later
 * rule set would cut it (io2, S3 Express One Zone, transfer within the
 * Region), with AWS's own attribute names and prices for us-east-2, and the
 * sample of 2026-11-11, cut with rule set version 2 from AWS's own excerpts,
 * which prices what version 1 did not.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	cpuOfGroup,
	cpuOfRun,
	DEFINITIONS,
	derive,
	type EconomicsFile,
	gather,
	type EconomicsInput,
	type Figure,
	type LoadedPriceFile,
	loadPriceFile,
	normalizeSeriesEconomics,
	type ObservedCpu,
	type ObservedVolume,
	type PriceFileLike,
	type RunCpu,
	type RunVolume,
	type SeriesEconomics,
	serialize,
	sha256Of,
	type UnitRatios,
	type VolumeEvidence,
	volumeOfRun,
} from "../methods/economics/v1";
import { bucketRegionOf, regionOfZoneId } from "../methods/economics/v1/prices";
import type { DerivationsFile as OpsFile, SeriesDerivation as OpsSeries } from "../methods/ops/v1";
import * as runsMethod from "../methods/runs/v1";
import { percentile } from "../methods/runs/v1/numbers";
import type { DerivationsFile, Group, Point, SeriesDerivation, Stat } from "../methods/runs/v1/output";
import type { DumpIndex, ParamValue, Run, RunFile } from "../methods/run";
import { type CitedRun, type SeriesTarget, seriesIdentity } from "../methods/series";
import { wordRules } from "../scripts/lib/published-words";
import { HandMade } from "./hand-made-runs";

const ROOT = join(import.meta.dir, "..");
const V1_PATH = "prices/2026/11/10/aws.json";
const V1: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/repository", V1_PATH), "utf8"));
/** A price file as the Method is given it, with the SHA-256 of the bytes it was read from (here, its JSON as written). */
const loaded = (path: string, file: PriceFileLike): LoadedPriceFile => ({ path, file, sha256: sha256Of(new TextEncoder().encode(JSON.stringify(file))) });
/** The historical version 2 sample, cut with rule set version 2 (RULES_V2) from the same excerpts of AWS's offer files. */
const SAMPLE_V2_PATH = "prices/2026/11/11/aws.json";
const SAMPLE_V2: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/historical-v2", SAMPLE_V2_PATH), "utf8"));

// ---- runs v1 Derivations, made by hand ----

type Facts = Record<string, string | number | null>;
const FACTS: Facts = { binary: "sha256:b1", runner: "sha256:r1", samples: 10, image: "ami-1", cpuid: "c1", lscpu: "l1", sys_cpu: "s1", kernel: "k1", process: "p1", packages: "pk1" };

interface RunSpec {
	group?: string;
	ns: number | null;
	bytes?: number;
	counted?: boolean;
}

interface SeriesSpec {
	benchmark: string;
	params?: Record<string, ParamValue>;
	build?: string;
	instanceType: string | null;
	zone?: string | null;
	provider?: string;
	service?: string | null;
	runs: RunSpec[];
	facts?: Record<string, Facts>;
}

function stat(points: readonly Point[], value: (point: Point) => number | null): Stat | null {
	const used = points.filter((point) => point.counted && value(point) !== null);
	if (used.length === 0) return null;
	const values = used.map((point) => value(point) as number);
	return { count: used.length, runs: used.map((point) => point.run), p5: percentile(values, 5), p50: percentile(values, 50), p95: percentile(values, 95) };
}

let made = 0;
function makeSeries(spec: SeriesSpec): SeriesDerivation {
	const provider = spec.provider ?? "aws";
	const target: SeriesTarget = provider === "aws" ? { provider, instance_type: spec.instanceType, availability_zone_id: spec.zone === undefined ? "use2-az3" : spec.zone } : { provider };
	const identity = seriesIdentity({ benchmark: spec.benchmark, params: spec.params ?? {}, build: spec.build ?? "static", target, service: spec.service ?? null });
	const series = made++;
	const points: Point[] = spec.runs.map((run, i) => {
		const counted = run.counted ?? run.ns !== null;
		const bytes = run.bytes ?? null;
		return {
			run: `s${series}r${String(i).padStart(3, "0")}`,
			path: `runs/2026/11/20/s${series}r${i}.json`,
			started_at: `2026-11-20T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
			boot: `boot-${i}`,
			group: run.group ?? "A",
			counted,
			failure: counted ? null : "a reason",
			samples: [],
			time_per_repetition_ns: counted ? run.ns : null,
			bytes_per_repetition: counted && bytes !== null && run.ns !== null ? (bytes * run.ns) / 1e9 : null,
			bytes_per_second: counted ? bytes : null,
		};
	});
	const letters = [...new Set(points.map((point) => point.group))];
	const groups: Group[] = letters.map((id) => {
		const members = points.filter((point) => point.group === id);
		return {
			id,
			facts: spec.facts?.[id] ?? FACTS,
			runs: members.map((point) => point.run),
			percentiles: { time_per_repetition_ns: stat(members, (p) => p.time_per_repetition_ns), bytes_per_second: stat(members, (p) => p.bytes_per_second) },
		};
	});
	return {
		method: { name: "runs", version: 1 },
		series: identity,
		runs: points.map((point) => ({ id: point.run, path: point.path, sha256: `${"0".repeat(63)}${series % 10}` })),
		points,
		percentiles: { time_per_repetition_ns: stat(points, (p) => p.time_per_repetition_ns), bytes_per_second: stat(points, (p) => p.bytes_per_second) },
		groups,
		differed: [],
		sections: [],
	};
}

function runsFile(derivations: SeriesDerivation[]): DerivationsFile {
	return {
		schema: "ledgermath.derivations/1",
		method: { name: "runs", version: 1 },
		definitions: {},
		split_on: [],
		left_out: [],
		not_split_on: [],
		runs_read: derivations.reduce((sum, d) => sum + d.points.length, 0),
		unreadable: [],
		sections: [],
		derivations,
	};
}

const steady = (ns: number, count = 3, bytes?: number): RunSpec[] => Array.from({ length: count }, () => ({ ns, ...(bytes === undefined ? {} : { bytes }) }));

// ---- a price file as a later rule set would cut it ----

interface Dimension {
	code: string;
	unit: string;
	usd: string;
	begin?: string;
	end?: string;
	description?: string;
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function addProduct(file: PriceFileLike, offer: string, rule: string, sku: string, productFamily: string, attributes: Record<string, string>, dimensions: Dimension[]): void {
	const source = file.sources.find((candidate) => candidate.offer_code === offer);
	if (source === undefined) throw new Error(`no source ${offer}`);
	let selection = source.selections.find((candidate) => candidate.rule === rule);
	if (selection === undefined) {
		selection = { rule, selects: `what ${rule} selects`, skus: [] };
		source.selections.push(selection);
	}
	selection.skus.push(sku);
	source.products[sku] = { sku, productFamily, attributes };
	const priceDimensions: Record<string, unknown> = {};
	for (const dimension of dimensions) {
		const rateCode = `${sku}.JRTCKXETXF.${dimension.code}`;
		priceDimensions[rateCode] = {
			rateCode,
			description: dimension.description ?? "",
			beginRange: dimension.begin ?? "0",
			endRange: dimension.end ?? "Inf",
			unit: dimension.unit,
			pricePerUnit: { USD: dimension.usd },
			appliesTo: [],
		};
	}
	source.terms.OnDemand[sku] = { [`${sku}.JRTCKXETXF`]: { offerTermCode: "JRTCKXETXF", sku, effectiveDate: "2026-11-01T00:00:00Z", priceDimensions } };
}

const OHIO = { servicecode: "AmazonEC2", location: "US East (Ohio)", locationType: "AWS Region", regionCode: "us-east-2" };

function instance(type: string): Record<string, string> {
	return {
		...OHIO,
		instanceType: type,
		tenancy: "Shared",
		operatingSystem: "Linux",
		licenseModel: "No License required",
		usagetype: `USE2-BoxUsage:${type}`,
		operation: "RunInstances",
		capacitystatus: "Used",
		preInstalledSw: "NA",
	};
}

const V2_PATH = "prices/2026/12/01/aws.json";

/** The sample file as rule set version 2 would cut it on 2026-12-01: two more instance types, io2, S3 Express One Zone, transfer between zones. */
function v2File(overrides: { m5?: string } = {}): PriceFileLike {
	const file = clone(V1);
	file.fetched_at = "2026-12-01T03:17:42.123Z";
	file.rules = { name: "ledgermath.aws-price-rules", version: 2 };
	file.measured = { region: "us-east-2", instance_types: ["c6i.8xlarge", "c8g.2xlarge", "i4i.2xlarge", "m5.large", "m6id.2xlarge"] };
	if (overrides.m5 !== undefined) {
		const ec2 = file.sources.find((source) => source.offer_code === "AmazonEC2") as PriceFileLike["sources"][number];
		const terms = ec2.terms.OnDemand["8D49XP354UEYTHGM"] as Record<string, { priceDimensions: Record<string, { pricePerUnit: { USD: string } }> }>;
		for (const term of Object.values(terms)) for (const dimension of Object.values(term.priceDimensions)) dimension.pricePerUnit.USD = overrides.m5;
	}
	addProduct(file, "AmazonEC2", "ec2-instance-on-demand-linux", "M6IDTWOXLARGEAAA", "Compute Instance", instance("m6id.2xlarge"), [{ code: "6YS6EN2CT7", unit: "Hrs", usd: "0.4746000000" }]);
	addProduct(file, "AmazonEC2", "ec2-instance-on-demand-linux", "C8GTWOXLARGEAAAA", "Compute Instance", instance("c8g.2xlarge"), [{ code: "6YS6EN2CT7", unit: "Hrs", usd: "0.3190400000" }]);
	addProduct(file, "AmazonEC2", "ebs-io2-storage", "EDC2PZ5VP2ZNDT29", "Storage", { ...OHIO, volumeApiName: "io2", volumeType: "Provisioned IOPS", usagetype: "USE2-EBS:VolumeUsage.io2" }, [
		{ code: "6YS6EN2CT7", unit: "GB-month", usd: "0.1250000000" },
	]);
	addProduct(file, "AmazonEC2", "ebs-io2-iops", "RTRGQ58T6YAMVZ5F", "System Operation", { ...OHIO, volumeApiName: "io2", group: "EBS IOPS", usagetype: "USE2-EBS:VolumeP-IOPS.io2" }, [
		{ code: "6YS6EN2CT7", unit: "IOPS-Mo", usd: "0.0650000000" },
	]);
	addProduct(file, "AmazonEC2", "ebs-io2-iops", "HTJV93CTRM97T4SW", "System Operation", { ...OHIO, volumeApiName: "io2", group: "EBS IOPS Tier 2", usagetype: "USE2-EBS:VolumeP-IOPS.io2.tier2" }, [
		{ code: "6YS6EN2CT7", unit: "IOPS-Mo", usd: "0.0455000000" },
	]);
	addProduct(file, "AmazonEC2", "ebs-io2-iops", "U6RANKUEPJKXHDYH", "System Operation", { ...OHIO, volumeApiName: "io2", group: "EBS IOPS Tier 3", usagetype: "USE2-EBS:VolumeP-IOPS.io2.tier3" }, [
		{ code: "6YS6EN2CT7", unit: "IOPS-Mo", usd: "0.0318500000" },
	]);
	const s3 = { servicecode: "AmazonS3", location: "US East (Ohio)", locationType: "AWS Region", regionCode: "us-east-2" };
	addProduct(file, "AmazonS3", "s3-express-requests", "XZTIER1AAAAAAAAA", "API Request", { ...s3, group: "S3-API-XZ-Tier1", usagetype: "USE2-Requests-XZ-Tier1" }, [{ code: "A", unit: "Requests", usd: "0.0000011300" }]);
	addProduct(file, "AmazonS3", "s3-express-requests", "XZTIER2AAAAAAAAA", "API Request", { ...s3, group: "S3-API-XZ-Tier2", usagetype: "USE2-Requests-XZ-Tier2" }, [{ code: "A", unit: "Requests", usd: "0.0000000300" }]);
	addProduct(file, "AmazonS3", "s3-express-data", "XZUPLOADAAAAAAAA", "API Request", { ...s3, group: "S3-API-XZ-Upload", usagetype: "USE2-Upload-XZ" }, [{ code: "A", unit: "GB", usd: "0.0032000000" }]);
	addProduct(file, "AmazonS3", "s3-express-data", "XZRETRIEVALAAAAA", "API Request", { ...s3, group: "S3-API-XZ-Retrieval", usagetype: "USE2-Retrieval-XZ" }, [{ code: "A", unit: "GB", usd: "0.0006000000" }]);
	const transfer = { servicecode: "AWSDataTransfer", fromLocation: "US East (Ohio)", fromLocationType: "AWS Region", toLocation: "US East (Ohio)", toLocationType: "AWS Region", fromRegionCode: "us-east-2", toRegionCode: "us-east-2" };
	addProduct(file, "AWSDataTransfer", "data-transfer-intra-region", "KF338J7FCKZPUBD9", "Data Transfer", { ...transfer, transferType: "IntraRegion", usagetype: "USE2-DataTransfer-Regional-Bytes" }, [
		{ code: "A", unit: "GB", usd: "0.0100000000" },
	]);
	// The zero-priced cross-zone usage types AWS lists beside it: never the price a figure cites.
	addProduct(file, "AWSDataTransfer", "data-transfer-intra-region", "X7JM4XPDZ8KHNEJN", "Data Transfer", { ...transfer, transferType: "IntraRegion-xAZ-In", usagetype: "USE2-DataTransfer-xAZ-In-Bytes" }, [
		{ code: "A", unit: "GB", usd: "0.0000000000" },
	]);
	addProduct(file, "AWSDataTransfer", "data-transfer-intra-region", "5R4VWCUVDCANCMCT", "Data Transfer", { ...transfer, transferType: "IntraRegion-xAZ-Out", usagetype: "USE2-DataTransfer-xAZ-Out-Bytes" }, [
		{ code: "A", unit: "GB", usd: "0.0000000000" },
	]);
	return file;
}

/** The EBS volume each disk param names in these tests, as every Run's ec2_volumes described it. */
const RECORDED: Readonly<Record<string, ObservedVolume>> = {
	root_volume: { type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" },
	gp3_16k: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" },
	io2_16k: { type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" },
	io2_32k: { type: "io2", size_gib: 64, iops: 32000, source: "ec2_volumes" },
	io2_40k: { type: "io2", size_gib: 64, iops: 40000, source: "ec2_volumes" },
};

/** Evidence as gather() gives it: every Run of a Series on a disk the table names recorded that volume. */
function recorded(series: readonly SeriesDerivation[], table: Readonly<Record<string, ObservedVolume>> = RECORDED): VolumeEvidence {
	const runs: VolumeEvidence["runs"] = {};
	for (const one of series) {
		const disk = one.series.params.disk;
		if (typeof disk !== "string" || !Object.hasOwn(table, disk)) continue;
		for (const point of one.points) (runs as Record<string, unknown>)[point.run] = { volume: table[disk], reason: null };
	}
	return { runs };
}

function economics(series: SeriesDerivation[], prices: EconomicsInput["prices"], extra: Partial<EconomicsInput> = {}): EconomicsFile {
	return derive({ runs: runsFile(series), prices, evidence: recorded(series), ...extra });
}

/** The root volume's price in us-east-2 at 0.08 per GB-month: 8 GiB of gp3 at its included 3,000 IOPS and 125 MiB/s. */
const ROOT_MONTHLY = 8 * 0.08;
const ROOT_HOURLY = ROOT_MONTHLY / 730;

function only(file: EconomicsFile, benchmark: string, instanceType?: string): SeriesEconomics {
	const found = file.derivations.filter((d) => d.series.benchmark === benchmark && (instanceType === undefined || d.series.target.instance_type === instanceType));
	expect(found.length).toBe(1);
	return found[0] as SeriesEconomics;
}

function covered(f: Figure | null): Extract<Figure, { covered: true }> {
	if (f === null || !f.covered) throw new Error(`not covered: ${JSON.stringify(f)}`);
	return f;
}

function notCovered(f: Figure | null): string {
	if (f === null || f.covered) throw new Error(`expected a figure not covered, got ${JSON.stringify(f)}`);
	return f.reason;
}

const M5_HOURLY = {
	price_file: V1_PATH,
	sku: "8D49XP354UEYTHGM",
	rate_code: "8D49XP354UEYTHGM.JRTCKXETXF.6YS6EN2CT7",
	price_usd: 0.096,
	unit: "Hrs",
	rule: "ec2-instance-on-demand-linux",
};

/** Every number anywhere in a value. */
function numbers(value: unknown, at = ""): Array<{ at: string; value: number }> {
	if (typeof value === "number") return [{ at, value }];
	if (Array.isArray(value)) return value.flatMap((item, i) => numbers(item, `${at}/${i}`));
	if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([key, item]) => numbers(item, `${at}/${key}`));
	return [];
}

describe("prices from the sample file of 2026-11-10 (rule set version 1)", () => {
	const memorySeries = makeSeries({
		benchmark: "memory_read",
		params: { size_bytes: 1073741824, threads: 1, path: "scalar" },
		instanceType: "m5.large",
		runs: [{ group: "A", ns: 90e6, bytes: 11e9 }, { group: "A", ns: 91e6, bytes: 11.1e9 }, { group: "B", ns: 85e6, bytes: 12e9 }, { group: "B", ns: 86e6, bytes: 12.5e9 }, { group: "B", ns: 84e6, bytes: 13e9 }],
		facts: { A: FACTS, B: { ...FACTS, binary: "sha256:b2" } },
	});
	const file = economics(
		[
			memorySeries,
			makeSeries({ benchmark: "hash", params: { algorithm: "sha256", size_bytes: 64 }, instanceType: "c6i.8xlarge", runs: steady(100) }),
			makeSeries({ benchmark: "mutex", params: { threads: 1, placement: "one_cpu" }, instanceType: "m5.large", runs: steady(141000) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume", request_bytes: 8192 }, instanceType: "i4i.2xlarge", runs: steady(125000) }),
			makeSeries({ benchmark: "disk_read_latency", params: { disk: "io2_16k", request_bytes: 8192 }, instanceType: "c6i.8xlarge", runs: steady(250000) }),
			makeSeries({ benchmark: "http_get", params: { object_bytes: 4096, connection: "reused" }, instanceType: "c6i.8xlarge", service: "s3_fixtures", runs: steady(5e6) }),
			makeSeries({ benchmark: "http_put", params: { object_bytes: 4096, connection: "reused" }, instanceType: "c6i.8xlarge", service: "s3_scratch", runs: steady(20e6) }),
			makeSeries({ benchmark: "net_rtt", params: { scope: "cross_az", protocol: "tcp_echo" }, instanceType: "c6i.8xlarge", service: "net_peer_cross_az", runs: steady(400000) }),
			makeSeries({ benchmark: "memory_read", params: { size_bytes: 1073741824, threads: 1, path: "neon" }, instanceType: "c8g.2xlarge", runs: steady(50e6, 3, 20e9) }),
		],
		[loaded(V1_PATH, V1)],
	);

	test("the instance's price per hour, cited by file, SKU, rate code, price, unit and rule", () => {
		const memory = only(file, "memory_read", "m5.large");
		expect(memory.covered).toBe(true);
		expect(memory.reason).toBeNull();
		expect(memory.region).toBe("us-east-2");
		const hourly = covered(memory.ratios.usd_per_hour);
		expect(hourly.value).toBe(0.096);
		expect(hourly.unit).toBe("USD per hour");
		expect(hourly.citations).toEqual([M5_HOURLY]);
		expect(covered(memory.ratios.total_usd_per_hour).value).toBe(0.096);
		expect(memory.ratios.volume_usd_per_hour).toBeNull();
	});

	test("the newest group's medians are the basis, with its Runs cited", () => {
		const memory = only(file, "memory_read", "m5.large");
		expect(memory.group_id).toBe("B");
		expect(memory.series_run_count).toBe(5);
		expect(memory.group_run_count).toBe(3);
		expect(memory.basis.time_per_repetition_ns).toBe(85e6);
		expect(memory.basis.bytes_per_second).toBe(12.5e9);
		expect(memory.runs).toEqual(memorySeries.runs.slice(2));
	});

	test("a price per GB/s of a sustained rate, and the box's time per 10^12 bytes", () => {
		const memory = only(file, "memory_read", "m5.large");
		const perGbS = covered(memory.ratios.usd_per_gb_s);
		expect(perGbS.value).toBe(0.096 / (12.5e9 / 1e9));
		expect(perGbS.value).toBeCloseTo(0.00768, 15);
		expect(perGbS.citations).toEqual([M5_HOURLY]);
		expect(covered(memory.ratios.usd_per_tb_transferred).value).toBeCloseTo((0.096 * 80) / 3600, 15);
		for (const name of ["usd_per_10k_iops", "usd_per_1m_ops", "compute_usd_per_1m_ops", "transfer_usd_per_gb", "internet_egress_usd_per_gb"] as const) {
			expect(memory.ratios[name]).toBeNull();
		}
	});

	test("the box's time per million operations, and a mutex repetition's 10,000 critical sections", () => {
		const hash = only(file, "hash");
		expect(covered(hash.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((1.36 / 3600) * (100 / 1e9) * 1e6, 18);
		expect(hash.ratios.usd_per_1m_ops).toEqual(hash.ratios.compute_usd_per_1m_ops);
		expect(hash.ratios.usd_per_gb_s).toBeNull();
		const mutex = only(file, "mutex");
		expect(mutex.basis.operations_per_repetition).toBe(10000);
		expect(mutex.basis.operations_per_second).toBeCloseTo(1e9 / 14.1, 6);
		expect(covered(mutex.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((0.096 / 3600) * (14.1 / 1e9) * 1e6, 18);
	});

	test("disk_write with sync none is priced per million writes, never per 10,000 IOPS: the page cache absorbs its writes; with fdatasync it is", () => {
		const series = (sync: string, ns: number) => makeSeries({ benchmark: "disk_write", params: { disk: "root_volume", request_bytes: 8192, sync, file_bytes: 268435456 }, instanceType: "i4i.2xlarge", runs: steady(ns) });
		// 1.5 µs a buffered pwrite: 666,667 calls a second, which no device does.
		const priced = economics([series("none", 1500), series("fdatasync", 125000)], [loaded(V1_PATH, V1)]);
		const [buffered, synced] = ["none", "fdatasync"].map((sync) => priced.derivations.find((d) => d.series.params.sync === sync) as SeriesEconomics);
		expect([buffered?.profile.iops, buffered?.basis.iops, buffered?.ratios.usd_per_10k_iops, buffered?.ratios.usd_per_10k_iops_month]).toEqual([false, null, null, null]);
		expect(covered(buffered?.ratios.compute_usd_per_1m_ops ?? null).value).toBeCloseTo(((0.686 + ROOT_HOURLY) / 3600) * (1500 / 1e9) * 1e6, 18);
		expect(buffered?.ratios.usd_per_1m_ops).toEqual(buffered?.ratios.compute_usd_per_1m_ops);
		expect([synced?.profile.iops, synced?.basis.iops]).toEqual([true, 8000]);
		expect(covered(synced?.ratios.usd_per_10k_iops ?? null).value).toBeCloseTo((0.686 + ROOT_HOURLY) / 0.8, 14);
		expect(DEFINITIONS.usd_per_10k_iops).toContain("disk_write with sync none");
	});

	test("a price per 10,000 IOPS, per hour and per month, of the instance and the root volume it measured", () => {
		const disk = only(file, "disk_read_random");
		expect(disk.basis.iops).toBe(8000);
		expect(disk.volume).toEqual({ name: "root_volume", type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" });
		const month = covered(disk.ratios.volume_usd_per_month);
		expect(month.value).toBe(ROOT_MONTHLY);
		expect(month.formula).toBe("volume root_volume (gp3, 8 GiB, 3000 IOPS, 125 MiB/s): 8 GiB × 0.08 per GB-month");
		expect(month.citations.map((citation) => citation.rule)).toEqual(["ebs-gp3-storage"]);
		expect(covered(disk.ratios.volume_usd_per_hour).value).toBeCloseTo(ROOT_HOURLY, 18);
		const total = covered(disk.ratios.total_usd_per_hour);
		expect(total.value).toBeCloseTo(0.686 + ROOT_HOURLY, 15);
		expect(total.formula).toBe("the instance's price per hour + the volume's price per hour");
		expect(covered(disk.ratios.usd_per_10k_iops).value).toBeCloseTo((0.686 + ROOT_HOURLY) / 0.8, 14);
		expect(covered(disk.ratios.usd_per_10k_iops_month).value).toBeCloseTo(((0.686 + ROOT_HOURLY) * 730) / 0.8, 11);
		expect(covered(disk.ratios.compute_usd_per_1m_ops).value).toBeCloseTo(((0.686 + ROOT_HOURLY) / 3600) * (125000 / 1e9) * 1e6, 15);
	});

	test("an io2 volume a file of rule set version 1 does not price: not covered, the instance still is", () => {
		const disk = only(file, "disk_read_latency");
		expect(disk.covered).toBe(true);
		expect(disk.volume).toEqual({ name: "io2_16k", type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" });
		expect(notCovered(disk.ratios.volume_usd_per_month)).toContain("EBS io2 storage per GB-month in us-east-2");
		expect(notCovered(disk.ratios.total_usd_per_hour)).toContain("io2");
		expect(notCovered(disk.ratios.usd_per_10k_iops)).toContain("io2");
	});

	test("S3 Standard's request prices: GET at Tier2, PUT at Tier1, the box's time apart", () => {
		const get = only(file, "http_get");
		const perMillion = covered(get.ratios.usd_per_1m_ops);
		expect(perMillion.value).toBeCloseTo(0.4, 15);
		expect(perMillion.citations).toEqual([
			{ price_file: V1_PATH, sku: "DJEKB32FV4HNZJZY", rate_code: "DJEKB32FV4HNZJZY.JRTCKXETXF.6YS6EN2CT7", price_usd: 4e-7, unit: "Requests", rule: "s3-standard-requests" },
		]);
		expect(covered(get.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((1.36 / 3600) * (5e6 / 1e9) * 1e6, 12);
		expect(get.ratios.transfer_usd_per_gb).toBeNull();
		const egress = covered(get.ratios.internet_egress_usd_per_gb);
		expect(egress.value).toBe(0.09);
		expect(egress.citations[0]?.rate_code).toBe("36H7S3NU9B7S3UT5.JRTCKXETXF.Q3Z75P77EN");
		const put = only(file, "http_put");
		expect(covered(put.ratios.usd_per_1m_ops).value).toBeCloseTo(5, 12);
		expect(covered(put.ratios.usd_per_1m_ops).citations[0]?.sku).toBe("GJKK9PMSTKPNGZS9");
	});

	test("transfer between zones a file of rule set version 1 does not price: not covered", () => {
		const rtt = only(file, "net_rtt");
		expect(notCovered(rtt.ratios.transfer_usd_per_gb)).toContain("between Availability Zones in us-east-2");
		expect(covered(rtt.ratios.usd_per_hour).value).toBe(1.36);
		expect(rtt.ratios.compute_usd_per_1m_ops).toBeNull();
	});

	test("an instance type the file was not cut for: not covered, with why, and every figure says so", () => {
		const graviton = only(file, "memory_read", "c8g.2xlarge");
		expect(graviton.covered).toBe(false);
		expect(graviton.reason).toContain("the On-Demand Linux hourly price of c8g.2xlarge in us-east-2");
		expect(graviton.reason).toContain(`none of the 1 price files read holds one (newest: ${V1_PATH})`);
		expect(notCovered(graviton.ratios.usd_per_gb_s)).toBe(graviton.reason as string);
		expect(notCovered(graviton.ratios.total_usd_per_hour)).toBe(graviton.reason as string);
	});

	test("the Region's references", () => {
		expect(file.regions.map((region) => region.region)).toEqual(["us-east-2"]);
		expect(covered(file.regions[0]?.internet_egress_usd_per_gb ?? null).value).toBe(0.09);
		expect(notCovered(file.regions[0]?.cross_az_transfer_usd_per_gb ?? null)).toContain("between Availability Zones");
	});
});

describe("prices from the sample file of 2026-11-11 (rule set version 2, cut from AWS's own excerpts)", () => {
	const file = economics(
		[
			makeSeries({ benchmark: "disk_read_latency", params: { disk: "io2_16k", request_bytes: 8192 }, instanceType: "c6i.8xlarge", runs: steady(250000) }),
			makeSeries({ benchmark: "net_rtt", params: { scope: "cross_az", protocol: "tcp_echo" }, instanceType: "c6i.8xlarge", service: "net_peer_cross_az", runs: steady(400000) }),
			makeSeries({ benchmark: "http_get", params: { object_bytes: 4096, auth: "s3express" }, instanceType: "m5.large", service: "s3_express", runs: steady(2e6) }),
			makeSeries({ benchmark: "memory_read", params: { size_bytes: 1073741824, threads: 1, path: "scalar" }, instanceType: "m5.large", runs: steady(90e6, 3, 11e9) }),
		],
		[
			loaded(V1_PATH, V1),
			loaded(SAMPLE_V2_PATH, SAMPLE_V2),
		],
	);

	test("is read newest first: the instance's price cites it, of the same SKU and price as rule set version 1's file", () => {
		expect(file.price_files.map((one) => [one.path, one.rules.version])).toEqual([
			[SAMPLE_V2_PATH, 2],
			[V1_PATH, 1],
		]);
		const hourly = covered(only(file, "memory_read", "m5.large").ratios.usd_per_hour);
		expect(hourly.value).toBe(0.096);
		expect(hourly.citations).toEqual([{ ...M5_HOURLY, price_file: SAMPLE_V2_PATH }]);
	});

	test("prices what rule set version 1 did not: an io2 volume, transfer between zones, S3 Express One Zone", () => {
		const disk = only(file, "disk_read_latency");
		const volume = covered(disk.ratios.volume_usd_per_month);
		expect(volume.citations.every((citation) => citation.price_file === SAMPLE_V2_PATH)).toBe(true);
		expect(volume.citations.map((citation) => citation.rule)).toEqual(["ebs-io2-storage", "ebs-io2-iops"]);
		expect(covered(disk.ratios.total_usd_per_hour).value).toBeGreaterThan(covered(disk.ratios.usd_per_hour).value);
		expect(covered(disk.ratios.usd_per_10k_iops).value).toBeGreaterThan(0);
		const rtt = only(file, "net_rtt");
		const transfer = covered(rtt.ratios.transfer_usd_per_gb);
		expect([transfer.value, transfer.citations[0]?.rule, transfer.citations[0]?.price_file]).toEqual([0.02, "data-transfer-intra-region", SAMPLE_V2_PATH]);
		const express = only(file, "http_get");
		const perMillion = covered(express.ratios.usd_per_1m_ops);
		expect([perMillion.citations[0]?.rule, perMillion.citations[0]?.price_file]).toEqual(["s3-express-requests", SAMPLE_V2_PATH]);
		expect(covered(express.ratios.transfer_usd_per_gb).citations[0]?.price_file).toBe(SAMPLE_V2_PATH);
		expect(file.regions.map((region) => covered(region.cross_az_transfer_usd_per_gb).value)).toEqual([0.02]);
	});
});

describe("prices from a multi-Region version 3 price file", () => {
	const V3_PATH = "prices/2026/12/07/aws.json";
	function makeRemoteEc2Source(region: string, sku: string, instanceType: string, usd: string): PriceFileLike["sources"][number] {
		const rateCode = `${sku}.JRTCKXETXF.6YS6EN2CT7`;
		return {
			offer_code: "AmazonEC2",
			selections: [{ rule: "ec2-instance-on-demand-linux", selects: "Each measured instance type in the source's Region.", skus: [sku] }],
			products: {
				[sku]: {
					sku,
					productFamily: "Compute Instance",
					attributes: {
						servicecode: "AmazonEC2",
						locationType: "AWS Region",
						regionCode: region,
						instanceType,
						tenancy: "Shared",
						operatingSystem: "Linux",
						licenseModel: "No License required",
						operation: "RunInstances",
						capacitystatus: "Used",
						preInstalledSw: "NA",
					},
				},
			},
			terms: {
				OnDemand: {
					[sku]: {
						[`${sku}.JRTCKXETXF`]: {
							offerTermCode: "JRTCKXETXF",
							sku,
							effectiveDate: "2026-12-01T00:00:00Z",
							priceDimensions: {
								[rateCode]: {
									rateCode,
									description: `$${usd} per On Demand Linux ${instanceType} Instance Hour`,
									beginRange: "0",
									endRange: "Inf",
									unit: "Hrs",
									pricePerUnit: { USD: usd },
								},
							},
						},
					},
				},
			},
		};
	}

	const v3 = clone(SAMPLE_V2);
	v3.fetched_at = "2026-12-07T03:17:42.123Z";
	v3.rules = { name: "ledgermath.aws-price-rules", version: 3 };
	v3.measured = {
		region: "us-east-2",
		instance_types: ["c6i.8xlarge", "c8i.2xlarge", "i4i.2xlarge", "m5.large"],
		remote_regions: [
			{ region: "ap-northeast-1", instance_types: ["c8i.2xlarge"] },
			{ region: "eu-west-1", instance_types: ["c8i.2xlarge"] },
		],
	};
	addProduct(v3, "AmazonEC2", "ec2-instance-on-demand-linux", "USE2C8I2XLARGE01", "Compute Instance", instance("c8i.2xlarge"), [
		{ code: "6YS6EN2CT7", unit: "Hrs", usd: "0.3570000000" },
	]);
	v3.sources.push(
		makeRemoteEc2Source("ap-northeast-1", "APNE1C8I2XLARGE1", "c8i.2xlarge", "0.4536000000"),
		makeRemoteEc2Source("eu-west-1", "EUW1C8I2XLARGE01", "c8i.2xlarge", "0.3910000000"),
	);

	const derived = economics(
		[
			makeSeries({ benchmark: "s3_throughput", params: { concurrency: 16 }, instanceType: "c8i.2xlarge", zone: "use2-az3", service: "s3_fixtures", runs: steady(100e6, 3, 2e9) }),
			makeSeries({ benchmark: "s3_throughput", params: { concurrency: 16 }, instanceType: "c8i.2xlarge", zone: "euw1-az1", service: "s3_fixtures", runs: steady(100e6, 3, 2e9) }),
			makeSeries({ benchmark: "net_region_mesh", params: { target_region: "us-east-2" }, instanceType: "c8i.2xlarge", zone: "apne1-az1", runs: steady(150e6, 3, 1e9) }),
			makeSeries({ benchmark: "net_region_mesh", params: { target_region: "us-east-2" }, instanceType: "c8i.2xlarge", zone: "sae1-az1", runs: steady(150e6, 3, 1e9) }),
		],
		[loaded(V1_PATH, V1), loaded(V3_PATH, v3)],
	);

	test("prices primary and remote-Region Series by their own Region's AmazonEC2 source without altering us-east-2", () => {
		const byZone = (zone: string): SeriesEconomics => {
			const found = derived.derivations.find((d) => d.series.target.availability_zone_id === zone);
			if (found === undefined) throw new Error(`no derivation for ${zone}`);
			return found;
		};
		const ohio = byZone("use2-az3");
		expect(ohio.region).toBe("us-east-2");
		expect(covered(ohio.ratios.usd_per_hour).value).toBe(0.357);
		expect(covered(ohio.ratios.usd_per_hour).citations).toEqual([
			{ price_file: V3_PATH, sku: "USE2C8I2XLARGE01", rate_code: "USE2C8I2XLARGE01.JRTCKXETXF.6YS6EN2CT7", price_usd: 0.357, unit: "Hrs", rule: "ec2-instance-on-demand-linux" },
		]);
		expect(covered(ohio.ratios.usd_per_gb_s).value).toBeCloseTo(0.357 / 2, 15);
		expect(ohio.profile.transfer).toBeNull();
		expect(ohio.ratios.transfer_usd_per_gb).toBeNull();

		const dublin = byZone("euw1-az1");
		expect(dublin.region).toBe("eu-west-1");
		expect(dublin.covered).toBe(true);
		expect(covered(dublin.ratios.usd_per_hour).value).toBe(0.391);
		expect(covered(dublin.ratios.usd_per_hour).citations).toEqual([
			{ price_file: V3_PATH, sku: "EUW1C8I2XLARGE01", rate_code: "EUW1C8I2XLARGE01.JRTCKXETXF.6YS6EN2CT7", price_usd: 0.391, unit: "Hrs", rule: "ec2-instance-on-demand-linux" },
		]);
		expect(covered(dublin.ratios.usd_per_gb_s).value).toBeCloseTo(0.391 / 2, 15);
		expect(dublin.profile.transfer).toBe("s3_inter_region");
		expect(notCovered(dublin.ratios.transfer_usd_per_gb)).toBe("inter-Region S3 transfer is not priced in this price file");

		const tokyo = byZone("apne1-az1");
		expect(tokyo.region).toBe("ap-northeast-1");
		expect(tokyo.covered).toBe(true);
		expect(covered(tokyo.ratios.usd_per_hour).value).toBe(0.4536);
		expect(covered(tokyo.ratios.usd_per_hour).citations[0]?.sku).toBe("APNE1C8I2XLARGE1");

		const saoPaulo = byZone("sae1-az1");
		expect(saoPaulo.region).toBe("sa-east-1");
		expect(saoPaulo.covered).toBe(false);
		expect(notCovered(saoPaulo.ratios.usd_per_hour)).toContain("c8i.2xlarge in sa-east-1");
	});
});

describe("prices from a file of a later rule set", () => {
	const series = [
		makeSeries({ benchmark: "disk_read_io_uring", params: { disk: "gp3_16k", access: "random", request_bytes: 4096, queue_depth: 64 }, instanceType: "m6id.2xlarge", runs: steady(62500) }),
		makeSeries({ benchmark: "disk_write_io_uring", params: { disk: "io2_32k", access: "random", request_bytes: 4096, queue_depth: 64 }, instanceType: "m6id.2xlarge", runs: steady(31250) }),
		makeSeries({ benchmark: "disk_read_latency", params: { disk: "io2_40k", request_bytes: 8192 }, instanceType: "m6id.2xlarge", runs: steady(200000) }),
		makeSeries({ benchmark: "disk_read_io_uring", params: { disk: "instance_store", access: "sequential", request_bytes: 32768, queue_depth: 64 }, instanceType: "m6id.2xlarge", runs: steady(10000, 3, 3.2e9) }),
		makeSeries({ benchmark: "http_get", params: { object_bytes: 4096, auth: "s3express" }, instanceType: "c8g.2xlarge", service: "s3_express", runs: steady(2e6) }),
		makeSeries({ benchmark: "http_put", params: { object_bytes: 4096, auth: "s3express" }, instanceType: "c8g.2xlarge", service: "s3_express", runs: steady(4e6) }),
		makeSeries({ benchmark: "http_head", params: { key_pool: 1, auth: "s3express" }, instanceType: "c8g.2xlarge", service: "s3_express", runs: steady(1e6) }),
		makeSeries({ benchmark: "s3_throughput", params: { concurrency: 16, auth: "s3express" }, instanceType: "c8g.2xlarge", service: "s3_express", runs: steady(5e6, 3, 2e9) }),
		makeSeries({ benchmark: "s3_put_throughput", params: { concurrency: 16, auth: "s3express" }, instanceType: "c8g.2xlarge", service: "s3_express", runs: steady(8e6, 3, 1.5e9) }),
		makeSeries({ benchmark: "net_throughput", params: { scope: "cross_az", streams: 4 }, instanceType: "c8g.2xlarge", service: "net_peer_cross_az", runs: steady(2e8, 3, 1.25e9) }),
		makeSeries({ benchmark: "net_throughput", params: { scope: "same_az", streams: 4 }, instanceType: "c8g.2xlarge", service: "net_peer_same_az", runs: steady(1e8, 3, 2.5e9) }),
	];
	const both = [
		loaded(V1_PATH, V1),
		loaded(V2_PATH, v2File()),
	];
	const file = economics(series, both);

	test("a gp3 volume: storage, IOPS above 3,000 and throughput above 125 MiB/s", () => {
		const gp3 = file.derivations.find((d) => d.series.params.disk === "gp3_16k") as SeriesEconomics;
		const month = covered(gp3.ratios.volume_usd_per_month);
		expect(month.value).toBeCloseTo(32 * 0.08 + 13000 * 0.005 + (875 / 1024) * 40.96, 12);
		expect(month.value).toBeCloseTo(102.56, 12);
		expect(month.citations.map((c) => [c.price_file, c.sku, c.rule])).toEqual([
			[V2_PATH, "M6UGCCQ3CDJQAA37", "ebs-gp3-storage"],
			[V2_PATH, "M7SNV383JPWT8MVX", "ebs-gp3-iops"],
			[V2_PATH, "KZJJ34U6VU5DJ9CM", "ebs-gp3-throughput"],
		]);
		const hour = covered(gp3.ratios.volume_usd_per_hour);
		expect(hour.value).toBeCloseTo(102.56 / 730, 14);
		const total = covered(gp3.ratios.total_usd_per_hour);
		expect(total.value).toBeCloseTo(0.4746 + 102.56 / 730, 14);
		expect(total.citations.map((c) => c.sku)).toEqual(["M6IDTWOXLARGEAAA", "M6UGCCQ3CDJQAA37", "M7SNV383JPWT8MVX", "KZJJ34U6VU5DJ9CM"]);
		expect(gp3.basis.iops).toBe(16000);
		expect(covered(gp3.ratios.usd_per_10k_iops).value).toBeCloseTo((0.4746 + 102.56 / 730) / 1.6, 14);
		expect(covered(gp3.ratios.usd_per_10k_iops_month).value).toBeCloseTo(((0.4746 + 102.56 / 730) * 730) / 1.6, 11);
	});

	test("an io2 volume: storage and the first tier of IOPS; above 32,000 IOPS the second tier too", () => {
		const io2 = file.derivations.find((d) => d.series.params.disk === "io2_32k") as SeriesEconomics;
		const month = covered(io2.ratios.volume_usd_per_month);
		expect(month.value).toBe(64 * 0.125 + 32000 * 0.065);
		expect(month.citations.map((c) => c.sku)).toEqual(["EDC2PZ5VP2ZNDT29", "RTRGQ58T6YAMVZ5F"]);
		expect(covered(io2.ratios.volume_usd_per_hour).value).toBeCloseTo(2088 / 730, 14);
		const tiered = file.derivations.find((d) => d.series.params.disk === "io2_40k") as SeriesEconomics;
		const tieredMonth = covered(tiered.ratios.volume_usd_per_month);
		expect(tieredMonth.value).toBeCloseTo(64 * 0.125 + 32000 * 0.065 + 8000 * 0.0455, 12);
		expect(tieredMonth.citations.map((c) => c.sku)).toEqual(["EDC2PZ5VP2ZNDT29", "RTRGQ58T6YAMVZ5F", "HTJV93CTRM97T4SW"]);
	});

	test("an instance store is in the instance's price; a sequential read has a price per GB/s, not per IOPS", () => {
		const store = file.derivations.find((d) => d.series.params.disk === "instance_store") as SeriesEconomics;
		expect(store.volume).toBeNull();
		expect([store.ratios.volume_usd_per_month, store.ratios.volume_usd_per_hour]).toEqual([null, null]);
		expect(covered(store.ratios.total_usd_per_hour).value).toBe(0.4746);
		expect(covered(store.ratios.total_usd_per_hour).value).toBe(covered(store.ratios.usd_per_hour).value);
		expect(covered(store.ratios.total_usd_per_hour).formula).toBe("the instance's price per hour");
		expect(covered(store.ratios.usd_per_gb_s).value).toBeCloseTo(0.4746 / 3.2, 15);
		expect(store.ratios.usd_per_10k_iops).toBeNull();
	});

	test("S3 Express One Zone: its request prices and its per-GB retrieval and upload", () => {
		const get = only(file, "http_get");
		expect(covered(get.ratios.usd_per_1m_ops).value).toBeCloseTo(0.03, 15);
		expect(covered(get.ratios.usd_per_1m_ops).citations[0]).toEqual({
			price_file: V2_PATH,
			sku: "XZTIER2AAAAAAAAA",
			rate_code: "XZTIER2AAAAAAAAA.JRTCKXETXF.A",
			price_usd: 3e-8,
			unit: "Requests",
			rule: "s3-express-requests",
		});
		expect(covered(get.ratios.transfer_usd_per_gb).value).toBe(0.0006);
		expect(covered(get.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((0.31904 / 3600) * (2e6 / 1e9) * 1e6, 14);
		const put = only(file, "http_put");
		expect(covered(put.ratios.usd_per_1m_ops).value).toBeCloseTo(1.13, 14);
		expect(covered(put.ratios.transfer_usd_per_gb).value).toBe(0.0032);
		expect(covered(put.ratios.transfer_usd_per_gb).citations[0]?.rule).toBe("s3-express-data");
		const head = only(file, "http_head");
		expect(covered(head.ratios.usd_per_1m_ops).value).toBeCloseTo(0.03, 15);
		expect(head.ratios.transfer_usd_per_gb).toBeNull();
		const throughput = only(file, "s3_throughput");
		expect(covered(throughput.ratios.usd_per_gb_s).value).toBeCloseTo(0.31904 / 2, 15);
		expect(covered(throughput.ratios.transfer_usd_per_gb).value).toBe(0.0006);
		const putThroughput = only(file, "s3_put_throughput");
		expect(covered(putThroughput.ratios.usd_per_gb_s).value).toBeCloseTo(0.31904 / 1.5, 15);
		expect(covered(putThroughput.ratios.transfer_usd_per_gb).value).toBe(0.0032);
		expect(covered(putThroughput.ratios.transfer_usd_per_gb).citations[0]?.rule).toBe("s3-express-data");
	});

	test("S3 Express One Zone in a file that does not price it: not covered, with why", () => {
		const graviton = [makeSeries({ benchmark: "http_get", params: { auth: "s3express" }, instanceType: "c6i.8xlarge", service: "s3_express", runs: steady(2e6) })];
		const older = economics(graviton, [loaded(V1_PATH, V1)]);
		const get = only(older, "http_get");
		expect(get.covered).toBe(true);
		expect(notCovered(get.ratios.usd_per_1m_ops)).toContain("the S3 Express One Zone price per Tier2 request in us-east-2");
		expect(notCovered(get.ratios.transfer_usd_per_gb)).toContain("S3 Express One Zone price per GB of object retrieval");
	});

	test("between zones twice the price within the Region, out of one zone and into the other; within one zone 0", () => {
		const cross = file.derivations.find((d) => d.series.params.scope === "cross_az") as SeriesEconomics;
		const transfer = covered(cross.ratios.transfer_usd_per_gb);
		expect(transfer.value).toBe(0.02);
		expect(transfer.citations).toEqual([
			{ price_file: V2_PATH, sku: "KF338J7FCKZPUBD9", rate_code: "KF338J7FCKZPUBD9.JRTCKXETXF.A", price_usd: 0.01, unit: "GB", rule: "data-transfer-intra-region" },
		]);
		expect(covered(cross.ratios.usd_per_gb_s).value).toBeCloseTo(0.31904 / 1.25, 15);
		const same = file.derivations.find((d) => d.series.params.scope === "same_az") as SeriesEconomics;
		const free = covered(same.ratios.transfer_usd_per_gb);
		expect(free.value).toBe(0);
		expect(free.citations).toEqual([]);
		expect(covered(file.regions[0]?.cross_az_transfer_usd_per_gb ?? null).value).toBe(0.02);
	});

	test("each price is the newest file's that holds it, whatever order the files come in", () => {
		const m5 = [makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, instanceType: "m5.large", runs: steady(10) }), makeSeries({ benchmark: "hash", params: { algorithm: "crc32" }, instanceType: "c6i.8xlarge", runs: steady(10) })];
		// A third, newest file that prices c6i.8xlarge alone: m5.large falls back to the file before it.
		const newest = clone(V1);
		newest.fetched_at = "2026-12-02T03:17:42.123Z";
		const ec2 = newest.sources.find((source) => source.offer_code === "AmazonEC2") as PriceFileLike["sources"][number];
		for (const sku of ["8D49XP354UEYTHGM", "8ESS9QXCJT48TMPH"]) {
			delete ec2.products[sku];
			delete ec2.terms.OnDemand[sku];
		}
		const files = [
			loaded(V1_PATH, V1),
			loaded(V2_PATH, v2File({ m5: "0.1000000000" })),
			loaded("prices/2026/12/02/aws.json", newest),
		];
		const one = economics(m5, files);
		const other = economics(m5, [files[2], files[0], files[1]] as typeof files);
		expect(serialize(other)).toBe(serialize(one));
		expect(one.price_files.map((p) => p.path)).toEqual(["prices/2026/12/02/aws.json", V2_PATH, V1_PATH]);
		const m5Hourly = covered(only(one, "hash", "m5.large").ratios.usd_per_hour);
		expect(m5Hourly.value).toBe(0.1);
		expect(m5Hourly.citations[0]?.price_file).toBe(V2_PATH);
		expect(covered(only(one, "hash", "c6i.8xlarge").ratios.usd_per_hour).citations[0]?.price_file).toBe("prices/2026/12/02/aws.json");
	});
});

describe("never a number that is not finite", () => {
	test("no counted Run, a zero time, another provider, an unreadable zone: not covered, never NaN or Infinity", () => {
		const file = economics(
			[
				makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, instanceType: "m5.large", runs: [{ ns: null }, { ns: null }] }),
				makeSeries({ benchmark: "disk_write", params: { disk: "root_volume" }, instanceType: "m5.large", runs: steady(0) }),
				makeSeries({ benchmark: "memory_read", instanceType: null, provider: "unknown", runs: steady(1e6, 3, 1e9) }),
				makeSeries({ benchmark: "memory_read", instanceType: "m5.large", zone: null, runs: steady(1e6, 3, 1e9) }),
				makeSeries({ benchmark: "memory_read", instanceType: "m5.large", zone: "zz9-az1", runs: steady(1e6, 3, 1e9) }),
			],
			[loaded(V1_PATH, V1)],
		);
		for (const { at, value } of numbers(file)) expect({ at, finite: Number.isFinite(value) }).toEqual({ at, finite: true });
		expect(serialize(file)).not.toMatch(/NaN|Infinity|null,\s*"unit"/);
		const none = only(file, "disk_read_random");
		expect(none.group_id).toBeNull();
		expect(none.series_run_count).toBe(0);
		expect(notCovered(none.ratios.usd_per_10k_iops)).toContain("no counted Run of the newest group");
		const zero = only(file, "disk_write");
		expect(zero.basis.iops).toBeNull();
		expect(notCovered(zero.ratios.usd_per_10k_iops)).toContain("no counted Run");
		const memory = file.derivations.filter((d) => d.series.benchmark === "memory_read");
		expect(memory.map((d) => d.covered)).toEqual([false, false, false]);
		expect(memory.map((d) => d.reason)).toEqual([
			"the Region of Availability Zone ID (none recorded) cannot be read",
			"the Region of Availability Zone ID zz9-az1 cannot be read",
			"the Series ran on provider unknown, and only AWS's prices are read",
		]);
	});

	test("a price that does not read as a decimal number is no price", () => {
		const broken = clone(V1);
		const ec2 = broken.sources.find((source) => source.offer_code === "AmazonEC2") as PriceFileLike["sources"][number];
		const terms = ec2.terms.OnDemand["8D49XP354UEYTHGM"] as Record<string, { priceDimensions: Record<string, { pricePerUnit: { USD: string } }> }>;
		for (const term of Object.values(terms)) for (const dimension of Object.values(term.priceDimensions)) dimension.pricePerUnit.USD = "1e400";
		const file = economics([makeSeries({ benchmark: "hash", instanceType: "m5.large", runs: steady(10) })], [loaded(V1_PATH, broken)]);
		expect(only(file, "hash").covered).toBe(false);
	});
});

describe("the rest of the file", () => {
	test("Regions from Availability Zone IDs", () => {
		expect(regionOfZoneId("use2-az3")).toBe("us-east-2");
		expect(regionOfZoneId("use1-az6")).toBe("us-east-1");
		expect(regionOfZoneId("usw2-az1")).toBe("us-west-2");
		expect(regionOfZoneId("euc1-az2")).toBe("eu-central-1");
		expect(regionOfZoneId("apne1-az4")).toBe("ap-northeast-1");
		expect(regionOfZoneId("apse2-az1")).toBe("ap-southeast-2");
		expect(regionOfZoneId("aps1-az1")).toBe("ap-south-1");
		expect(regionOfZoneId("us-east-2c")).toBeNull();
		expect(regionOfZoneId(null)).toBeNull();
	});

	test("which other Methods derived each Series", () => {
		const one = makeSeries({ benchmark: "http_get", instanceType: "m5.large", service: "s3_fixtures", runs: steady(1e6) });
		const two = makeSeries({ benchmark: "hash", instanceType: "m5.large", runs: steady(10) });
		const file = economics([one, two], [loaded(V1_PATH, V1)], {
			others: [
				{ method: { name: "requests", version: 2 }, derivations: [{ series: { id: one.series.id } }] },
				{ method: { name: "requests", version: 1 }, derivations: [{ series: { id: one.series.id } }] },
				{ method: { name: "ops", version: 1 }, derivations: [{ series: { id: one.series.id } }, { series: { id: one.series.id } }] },
			],
		});
		expect(only(file, "http_get").derived_by).toEqual([
			{ name: "ops", version: 1 },
			{ name: "requests", version: 1 },
			{ name: "requests", version: 2 },
		]);
		expect(only(file, "hash").derived_by).toEqual([]);
	});

	test("each price file read is recorded with the SHA-256 of the bytes it was read from, and one given without a SHA-256 is refused", () => {
		const bytes = new Uint8Array(readFileSync(join(import.meta.dir, "samples/prices/repository", V1_PATH)));
		const fromDisk = loadPriceFile(V1_PATH, bytes);
		expect(fromDisk.sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
		expect(fromDisk.file).toEqual(V1);
		const file = economics([makeSeries({ benchmark: "hash", instanceType: "m5.large", runs: steady(10) })], [fromDisk]);
		expect(file.price_files.map((one) => [one.path, one.sha256])).toEqual([[V1_PATH, fromDisk.sha256]]);
		// The same content from other bytes (one more space) is another file: its SHA-256 says so.
		const spaced = loadPriceFile(V1_PATH, new Uint8Array([...bytes, 0x20]));
		expect(spaced.sha256).not.toBe(fromDisk.sha256);
		expect(() => economics([], [{ path: V1_PATH, file: V1 } as LoadedPriceFile])).toThrow("not sha256:<64 lower-case hex digits> of its bytes");
		expect(() => loadPriceFile(V1_PATH, new TextEncoder().encode("{"))).toThrow(`the price file ${V1_PATH} is not JSON`);
	});

	test("an attached volume's spec is beside its figures, with where it was read: the Runs' own record, never a schedule", () => {
		const series = makeSeries({ benchmark: "disk_read_latency", params: { disk: "gp3_16k", request_bytes: 8192 }, instanceType: "m6id.2xlarge", runs: steady(250000) });
		const one = economics([series], [loaded(SAMPLE_V2_PATH, SAMPLE_V2)]).derivations[0] as SeriesEconomics;
		expect(one.volume).toEqual({ name: "gp3_16k", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" });
		// Runs that recorded another volume are priced as that volume, and say which spec they used.
		const resized = economics([series], [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], { evidence: recorded([series], { gp3_16k: { type: "gp3", size_gib: 64, iops: 3000, throughput_mib_s: 125, source: "provision" } }) })
			.derivations[0] as SeriesEconomics;
		expect(resized.volume).toEqual({ name: "gp3_16k", type: "gp3", size_gib: 64, iops: 3000, throughput_mib_s: 125, source: "provision" });
		expect(covered(resized.ratios.volume_usd_per_month).formula).toContain("volume gp3_16k (gp3, 64 GiB, 3000 IOPS, 125 MiB/s)");
		expect(DEFINITIONS.volume).toContain("ec2_volumes");
		expect(DEFINITIONS.volume).not.toContain("schedule");
	});

	test("the file names the Method, the price files read, the volumes and AWS's fixed numbers", () => {
		const file = economics([makeSeries({ benchmark: "hash", instanceType: "m5.large", runs: steady(10) })], [loaded(V1_PATH, V1)]);
		expect(file.method).toEqual({ name: "economics", version: 1 });
		expect(file.price_files).toEqual([{ path: V1_PATH, sha256: loaded(V1_PATH, V1).sha256, fetched_at: "2026-11-10T23:59:59.123Z", rules: { name: "ledgermath.aws-price-rules", version: 1 }, region: "us-east-2", instance_types: ["c6i.8xlarge", "i4i.2xlarge", "m5.large"] }]);
		expect(file.volumes).toEqual([]);
		expect(file.constants.io2_tiers).toEqual([
			{ group: "EBS IOPS", from: 0, to: 32000 },
			{ group: "EBS IOPS Tier 2", from: 32000, to: 64000 },
			{ group: "EBS IOPS Tier 3", from: 64000, to: null },
		]);
		expect(serialize(file).endsWith("}\n")).toBe(true);
	});

	test("its words name nothing a reader of the data alone cannot fetch", () => {
		const rules = wordRules(ROOT);
		const problems = Object.entries(DEFINITIONS).flatMap(([name, text]) => rules.referencesIn(text).map((found) => `${name}: ${found.kind}: ${found.text}`));
		expect(problems).toEqual([]);
	});
});

// ---- the EBS volume each Run recorded: its dump's ec2_volumes, ec2_instance and provision sections ----

const command = (stdout: unknown) => ({ exit: 0, stderr: "", stdout: `${JSON.stringify(stdout, null, 4)}\n` });
const DESCRIBE_VOLUMES = "$ aws ec2 describe-volumes --filters Name=attachment.instance-id,Values=i-0abc --region us-east-2 --output json";
const ec2Volumes = (volumes: unknown[]) => ({
	[DESCRIBE_VOLUMES]: command({ Volumes: volumes }),
	"$ aws ec2 describe-volume-status --volume-ids vol-0gp3 vol-0root --region us-east-2 --output json": command({ VolumeStatuses: [] }),
});
const ec2Instance = (root: string, mappings: unknown[]) => ({
	"$ aws ec2 describe-instances --instance-ids i-0abc --region us-east-2 --output json": command({ Reservations: [{ Instances: [{ InstanceId: "i-0abc", RootDeviceName: root, BlockDeviceMappings: mappings }] }] }),
});
const provision = (volumes: unknown[]) => ({ "/var/tmp/ledgermath/provision.json": `${JSON.stringify({ schema: "ledgermath.provision/3", state: "done", ebs_volumes: volumes }, null, 1)}\n` });
const ROOT_VOLUME = { VolumeId: "vol-0root", VolumeType: "gp3", Size: 8, Iops: 3000, Throughput: 125, Attachments: [{ Device: "/dev/xvda", InstanceId: "i-0abc", State: "attached" }] };
const GP3_VOLUME = { VolumeId: "vol-0gp3", VolumeType: "gp3", Size: 32, Iops: 16000, Throughput: 1000, Attachments: [{ Device: "/dev/sdf", InstanceId: "i-0abc", State: "attached" }] };
const IO2_VOLUME = { VolumeId: "vol-0io2", VolumeType: "io2", Size: 32, Iops: 16000, Attachments: [{ Device: "/dev/sdg", InstanceId: "i-0abc", State: "attached" }] };
const GP3_ENTRY = { state: "ready", name: "gp3_16k", device_name: "/dev/sdf", mount_point: "/mnt/lm/gp3_16k", mounted_by_us: true, volume_id: "vol-0gp3", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000 };
const IO2_ENTRY = { state: "ready", name: "io2_16k", device_name: "/dev/sdg", mount_point: "/mnt/lm/io2_16k", mounted_by_us: true, volume_id: "vol-0io2", type: "io2", size_gib: 32, iops: 16000 };
const MAPPINGS = [
	{ DeviceName: "/dev/xvda", Ebs: { VolumeId: "vol-0root", Status: "attached" } },
	{ DeviceName: "/dev/sdf", Ebs: { VolumeId: "vol-0gp3", Status: "attached" } },
];

describe("the root volume, as each Run's ec2_instance and ec2_volumes recorded it", () => {
	test("the volume mapped at the instance's root device name, as describe-volumes gives it", () => {
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: ec2Volumes([GP3_VOLUME, ROOT_VOLUME]) })).toEqual({
			volume: { type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" },
			reason: null,
		});
	});

	test("found by its attachment's device when the mapping names no volume", () => {
		const found = volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", []), ec2_volumes: ec2Volumes([GP3_VOLUME, { ...ROOT_VOLUME, VolumeId: "vol-0other" }]) });
		expect(found.volume).toEqual({ type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" });
	});

	test("no ec2_instance, no ec2_volumes, a call not taken or failed: no evidence, with why", () => {
		expect(volumeOfRun("root_volume", { ec2_volumes: ec2Volumes([ROOT_VOLUME]) })).toEqual({ volume: null, reason: "the dump names no section ec2_instance" });
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS) }).reason).toBe("the dump names no section ec2_volumes");
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: { "not taken": "IMDS gave no instance id, instance type or region" } }).reason).toBe(
			"the section ec2_volumes was not taken: IMDS gave no instance id, instance type or region",
		);
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: { [DESCRIBE_VOLUMES]: { exit: 255, stdout: "", stderr: "AccessDenied" } } }).reason).toContain("did not exit 0");
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: ec2Volumes([GP3_VOLUME]) }).reason).toBe(
			"ec2_volumes describes no volume vol-0root, the one ec2_instance maps at the root device /dev/xvda",
		);
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: ec2Volumes([{ ...ROOT_VOLUME, Iops: "3000" }]) }).reason).toContain("no Iops");
	});

	test("the volume of the ID ec2_instance maps, never another attached at the root device", () => {
		const other = { ...ROOT_VOLUME, VolumeId: "vol-0other" };
		expect(volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: ec2Volumes([GP3_VOLUME, other]) })).toEqual({
			volume: null,
			reason: "ec2_volumes describes no volume vol-0root, the one ec2_instance maps at the root device /dev/xvda",
		});
	});

	test("a gp3 root volume without a Throughput above 0, or a size or IOPS of 0: no evidence, with why", () => {
		const at = (volume: Record<string, unknown>) => volumeOfRun("root_volume", { ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), ec2_volumes: ec2Volumes([volume]) });
		const { Throughput: _, ...unthroughput } = ROOT_VOLUME;
		expect(at(unthroughput)).toEqual({ volume: null, reason: "ec2_volumes gives the root volume (/dev/xvda) no Throughput above 0, which every gp3 volume has" });
		expect(at({ ...ROOT_VOLUME, Throughput: 0 }).reason).toBe("ec2_volumes gives the root volume (/dev/xvda) no Throughput above 0, which every gp3 volume has");
		expect(at({ ...ROOT_VOLUME, Throughput: null }).reason).toBe("ec2_volumes gives the root volume (/dev/xvda) no Throughput above 0, which every gp3 volume has");
		expect(at({ ...ROOT_VOLUME, Size: 0 }).reason).toBe("ec2_volumes gives the root volume (/dev/xvda) no Size above 0");
		expect(at({ ...ROOT_VOLUME, Iops: 0 }).reason).toBe("ec2_volumes gives the root volume (/dev/xvda) no Iops above 0, which every gp3 volume has");
		// A type this Method does not price is still recorded (with IOPS of 0 or omitted, as AWS returns for st1/sc1/standard), to be not covered by name.
		expect(at({ ...ROOT_VOLUME, VolumeType: "standard", Iops: 0, Throughput: undefined }).volume).toEqual({ type: "standard", size_gib: 8, iops: 0, source: "ec2_volumes" });
		const { Iops: _noIops, Throughput: _noTp, ...st1 } = { ...ROOT_VOLUME, VolumeType: "st1", Size: 500 };
		expect(at(st1).volume).toEqual({ type: "st1", size_gib: 500, source: "ec2_volumes" });
		expect(at({ ...st1, Iops: "bad" }).reason).toBe("ec2_volumes gives the root volume (/dev/xvda) an Iops that is not a number of at least 0");
	});
});

describe("an attached volume, as each Run's provision record and ec2_volumes recorded it", () => {
	test("the provision record's entry of its name, as describe-volumes gives it, what AWS bills, over what the record declares", () => {
		const grown = { ...GP3_VOLUME, Size: 48 };
		expect(volumeOfRun("gp3_16k", { provision: provision([IO2_ENTRY, GP3_ENTRY]), ec2_volumes: ec2Volumes([ROOT_VOLUME, grown]) })).toEqual({
			volume: { type: "gp3", size_gib: 48, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" },
			reason: null,
		});
		// io2: describe-volumes gives no Throughput, so the spec has none.
		expect(volumeOfRun("io2_16k", { provision: provision([IO2_ENTRY]), ec2_volumes: ec2Volumes([IO2_VOLUME]) }).volume).toEqual({ type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" });
	});

	test("found by its device name when the record has no volume ID", () => {
		const { volume_id: _, ...unnamed } = GP3_ENTRY;
		expect(volumeOfRun("gp3_16k", { provision: provision([unnamed]), ec2_volumes: ec2Volumes([ROOT_VOLUME, { ...GP3_VOLUME, VolumeId: "vol-0renamed" }]) }).volume?.source).toBe("ec2_volumes");
	});

	test("when ec2_volumes cannot be read at all, the spec the provision record declares", () => {
		const declared = { volume: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "provision" }, reason: null } as const;
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]) })).toEqual(declared);
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: { "not taken": "IMDS gave no instance id, instance type or region" } })).toEqual(declared);
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: { [DESCRIBE_VOLUMES]: { exit: 255, stdout: "", stderr: "AccessDenied" } } })).toEqual(declared);
		// io2 declares no throughput, and needs none.
		expect(volumeOfRun("io2_16k", { provision: provision([IO2_ENTRY]) })).toEqual({ volume: { type: "io2", size_gib: 32, iops: 16000, source: "provision" }, reason: null });
	});

	test("when ec2_volumes was read but does not describe the volume ID the record gives: no evidence, never another volume at its device, nor the declared spec", () => {
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([ROOT_VOLUME]) })).toEqual({
			volume: null,
			reason: "ec2_volumes describes no volume vol-0gp3, the one the provision record gives gp3_16k",
		});
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([ROOT_VOLUME, { ...GP3_VOLUME, VolumeId: "vol-0stranger" }]) })).toEqual({
			volume: null,
			reason: "ec2_volumes describes no volume vol-0gp3, the one the provision record gives gp3_16k",
		});
		const { volume_id: _, ...unnamed } = GP3_ENTRY;
		expect(volumeOfRun("gp3_16k", { provision: provision([unnamed]), ec2_volumes: ec2Volumes([ROOT_VOLUME]) }).reason).toBe(
			"ec2_volumes describes no volume attached at /dev/sdf, where the provision record gives gp3_16k and no volume ID",
		);
	});

	test("gp3 described without a Throughput above 0: the declared spec only when it is complete and agrees on type, size and IOPS", () => {
		const { Throughput: _, ...unthroughput } = GP3_VOLUME;
		const declared = { volume: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "provision" }, reason: null } as const;
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([unthroughput]) })).toEqual(declared);
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([{ ...GP3_VOLUME, Throughput: 0 }]) })).toEqual(declared);
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([{ ...unthroughput, Size: 48 }]) })).toEqual({
			volume: null,
			reason:
				"ec2_volumes gives volume gp3_16k no Throughput above 0, which every gp3 volume has, and the provision record contradicts it: ec2_volumes gives gp3, 48 GiB, 16000 IOPS, the provision record gp3, 32 GiB, 16000 IOPS, 1000 MiB/s",
		});
		expect(volumeOfRun("gp3_16k", { provision: provision([{ ...GP3_ENTRY, iops: 3000 }]), ec2_volumes: ec2Volumes([unthroughput]) }).reason).toContain("the provision record contradicts it");
		expect(volumeOfRun("gp3_16k", { provision: provision([{ ...GP3_ENTRY, type: "io2" }]), ec2_volumes: ec2Volumes([unthroughput]) }).reason).toContain("the provision record contradicts it");
		const { throughput_mib_s: __, ...entryUnthroughput } = GP3_ENTRY;
		expect(volumeOfRun("gp3_16k", { provision: provision([entryUnthroughput]), ec2_volumes: ec2Volumes([unthroughput]) })).toEqual({
			volume: null,
			reason: "ec2_volumes gives volume gp3_16k no Throughput above 0, which every gp3 volume has, and the provision record gives volume gp3_16k no throughput_mib_s above 0, which every gp3 volume has",
		});
		// Described otherwise incompletely, or with a malformed Throughput (non-number string): never the declared spec.
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([{ ...GP3_VOLUME, Size: "32" }]) })).toEqual({ volume: null, reason: "ec2_volumes gives volume gp3_16k no Size above 0" });
		expect(volumeOfRun("gp3_16k", { provision: provision([GP3_ENTRY]), ec2_volumes: ec2Volumes([{ ...GP3_VOLUME, Throughput: "500" }]) })).toEqual({
			volume: null,
			reason: "ec2_volumes gives volume gp3_16k no Throughput above 0, which every gp3 volume has",
		});
		// Nor a malformed Throughput on io2.
		expect(volumeOfRun("io2_16k", { provision: provision([IO2_ENTRY]), ec2_volumes: ec2Volumes([{ ...IO2_VOLUME, Throughput: "500" }]) })).toEqual({
			volume: null,
			reason: "ec2_volumes gives volume io2_16k a Throughput that is not a number of at least 0",
		});
		// Nor a declared gp3 spec without throughput when ec2_volumes cannot be read.
		expect(volumeOfRun("gp3_16k", { provision: provision([{ ...GP3_ENTRY, throughput_mib_s: 0 }]) }).reason).toBe(
			"the provision record gives volume gp3_16k no throughput_mib_s above 0, which every gp3 volume has, and the dump names no section ec2_volumes",
		);
	});

	test("io2 described without a Throughput: complete, and priced", () => {
		const found = volumeOfRun("io2_16k", { provision: provision([IO2_ENTRY]), ec2_volumes: ec2Volumes([IO2_VOLUME]) });
		expect(found).toEqual({ volume: { type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" }, reason: null });
		const series = makeSeries({ benchmark: "disk_read_random", params: { disk: "io2_16k", request_bytes: 4096 }, instanceType: "m5.large", runs: steady(62500) });
		const evidence: VolumeEvidence = { runs: Object.fromEntries(series.points.map((point) => [point.run, found])) };
		const one = derive({ runs: runsFile([series]), prices: [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], evidence }).derivations[0] as SeriesEconomics;
		expect(one.volume).toEqual({ name: "io2_16k", type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" });
		expect(covered(one.ratios.volume_usd_per_month).value).toBeCloseTo(32 * 0.125 + 16000 * 0.065, 12);
		expect(volumeOfRun("io2_16k", { provision: provision([IO2_ENTRY]), ec2_volumes: ec2Volumes([{ ...IO2_VOLUME, Iops: 0 }]) }).reason).toBe("ec2_volumes gives volume io2_16k no Iops above 0, which every io2 volume has");
	});

	test("a provision record of another schema, or an entry not in state ready: no evidence, with why", () => {
		const record = (schema: string, volumes: unknown[]) => ({ "/var/tmp/ledgermath/provision.json": `${JSON.stringify({ schema, state: "done", ebs_volumes: volumes })}\n` });
		expect(volumeOfRun("gp3_16k", { provision: record("ledgermath.provision/2", [GP3_ENTRY]), ec2_volumes: ec2Volumes([GP3_VOLUME]) })).toEqual({
			volume: null,
			reason: "the provision record is of schema ledgermath.provision/2, not ledgermath.provision/3, the one that records EBS volumes",
		});
		expect(volumeOfRun("gp3_16k", { provision: provision([{ ...GP3_ENTRY, state: "failed" }]), ec2_volumes: ec2Volumes([GP3_VOLUME]) })).toEqual({
			volume: null,
			reason: 'the provision record gives volume gp3_16k the state "failed", not ready: it was not prepared as the disk measured',
		});
		const { state: _, ...stateless } = GP3_ENTRY;
		expect(volumeOfRun("gp3_16k", { provision: provision([stateless]), ec2_volumes: ec2Volumes([GP3_VOLUME]) }).reason).toBe(
			"the provision record gives volume gp3_16k the state null, not ready: it was not prepared as the disk measured",
		);
	});

	test("no provision record, none of its name, or one that declares nothing readable: no evidence, with why", () => {
		expect(volumeOfRun("gp3_16k", { ec2_volumes: ec2Volumes([GP3_VOLUME]) })).toEqual({ volume: null, reason: "the dump names no section provision" });
		expect(volumeOfRun("gp3_16k", { provision: provision([IO2_ENTRY]), ec2_volumes: ec2Volumes([GP3_VOLUME]) }).reason).toBe("the provision record lists no EBS volumes named gp3_16k");
		expect(volumeOfRun("gp3_16k", { provision: { "/var/tmp/ledgermath/provision.json": "{" } }).reason).toBe("the provision record is not JSON");
		const { type: _, ...untyped } = GP3_ENTRY;
		expect(volumeOfRun("gp3_16k", { provision: provision([untyped]) }).reason).toBe("the provision record gives volume gp3_16k no type of lower-case letters and digits, and the dump names no section ec2_volumes");
	});
});

describe("a Series' volume: what every counted Run of its newest group recorded", () => {
	const prices = [loaded(SAMPLE_V2_PATH, SAMPLE_V2)];
	const gp3 = (size: number, source: ObservedVolume["source"] = "ec2_volumes"): ObservedVolume => ({ type: "gp3", size_gib: size, iops: 16000, throughput_mib_s: 1000, source });
	const disk = (runs: RunSpec[] = steady(62500)) => makeSeries({ benchmark: "disk_read_random", params: { disk: "gp3_16k", request_bytes: 4096 }, instanceType: "m5.large", runs });
	const evidenceOf = (series: SeriesDerivation, volumes: Array<ObservedVolume | string>): VolumeEvidence => ({
		runs: Object.fromEntries(
			series.points.map((point, i): [string, RunVolume] => {
				const one = volumes[i] as ObservedVolume | string;
				return [point.run, typeof one === "string" ? { volume: null, reason: one } : { volume: one, reason: null }];
			}),
		),
	});
	const priced = (series: SeriesDerivation, evidence: VolumeEvidence | undefined) => derive({ runs: runsFile([series]), prices, ...(evidence === undefined ? {} : { evidence }) }).derivations[0] as SeriesEconomics;
	const VOLUME_FIGURES = ["volume_usd_per_month", "volume_usd_per_hour", "total_usd_per_hour", "usd_per_10k_iops", "usd_per_10k_iops_month", "compute_usd_per_1m_ops"] as const;

	test("two Runs that recorded different provisioning: no volume, and every figure that needs it not covered, naming each spec", () => {
		const series = disk();
		const one = priced(series, evidenceOf(series, [gp3(32), gp3(64), gp3(32, "provision")]));
		expect(one.volume).toBeNull();
		expect(one.covered).toBe(true);
		expect(covered(one.ratios.usd_per_hour).value).toBe(0.096);
		const reason = "the counted Runs of the newest group recorded volume gp3_16k provisioned differently. Observed: gp3, 32 GiB, 16000 IOPS, 1000 MiB/s (2 Runs). gp3, 64 GiB, 16000 IOPS, 1000 MiB/s (1 Run)";
		for (const name of VOLUME_FIGURES) expect({ name, reason: notCovered(one.ratios[name]) }).toEqual({ name, reason });
	});

	test("Runs of an older group are not read: only the newest group's must agree", () => {
		const series = makeSeries({
			benchmark: "disk_read_random",
			params: { disk: "gp3_16k", request_bytes: 4096 },
			instanceType: "m5.large",
			runs: [{ group: "A", ns: 70000 }, { group: "B", ns: 62500 }, { group: "B", ns: 62500 }],
			facts: { A: FACTS, B: { ...FACTS, kernel: "k2" } },
		});
		const one = priced(series, evidenceOf(series, [gp3(64), gp3(32), gp3(32)]));
		expect(one.volume).toEqual({ name: "gp3_16k", ...gp3(32) });
		expect(covered(one.ratios.total_usd_per_hour).value).toBeCloseTo(0.096 + 102.56 / 730, 14);
	});

	test("no Run recorded it, or no evidence was gathered: not covered, with why, never read from a schedule", () => {
		const series = disk();
		const unread = priced(series, evidenceOf(series, ["the dump names no section provision", "the dump names no section provision", "the provision record is not JSON"]));
		expect(unread.volume).toBeNull();
		const reason = notCovered(unread.ratios.volume_usd_per_month);
		const [a, b, c] = series.points.map((point) => point.run);
		expect(reason).toBe(
			`3 of the 3 counted Runs of the newest group recorded no complete provisioning of volume gp3_16k. Affected Runs: ${a}, ${b}, ${c}. Reason: the dump names no section provision. the provision record is not JSON. Every counted Run must record it, and no other source is read`,
		);
		expect(notCovered(unread.ratios.total_usd_per_hour)).toBe(reason);
		expect(notCovered(unread.ratios.usd_per_10k_iops)).toBe(reason);
		const none = priced(series, undefined);
		expect(none.volume).toBeNull();
		expect(notCovered(none.ratios.volume_usd_per_hour)).toContain("no evidence was gathered for it");
		const noRun = priced(disk([{ ns: null }, { ns: null }]), undefined);
		expect(notCovered(noRun.ratios.volume_usd_per_month)).toBe("the newest group has no counted Run to read volume gp3_16k's provisioning from");
	});

	test("one counted Run whose evidence cannot be read: no volume, the volume figures, the total and its ratios not covered, naming the Run; the instance's price still covered", () => {
		const series = disk(steady(62500, 2));
		const missing = (series.points[1] as Point).run;
		const one = priced(series, evidenceOf(series, [gp3(32), "the dump names no section provision"]));
		expect(one.volume).toBeNull();
		expect(covered(one.ratios.usd_per_hour).value).toBe(0.096);
		const reason = `1 of the 2 counted Runs of the newest group recorded no complete provisioning of volume gp3_16k. Affected Run: ${missing}. Reason: the dump names no section provision. Every counted Run must record it, and no other source is read`;
		for (const name of VOLUME_FIGURES) expect({ name, reason: notCovered(one.ratios[name]) }).toEqual({ name, reason });
		// More than five Runs without: five named, and how many more.
		const many = disk(steady(62500, 8));
		const ids = many.points.map((point) => point.run);
		const manyReason = notCovered(priced(many, evidenceOf(many, [gp3(32), ...Array.from({ length: 7 }, (_, i) => `reason ${i % 4}`)])).ratios.volume_usd_per_month);
		expect(manyReason).toBe(
			`7 of the 8 counted Runs of the newest group recorded no complete provisioning of volume gp3_16k. Affected Runs: ${ids.slice(1, 6).join(", ")}, and 2 more. Reason: reason 0. reason 1. reason 2. Plus 1 more. Every counted Run must record it, and no other source is read`,
		);
	});

	test("source is ec2_volumes only when every counted Run's spec was read from ec2_volumes; provision when any one's was the declared spec", () => {
		const series = disk();
		expect(priced(series, evidenceOf(series, [gp3(32), gp3(32), gp3(32)])).volume?.source).toBe("ec2_volumes");
		expect(priced(series, evidenceOf(series, [gp3(32), gp3(32, "provision"), gp3(32)])).volume).toEqual({ name: "gp3_16k", ...gp3(32, "provision") });
		expect(priced(series, evidenceOf(series, [gp3(32, "provision"), gp3(32, "provision"), gp3(32, "provision")])).volume?.source).toBe("provision");
	});

	test("a gp3 spec without a throughput above 0, or a size or IOPS of 0, is not priced, never priced at the included 125 MiB/s", () => {
		const series = disk();
		const unthroughput: ObservedVolume = { type: "gp3", size_gib: 32, iops: 16000, source: "provision" };
		expect(notCovered(priced(series, evidenceOf(series, [unthroughput, unthroughput, unthroughput])).ratios.volume_usd_per_month)).toBe(
			"volume gp3_16k (gp3, 32 GiB, 16000 IOPS): a gp3 volume's throughput_mib_s is not a finite number above 0",
		);
		const zero: ObservedVolume = { ...gp3(32), size_gib: 0 };
		expect(notCovered(priced(series, evidenceOf(series, [zero, zero, zero])).ratios.volume_usd_per_month)).toContain("size_gib is not a finite number above 0");
		const noIops: ObservedVolume = { type: "io2", size_gib: 32, iops: 0, source: "ec2_volumes" };
		expect(notCovered(priced(series, evidenceOf(series, [noIops, noIops, noIops])).ratios.volume_usd_per_month)).toContain("iops is not a finite number above 0");
	});

	test("a volume type this Method does not price (gp2): the volume recorded, its figures not covered, naming the type", () => {
		const series = disk();
		const gp2: ObservedVolume = { type: "gp2", size_gib: 100, iops: 300, source: "ec2_volumes" };
		const one = priced(series, evidenceOf(series, [gp2, gp2, gp2]));
		expect(one.volume).toEqual({ name: "gp3_16k", type: "gp2", size_gib: 100, iops: 300, source: "ec2_volumes" });
		expect(notCovered(one.ratios.volume_usd_per_month)).toBe("volume gp3_16k (gp2, 100 GiB, 300 IOPS): the EBS volume type gp2 is not one this Method prices (gp3 and io2 only)");
		expect(notCovered(one.ratios.total_usd_per_hour)).toContain("gp2");
		expect(covered(one.ratios.usd_per_hour).value).toBe(0.096);
	});

	test("every EBS disk is priced the same way, the root volume too; the instance store and a benchmark on no disk are the instance alone", () => {
		const series = [
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume", request_bytes: 4096 }, instanceType: "m5.large", runs: steady(125000) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "gp3_16k", request_bytes: 4096 }, instanceType: "m5.large", runs: steady(62500) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "instance_store", request_bytes: 4096 }, instanceType: "m6id.2xlarge", runs: steady(20000) }),
			makeSeries({ benchmark: "syscall", params: { call: "getpid" }, instanceType: "m5.large", runs: steady(100) }),
		];
		const file = derive({ runs: runsFile(series), prices: [loaded(V1_PATH, V1), loaded(V2_PATH, v2File())], evidence: recorded(series) });
		const [root, attached, store, syscall] = series.map((one) => file.derivations.find((d) => d.series.id === one.series.id) as SeriesEconomics);
		for (const [one, monthly] of [
			[root, ROOT_MONTHLY],
			[attached, 102.56],
		] as const) {
			const hourly = covered(one?.ratios.usd_per_hour ?? null).value;
			expect(covered(one?.ratios.volume_usd_per_month ?? null).value).toBeCloseTo(monthly, 12);
			expect(covered(one?.ratios.total_usd_per_hour ?? null).value).toBeCloseTo(hourly + monthly / 730, 15);
		}
		for (const one of [store, syscall]) {
			expect([one?.volume, one?.ratios.volume_usd_per_month, one?.ratios.volume_usd_per_hour]).toEqual([null, null, null]);
			expect(covered(one?.ratios.total_usd_per_hour ?? null).value).toBe(covered(one?.ratios.usd_per_hour ?? null).value);
		}
	});

	test("the file's volumes: each distinct volume the Series measured, sorted by name, then spec", () => {
		const series = [
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, instanceType: "m5.large", runs: steady(125000) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "root_volume" }, instanceType: "c6i.8xlarge", runs: steady(125000) }),
			makeSeries({ benchmark: "disk_write", params: { disk: "root_volume", sync: "fdatasync" }, instanceType: "c6i.8xlarge", runs: steady(125000) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "io2_16k" }, instanceType: "m5.large", runs: steady(62500) }),
		];
		const evidence = recorded(series);
		const bigger = { type: "gp3", size_gib: 30, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" } as const;
		for (const point of (series[1] as SeriesDerivation).points) (evidence.runs as Record<string, unknown>)[point.run] = { volume: bigger, reason: null };
		const file = derive({ runs: runsFile([...series].reverse()), prices: [loaded(V1_PATH, V1)], evidence });
		expect(file.volumes).toEqual([
			{ name: "io2_16k", type: "io2", size_gib: 32, iops: 16000 },
			{ name: "root_volume", type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125 },
			{ name: "root_volume", type: "gp3", size_gib: 30, iops: 3000, throughput_mib_s: 125 },
		]);
		expect(serialize(derive({ runs: runsFile(series), prices: [loaded(V1_PATH, V1)], evidence }))).toBe(serialize(file));
	});
});

describe("gather: the dumps of every group's Runs of each Series on an EBS disk, each blob once", () => {
	const BOOT_A = "boot-a";
	const BOOT_B = "boot-b";
	const decode = (bytes: Uint8Array | undefined): unknown => JSON.parse(new TextDecoder().decode(bytes));

	/** Hand-made Runs whose before-dumps hold the given sections for their boot, as runner/run.py names them once per boot. */
	function runsWith(made: HandMade, perBoot: Record<string, Record<string, unknown>>): RunFile[] {
		const shared = new Map<string, Record<string, string>>();
		for (const [boot, sections] of Object.entries(perBoot)) shared.set(boot, Object.fromEntries(Object.entries(sections).map(([name, value]) => [name, made.put(`${JSON.stringify(value, null, 1)}\n`)])));
		return made.files.map((file) => {
			const run = structuredClone(file.record) as Run;
			const sections = shared.get(run.boot);
			if (sections === undefined) return file;
			const index = decode(made.blobs.get(run.environment.before)) as DumpIndex;
			run.environment.before = made.put(`${JSON.stringify({ ...index, sections: { ...index.sections, ...sections } }, null, 2)}\n`);
			const text = `${JSON.stringify(run, null, 2)}\n`;
			return { path: file.path, sha256: createHash("sha256").update(text).digest("hex"), record: run };
		});
	}

	function fixture() {
		const made = new HandMade();
		const disk = (startedAt: string, boot: string, params: Record<string, ParamValue>, kernel?: string) =>
			made.run({ startedAt, boot, benchmark: "disk_read_random", params, samplesNs: [100_000, 100_000, 100_000], bytesPerRepetition: null, diskSections: {}, ...(kernel === undefined ? {} : { kernel }) });
		const gp3 = { disk: "gp3_16k", request_bytes: 4096 };
		const root = { disk: "root_volume", request_bytes: 4096 };
		// An older group (another kernel) on boot B, whose EBS volume sections are read for volume_by_group (without reading its CPU topology); then the newest group, three Runs on boot A.
		disk("2026-11-20T04:00:00Z", BOOT_B, gp3, "6.1.100-1.amzn2023.x86_64");
		for (const minute of ["01", "02", "03"]) disk(`2026-11-21T04:${minute}:00Z`, BOOT_A, gp3);
		for (const minute of ["04", "05"]) disk(`2026-11-21T04:${minute}:00Z`, BOOT_A, root);
		made.run({ startedAt: "2026-11-21T04:06:00Z", boot: BOOT_A, benchmark: "disk_read_random", params: { disk: "instance_store", request_bytes: 4096 }, samplesNs: [10_000, 10_000, 10_000], bytesPerRepetition: null, diskSections: {} });
		made.run({ startedAt: "2026-11-21T04:07:00Z", boot: BOOT_A, samplesNs: [1e6, 1e6, 1e6] });
		const files = runsWith(made, {
			[BOOT_A]: { ec2_volumes: ec2Volumes([ROOT_VOLUME, GP3_VOLUME]), ec2_instance: ec2Instance("/dev/xvda", MAPPINGS), provision: provision([GP3_ENTRY]) },
			[BOOT_B]: { ec2_volumes: ec2Volumes([ROOT_VOLUME, { ...GP3_VOLUME, Size: 64 }]), ec2_instance: ec2Instance("/dev/xvda", [...MAPPINGS, { DeviceName: "/dev/xvdg", Ebs: { VolumeId: "vol-0bootb-only" } }]), provision: provision([GP3_ENTRY]) },
		});
		return { made, files };
	}

	test("reads each blob it needs once across all groups of EBS Series, skips older-group CPU sections, and populates volume_by_group", async () => {
		const { made, files } = fixture();
		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const fetched: string[] = [];
		const counting = async (hash: string) => {
			fetched.push(hash);
			return made.fetch(hash);
		};
		const evidence = await gather(files, runs, counting);
		const byId = new Map(files.map((file) => [(file.record as Run).id, file.record as Run]));
		const wanted = Object.keys(evidence.runs).map((id) => byId.get(id) as Run);
		expect(wanted.map((run) => [run.params.disk, run.boot]).sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`))).toEqual([
			["gp3_16k", BOOT_A],
			["gp3_16k", BOOT_A],
			["gp3_16k", BOOT_A],
			["gp3_16k", BOOT_B],
			["root_volume", BOOT_A],
			["root_volume", BOOT_A],
		]);
		const wantedCpu = Object.keys(evidence.cpu).map((id) => byId.get(id) as Run);
		// Every AWS Series' newest group on BOOT_A (7 Runs), never the older disk group's Run on BOOT_B.
		expect(wantedCpu.every((run) => run.boot === BOOT_A)).toBe(true);
		expect(wantedCpu.length).toBe(7);
		expect(new Set(fetched).size).toBe(fetched.length);
		expect(evidence.blobs_read).toBe(fetched.length);
		const runBootA = wanted.find((run) => run.boot === BOOT_A) as Run;
		const runBootB = wanted.find((run) => run.boot === BOOT_B) as Run;
		const sectionsA = (decode(made.blobs.get(runBootA.environment.before)) as DumpIndex).sections;
		const sectionsB = (decode(made.blobs.get(runBootB.environment.before)) as DumpIndex).sections;
		// Seven dump indexes on BOOT_A + BOOT_B's gp3 Run dump index, BOOT_A's shared sections (ec2_volumes, ec2_instance, provision, lscpu),
		// and BOOT_B's attached-volume sections ONLY (ec2_volumes, provision — never BOOT_B's ec2_instance or lscpu), each fetched once.
		expect(new Set(fetched)).toEqual(
			new Set([
				...wantedCpu.map((run) => run.environment.before),
				runBootB.environment.before,
				sectionsA.ec2_volumes,
				sectionsA.ec2_instance,
				sectionsA.provision,
				sectionsA.lscpu,
				sectionsB.ec2_volumes,
				sectionsB.provision,
			] as string[]),
		);
		expect(fetched).not.toContain(sectionsB.ec2_instance as string);
		for (const run of wanted) {
			const expected: ObservedVolume =
				run.params.disk === "root_volume"
					? { type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" }
					: { type: "gp3", size_gib: run.boot === BOOT_B ? 64 : 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" };
			expect(evidence.runs[run.id]).toEqual({ volume: expected, reason: null });
		}
		const file = derive({ runs, prices: [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], evidence });
		const gp3 = file.derivations.find((d) => d.series.params.disk === "gp3_16k") as SeriesEconomics;
		expect(gp3.volume).toEqual({ name: "gp3_16k", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" });
		expect(gp3.volume_by_group).toEqual({
			A: { name: "gp3_16k", type: "gp3", size_gib: 64, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" },
			B: { name: "gp3_16k", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" },
		});
		const root = file.derivations.find((d) => d.series.params.disk === "root_volume") as SeriesEconomics;
		expect(covered(root.ratios.volume_usd_per_month).value).toBe(ROOT_MONTHLY);
		expect(root.volume_by_group).toEqual({
			A: { name: "root_volume", type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" },
		});
		const instStore = file.derivations.find((d) => d.series.params.disk === "instance_store") as SeriesEconomics;
		expect(instStore.volume).toBeNull();
		expect(instStore.volume_by_group).toEqual({});
		const nonDisk = file.derivations.find((d) => d.series.params.disk === undefined) as SeriesEconomics;
		expect(nonDisk.volume).toBeNull();
		expect(nonDisk.volume_by_group).toEqual({});
	});

	test("volume_by_group records identical specs across split-fact groups and normalizeSeriesEconomics handles legacy derivations without volume_by_group", async () => {
		const made = new HandMade();
		// Group A (kernel 1) and Group B (kernel 2) share the exact same io2_16k volume spec.
		made.run({ startedAt: "2026-11-20T04:00:00Z", boot: BOOT_A, benchmark: "disk_read_random", params: { disk: "io2_16k", request_bytes: 4096 }, samplesNs: [100_000, 100_000, 100_000], bytesPerRepetition: null, diskSections: {}, kernel: "6.1.100-1.amzn2023.x86_64" });
		made.run({ startedAt: "2026-11-21T04:00:00Z", boot: BOOT_B, benchmark: "disk_read_random", params: { disk: "io2_16k", request_bytes: 4096 }, samplesNs: [105_000, 105_000, 105_000], bytesPerRepetition: null, diskSections: {}, kernel: "6.1.200-1.amzn2023.x86_64" });
		made.run({ startedAt: "2026-11-21T04:05:00Z", boot: BOOT_B, benchmark: "memory_read", params: { size_bytes: 1024 }, samplesNs: [1000, 1000, 1000], bytesPerRepetition: 1024 });
		const files = runsWith(made, {
			[BOOT_A]: { ec2_volumes: ec2Volumes([IO2_VOLUME]), provision: provision([IO2_ENTRY]) },
			[BOOT_B]: { ec2_volumes: ec2Volumes([IO2_VOLUME]), provision: provision([IO2_ENTRY]) },
		});
		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const evidence = await gather(files, runs, made.fetch);
		const derived = derive({ runs, prices: [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], evidence });

		const io2 = derived.derivations.find((d) => d.series.params.disk === "io2_16k") as SeriesEconomics;
		const expectedIo2 = { name: "io2_16k", type: "io2", size_gib: 32, iops: 16000, source: "ec2_volumes" as const };
		expect(io2.group_id).toBe("B");
		expect(io2.volume).toEqual(expectedIo2);
		expect(io2.volume_by_group).toEqual({ A: expectedIo2, B: expectedIo2 });

		// Legacy derivation without volume_by_group normalizes conservatively: only newest group_id for EBS, {} for non-EBS.
		const legacyIo2 = structuredClone(io2) as unknown as Record<string, unknown>;
		delete legacyIo2.volume_by_group;
		const normalizedIo2 = normalizeSeriesEconomics(legacyIo2 as unknown as SeriesEconomics);
		expect(normalizedIo2.volume_by_group).toEqual({ B: expectedIo2 });

		const mem = derived.derivations.find((d) => d.series.benchmark === "memory_read") as SeriesEconomics;
		const legacyMem = structuredClone(mem) as unknown as Record<string, unknown>;
		delete legacyMem.volume_by_group;
		const normalizedMem = normalizeSeriesEconomics(legacyMem as unknown as SeriesEconomics);
		expect(normalizedMem.volume_by_group).toEqual({});
	});

	test("the same bytes whatever order the blobs arrive in and however many are read at once", async () => {
		const { made, files } = fixture();
		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const slow = async (hash: string) => {
			await new Promise((resolve) => setTimeout(resolve, Number.parseInt(hash.slice(-2), 16) % 7));
			return made.fetch(hash);
		};
		const one = await gather(files, runs, made.fetch, { concurrency: 1 });
		const other = await gather([...files].reverse(), runs, slow, { concurrency: 16 });
		expect(JSON.stringify(other)).toBe(JSON.stringify(one));
		const prices = [loaded(SAMPLE_V2_PATH, SAMPLE_V2)];
		expect(serialize(derive({ runs, prices, evidence: other }))).toBe(serialize(derive({ runs, prices, evidence: one })));
	});

	test("Runs of one boot and another that recorded the volume differently, in one group: not covered, naming both", async () => {
		const made = new HandMade();
		for (const [startedAt, boot] of [
			["2026-11-21T04:01:00Z", BOOT_A],
			["2026-11-22T04:01:00Z", BOOT_B],
		] as const) {
			made.run({ startedAt, boot, benchmark: "disk_read_random", params: { disk: "gp3_16k", request_bytes: 4096 }, samplesNs: [100_000, 100_000, 100_000], bytesPerRepetition: null, diskSections: {} });
		}
		const files = runsWith(made, {
			[BOOT_A]: { ec2_volumes: ec2Volumes([GP3_VOLUME]), provision: provision([GP3_ENTRY]) },
			[BOOT_B]: { ec2_volumes: { "not taken": "IMDS gave no instance id, instance type or region" }, provision: provision([{ ...GP3_ENTRY, size_gib: 64 }]) },
		});
		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const evidence = await gather(files, runs, made.fetch);
		expect(Object.values(evidence.runs).map((one) => one.volume?.source)).toEqual(expect.arrayContaining(["ec2_volumes", "provision"]));
		const file = derive({ runs, prices: [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], evidence });
		const one = file.derivations[0] as SeriesEconomics;
		expect(one.volume).toBeNull();
		expect(notCovered(one.ratios.total_usd_per_hour)).toBe(
			"the counted Runs of the newest group recorded volume gp3_16k provisioned differently. Observed: gp3, 32 GiB, 16000 IOPS, 1000 MiB/s (1 Run). gp3, 64 GiB, 16000 IOPS, 1000 MiB/s (1 Run)",
		);
	});

	test("a Run file not given, or not the one runs v1 cited: no evidence for that Run, with why; a named blob that cannot be fetched throws", async () => {
		const { made, files } = fixture();
		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const gp3 = runs.derivations.find((d) => d.series.params.disk === "gp3_16k") as SeriesDerivation;
		const [first, second] = gp3.runs.slice(-3) as [CitedRun, CitedRun];
		const others = files.filter((file) => file.path !== first.path).map((file) => (file.path === second.path ? { ...file, sha256: "f".repeat(64) } : file));
		const evidence = await gather(others, runs, made.fetch);
		expect(evidence.runs[first.id]).toEqual({ volume: null, reason: `the Run file ${first.path} was not given` });
		expect(evidence.runs[second.id]).toEqual({ volume: null, reason: `the Run file ${second.path} given is not the one runs v1 cited` });
		// Every counted Run must have recorded it: the two without leave the Series without a volume, naming both.
		const priced = derive({ runs, prices: [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], evidence }).derivations.find((d) => d.series.id === gp3.series.id) as SeriesEconomics;
		expect(priced.volume).toBeNull();
		const reason = notCovered(priced.ratios.volume_usd_per_month);
		expect(reason).toStartWith("2 of the 3 counted Runs of the newest group recorded no complete provisioning of volume gp3_16k. Affected Runs: ");
		for (const id of [first.id, second.id]) expect(reason).toContain(id);
		const sections = (decode(made.blobs.get((files.find((file) => file.path === first.path)?.record as Run).environment.before)) as DumpIndex).sections;
		await expect(gather(files, runs, async (hash) => (hash === sections.provision ? null : made.fetch(hash)))).rejects.toThrow(`blob ${sections.provision} cannot be fetched`);
	});
});

// ---- Core-aware single-threaded CPU economics (CPU topology, per_physical_core, per_vcpu) ----

describe("CPU topology parsing from lscpu and ec2_instance fallback", () => {
	const lscpuSection = (entries: Array<Record<string, unknown>>) => ({
		"$ lscpu -J": { exit: 0, stderr: "", stdout: JSON.stringify({ lscpu: entries }) },
	});
	const ec2CpuSection = (coreCount: unknown, threadsPerCore: unknown) => ({
		"$ aws ec2 describe-instances --instance-ids i-1": {
			exit: 0,
			stderr: "",
			stdout: JSON.stringify({ Reservations: [{ Instances: [{ CpuOptions: { CoreCount: coreCount, ThreadsPerCore: threadsPerCore } }] }] }),
		},
	});

	test("parses flat lscpu -J for 2:1 SMT Intel/x86 (e.g. c8i.24xlarge: 48 cores / 96 vCPUs)", () => {
		const res = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "Architecture:", data: "x86_64" },
				{ field: "CPU(s):", data: "96" },
				{ field: "Thread(s) per core:", data: "2" },
				{ field: "Core(s) per socket:", data: "48" },
				{ field: "Socket(s):", data: "1" },
			]),
		});
		expect(res).toEqual({ cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" }, reason: null });
	});

	test("parses flat and nested lscpu -J for 1:1 non-SMT Graviton4/AMD (e.g. c8gn.24xlarge: 96 cores / 96 vCPUs)", () => {
		const flat = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "Architecture:", data: "aarch64" },
				{ field: "CPU(s):", data: "96" },
				{ field: "Thread(s) per core:", data: "1" },
				{ field: "Core(s) per socket:", data: "96" },
				{ field: "Socket(s):", data: "1" },
			]),
		});
		expect(flat).toEqual({ cpu: { vcpus: 96, physical_cores: 96, threads_per_core: 1, source: "lscpu" }, reason: null });

		// Modern util-linux nested children format, with ARM64 cluster fields and Socket(s): "-"
		const nested = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "Architecture:", data: "aarch64" },
				{ field: "CPU(s):", data: "96" },
				{
					field: "Vendor ID:",
					data: "ARM",
					children: [
						{
							field: "Model name:",
							data: "Neoverse-V2",
							children: [
								{ field: "Thread(s) per core:", data: "1" },
								{ field: "Core(s) per cluster:", data: "96" },
								{ field: "Socket(s):", data: "-" },
								{ field: "Cluster(s):", data: "1" },
							],
						},
					],
				},
			]),
		});
		expect(nested).toEqual({ cpu: { vcpus: 96, physical_cores: 96, threads_per_core: 1, source: "lscpu" }, reason: null });
	});

	test("parses multi-socket lscpu -J (physical_cores = cores_per_socket * sockets)", () => {
		const res = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "CPU(s):", data: "96" },
				{ field: "Thread(s) per core:", data: "2" },
				{ field: "Core(s) per socket:", data: "24" },
				{ field: "Socket(s):", data: "2" },
			]),
		});
		expect(res).toEqual({ cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" }, reason: null });
	});

	test("falls back to ec2_instance CpuOptions when lscpu is missing or incomplete", () => {
		const missingLscpu = cpuOfRun({ ec2_instance: ec2CpuSection(48, 2) });
		expect(missingLscpu).toEqual({ cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "ec2_instance" }, reason: null });

		const incompleteLscpu = cpuOfRun({
			lscpu: lscpuSection([{ field: "Architecture:", data: "x86_64" }]),
			ec2_instance: ec2CpuSection(96, 1),
		});
		expect(incompleteLscpu).toEqual({ cpu: { vcpus: 96, physical_cores: 96, threads_per_core: 1, source: "ec2_instance" }, reason: null });
	});

	test("refuses self-contradictory lscpu, invalid values, and missing sections", () => {
		const contradiction = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "CPU(s):", data: "96" },
				{ field: "Thread(s) per core:", data: "2" },
				{ field: "Core(s) per socket:", data: "24" },
				{ field: "Socket(s):", data: "1" },
			]),
			ec2_instance: ec2CpuSection(48, 2),
		});
		expect(contradiction.cpu).toBeNull();
		expect(contradiction.reason).toContain("disagrees with itself");

		const zeroThreads = cpuOfRun({
			lscpu: lscpuSection([
				{ field: "CPU(s):", data: "4" },
				{ field: "Thread(s) per core:", data: "0" },
			]),
		});
		expect(zeroThreads.cpu).toBeNull();
		expect(zeroThreads.reason).toContain("invalid Thread(s) per core");

		const neither = cpuOfRun({});
		expect(neither.cpu).toBeNull();
		expect(neither.reason).toContain("lscpu");
		expect(neither.reason).toContain("ec2_instance");
	});

	test("group agreement: agrees on identical topology, prefers ec2_instance if mixed source, refuses missing or mismatch", () => {
		const smt: ObservedCpu = { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" };
		const smtFallback: ObservedCpu = { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "ec2_instance" };
		const nonSmt: ObservedCpu = { vcpus: 96, physical_cores: 96, threads_per_core: 1, source: "lscpu" };

		expect(cpuOfGroup(["r1", "r2"], { runs: {}, cpu: { r1: { cpu: smt, reason: null }, r2: { cpu: smt, reason: null } } })).toEqual({ cpu: smt, reason: null });
		expect(cpuOfGroup(["r1", "r2"], { runs: {}, cpu: { r1: { cpu: smt, reason: null }, r2: { cpu: smtFallback, reason: null } } })).toEqual({ cpu: smtFallback, reason: null });

		const missingOne = cpuOfGroup(["r1", "r2"], { runs: {}, cpu: { r1: { cpu: smt, reason: null }, r2: { cpu: null, reason: "the dump names no section lscpu" } } });
		expect(missingOne.cpu).toBeNull();
		expect(missingOne.reason).toContain("1 of the 2 counted Runs");
		expect(missingOne.reason).toContain("r2");

		const mismatch = cpuOfGroup(["r1", "r2"], { runs: {}, cpu: { r1: { cpu: smt, reason: null }, r2: { cpu: nonSmt, reason: null } } });
		expect(mismatch.cpu).toBeNull();
		expect(mismatch.reason).toContain("48 physical cores, 96 vCPUs, 2 threads/core");
		expect(mismatch.reason).toContain("96 physical cores, 96 vCPUs, 1 thread/core");
	});

	test("gather() extracts lscpu cleanly without fetching ec2_instance when lscpu succeeds, and falls back to ec2_instance when lscpu lacks topology", async () => {
		const made = new HandMade();
		const r1 = made.run({ startedAt: "2026-11-21T04:01:00Z", boot: "boot-lscpu", benchmark: "hash", binary: "hash", params: { algo: "sha256" }, samplesNs: [100, 100, 100], bytesPerRepetition: null });
		const r2 = made.run({ startedAt: "2026-11-21T04:02:00Z", boot: "boot-fallback", benchmark: "syscall", binary: "syscall", params: { call: "getpid" }, samplesNs: [50, 50, 50], bytesPerRepetition: null });

		const files: RunFile[] = made.files.map((file) => {
			const rec = structuredClone(file.record as Run);
			const before = JSON.parse(new TextDecoder().decode(made.blobs.get(rec.environment.before))) as DumpIndex;
			if (rec.id === r1.id) {
				before.sections.lscpu = made.put(
					JSON.stringify({
						"$ lscpu -J": {
							exit: 0,
							stderr: "",
							stdout: JSON.stringify({
								lscpu: [
									{ field: "CPU(s):", data: "32" },
									{ field: "Thread(s) per core:", data: "2" },
									{ field: "Core(s) per socket:", data: "16" },
									{ field: "Socket(s):", data: "1" },
								],
							}),
						},
					}),
				);
				before.sections.ec2_instance = made.put(JSON.stringify({ shouldNotBeFetched: true }));
			} else if (rec.id === r2.id) {
				before.sections.ec2_instance = made.put(
					JSON.stringify({
						"$ aws ec2 describe-instances --instance-ids i-fb": {
							exit: 0,
							stderr: "",
							stdout: JSON.stringify({ Reservations: [{ Instances: [{ CpuOptions: { CoreCount: 8, ThreadsPerCore: 1 } }] }] }),
						},
					}),
				);
			}
			rec.environment.before = made.put(JSON.stringify(before));
			const text = `${JSON.stringify(rec, null, 2)}\n`;
			return { path: file.path, sha256: createHash("sha256").update(text).digest("hex"), record: rec };
		});

		const runs = JSON.parse(runsMethod.serialize(runsMethod.derive(files, await runsMethod.gather(files, made.fetch)))) as DerivationsFile;
		const fetched: string[] = [];
		const evidence = await gather(files, runs, async (hash) => {
			fetched.push(hash);
			return made.fetch(hash);
		});

		expect(evidence.cpu[r1.id]).toEqual({ cpu: { vcpus: 32, physical_cores: 16, threads_per_core: 2, source: "lscpu" }, reason: null });
		expect(evidence.cpu[r2.id]).toEqual({ cpu: { vcpus: 8, physical_cores: 8, threads_per_core: 1, source: "ec2_instance" }, reason: null });
		// r1's ec2_instance was never fetched because lscpu succeeded.
		const r1Before = JSON.parse(new TextDecoder().decode(made.blobs.get((files.find((f) => (f.record as Run).id === r1.id)!.record as Run).environment.before))) as DumpIndex;
		expect(fetched).not.toContain(r1Before.sections.ec2_instance as string);
	});
});

describe("core-aware single-threaded CPU economics (per_physical_core & per_vcpu)", () => {
	function fleetPrices(): LoadedPriceFile {
		const file = v2File();
		addProduct(file, "AmazonEC2", "ec2-instance-on-demand-linux", "C8I24XLARGEAAAAA", "Compute Instance", instance("c8i.24xlarge"), [{ code: "6YS6EN2CT7", unit: "Hrs", usd: "4.0800000000" }]);
		addProduct(file, "AmazonEC2", "ec2-instance-on-demand-linux", "C8GN24XLARGEAAAA", "Compute Instance", instance("c8gn.24xlarge"), [{ code: "6YS6EN2CT7", unit: "Hrs", usd: "5.7600000000" }]);
		return loaded(V2_PATH, file);
	}

	function cpuEvidenceFor(series: SeriesDerivation, topology: ObservedCpu): Record<string, RunCpu> {
		return Object.fromEntries(series.runs.map((run) => [run.id, { cpu: topology, reason: null }]));
	}

	test("exact math for 2:1 SMT (c8i.24xlarge: 48 cores / 96 vCPUs) vs 1:1 non-SMT (c8gn.24xlarge: 96 cores / 96 vCPUs) across single-threaded compute benchmarks", () => {
		const smtTopo: ObservedCpu = { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" };
		const nonSmtTopo: ObservedCpu = { vcpus: 96, physical_cores: 96, threads_per_core: 1, source: "lscpu" };

		const hashSmt = makeSeries({ benchmark: "hash", params: { algo: "blake3", size_bytes: 64 }, instanceType: "c8i.24xlarge", runs: steady(100) });
		const hashNonSmt = makeSeries({ benchmark: "hash", params: { algo: "blake3", size_bytes: 64 }, instanceType: "c8gn.24xlarge", runs: steady(100) });
		const compressSmt = makeSeries({ benchmark: "compress", params: { codec: "zstd", level: 3 }, instanceType: "c8i.24xlarge", runs: steady(1_000_000, 3, 5e8) });
		const compressNonSmt = makeSeries({ benchmark: "compress", params: { codec: "lz4", level: 1 }, instanceType: "c8gn.24xlarge", runs: steady(500_000, 3, 2e9) });
		const sortDefault = makeSeries({ benchmark: "sort", params: { count: 131072 }, instanceType: "c8i.24xlarge", runs: steady(2_000_000) });
		const sort1t = makeSeries({ benchmark: "sort", params: { count: 131072, threads: 1 }, instanceType: "c8i.24xlarge", runs: steady(2_000_000) });
		const syscallSmt = makeSeries({ benchmark: "syscall", params: { call: "getpid" }, instanceType: "c8i.24xlarge", runs: steady(120) });
		const mutex1t = makeSeries({ benchmark: "mutex", params: { threads: 1 }, instanceType: "c8i.24xlarge", runs: steady(150_000) });
		const memLatency1t = makeSeries({ benchmark: "memory_latency", params: { size_bytes: 1073741824, hugepage: "always" }, instanceType: "c8i.24xlarge", runs: steady(85) });

		const all = [hashSmt, hashNonSmt, compressSmt, compressNonSmt, sortDefault, sort1t, syscallSmt, mutex1t, memLatency1t];
		const cpu: Record<string, RunCpu> = {};
		for (const s of all) {
			Object.assign(cpu, cpuEvidenceFor(s, s.series.target.provider === "aws" && s.series.target.instance_type === "c8gn.24xlarge" ? nonSmtTopo : smtTopo));
		}

		const derived = derive({ runs: runsFile(all), prices: [fleetPrices()], evidence: { runs: {}, cpu } });
		const byId = new Map(derived.derivations.map((d) => [d.series.id, d]));

		// 1. SMT 2:1 hash on c8i.24xlarge ($4.08/hr, 48 cores / 96 vCPUs): per_vcpu === per_physical_core / 2
		const dHashSmt = byId.get(hashSmt.series.id)!;
		expect(dHashSmt.profile.single_threaded_cpu).toBe(true);
		expect(dHashSmt.cpu).toEqual(smtTopo);
		const smtCore = dHashSmt.per_physical_core as UnitRatios;
		const smtVcpu = dHashSmt.per_vcpu as UnitRatios;
		expect(covered(smtCore.usd_per_hour).value).toBe(4.08 / 48);
		expect(covered(smtVcpu.usd_per_hour).value).toBe(4.08 / 96);
		expect(covered(smtVcpu.usd_per_hour).value).toBe(covered(smtCore.usd_per_hour).value / 2);
		expect(covered(smtCore.usd_per_hour).formula).toContain("physical_cores");
		expect(covered(smtVcpu.usd_per_hour).formula).toContain("vcpus");
		expect(covered(smtCore.usd_per_hour).citations).toEqual(covered(dHashSmt.ratios.usd_per_hour).citations);
		expect(covered(smtVcpu.usd_per_hour).citations).toEqual(covered(dHashSmt.ratios.usd_per_hour).citations);
		expect(covered(smtCore.compute_usd_per_1m_ops).value).toBeCloseTo(((4.08 / 48) / 3600) * (100 / 1 / 1e9) * 1e6, 15);
		expect(covered(smtVcpu.compute_usd_per_1m_ops).value).toBeCloseTo(covered(smtCore.compute_usd_per_1m_ops).value / 2, 15);
		expect(covered(smtCore.usd_per_1m_ops).value).toBe(covered(smtCore.compute_usd_per_1m_ops).value);
		expect(covered(smtVcpu.usd_per_1m_ops).value).toBe(covered(smtVcpu.compute_usd_per_1m_ops).value);
		expect(smtCore.usd_per_gb_s).toBeNull();
		expect(smtCore.usd_per_tb_transferred).toBeNull();
		// Whole-box ratio remains 100% unchanged!
		expect(covered(dHashSmt.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((4.08 / 3600) * (100 / 1 / 1e9) * 1e6, 15);

		// 2. Non-SMT 1:1 hash on c8gn.24xlarge ($5.76/hr, 96 cores / 96 vCPUs): per_vcpu === per_physical_core exactly!
		const dHashNonSmt = byId.get(hashNonSmt.series.id)!;
		const nsCore = dHashNonSmt.per_physical_core as UnitRatios;
		const nsVcpu = dHashNonSmt.per_vcpu as UnitRatios;
		expect(covered(nsCore.usd_per_hour).value).toBe(5.76 / 96);
		expect(covered(nsVcpu.usd_per_hour).value).toBe(covered(nsCore.usd_per_hour).value);
		expect(covered(nsVcpu.compute_usd_per_1m_ops).value).toBe(covered(nsCore.compute_usd_per_1m_ops).value);
		expect(covered(nsVcpu.usd_per_1m_ops).value).toBe(covered(nsCore.usd_per_1m_ops).value);

		// 3. Single-threaded CPU-compute bandwidth: compress (SMT & non-SMT)
		const dCompress = byId.get(compressSmt.series.id)!;
		expect(dCompress.profile.single_threaded_cpu).toBe(true);
		expect(covered(dCompress.per_physical_core!.usd_per_gb_s).value).toBeCloseTo((4.08 / 48) / 0.5, 15);
		expect(covered(dCompress.per_vcpu!.usd_per_gb_s).value).toBeCloseTo(covered(dCompress.per_physical_core!.usd_per_gb_s).value / 2, 15);
		expect(covered(dCompress.per_physical_core!.usd_per_tb_transferred).value).toBeCloseTo(((4.08 / 48) * (1e12 / 5e8)) / 3600, 15);
		expect(covered(dCompress.per_vcpu!.usd_per_tb_transferred).value).toBeCloseTo(covered(dCompress.per_physical_core!.usd_per_tb_transferred).value / 2, 15);
		expect(dCompress.per_physical_core!.compute_usd_per_1m_ops).toBeNull();

		const dCompressNonSmt = byId.get(compressNonSmt.series.id)!;
		expect(covered(dCompressNonSmt.per_vcpu!.usd_per_gb_s).value).toBe(covered(dCompressNonSmt.per_physical_core!.usd_per_gb_s).value);
		expect(covered(dCompressNonSmt.per_vcpu!.usd_per_tb_transferred).value).toBe(covered(dCompressNonSmt.per_physical_core!.usd_per_tb_transferred).value);

		// 4. sort (absent threads and threads: 1), syscall, mutex (threads: 1 with 10,000 ops/rep), memory_latency
		expect(byId.get(sortDefault.series.id)!.profile.single_threaded_cpu).toBe(true);
		expect(covered(byId.get(sortDefault.series.id)!.per_physical_core!.compute_usd_per_1m_ops).value).toBeCloseTo(((4.08 / 48) / 3600) * (2_000_000 / 1 / 1e9) * 1e6, 15);
		expect(byId.get(sort1t.series.id)!.profile.single_threaded_cpu).toBe(true);

		expect(byId.get(syscallSmt.series.id)!.profile.single_threaded_cpu).toBe(true);
		expect(covered(byId.get(syscallSmt.series.id)!.per_physical_core!.compute_usd_per_1m_ops).value).toBeCloseTo(((4.08 / 48) / 3600) * (120 / 1 / 1e9) * 1e6, 15);

		const dMutex1t = byId.get(mutex1t.series.id)!;
		expect(dMutex1t.profile.single_threaded_cpu).toBe(true);
		expect(covered(dMutex1t.per_physical_core!.compute_usd_per_1m_ops).value).toBeCloseTo(((4.08 / 48) / 3600) * (150_000 / 10000 / 1e9) * 1e6, 15);
		expect(covered(dMutex1t.per_vcpu!.compute_usd_per_1m_ops).value).toBeCloseTo(covered(dMutex1t.per_physical_core!.compute_usd_per_1m_ops).value / 2, 15);

		const dMemLatency = byId.get(memLatency1t.series.id)!;
		expect(dMemLatency.profile.single_threaded_cpu).toBe(true);
		expect(dMemLatency.profile.per_operation).toBe(true);
		expect(covered(dMemLatency.per_physical_core!.compute_usd_per_1m_ops).value).toBeCloseTo(((4.08 / 48) / 3600) * (85 / 1 / 1e9) * 1e6, 15);
		expect(covered(dMemLatency.per_vcpu!.compute_usd_per_1m_ops).value).toBeCloseTo(covered(dMemLatency.per_physical_core!.compute_usd_per_1m_ops).value / 2, 15);
	});

	test("single_threaded_cpu is false (and per_physical_core / per_vcpu are null) for memory-bandwidth, multi-threaded, contended mutex, disk, S3, network, and probe benchmarks", () => {
		const smtTopo: ObservedCpu = { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" };
		const excluded = [
			makeSeries({ benchmark: "memory_read", params: { size_bytes: 1073741824, threads: 1 }, instanceType: "c8i.24xlarge", runs: steady(50_000_000, 3, 20e9) }),
			makeSeries({ benchmark: "memory_write", params: { size_bytes: 1073741824, threads: 1, order: "sequential" }, instanceType: "c8i.24xlarge", runs: steady(50_000_000, 3, 20e9) }),
			makeSeries({ benchmark: "memory_stream", params: { array_bytes: 1073741824, threads: 1, kernel: "triad" }, instanceType: "c8i.24xlarge", runs: steady(40_000_000, 3, 25e9) }),
			makeSeries({ benchmark: "compressed_memory_read", params: { blocks: 1000000, bits: 8 }, instanceType: "c8i.24xlarge", runs: steady(50_000_000, 3, 20e9) }),
			makeSeries({ benchmark: "memory_read_random", params: { size_bytes: 1073741824, threads: 1 }, instanceType: "c8i.24xlarge", runs: steady(80) }),
			makeSeries({ benchmark: "sort", params: { threads: "all" }, instanceType: "c8i.24xlarge", runs: steady(500_000) }),
			makeSeries({ benchmark: "sort", params: { threads: 4 }, instanceType: "c8i.24xlarge", runs: steady(600_000) }),
			makeSeries({ benchmark: "memory_read", params: { threads: "all" }, instanceType: "c8i.24xlarge", runs: steady(5_000_000, 3, 200e9) }),
			makeSeries({ benchmark: "memory_write", params: { threads: "all" }, instanceType: "c8i.24xlarge", runs: steady(5_000_000, 3, 200e9) }),
			makeSeries({ benchmark: "memory_stream", params: { threads: "all" }, instanceType: "c8i.24xlarge", runs: steady(5_000_000, 3, 200e9) }),
			makeSeries({ benchmark: "compress", params: { threads: "all" }, instanceType: "c8i.24xlarge", runs: steady(500_000, 3, 10e9) }),
			makeSeries({ benchmark: "mutex", params: { threads: 2 }, instanceType: "c8i.24xlarge", runs: steady(500_000) }),
			makeSeries({ benchmark: "mutex", params: {}, instanceType: "c8i.24xlarge", runs: steady(500_000) }),
			makeSeries({ benchmark: "context_switch", params: { mechanism: "pipe", placement: "same_cpu" }, instanceType: "c8i.24xlarge", runs: steady(2_000) }),
			makeSeries({ benchmark: "context_switch", params: { mechanism: "futex", placement: "distinct_cores" }, instanceType: "c8i.24xlarge", runs: steady(5_000) }),
			makeSeries({ benchmark: "disk_read_random", params: { disk: "instance_store" }, instanceType: "c8i.24xlarge", runs: steady(50_000) }),
			makeSeries({ benchmark: "disk_read_sequential", params: { disk: "instance_store" }, instanceType: "c8i.24xlarge", runs: steady(10_000, 3, 1e9) }),
			makeSeries({ benchmark: "disk_read_io_uring", params: { disk: "instance_store", access: "random" }, instanceType: "c8i.24xlarge", runs: steady(20_000) }),
			makeSeries({ benchmark: "s3_throughput", params: { concurrency: 64 }, service: "s3_fixtures", instanceType: "c8i.24xlarge", runs: steady(1e8, 3, 5e9) }),
			makeSeries({ benchmark: "s3_put_throughput", params: { concurrency: 64 }, service: "s3_fixtures", instanceType: "c8i.24xlarge", runs: steady(1e8, 3, 3e9) }),
			makeSeries({ benchmark: "http_get", params: { key: "k" }, service: "s3_fixtures", instanceType: "c8i.24xlarge", runs: steady(1e7) }),
			makeSeries({ benchmark: "net_throughput", params: { scope: "same_az" }, instanceType: "c8i.24xlarge", runs: steady(1e8, 3, 2e9) }),
			makeSeries({ benchmark: "tcp_echo", params: {}, instanceType: "c8i.24xlarge", runs: steady(20_000) }),
			makeSeries({ benchmark: "ec2_launch_probe", params: { mode: "spot_price" }, instanceType: "c8i.24xlarge", runs: steady(50_000_000) }),
		];
		const cpu: Record<string, RunCpu> = {};
		for (const s of excluded) Object.assign(cpu, cpuEvidenceFor(s, smtTopo));

		const derived = derive({ runs: runsFile(excluded), prices: [fleetPrices()], evidence: { runs: {}, cpu } });
		for (const d of derived.derivations) {
			expect([d.series.benchmark, d.series.params, d.profile.single_threaded_cpu]).toEqual([d.series.benchmark, d.series.params, false]);
			expect(d.per_physical_core).toBeNull();
			expect(d.per_vcpu).toBeNull();
			// CPU topology is still exposed cleanly for every AWS Series.
			expect(d.cpu).toEqual(smtTopo);
		}
		// Whole-box bandwidth economics remain covered for single-threaded memory-bandwidth benchmarks.
		const memRead1t = derived.derivations.find((d) => d.series.benchmark === "memory_read" && d.series.params.threads === 1)!;
		expect(covered(memRead1t.ratios.usd_per_gb_s).value).toBeCloseTo(4.08 / 20, 15);
		expect(covered(memRead1t.ratios.usd_per_tb_transferred).value).toBeCloseTo((4.08 * (1e12 / 20e9)) / 3600, 15);
	});

	test("backward-compatible when evidence omits cpu: whole-box ratios stay covered, per_physical_core and per_vcpu report covered: false with clear reason", () => {
		const s = makeSeries({ benchmark: "hash", params: { algo: "sha256" }, instanceType: "c8i.24xlarge", runs: steady(100) });
		const derived = derive({ runs: runsFile([s]), prices: [fleetPrices()], evidence: { runs: {} } });
		const d = derived.derivations[0]!;
		expect(d.cpu).toBeNull();
		expect(d.ratios.usd_per_hour.covered).toBe(true);
		expect(d.ratios.compute_usd_per_1m_ops?.covered).toBe(true);
		expect(notCovered(d.per_physical_core!.usd_per_hour)).toContain("no CPU topology evidence was gathered");
		expect(notCovered(d.per_physical_core!.compute_usd_per_1m_ops)).toContain("no CPU topology evidence was gathered");
		expect(notCovered(d.per_vcpu!.usd_per_hour)).toContain("no CPU topology evidence was gathered");
		expect(notCovered(d.per_vcpu!.usd_per_1m_ops)).toContain("no CPU topology evidence was gathered");
	});

	test("contradictory lscpu fields block ec2_instance fallback even when Thread(s) per core is missing or socket layout is complete", () => {
		const validEc2 = {
			"$ aws ec2 describe-instances --instance-ids i-123": {
				exit: 0,
				stdout: JSON.stringify({ Reservations: [{ Instances: [{ CpuOptions: { CoreCount: 48, ThreadsPerCore: 2 } }] }] }),
				stderr: "",
			},
		};
		// Case 1: 96 vCPUs with 64 cores/socket × 2 sockets = 128 physical cores, missing Thread(s) per core.
		const missingThreadsContradictory = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({
					lscpu: [
						{ field: "CPU(s):", data: "96" },
						{ field: "Core(s) per socket:", data: "64" },
						{ field: "Socket(s):", data: "2" },
					],
				}),
				stderr: "",
			},
		};
		const r1 = cpuOfRun({ lscpu: missingThreadsContradictory, ec2_instance: validEc2 });
		expect(r1.cpu).toBeNull();
		expect(r1.reason).toContain("disagrees with itself");

		// Case 2: complete socket layout (96 vCPUs, 2 threads/core, 24 cores/socket, 2 sockets = 48 cores) plus conflicting cluster fields (8 × 4 = 32 cores).
		const conflictingCluster = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({
					lscpu: [
						{ field: "CPU(s):", data: "96" },
						{ field: "Thread(s) per core:", data: "2" },
						{ field: "Core(s) per socket:", data: "24" },
						{ field: "Socket(s):", data: "2" },
						{ field: "Core(s) per cluster:", data: "8" },
						{ field: "Cluster(s):", data: "4" },
					],
				}),
				stderr: "",
			},
		};
		const r2 = cpuOfRun({ lscpu: conflictingCluster, ec2_instance: validEc2 });
		expect(r2.cpu).toBeNull();
		expect(r2.reason).toContain("disagrees between socket topology");

		// Case 3: 96 vCPUs, 2 sockets × 24 cores = 48 cores, 32 clusters (does not divide 48), missing Thread(s) per core — must fail closed, never fall back to EC2.
		const partialContradictoryCluster = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({
					lscpu: [
						{ field: "CPU(s):", data: "96" },
						{ field: "Core(s) per socket:", data: "24" },
						{ field: "Socket(s):", data: "2" },
						{ field: "Cluster(s):", data: "32" },
					],
				}),
				stderr: "",
			},
		};
		const r3 = cpuOfRun({ lscpu: partialContradictoryCluster, ec2_instance: validEc2 });
		expect(r3.cpu).toBeNull();
		expect(r3.reason).toContain("not divisible by Cluster(s) 32");

		// Case 4: partial lscpu with only Cluster(s): 32 (no established core total in lscpu), disagreeing with EC2 fallback's 48 physical cores — must fail closed.
		const partialDisagreesWithEc2 = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({
					lscpu: [
						{ field: "CPU(s):", data: "96" },
						{ field: "Cluster(s):", data: "32" },
					],
				}),
				stderr: "",
			},
		};
		const r4 = cpuOfRun({ lscpu: partialDisagreesWithEc2, ec2_instance: validEc2 });
		expect(r4.cpu).toBeNull();
		expect(r4.reason).toContain("disagrees with partial lscpu");

		// Case 5: partial lscpu with CPU(s): 64 disagreeing with EC2 fallback's 96 vCPUs — must fail closed.
		const partialVcpuMismatch = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({ lscpu: [{ field: "CPU(s):", data: "64" }] }),
				stderr: "",
			},
		};
		const r5 = cpuOfRun({ lscpu: partialVcpuMismatch, ec2_instance: validEc2 });
		expect(r5.cpu).toBeNull();
		expect(r5.reason).toContain("disagreeing with lscpu CPU(s) 64");

		// Case 6: consistent partial lscpu (missing Thread(s) per core, sockets & cores & vCPUs all agree with EC2) succeeds via ec2_instance fallback.
		const partialConsistent = {
			"$ lscpu -J": {
				exit: 0,
				stdout: JSON.stringify({
					lscpu: [
						{ field: "CPU(s):", data: "96" },
						{ field: "Core(s) per socket:", data: "24" },
						{ field: "Socket(s):", data: "2" },
					],
				}),
				stderr: "",
			},
		};
		const r6 = cpuOfRun({ lscpu: partialConsistent, ec2_instance: validEc2 });
		expect(r6).toEqual({ cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "ec2_instance" }, reason: null });
	});
});

describe("cross-Region S3 transfer honesty, bucket-Region request pricing, and pricing definitions", () => {
	test("bucketRegionOf maps home S3 Services to us-east-2, regional s3_fixtures_* Services to hyphenated Regions, and non-S3 Services to null", () => {
		expect(bucketRegionOf("s3_fixtures", "us-east-2")).toBe("us-east-2");
		expect(bucketRegionOf("s3_fixtures", "ap-southeast-1")).toBe("us-east-2");
		expect(bucketRegionOf("s3_scratch", "ap-northeast-1")).toBe("us-east-2");
		expect(bucketRegionOf("s3_express", "eu-west-1")).toBe("us-east-2");
		expect(bucketRegionOf("s3_fixtures_us_east_1", "us-east-2")).toBe("us-east-1");
		expect(bucketRegionOf("s3_fixtures_us_west_2", "us-east-2")).toBe("us-west-2");
		expect(bucketRegionOf("s3_fixtures_eu_west_1", "eu-west-1")).toBe("eu-west-1");
		expect(bucketRegionOf("s3_fixtures_eu_central_1", "us-east-2")).toBe("eu-central-1");
		expect(bucketRegionOf("s3_fixtures_ap_northeast_1", "us-east-2")).toBe("ap-northeast-1");
		expect(bucketRegionOf("s3_fixtures_ap_southeast_1", "us-east-2")).toBe("ap-southeast-1");
		expect(bucketRegionOf("net_peer_cross_az", "us-east-2")).toBeNull();
		expect(bucketRegionOf("ec2_api", "us-east-2")).toBeNull();
		expect(bucketRegionOf("ec2_api_us_east_1", "us-east-2")).toBeNull();
		expect(bucketRegionOf(null, "eu-west-1")).toBe("eu-west-1");
		expect(bucketRegionOf(null, null)).toBeNull();
	});

	test("cross-Region S3 Series report uncovered transfer_usd_per_gb (never null) and look up S3 request prices in the bucket's Region", () => {
		const ohioToOregonThroughput = makeSeries({ benchmark: "s3_throughput", params: { concurrency: 16 }, instanceType: "c6i.8xlarge", zone: "use2-az3", service: "s3_fixtures_us_west_2", runs: steady(100e6, 3, 2e9) });
		const ohioToTokyoGet = makeSeries({ benchmark: "http_get", params: { object_bytes: 4096 }, instanceType: "c6i.8xlarge", zone: "use2-az3", service: "s3_fixtures_ap_northeast_1", runs: steady(150e6) });
		const ohioToTokyoHead = makeSeries({ benchmark: "http_head", params: { key: "k" }, instanceType: "c6i.8xlarge", zone: "use2-az3", service: "s3_fixtures_ap_northeast_1", runs: steady(140e6) });
		const singaporeToOhioGet = makeSeries({ benchmark: "http_get", params: { object_bytes: 4096 }, instanceType: "c6i.8xlarge", zone: "apse1-az1", service: "s3_fixtures", runs: steady(200e6) });
		const singaporeToOhioPut = makeSeries({ benchmark: "http_put", params: { object_bytes: 4096 }, instanceType: "c6i.8xlarge", zone: "apse1-az1", service: "s3_scratch", runs: steady(210e6) });
		const singaporeToOhioPutThroughput = makeSeries({ benchmark: "s3_put_throughput", params: { concurrency: 16 }, instanceType: "c6i.8xlarge", zone: "apse1-az1", service: "s3_scratch", runs: steady(200e6, 3, 1e9) });
		const dublinSameRegionGet = makeSeries({ benchmark: "http_get", params: { object_bytes: 4096 }, instanceType: "c6i.8xlarge", zone: "euw1-az1", service: "s3_fixtures_eu_west_1", runs: steady(10e6) });

		const all = [
			ohioToOregonThroughput,
			ohioToTokyoGet,
			ohioToTokyoHead,
			singaporeToOhioGet,
			singaporeToOhioPut,
			singaporeToOhioPutThroughput,
			dublinSameRegionGet,
		];
		const derivedOhioOnly = economics(all, [loaded(V2_PATH, v2File())]);
		const byId = new Map(derivedOhioOnly.derivations.map((d) => [d.series.id, d]));

		// Every cross-Region S3 Series has profile.transfer === "s3_inter_region" and uncovered transfer_usd_per_gb (NOT null).
		for (const s of [ohioToOregonThroughput, ohioToTokyoGet, ohioToTokyoHead, singaporeToOhioGet, singaporeToOhioPut, singaporeToOhioPutThroughput]) {
			const d = byId.get(s.series.id)!;
			expect(d.profile.transfer).toBe("s3_inter_region");
			expect(notCovered(d.ratios.transfer_usd_per_gb)).toBe("inter-Region S3 transfer is not priced in this price file");
		}
		// Same-Region remote S3 (Dublin EC2 -> Dublin S3) has no transfer charge (null).
		const dDublinSame = byId.get(dublinSameRegionGet.series.id)!;
		expect(dDublinSame.profile.transfer).toBeNull();
		expect(dDublinSame.ratios.transfer_usd_per_gb).toBeNull();

		// Ohio client -> Tokyo bucket: MUST NOT charge Ohio's $0.40/M; uncovered because price file lacks ap-northeast-1 S3 Standard requests!
		expect(notCovered(byId.get(ohioToTokyoGet.series.id)!.ratios.usd_per_1m_ops)).toContain("S3 Standard price per Tier2 request in ap-northeast-1");
		expect(notCovered(byId.get(ohioToTokyoHead.series.id)!.ratios.usd_per_1m_ops)).toContain("S3 Standard price per Tier2 request in ap-northeast-1");
		expect(notCovered(dDublinSame.ratios.usd_per_1m_ops)).toContain("S3 Standard price per Tier2 request in eu-west-1");

		// Singapore client -> Ohio home bucket (`s3_fixtures` / `s3_scratch`): prices S3 requests in bucket Region `us-east-2` ($0.40/M GET, $5.00/M PUT)!
		expect(covered(byId.get(singaporeToOhioGet.series.id)!.ratios.usd_per_1m_ops).value).toBeCloseTo(0.4, 15);
		expect(covered(byId.get(singaporeToOhioPut.series.id)!.ratios.usd_per_1m_ops).value).toBeCloseTo(5.0, 12);

		// When a price file DOES include ap-northeast-1 S3 Standard Tier2 ($0.37/M), Ohio client -> Tokyo bucket cites Tokyo's $0.37/M, NOT Ohio's $0.40/M!
		const withTokyoS3 = v2File();
		addProduct(
			withTokyoS3,
			"AmazonS3",
			"s3-standard-requests",
			"APNE1TIER2AAAAAA",
			"API Request",
			{ servicecode: "AmazonS3", location: "Asia Pacific (Tokyo)", locationType: "AWS Region", regionCode: "ap-northeast-1", group: "S3-API-Tier2", usagetype: "APN1-Requests-Tier2" },
			[{ code: "6YS6EN2CT7", unit: "Requests", usd: "0.0000003700" }],
		);
		const derivedWithTokyo = economics([ohioToTokyoGet, ohioToTokyoHead], [loaded(V2_PATH, withTokyoS3)]);
		for (const d of derivedWithTokyo.derivations) {
			const req = covered(d.ratios.usd_per_1m_ops);
			expect(req.value).toBeCloseTo(0.37, 15);
			expect(req.citations[0]?.sku).toBe("APNE1TIER2AAAAAA");
		}
	});

	test("DEFINITIONS explicitly clarify S3 compute-only scope, net_throughput client-only scope, cross-Region S3 transfer, and 730-hour normalization", () => {
		expect(DEFINITIONS.usd_per_gb_s).toContain("measured over the benchmark's sample window");
		expect(DEFINITIONS.usd_per_gb_s).toContain("burst bandwidth, not sustained baseline capacity");
		expect(DEFINITIONS.usd_per_gb_s).toContain("EC2 client compute alone");
		expect(DEFINITIONS.usd_per_gb_s).toContain("net_throughput");
		expect(DEFINITIONS.usd_per_gb_s).toContain("peer receiver doubles machine cost");
		expect(DEFINITIONS.usd_per_tb_transferred).toContain("EC2 client compute alone");
		expect(DEFINITIONS.usd_per_tb_transferred).toContain("net_throughput");
		expect(DEFINITIONS.volume_usd_per_hour).toContain("normalized 730-hour average month");
		expect(DEFINITIONS.volume_usd_per_hour).toContain("AWS prorates actual calendar-month seconds");
		expect(DEFINITIONS.usd_per_10k_iops_month).toContain("normalized 730-hour average month");
		expect(DEFINITIONS.transfer_usd_per_gb).toContain("Cross-Region S3");
		expect(DEFINITIONS.per_physical_core).toContain("memory-bandwidth");
		expect(DEFINITIONS.per_vcpu).toContain("memory-bandwidth");
	});
});

describe("Method economics v1: ops_v1 sustained-bandwidth basis", () => {
	function makeOpsFile(entries: Array<{ series: SeriesDerivation; rates: Array<number | null> }>): OpsFile {
		const derivations: OpsSeries[] = entries.map(({ series, rates }) => {
			const points = series.points.map((point, i) => {
				const rate = rates[i] ?? null;
				const counted = rate !== null;
				return {
					run: point.run,
					path: point.path,
					started_at: point.started_at,
					boot: point.boot,
					group: point.group,
					counted,
					failure: counted ? null : "failed",
					exit_code: counted ? (point.counted ? 0 : 4) : 1,
					counted_samples: counted ? 3 : null,
					metrics: {},
					bytes_per_repetition: counted ? 16_777_216 : null,
					bytes_per_second: rate,
				};
			});
			const bpsPool = (subset: typeof points) => {
				const vals = subset
					.filter((p) => p.counted && p.bytes_per_second !== null)
					.map((p) => p.bytes_per_second as number)
					.sort((a, b) => a - b);
				if (vals.length === 0) return null;
				return { runs: vals.length, min: vals[0]!, p50: percentile(vals, 50), max: vals[vals.length - 1]! };
			};
			const groups = series.groups.map((g) => {
				const members = points.filter((p) => p.group === g.id);
				return {
					id: g.id,
					facts: g.facts,
					runs: members.map((p) => p.run),
					pool: { runs: members.filter((p) => p.counted).length, metrics: {}, bytes_per_second: bpsPool(members) },
				};
			});
			return {
				method: { name: "ops", version: 1 },
				series: series.series,
				runs: series.runs,
				points,
				pool: { runs: points.filter((p) => p.counted).length, metrics: {}, bytes_per_second: bpsPool(points) },
				groups,
			};
		});
		return {
			schema: "ledgermath.derivations/1",
			method: { name: "ops", version: 1 },
			definitions: {},
			percentiles: [],
			histogram: { bins_per_doubling: 64, exact_below_ns: 128, precision: 0.015625, definition: "" },
			split_on: [],
			left_out: [],
			runs_read: derivations.reduce((sum, d) => sum + d.runs.length, 0),
			unreadable: [],
			derivations,
		};
	}

	test("prices s3_put_throughput from ops_v1 when all runs exited 4 (zero runs_v1 counted Runs) without fabricating time_per_repetition_ns or iops", () => {
		const s = makeSeries({
			benchmark: "s3_put_throughput",
			params: { mode: "put", object_bytes: 16_777_216, concurrency: 64 },
			instanceType: "c6i.8xlarge",
			service: "s3_express",
			runs: [
				{ ns: null, counted: false },
				{ ns: null, counted: false },
				{ ns: null, counted: false },
			],
		});
		const opsFile = makeOpsFile([{ series: s, rates: [1.8e9, 2.0e9, 2.2e9] }]);
		const prices = [loaded(V2_PATH, v2File())];

		// Without ops: uncovered bandwidth ratios.
		const withoutOps = only(economics([s], prices), "s3_put_throughput");
		expect(withoutOps.basis.bytes_per_second).toBeNull();
		expect(withoutOps.ratios.usd_per_gb_s?.covered).toBe(false);

		// With ops: covered using ops_v1 median (2.0 GB/s), citing all 3 counted ops_v1 runs, leaving time/iops null.
		const withOps = only(economics([s], prices, { ops: opsFile }), "s3_put_throughput");
		expect(withOps.group_id).toBe("A");
		expect(withOps.group_run_count).toBe(3);
		expect(withOps.series_run_count).toBe(3);
		expect(withOps.runs.map((r) => r.id)).toEqual(s.points.map((p) => p.run));
		expect(withOps.basis).toEqual({
			time_per_repetition_ns: null,
			bytes_per_second: 2.0e9,
			operations_per_repetition: 1,
			operations_per_second: null,
			iops: null,
		});
		const hourly = covered(withOps.ratios.total_usd_per_hour).value;
		expect(covered(withOps.ratios.usd_per_gb_s).value).toBeCloseTo(hourly / 2.0, 10);
		expect(covered(withOps.ratios.usd_per_tb_transferred).value).toBeCloseTo((hourly * (1e12 / 2.0e9)) / 3600, 10);
		expect(withOps.derived_by).toContainEqual({ name: "ops", version: 1 });
	});

	test("uses ops_v1 pooled median over all runs when ops_v1 counts additional exit-4 runs (preventing survivorship bias) and ignores 0-throughput runs", () => {
		const mixed = makeSeries({
			benchmark: "s3_throughput",
			params: { object_bytes: 67_108_864, concurrency: 64 },
			instanceType: "c6i.8xlarge",
			service: "s3_fixtures",
			runs: [
				{ ns: 13_421_772.8, bytes: 5.0e9, counted: true }, // 1 lucky exit-0 run
				{ ns: null, counted: false },
				{ ns: null, counted: false },
			],
		});
		const stalled = makeSeries({
			benchmark: "s3_put_throughput",
			params: { mode: "put", object_bytes: 16_777_216, concurrency: 64 },
			instanceType: "m5.large",
			service: "s3_scratch",
			runs: [{ ns: null, counted: false }],
		});
		const opsFile = makeOpsFile([
			{ series: mixed, rates: [5.0e9, 2.0e9, 2.5e9] },
			{ series: stalled, rates: [0] },
		]);
		const file = economics([mixed, stalled], [loaded(V2_PATH, v2File())], { ops: opsFile });

		const gotMixed = only(file, "s3_throughput");
		expect(gotMixed.basis.bytes_per_second).toBe(2.5e9);
		expect(gotMixed.group_run_count).toBe(3);
		expect(gotMixed.runs.length).toBe(3);

		const gotStalled = only(file, "s3_put_throughput");
		expect(gotStalled.basis.bytes_per_second).toBeNull();
		expect(gotStalled.ratios.usd_per_gb_s?.covered).toBe(false);
	});
});
