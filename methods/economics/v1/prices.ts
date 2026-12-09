/**
 * Method economics, version 1: reading the daily price files.
 *
 * A price file (ledgermath.prices/1) holds, verbatim, the AWS products and
 * On-Demand terms a rule set selected. This module flattens one into price
 * rows (one per price dimension), each with what a citation needs: the price
 * file's path, the SKU, the rate code, the USD price, AWS's unit and the name
 * of the rule that selected the SKU.
 *
 * A price is found by AWS's own attributes, never by a rule's name, so a file
 * cut with any version of the rules is read the same way: a product a newer
 * rule set selects (io2, S3 Express One Zone, transfer within a Region) is
 * found when it is there, and its absence from an older file is reported as
 * not covered, never guessed. Each lookup takes the newest file that holds a
 * matching price; files are ordered by their own fetch time, then path, so the
 * order they are given in does not matter.
 *
 * Pure: no clock, no network, no file system. The caller reads the files,
 * and gives each one's bytes (loadPriceFile), so that the SHA-256 recorded of
 * it is that of what was read.
 */

import { createHash } from "node:crypto";

import { compareText } from "../../run";

/** A price dimension, as AWS writes it. Only what this Method reads is typed. */
export interface PriceDimensionLike {
	rateCode: string;
	unit: string;
	pricePerUnit: Record<string, string>;
	beginRange?: string;
	endRange?: string;
	description?: string;
}

export interface PriceTermLike {
	offerTermCode: string;
	sku: string;
	priceDimensions: Record<string, PriceDimensionLike>;
}

export interface PriceProductLike {
	sku: string;
	productFamily?: string;
	attributes: Record<string, string>;
}

export interface PriceSourceLike {
	offer_code: string;
	selections: Array<{ rule: string; selects?: string; skus: string[] }>;
	products: Record<string, unknown>;
	terms: { OnDemand: Record<string, unknown> };
}

/** A price file, as schemas/prices.schema.json shapes it: only what this Method reads is typed. */
export interface PriceFileLike {
	schema: string;
	provider: string;
	fetched_at: string;
	measured: { region: string; instance_types: string[]; remote_regions?: Array<{ region: string; instance_types: string[] }> };
	rules: { name: string; version: number };
	sources: PriceSourceLike[];
}

/** One price file as the caller loaded it: its path in the Runs repository (prices/<yyyy>/<mm>/<dd>/aws.json), its content, and the SHA-256 of its bytes. */
export interface LoadedPriceFile {
	path: string;
	file: PriceFileLike;
	/** sha256:<64 lower-case hex digits> of the file's bytes, as read. */
	sha256: string;
}

/** A SHA-256 as LedgerMath writes one: sha256:<64 lower-case hex digits>. */
export const SHA256 = /^sha256:[0-9a-f]{64}$/;

