/**
 * The selection rules: which of AWS's price records a price file keeps. They
 * live here and nowhere else. A price file names the rule set it was cut
 * with, by name and version, and lists each rule's name and what it selects,
 * so "not in this file" means "no rule of that version selects it".
 *
 * A rule set, once a price file cut with it is in the Runs repository, is
 * never edited: a change is a new version beside it in RULE_SETS, and
 * CURRENT_RULES moves to it. scripts/check-prices.ts re-cuts a price file
 * with the version the file names, so every version a stored file names must
 * stay here.
 *
 * What is measured comes from schedule.json: its instance types and the
 * Region of its zone (measuredFromSchedule). The rest is the fixed list of
 * issue #45: gp3 storage, IOPS and throughput; S3 Standard storage and
 * requests; data transfer out of the Region to the internet.
 *
 * Every rule says how many products it must select. A rule that selects none,
 * or more than it should, stops the cut: a price file that is silently empty,
 * or silently holds the wrong record, is the failure guarded against.
 */

import type { Schedule } from "../../infra/runs/schedule";

/** The offers the rules read: AWS's own offer codes. */
export const OFFER_CODES = ["AmazonEC2", "AmazonS3", "AWSDataTransfer"] as const;
export type OfferCode = (typeof OFFER_CODES)[number];

/** One Region's measured instance types, as the price file records them. */
export interface MeasuredRegion {
	/** The AWS Region, such as us-east-2 or eu-west-1. */
	region: string;
	/** The schedule's instance types in that Region, sorted and unique. */
	instance_types: string[];
}

/** What is measured, as the price file records it: the inputs to the cut that come from schedule.json. */
export interface Measured {
	/** The Region of the schedule's primary zone, such as us-east-2. */
	region: string;
	/** The schedule's primary Region instance types, sorted. */
	instance_types: string[];
	/** Other Regions the schedule's remote_targets run in, sorted by Region. Omitted when there are none. */
	remote_regions?: MeasuredRegion[];
}

/** A product of an offer file, as AWS writes it. Only what the rules read is typed. */
export interface Product {
	sku: string;
	productFamily?: string;
	attributes: Record<string, string>;
}

export interface PriceRule {
	/** Unique within its rule set; written into the price file beside the SKUs it selected. */
	name: string;
	offerCode: OfferCode;
	/** When true, this rule also runs on each remote Region in measured.remote_regions. */
	remote?: boolean;
	/** What it selects, in words; written into the price file. */
	selects: string;
	matches(product: Product, measured: Measured): boolean;
	/** Why the products it matched are not the set it must select, or null when they are. */
	implausible(matched: readonly Product[], measured: Measured): string | null;
}

export interface RuleSet {
	name: string;
	version: number;
	rules: readonly PriceRule[];
}

export const RULE_SET_NAME = "ledgermath.aws-price-rules";

const exactly = (count: number) => (matched: readonly Product[]): string | null =>
	matched.length === count ? null : `selected ${matched.length} products, and must select exactly ${count}`;

/** A zone such as us-east-2c, and its Region us-east-2. */
const ZONE = /^([a-z]{2}-[a-z]+-[0-9])[a-z]$/;

export function regionOfZone(zone: string): string {
	const match = ZONE.exec(zone);
	if (match === null) throw new Error(`${zone} is not an availability zone of the form us-east-2c`);
	return match[1] as string;
}

/** What schedule.json says is measured: its primary Region's instance types and any remote_targets' Regions and instance types, sorted. */
export function measuredFromSchedule(schedule: Schedule): Measured {
	const regions = [...new Set(schedule.targets.map((target) => regionOfZone(target.zone)))];
	if (regions.length !== 1) throw new Error(`the schedule's targets are in ${regions.length} Regions (${regions.join(", ")}); the price rules read one`);
	const primaryRegion = regions[0] as string;
	for (const target of schedule.az_targets ?? []) {
		const azRegion = regionOfZone(target.zone);
		if (azRegion !== primaryRegion) {
			throw new Error(`az_targets names ${target.zone} in ${azRegion}, not the primary Region ${primaryRegion}`);
		}
	}
	const types = [...new Set([...schedule.targets, ...(schedule.az_targets ?? [])].map((target) => target.instance_type))].sort();
	if (types.length === 0) throw new Error("the schedule has no targets, so nothing is measured");

	const byRemoteRegion = new Map<string, Set<string>>();
	for (const target of schedule.remote_targets ?? []) {
		const remoteRegion = regionOfZone(target.zone);
		if (remoteRegion === primaryRegion) {
			throw new Error(`remote_targets names ${target.zone}, which is in the primary Region ${primaryRegion}`);
		}
		const set = byRemoteRegion.get(remoteRegion) ?? new Set<string>();
		set.add(target.instance_type);
		byRemoteRegion.set(remoteRegion, set);
	}
	if (byRemoteRegion.size === 0) return { region: primaryRegion, instance_types: types };
	const remote_regions: MeasuredRegion[] = [...byRemoteRegion.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([region, regionTypes]) => ({ region, instance_types: [...regionTypes].sort() }));
	return { region: primaryRegion, instance_types: types, remote_regions };
}

