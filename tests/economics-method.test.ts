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

import { DEFINITIONS, derive, type EconomicsFile, type EconomicsInput, type Figure, type LoadedPriceFile, loadPriceFile, type PriceFileLike, type SeriesEconomics, serialize, sha256Of, volumesFromSchedule } from "../methods/economics/v1";
import { regionOfZoneId } from "../methods/economics/v1/prices";
import { percentile } from "../methods/runs/v1/numbers";
import type { DerivationsFile, Group, Point, SeriesDerivation, Stat } from "../methods/runs/v1/output";
import type { ParamValue } from "../methods/run";
import { type SeriesTarget, seriesIdentity } from "../methods/series";
import { wordRules } from "../scripts/lib/published-words";

const ROOT = join(import.meta.dir, "..");
const V1_PATH = "prices/2026/11/10/aws.json";
const V1: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/repository", V1_PATH), "utf8"));
/** A price file as the Method is given it, with the SHA-256 of the bytes it was read from (here, its JSON as written). */
const loaded = (path: string, file: PriceFileLike): LoadedPriceFile => ({ path, file, sha256: sha256Of(new TextEncoder().encode(JSON.stringify(file))) });
/** The current sample, cut with rule set version 2 (RULES_V2) from the same excerpts of AWS's offer files. */
const SAMPLE_V2_PATH = "prices/2026/11/11/aws.json";
const SAMPLE_V2: PriceFileLike = JSON.parse(readFileSync(join(import.meta.dir, "samples/prices/repository", SAMPLE_V2_PATH), "utf8"));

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

const SCHEDULE = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8"));
const VOLUMES = { ...volumesFromSchedule(SCHEDULE), io2_40k: { type: "io2" as const, size_gib: 64, iops: 40000 } };

function economics(series: SeriesDerivation[], prices: EconomicsInput["prices"], extra: Partial<EconomicsInput> = {}): EconomicsFile {
	return derive({ runs: runsFile(series), prices, volumes: VOLUMES, ...extra });
}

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
		expect(covered(buffered?.ratios.compute_usd_per_1m_ops ?? null).value).toBeCloseTo((0.686 / 3600) * (1500 / 1e9) * 1e6, 18);
		expect(buffered?.ratios.usd_per_1m_ops).toEqual(buffered?.ratios.compute_usd_per_1m_ops);
		expect([synced?.profile.iops, synced?.basis.iops]).toEqual([true, 8000]);
		expect(covered(synced?.ratios.usd_per_10k_iops ?? null).value).toBeCloseTo(0.686 / 0.8, 14);
		expect(DEFINITIONS.usd_per_10k_iops).toContain("disk_write with sync none");
	});

	test("a price per 10,000 IOPS, per hour and per month", () => {
		const disk = only(file, "disk_read_random");
		expect(disk.basis.iops).toBe(8000);
		expect(covered(disk.ratios.usd_per_10k_iops).value).toBeCloseTo(0.686 / 0.8, 14);
		expect(covered(disk.ratios.usd_per_10k_iops_month).value).toBeCloseTo((0.686 * 730) / 0.8, 11);
		expect(disk.volume).toBeNull();
		expect(covered(disk.ratios.compute_usd_per_1m_ops).value).toBeCloseTo((0.686 / 3600) * (125000 / 1e9) * 1e6, 15);
	});

	test("an io2 volume a file of rule set version 1 does not price: not covered, the instance still is", () => {
		const disk = only(file, "disk_read_latency");
		expect(disk.covered).toBe(true);
		expect(disk.volume).toEqual({ name: "io2_16k", type: "io2", size_gib: 32, iops: 16000, source: "schedule" });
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
		expect(covered(store.ratios.total_usd_per_hour).value).toBe(0.4746);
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

	test("the schedule's attached volumes", () => {
		expect(volumesFromSchedule(SCHEDULE)).toEqual({
			gp3_16k: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000 },
			io2_16k: { type: "io2", size_gib: 32, iops: 16000 },
			io2_32k: { type: "io2", size_gib: 64, iops: 32000 },
		});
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

	test("an attached volume's spec is beside its figures, with where it was read: the schedule given, which the Runs do not record", () => {
		const series = makeSeries({ benchmark: "disk_read_latency", params: { disk: "gp3_16k", request_bytes: 8192 }, instanceType: "m6id.2xlarge", runs: steady(250000) });
		const one = economics([series], [loaded(SAMPLE_V2_PATH, SAMPLE_V2)]).derivations[0] as SeriesEconomics;
		expect(one.volume).toEqual({ name: "gp3_16k", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "schedule" });
		// Another schedule reprices the same Runs, and says which spec it used.
		const resized = economics([series], [loaded(SAMPLE_V2_PATH, SAMPLE_V2)], { volumes: { gp3_16k: { type: "gp3", size_gib: 64, iops: 3000 } } }).derivations[0] as SeriesEconomics;
		expect(resized.volume).toEqual({ name: "gp3_16k", type: "gp3", size_gib: 64, iops: 3000, source: "schedule" });
		expect(covered(resized.ratios.volume_usd_per_month).formula).toContain("volume gp3_16k (gp3, 64 GiB, 3000 IOPS)");
		expect(DEFINITIONS.volume).toContain("source: schedule");
	});

	test("the file names the Method, the price files read, the volumes and AWS's fixed numbers", () => {
		const file = economics([makeSeries({ benchmark: "hash", instanceType: "m5.large", runs: steady(10) })], [loaded(V1_PATH, V1)]);
		expect(file.method).toEqual({ name: "economics", version: 1 });
		expect(file.price_files).toEqual([{ path: V1_PATH, sha256: loaded(V1_PATH, V1).sha256, fetched_at: "2026-11-10T23:59:59.123Z", rules: { name: "ledgermath.aws-price-rules", version: 1 }, region: "us-east-2", instance_types: ["c6i.8xlarge", "i4i.2xlarge", "m5.large"] }]);
		expect(file.volumes.map((volume) => volume.name)).toEqual(["gp3_16k", "io2_16k", "io2_32k", "io2_40k"]);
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