/** sha256:<hex> of bytes. */
export const sha256Of = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** A price file read from its bytes: parsed as JSON, and its SHA-256 taken from the same bytes. Throws when they are not JSON. */
export function loadPriceFile(path: string, bytes: Uint8Array): LoadedPriceFile {
	let file: PriceFileLike;
	try {
		file = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as PriceFileLike;
	} catch (error) {
		throw new Error(`the price file ${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { path, file, sha256: sha256Of(bytes) };
}

/** What a monetary figure cites: the price file, the SKU, the rate code, the price, AWS's unit, and the rule that selected the SKU. */
export interface Citation {
	price_file: string;
	sku: string;
	rate_code: string;
	price_usd: number;
	unit: string;
	rule: string;
}

/** One price dimension of one selected product, with what its citation needs. */
export interface PriceRow {
	price_file: string;
	fetched_at: string;
	offer_code: string;
	sku: string;
	rule: string;
	product_family: string;
	attributes: Readonly<Record<string, string>>;
	rate_code: string;
	unit: string;
	price_usd: number;
	/** AWS's beginRange as a number (0 when absent). */
	begin: number;
	/** AWS's endRange as a number (Infinity when absent or "Inf"); never written out. */
	end: number;
}

/** A price file read into rows. */
export interface IndexedPriceFile {
	path: string;
	sha256: string;
	fetched_at: string;
	rules: { name: string; version: number };
	region: string;
	instance_types: string[];
	rows: PriceRow[];
}

/** A price found, or why none was. */
export type Lookup = { found: true; row: PriceRow } | { found: false; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A decimal string as AWS writes a price, or a range bound, as a finite number; null when it is not one. */
function decimal(text: unknown): number | null {
	if (typeof text !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(text)) return null;
	const value = Number(text);
	return Number.isFinite(value) ? value : null;
}

function rangeBound(text: unknown, absent: number): number {
	if (text === undefined || text === "Inf") return absent;
	return decimal(text) ?? Number.NaN;
}

/**
 * The rows of one price file: for every selected product, every price
 * dimension of its On-Demand terms that has a USD price. A dimension whose
 * price or range does not read as a decimal number is left out: no row is
 * made from a number that cannot be cited exactly.
 */
export function indexPriceFile({ path, file, sha256 }: LoadedPriceFile): IndexedPriceFile {
	if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error(`the price file ${path} was given with sha256 ${JSON.stringify(sha256)}, not sha256:<64 lower-case hex digits> of its bytes`);
	const rows: PriceRow[] = [];
	for (const source of file.sources ?? []) {
		const ruleOf = new Map<string, string>();
		for (const selection of source.selections ?? []) for (const sku of selection.skus ?? []) if (!ruleOf.has(sku)) ruleOf.set(sku, selection.rule);
		const products = isRecord(source.products) ? source.products : {};
		const onDemand = isRecord(source.terms?.OnDemand) ? source.terms.OnDemand : {};
		for (const sku of Object.keys(products).sort(compareText)) {
			const product = products[sku];
			if (!isRecord(product) || !isRecord(product.attributes)) continue;
			const attributes: Record<string, string> = {};
			for (const [name, value] of Object.entries(product.attributes)) if (typeof value === "string") attributes[name] = value;
			const terms = onDemand[sku];
			if (!isRecord(terms)) continue;
			for (const termKey of Object.keys(terms).sort(compareText)) {
				const term = terms[termKey];
				if (!isRecord(term) || !isRecord(term.priceDimensions)) continue;
				for (const rateKey of Object.keys(term.priceDimensions).sort(compareText)) {
					const dimension = term.priceDimensions[rateKey];
					if (!isRecord(dimension) || !isRecord(dimension.pricePerUnit) || typeof dimension.unit !== "string") continue;
					const price = decimal(dimension.pricePerUnit.USD);
					const begin = rangeBound(dimension.beginRange, 0);
					const end = rangeBound(dimension.endRange, Number.POSITIVE_INFINITY);
					if (price === null || Number.isNaN(begin) || Number.isNaN(end)) continue;
					rows.push({
						price_file: path,
						fetched_at: file.fetched_at,
						offer_code: source.offer_code,
						sku,
						rule: ruleOf.get(sku) ?? "(no rule names this SKU)",
						product_family: typeof product.productFamily === "string" ? product.productFamily : "",
						attributes,
						rate_code: typeof dimension.rateCode === "string" ? dimension.rateCode : rateKey,
						unit: dimension.unit,
						price_usd: price,
						begin,
						end,
					});
				}
			}
		}
	}
	return {
		path,
		sha256,
		fetched_at: file.fetched_at,
		rules: { name: file.rules?.name ?? "", version: file.rules?.version ?? 0 },
		region: file.measured?.region ?? "",
		instance_types: [...(file.measured?.instance_types ?? [])],
		rows,
	};
}

/** The price files, newest first: by fetch time, then by path, both in byte order, whatever order they came in. */
export function newestFirst(files: readonly LoadedPriceFile[]): IndexedPriceFile[] {
	return files.map(indexPriceFile).sort((a, b) => compareText(b.fetched_at, a.fetched_at) || compareText(b.path, a.path));
}

export function citationOf(row: PriceRow): Citation {
	return { price_file: row.price_file, sku: row.sku, rate_code: row.rate_code, price_usd: row.price_usd, unit: row.unit, rule: row.rule };
}

/** What a lookup asks for: a predicate on rows, how to choose among the rows of one file that match, and the words for what it is. */
interface Wanted {
	what: string;
	matches: (row: PriceRow) => boolean;
	/** Picks the one row of a file's matches; null with a reason when they cannot be told apart. */
	pick?: (rows: PriceRow[]) => PriceRow | string;
}

/** One price for the whole range of usage: exactly one row, or one price however many rows carry it (the same product filed twice). */
function single(rows: PriceRow[]): PriceRow | string {
	const prices = [...new Set(rows.map((row) => row.price_usd))];
	if (prices.length === 1) return rows[0] as PriceRow;
	return `${rows.length} prices match (${rows.map((row) => row.rate_code).join(", ")}), and none can be chosen over the others`;
}

/** The newest file's row for what is wanted, or why no file has one. */
function lookup(files: readonly IndexedPriceFile[], wanted: Wanted): Lookup {
	for (const file of files) {
		const rows = file.rows.filter(wanted.matches);
		if (rows.length === 0) continue;
		const picked = (wanted.pick ?? single)(rows);
		if (typeof picked === "string") return { found: false, reason: `${wanted.what}: in ${file.path}, ${picked}` };
		return { found: true, row: picked };
	}
	const read = files.length === 0 ? "no price file was given" : `none of the ${files.length} price files read holds one (newest: ${(files[0] as IndexedPriceFile).path})`;
	return { found: false, reason: `${wanted.what}: ${read}` };
}

const inRegion = (row: PriceRow, region: string): boolean => row.attributes.regionCode === region;
const isUnit = (row: PriceRow, ...units: string[]): boolean => units.some((unit) => row.unit.toLowerCase() === unit.toLowerCase());
const fullRange = (row: PriceRow): boolean => row.begin === 0 && row.end === Number.POSITIVE_INFINITY;

/** The On-Demand Linux hourly price of an instance type in a Region: shared tenancy, no pre-installed software, no licence, no capacity reservation. */
export function instanceHourly(files: readonly IndexedPriceFile[], region: string, instanceType: string): Lookup {
	return lookup(files, {
		what: `the On-Demand Linux hourly price of ${instanceType} in ${region}`,
		matches: (row) =>
			row.product_family.startsWith("Compute Instance") &&
			row.attributes.instanceType === instanceType &&
			inRegion(row, region) &&
			row.attributes.operatingSystem === "Linux" &&
			row.attributes.tenancy === "Shared" &&
			row.attributes.preInstalledSw === "NA" &&
			row.attributes.licenseModel === "No License required" &&
			row.attributes.capacitystatus === "Used" &&
			row.attributes.operation === "RunInstances" &&
			isUnit(row, "Hrs") &&
			fullRange(row),
	});
}

/** EBS storage per GB-month of a volume type (gp3, io2) in a Region. */
export function ebsStorage(files: readonly IndexedPriceFile[], region: string, volumeType: string): Lookup {
	return lookup(files, {
		what: `EBS ${volumeType} storage per GB-month in ${region}`,
		matches: (row) =>
			row.product_family === "Storage" && row.attributes.volumeApiName === volumeType && inRegion(row, region) && isUnit(row, "GB-Mo", "GB-month") && fullRange(row),
	});
}

/**
 * EBS provisioned IOPS per IOPS-month of a volume type in a Region, for one
 * of AWS's tiers: group "EBS IOPS" (io2's first tier, and gp3's only one),
 * "EBS IOPS Tier 2" or "EBS IOPS Tier 3".
 */
export function ebsIops(files: readonly IndexedPriceFile[], region: string, volumeType: string, group: "EBS IOPS" | "EBS IOPS Tier 2" | "EBS IOPS Tier 3"): Lookup {
	return lookup(files, {
		what: `EBS ${volumeType} provisioned IOPS (${group}) per IOPS-month in ${region}`,
		matches: (row) =>
			row.product_family === "System Operation" &&
			row.attributes.volumeApiName === volumeType &&
			row.attributes.group === group &&
			inRegion(row, region) &&
			isUnit(row, "IOPS-Mo", "IOPS-month") &&
			fullRange(row),
	});
}

/** EBS provisioned throughput of a volume type in a Region: AWS writes it per GiBps-month (or per MiBps-month). */
export function ebsThroughput(files: readonly IndexedPriceFile[], region: string, volumeType: string): Lookup {
	return lookup(files, {
		what: `EBS ${volumeType} provisioned throughput in ${region}`,
		matches: (row) =>
			row.product_family === "Provisioned Throughput" &&
			row.attributes.volumeApiName === volumeType &&
			row.attributes.group === "EBS Throughput" &&
			inRegion(row, region) &&
			isUnit(row, "GiBps-mo", "MiBps-mo") &&
			fullRange(row),
	});
}

/** MiB/s in one unit of a throughput row's price: 1024 for a price per GiBps-month, 1 for one per MiBps-month. */
export function mibPerThroughputUnit(row: PriceRow): number {
	return row.unit.toLowerCase().startsWith("gibps") ? 1024 : 1;
}

/** The request tiers S3 prices: Tier1 is PUT, COPY, POST and LIST; Tier2 is GET and every other request (HEAD among them). */
export type RequestTier = "Tier1" | "Tier2";

/** S3 Standard's price per request of a tier in a Region. */
export function s3StandardRequest(files: readonly IndexedPriceFile[], region: string, tier: RequestTier): Lookup {
	return lookup(files, {
		what: `the S3 Standard price per ${tier} request in ${region}`,
		matches: (row) =>
			row.product_family === "API Request" &&
			row.attributes.group === `S3-API-${tier}` &&
			new RegExp(`^[A-Z0-9]+-Requests-${tier}$`).test(row.attributes.usagetype ?? "") &&
			inRegion(row, region) &&
			isUnit(row, "Requests") &&
			fullRange(row),
	});
}

/** S3 Express One Zone's price per request of a tier in a Region (groups S3-API-XZ-Tier1 and S3-API-XZ-Tier2). */
export function s3ExpressRequest(files: readonly IndexedPriceFile[], region: string, tier: RequestTier): Lookup {
	return lookup(files, {
		what: `the S3 Express One Zone price per ${tier} request in ${region}`,
		matches: (row) =>
			row.product_family === "API Request" && row.attributes.group === `S3-API-XZ-${tier}` && inRegion(row, region) && isUnit(row, "Requests") && fullRange(row),
	});
}

/** S3 Express One Zone's price per GB of object data uploaded or retrieved in a Region (groups S3-API-XZ-Upload and S3-API-XZ-Retrieval). */
export function s3ExpressData(files: readonly IndexedPriceFile[], region: string, kind: "Upload" | "Retrieval"): Lookup {
	return lookup(files, {
		what: `the S3 Express One Zone price per GB of object ${kind.toLowerCase()} in ${region}`,
		matches: (row) => row.product_family === "API Request" && row.attributes.group === `S3-API-XZ-${kind}` && inRegion(row, region) && isUnit(row, "GB") && fullRange(row),
	});
}

/**
 * The price per GB of data transferred within a Region, between Availability
 * Zones (transferType "IntraRegion", usage type <prefix>-DataTransfer-Regional-Bytes):
 * AWS charges it on each side, out of one zone and into the other.
 */
export function intraRegionTransfer(files: readonly IndexedPriceFile[], region: string): Lookup {
	return lookup(files, {
		what: `the price per GB of data transferred between Availability Zones in ${region}`,
		matches: (row) =>
			row.product_family === "Data Transfer" &&
			row.attributes.transferType === "IntraRegion" &&
			row.attributes.fromRegionCode === region &&
			row.attributes.toRegionCode === region &&
			/^[A-Z0-9]+-DataTransfer-Regional-Bytes$/.test(row.attributes.usagetype ?? "") &&
			isUnit(row, "GB") &&
			fullRange(row),
	});
}

/**
 * The first paid tier of data transferred out of a Region to the internet:
 * of the Region's tiers, the one that begins lowest among those with a price
 * above zero (the first is "beyond the global free tier").
 */
export function internetEgress(files: readonly IndexedPriceFile[], region: string): Lookup {
	return lookup(files, {
		what: `the first paid tier of data transfer out of ${region} to the internet`,
		matches: (row) =>
			row.product_family === "Data Transfer" &&
			row.attributes.transferType === "AWS Outbound" &&
			row.attributes.fromRegionCode === region &&
			row.attributes.toLocation === "External" &&
			/^[A-Z0-9]+-DataTransfer-Out-Bytes$/.test(row.attributes.usagetype ?? "") &&
			isUnit(row, "GB") &&
			row.price_usd > 0,
		pick: (rows) => {
			const lowest = Math.min(...rows.map((row) => row.begin));
			return single(rows.filter((row) => row.begin === lowest));
		},
	});
}

/** Direction words in an Availability Zone ID's Region code, as AWS abbreviates them. */
const DIRECTIONS: Readonly<Record<string, string>> = Object.freeze({
	e: "east",
	w: "west",
	n: "north",
	s: "south",
	c: "central",
	ne: "northeast",
	nw: "northwest",
	se: "southeast",
	sw: "southwest",
});

/**
 * The Region of an Availability Zone ID, such as use2-az3 (us-east-2) or
 * apne1-az4 (ap-northeast-1): the ID's prefix is the Region's two-letter
 * area, its direction abbreviated, and its number. Null when the ID is not of
 * that form.
 */
export function regionOfZoneId(zoneId: string | null | undefined): string | null {
	if (typeof zoneId !== "string") return null;
	const match = /^([a-z]{2})([a-z]{1,2})([0-9]+)-az[0-9]+$/.exec(zoneId);
	if (match === null) return null;
	const direction = DIRECTIONS[match[2] as string];
	if (direction === undefined) return null;
	return `${match[1]}-${direction}-${match[3]}`;
}

/** The home AWS Region hosting LedgerMath's un-suffixed S3 Services (s3_fixtures, s3_scratch, s3_express). */
export const HOME_S3_REGION = "us-east-2";

const HOME_S3_SERVICES: ReadonlySet<string> = new Set(["s3_fixtures", "s3_scratch", "s3_express"]);
const REGIONAL_S3_SERVICE = /^s3_(?:fixtures|scratch|express)_([a-z]{2}_[a-z]+_[0-9]+)$/;

/**
 * The AWS Region of the S3 bucket named by `service`, or null when `service`
 * is not an S3 Service. Home Services (`s3_fixtures`, `s3_scratch`, `s3_express`)
 * live in `us-east-2`; suffixed Services (`s3_fixtures_us_west_2`, etc.) name
 * their bucket's Region with underscores instead of hyphens. When `service` is
 * null, returns `clientRegion`.
 */
export function bucketRegionOf(service: string | null, clientRegion: string | null = null): string | null {
	if (service === null) return clientRegion;
	if (HOME_S3_SERVICES.has(service)) return HOME_S3_REGION;
	const match = REGIONAL_S3_SERVICE.exec(service);
	if (match !== null) return (match[1] as string).replaceAll("_", "-");
	return null;
}