const inRegion = (product: Product, measured: Measured): boolean =>
	product.attributes.regionCode === measured.region && product.attributes.locationType === "AWS Region";

/** Version 1, 2026-11-11. */
const RULES_V1: RuleSet = {
	name: RULE_SET_NAME,
	version: 1,
	rules: [
		{
			// The instance types the schedule boots, as a box of the stage runs: On-Demand, Linux, default (shared) tenancy, no pre-installed software, no capacity reservation.
			name: "ec2-instance-on-demand-linux",
			offerCode: "AmazonEC2",
			selects:
				"Each instance type in measured.instance_types, in measured.region: productFamily \"Compute Instance\" or \"Compute Instance (bare metal)\", " +
				"operatingSystem \"Linux\", tenancy \"Shared\", preInstalledSw \"NA\", licenseModel \"No License required\", capacitystatus \"Used\", " +
				"operation \"RunInstances\". Exactly one product per instance type. Not other tenancies, operating systems, licences, pre-installed software or capacity reservations.",
			matches: (product, measured) =>
				(product.productFamily === "Compute Instance" || product.productFamily === "Compute Instance (bare metal)") &&
				inRegion(product, measured) &&
				measured.instance_types.includes(product.attributes.instanceType ?? "") &&
				product.attributes.operatingSystem === "Linux" &&
				product.attributes.tenancy === "Shared" &&
				product.attributes.preInstalledSw === "NA" &&
				product.attributes.licenseModel === "No License required" &&
				product.attributes.capacitystatus === "Used" &&
				product.attributes.operation === "RunInstances",
			implausible: (matched, measured) => {
				const problems: string[] = [];
				for (const type of measured.instance_types) {
					const count = matched.filter((product) => product.attributes.instanceType === type).length;
					if (count !== 1) problems.push(`${type}: ${count} products`);
				}
				return problems.length === 0 ? null : `must select exactly one product per instance type, and found ${problems.join("; ")}`;
			},
		},
		{
			// The root volume's kind of disk: gp3 storage per GB-month.
			name: "ebs-gp3-storage",
			offerCode: "AmazonEC2",
			selects: "EBS gp3 storage in measured.region: productFamily \"Storage\", volumeApiName \"gp3\". Exactly one product.",
			matches: (product, measured) => product.productFamily === "Storage" && product.attributes.volumeApiName === "gp3" && inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// gp3 IOPS bought beyond the volume's included baseline.
			name: "ebs-gp3-iops",
			offerCode: "AmazonEC2",
			selects: "EBS gp3 provisioned IOPS in measured.region: productFamily \"System Operation\", volumeApiName \"gp3\", group \"EBS IOPS\". Exactly one product.",
			matches: (product, measured) =>
				product.productFamily === "System Operation" &&
				product.attributes.volumeApiName === "gp3" &&
				product.attributes.group === "EBS IOPS" &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// gp3 throughput bought beyond the volume's included baseline.
			name: "ebs-gp3-throughput",
			offerCode: "AmazonEC2",
			selects:
				"EBS gp3 provisioned throughput in measured.region: productFamily \"Provisioned Throughput\", volumeApiName \"gp3\", group \"EBS Throughput\". Exactly one product.",
			matches: (product, measured) =>
				product.productFamily === "Provisioned Throughput" &&
				product.attributes.volumeApiName === "gp3" &&
				product.attributes.group === "EBS Throughput" &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// S3 Standard storage per GB-month, in its tiers.
			name: "s3-standard-storage",
			offerCode: "AmazonS3",
			selects:
				"S3 Standard storage in measured.region: productFamily \"Storage\", storageClass \"General Purpose\", volumeType \"Standard\", usagetype ending \"-TimedStorage-ByteHrs\". Exactly one product.",
			matches: (product, measured) =>
				product.productFamily === "Storage" &&
				product.attributes.storageClass === "General Purpose" &&
				product.attributes.volumeType === "Standard" &&
				/^[A-Z0-9]+-TimedStorage-ByteHrs$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// S3 Standard requests: Tier1 (PUT, COPY, POST, LIST) and Tier2 (GET and all others). Not the other storage classes' requests, nor annotation requests, which share the groups.
			name: "s3-standard-requests",
			offerCode: "AmazonS3",
			selects:
				"S3 Standard requests in measured.region: productFamily \"API Request\", group \"S3-API-Tier1\" with usagetype \"<prefix>-Requests-Tier1\" (PUT, COPY, POST, LIST) " +
				"and group \"S3-API-Tier2\" with usagetype \"<prefix>-Requests-Tier2\" (GET and all other requests). Exactly one product of each.",
			matches: (product, measured) =>
				product.productFamily === "API Request" &&
				((product.attributes.group === "S3-API-Tier1" && /^[A-Z0-9]+-Requests-Tier1$/.test(product.attributes.usagetype ?? "")) ||
					(product.attributes.group === "S3-API-Tier2" && /^[A-Z0-9]+-Requests-Tier2$/.test(product.attributes.usagetype ?? ""))) &&
				inRegion(product, measured),
			implausible: (matched) => {
				const groups = matched.map((product) => product.attributes.group).sort();
				return groups.length === 2 && groups[0] === "S3-API-Tier1" && groups[1] === "S3-API-Tier2"
					? null
					: `must select exactly one product of S3-API-Tier1 and one of S3-API-Tier2, and found ${matched.length} (${groups.join(", ") || "none"})`;
			},
		},
		{
			// Data out of the Region to the internet, in its tiers: what a download costs. Not accelerated transfer, nor to other Regions, CloudFront, Local or Wavelength Zones.
			name: "data-transfer-out-to-internet",
			offerCode: "AWSDataTransfer",
			selects:
				"Data transfer out of measured.region to the internet: productFamily \"Data Transfer\", transferType \"AWS Outbound\", fromRegionCode measured.region, " +
				"toLocation \"External\", usagetype ending \"-DataTransfer-Out-Bytes\". Exactly one product.",
			matches: (product, measured) =>
				product.productFamily === "Data Transfer" &&
				product.attributes.transferType === "AWS Outbound" &&
				product.attributes.fromRegionCode === measured.region &&
				product.attributes.fromLocationType === "AWS Region" &&
				product.attributes.toLocation === "External" &&
				/^[A-Z0-9]+-DataTransfer-Out-Bytes$/.test(product.attributes.usagetype ?? ""),
			implausible: exactly(1),
		},
		{
			// The free allowance the Region's first tier is "beyond": data out to the internet, aggregated across Regions, each month. The Region's file carries it.
			name: "data-transfer-out-to-internet-global-free-tier",
			offerCode: "AWSDataTransfer",
			selects:
				"The global free tier of data transfer out to the internet, which the Region's first tier is beyond: productFamily \"Data Transfer\", transferType \"AWS Outbound\", " +
				"fromLocation \"Global\", toLocation \"External\", usagetype \"Global-DataTransfer-Out-Bytes\". Exactly one product.",
			matches: (product) =>
				product.productFamily === "Data Transfer" &&
				product.attributes.transferType === "AWS Outbound" &&
				product.attributes.fromLocation === "Global" &&
				product.attributes.toLocation === "External" &&
				product.attributes.usagetype === "Global-DataTransfer-Out-Bytes",
			implausible: exactly(1),
		},
	],
};

const ruleNamed = (set: RuleSet, name: string): PriceRule => {
	const found = set.rules.find((rule) => rule.name === name);
	if (found === undefined) throw new Error(`${set.name} version ${set.version} has no rule ${name}`);
	return found;
};

/**
 * Version 2, 2026-12-02:
 * - Tightens gp3 rules to single-AZ usagetypes so AWS's MULTI_AZ_1 EBS SKUs are excluded.
 * - Adds EBS io2 storage and tiered IOPS (up to 32k, 32k-64k, >64k IOPS; single-AZ).
 * - Adds S3 Express One Zone storage, API requests (Tier1/Tier2), and data upload/retrieval.
 * - Adds IntraRegion (cross-AZ) data transfer within measured.region.
 */
const RULES_V2: RuleSet = {
	name: RULE_SET_NAME,
	version: 2,
	rules: [
		ruleNamed(RULES_V1, "ec2-instance-on-demand-linux"),
		{
			// The root volume's kind of disk: single-AZ gp3 storage per GB-month (not multi-AZ).
			name: "ebs-gp3-storage",
			offerCode: "AmazonEC2",
			selects:
				'EBS gp3 single-AZ storage in measured.region: productFamily "Storage", volumeApiName "gp3", usagetype ending "EBS:VolumeUsage.gp3" (not multi-AZ). Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "Storage" &&
				product.attributes.volumeApiName === "gp3" &&
				/^(?:[A-Z0-9]+-)?EBS:VolumeUsage\.gp3$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// Single-AZ gp3 IOPS bought beyond the volume's included baseline (not multi-AZ).
			name: "ebs-gp3-iops",
			offerCode: "AmazonEC2",
			selects:
				'EBS gp3 single-AZ provisioned IOPS in measured.region: productFamily "System Operation", volumeApiName "gp3", group "EBS IOPS", usagetype ending "EBS:VolumeP-IOPS.gp3" (not multi-AZ). Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "System Operation" &&
				product.attributes.volumeApiName === "gp3" &&
				product.attributes.group === "EBS IOPS" &&
				/^(?:[A-Z0-9]+-)?EBS:VolumeP-IOPS\.gp3$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// Single-AZ gp3 throughput bought beyond the volume's included baseline (not multi-AZ).
			name: "ebs-gp3-throughput",
			offerCode: "AmazonEC2",
			selects:
				'EBS gp3 single-AZ provisioned throughput in measured.region: productFamily "Provisioned Throughput", volumeApiName "gp3", group "EBS Throughput", usagetype ending "EBS:VolumeP-Throughput.gp3" (not multi-AZ). Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "Provisioned Throughput" &&
				product.attributes.volumeApiName === "gp3" &&
				product.attributes.group === "EBS Throughput" &&
				/^(?:[A-Z0-9]+-)?EBS:VolumeP-Throughput\.gp3$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// Single-AZ io2 storage per GB-month (not multi-AZ, not io2a).
			name: "ebs-io2-storage",
			offerCode: "AmazonEC2",
			selects:
				'EBS io2 single-AZ storage in measured.region: productFamily "Storage", volumeApiName "io2", usagetype ending "EBS:VolumeUsage.io2" (not multi-AZ). Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "Storage" &&
				product.attributes.volumeApiName === "io2" &&
				/^(?:[A-Z0-9]+-)?EBS:VolumeUsage\.io2$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// Single-AZ io2 provisioned IOPS across its three volume-IOPS tiers: up to 32,000, 32,001-64,000, and over 64,000 IOPS (not multi-AZ, not io2a).
			name: "ebs-io2-iops",
			offerCode: "AmazonEC2",
			selects:
				'EBS io2 single-AZ provisioned IOPS in measured.region: productFamily "System Operation", volumeApiName "io2", ' +
				'group "EBS IOPS" with usagetype ending "EBS:VolumeP-IOPS.io2" (up to 32,000 IOPS), ' +
				'group "EBS IOPS Tier 2" with usagetype ending "EBS:VolumeP-IOPS.io2.tier2" (32,001-64,000 IOPS), and ' +
				'group "EBS IOPS Tier 3" with usagetype ending "EBS:VolumeP-IOPS.io2.tier3" (over 64,000 IOPS). Exactly one product of each.',
			matches: (product, measured) =>
				product.productFamily === "System Operation" &&
				product.attributes.volumeApiName === "io2" &&
				((product.attributes.group === "EBS IOPS" && /^(?:[A-Z0-9]+-)?EBS:VolumeP-IOPS\.io2$/.test(product.attributes.usagetype ?? "")) ||
					(product.attributes.group === "EBS IOPS Tier 2" && /^(?:[A-Z0-9]+-)?EBS:VolumeP-IOPS\.io2\.tier2$/.test(product.attributes.usagetype ?? "")) ||
					(product.attributes.group === "EBS IOPS Tier 3" && /^(?:[A-Z0-9]+-)?EBS:VolumeP-IOPS\.io2\.tier3$/.test(product.attributes.usagetype ?? ""))) &&
				inRegion(product, measured),
			implausible: (matched) => {
				const groups = matched.map((product) => product.attributes.group).sort();
				return groups.length === 3 && groups[0] === "EBS IOPS" && groups[1] === "EBS IOPS Tier 2" && groups[2] === "EBS IOPS Tier 3"
					? null
					: `must select exactly one product each of EBS IOPS, EBS IOPS Tier 2 and EBS IOPS Tier 3, and found ${matched.length} (${groups.join(", ") || "none"})`;
			},
		},
		ruleNamed(RULES_V1, "s3-standard-storage"),
		ruleNamed(RULES_V1, "s3-standard-requests"),
		{
			// S3 Express One Zone storage per GB-month.
			name: "s3-express-storage",
			offerCode: "AmazonS3",
			selects:
				'S3 Express One Zone storage in measured.region: productFamily "Storage", storageClass "High Performance", volumeType "Express One Zone", ' +
				'usagetype ending "TimedStorage-XZ-ByteHrs". Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "Storage" &&
				product.attributes.storageClass === "High Performance" &&
				product.attributes.volumeType === "Express One Zone" &&
				/^(?:[A-Z0-9]+-)?TimedStorage-XZ-ByteHrs$/.test(product.attributes.usagetype ?? "") &&
				inRegion(product, measured),
			implausible: exactly(1),
		},
		{
			// S3 Express One Zone requests: Tier1 (PUT, COPY, POST, LIST) and Tier2 (GET and all other requests).
			name: "s3-express-requests",
			offerCode: "AmazonS3",
			selects:
				'S3 Express One Zone requests in measured.region: productFamily "API Request", group "S3-API-XZ-Tier1" with usagetype ending "Requests-XZ-Tier1" (PUT, COPY, POST, LIST) ' +
				'and group "S3-API-XZ-Tier2" with usagetype ending "Requests-XZ-Tier2" (GET and all other requests). Exactly one product of each.',
			matches: (product, measured) =>
				product.productFamily === "API Request" &&
				((product.attributes.group === "S3-API-XZ-Tier1" && /^(?:[A-Z0-9]+-)?Requests-XZ-Tier1$/.test(product.attributes.usagetype ?? "")) ||
					(product.attributes.group === "S3-API-XZ-Tier2" && /^(?:[A-Z0-9]+-)?Requests-XZ-Tier2$/.test(product.attributes.usagetype ?? ""))) &&
				inRegion(product, measured),
			implausible: (matched) => {
				const groups = matched.map((product) => product.attributes.group).sort();
				return groups.length === 2 && groups[0] === "S3-API-XZ-Tier1" && groups[1] === "S3-API-XZ-Tier2"
					? null
					: `must select exactly one product of S3-API-XZ-Tier1 and one of S3-API-XZ-Tier2, and found ${matched.length} (${groups.join(", ") || "none"})`;
			},
		},
		{
			// S3 Express One Zone data access per GB, upload and retrieval: AWS charges it on every byte transferred.
			name: "s3-express-data-access",
			offerCode: "AmazonS3",
			selects:
				'S3 Express One Zone data access in measured.region: productFamily "API Request", group "S3-API-XZ-Upload" with usagetype ending "Upload-XZ" ' +
				'and group "S3-API-XZ-Retrieval" with usagetype ending "Retrieval-XZ" (per-GB upload and retrieval charges). Exactly one product of each.',
			matches: (product, measured) =>
				product.productFamily === "API Request" &&
				((product.attributes.group === "S3-API-XZ-Upload" && /^(?:[A-Z0-9]+-)?Upload-XZ$/.test(product.attributes.usagetype ?? "")) ||
					(product.attributes.group === "S3-API-XZ-Retrieval" && /^(?:[A-Z0-9]+-)?Retrieval-XZ$/.test(product.attributes.usagetype ?? ""))) &&
				inRegion(product, measured),
			implausible: (matched) => {
				const groups = matched.map((product) => product.attributes.group).sort();
				return groups.length === 2 && groups[0] === "S3-API-XZ-Retrieval" && groups[1] === "S3-API-XZ-Upload"
					? null
					: `must select exactly one product of S3-API-XZ-Upload and one of S3-API-XZ-Retrieval, and found ${matched.length} (${groups.join(", ") || "none"})`;
			},
		},
		ruleNamed(RULES_V1, "data-transfer-out-to-internet"),
		ruleNamed(RULES_V1, "data-transfer-out-to-internet-global-free-tier"),
		{
			// Regional (cross-AZ) data transfer within the Region, billed per GB on each direction.
			name: "data-transfer-intra-region",
			offerCode: "AWSDataTransfer",
			selects:
				'Regional (cross-AZ) data transfer within measured.region: productFamily "Data Transfer", transferType "IntraRegion", ' +
				'fromRegionCode and toRegionCode measured.region, fromLocationType and toLocationType "AWS Region", ' +
				'usagetype ending "DataTransfer-Regional-Bytes". Exactly one product.',
			matches: (product, measured) =>
				product.productFamily === "Data Transfer" &&
				product.attributes.transferType === "IntraRegion" &&
				product.attributes.fromRegionCode === measured.region &&
				product.attributes.fromLocationType === "AWS Region" &&
				product.attributes.toRegionCode === measured.region &&
				product.attributes.toLocationType === "AWS Region" &&
				/^(?:[A-Z0-9]+-)?DataTransfer-Regional-Bytes$/.test(product.attributes.usagetype ?? ""),
			implausible: exactly(1),
		},
	],
};

/**
 * Version 3, 2026-12-07:
 * - Extends ec2-instance-on-demand-linux to also run on each remote Region in measured.remote_regions
 *   (remote_targets from schedule.json), keeping all primary Region rules from version 2 unchanged.
 */
const ec2OnDemandV1 = ruleNamed(RULES_V1, "ec2-instance-on-demand-linux");
const RULES_V3: RuleSet = {
	name: RULE_SET_NAME,
	version: 3,
	rules: [
		{
			name: ec2OnDemandV1.name,
			offerCode: ec2OnDemandV1.offerCode,
			remote: true,
			selects:
				'Each measured instance type in the source\'s Region (measured.instance_types in measured.region, and each entry\'s instance_types in measured.remote_regions): productFamily "Compute Instance" or "Compute Instance (bare metal)", ' +
				'operatingSystem "Linux", tenancy "Shared", preInstalledSw "NA", licenseModel "No License required", capacitystatus "Used", ' +
				'operation "RunInstances". Exactly one product per instance type. Not other tenancies, operating systems, licences, pre-installed software or capacity reservations.',
			matches: ec2OnDemandV1.matches,
			implausible: ec2OnDemandV1.implausible,
		},
		...RULES_V2.rules.slice(1),
	],
};

/** Every rule set a stored price file may name, by version. */
export const RULE_SETS: ReadonlyMap<number, RuleSet> = new Map([
	[RULES_V1.version, RULES_V1],
	[RULES_V2.version, RULES_V2],
	[RULES_V3.version, RULES_V3],
]);

/** The rule set new price files are cut with. */
export const CURRENT_RULES: RuleSet = RULES_V3;

/** The offers a rule set reads for the primary Region, in OFFER_CODES order. */
export function offersOf(rules: RuleSet): OfferCode[] {
	return OFFER_CODES.filter((code) => rules.rules.some((rule) => rule.offerCode === code));
}

/** The offers a rule set reads for each remote Region in measured.remote_regions, in OFFER_CODES order. */
export function remoteOffersOf(rules: RuleSet): OfferCode[] {
	return OFFER_CODES.filter((code) => rules.rules.some((rule) => rule.remote === true && rule.offerCode === code));
}

/** One offer file in one Region that a rule set reads for `measured`, and the rules that select from it. */
export interface ExpectedSource {
	offerCode: OfferCode;
	region: string;
	/** The region-scoped inputs passed to the rules for this source. */
	target: MeasuredRegion;
	rules: readonly PriceRule[];
}

/** Every (offerCode, region) source a rule set reads for `measured`: primary Region offers first, then remote Regions in measured.remote_regions order. */
export function expectedSources(rules: RuleSet, measured: Measured): ExpectedSource[] {
	const list: ExpectedSource[] = [];
	const primary: MeasuredRegion = { region: measured.region, instance_types: measured.instance_types };
	for (const offerCode of offersOf(rules)) {
		list.push({ offerCode, region: measured.region, target: primary, rules: rules.rules.filter((rule) => rule.offerCode === offerCode) });
	}
	for (const remote of measured.remote_regions ?? []) {
		for (const offerCode of remoteOffersOf(rules)) {
			list.push({ offerCode, region: remote.region, target: remote, rules: rules.rules.filter((rule) => rule.remote === true && rule.offerCode === offerCode) });
		}
	}
	return list;
}
