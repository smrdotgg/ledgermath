import { amzDate, encodeUriPath, sha256Hex, signV4 } from "../../scripts/lib/sigv4";
import { AGED_POOL_SIZE, AGED_PREFIX, AGED_SLOTS, fixturesEndpoint, HTTP_GET_FIXTURES } from "./fixtures";

/**
 * Weekly seeder for aged read-once S3 objects (infra/runs/stack.ts).
 *
 * Runs every Friday at 00:05 UTC, 2 days before Sunday's c8gn.8xlarge aged
 * http_get runs across all 7 fixture buckets. Copies each fixtures bucket's
 * 4 KiB Fixture (http_get/v1/4096) into
 * http_get/v1/aged/4096/<YYYY-MM-DD>/<slot>/<0000..0050> within that same
 * bucket (server-side CopyObject signed with scripts/lib/sigv4.ts, zero
 * cross-region transfer, full-object SHA-256 checksum). Each object then sits
 * untouched for `aged_days` (2) days in a private bucket only the LedgerMath
 * box role can read, is fetched once by http_get on Sunday, and expires via S3
 * Lifecycle after 5 days.
 */

export interface AgedBucketTarget {
	region: string;
	bucket: string;
}

export interface SeedEvent {
	/** Optional UTC date YYYY-MM-DD to seed instead of today's UTC date. */
	date?: string;
}

export interface SeedResult {
	date: string;
	buckets: Array<{ region: string; bucket: string; copied: number }>;
	totalCopied: number;
}

export interface AwsCredentials {
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_KEY = HTTP_GET_FIXTURES[0]!.key;
const EMPTY_SHA256 = sha256Hex("");
const CONCURRENCY = 32;
const MAX_ATTEMPTS = 3;

/** Weekly UTC schedule for seeding aged read-once S3 objects (Fridays at 00:05 UTC, 2 days before Sunday aged runs). */
export const SEED_AGED_SCHEDULE = "cron(5 0 ? * FRI *)";

/** Today's UTC date as YYYY-MM-DD. */
export function utcDate(now: Date = new Date()): string {
	return now.toISOString().slice(0, 10);
}

/** Every object key seeded for one UTC date. */
export function agedObjectKeys(date: string, slots: readonly string[] = AGED_SLOTS, count: number = AGED_POOL_SIZE): string[] {
	if (!DATE_RE.test(date)) throw new Error(`date must be YYYY-MM-DD, got ${JSON.stringify(date)}`);
	const keys: string[] = [];
	for (const slot of slots) {
		for (let i = 0; i < count; i++) {
			keys.push(`${AGED_PREFIX}/${date}/${slot}/${String(i).padStart(4, "0")}`);
		}
	}
	return keys;
}

export function parseAgedBuckets(raw: string | undefined): AgedBucketTarget[] {
	if (!raw) throw new Error("LEDGERMATH_AGED_BUCKETS is not set");
	const parsed = JSON.parse(raw) as unknown;
	if (!Array.isArray(parsed) || parsed.length === 0) {
		throw new Error("LEDGERMATH_AGED_BUCKETS must be a non-empty JSON array of { region, bucket }");
	}
	return parsed.map((entry, index) => {
		if (typeof entry !== "object" || entry === null) throw new Error(`LEDGERMATH_AGED_BUCKETS[${index}] must be an object`);
		const { region, bucket } = entry as Record<string, unknown>;
		if (typeof region !== "string" || !region) throw new Error(`LEDGERMATH_AGED_BUCKETS[${index}].region must be a non-empty string`);
		if (typeof bucket !== "string" || !bucket) throw new Error(`LEDGERMATH_AGED_BUCKETS[${index}].bucket must be a non-empty string`);
		return { region, bucket };
	});
}

function lambdaCredentials(): AwsCredentials {
	const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
	const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
	const sessionToken = process.env.AWS_SESSION_TOKEN;
	if (!accessKeyId || !secretAccessKey) {
		throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set in the Lambda environment");
	}
	return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

export async function copyAgedObject(
	target: AgedBucketTarget,
	key: string,
	seededAtIso: string,
	credentials: AwsCredentials,
	fetcher: typeof fetch = fetch,
): Promise<void> {
	const endpoint = fixturesEndpoint(target.bucket, target.region);
	const host = new URL(endpoint).host;
	const canonicalUri = encodeUriPath(`/${key}`);
	const copySource = encodeUriPath(`/${target.bucket}/${SOURCE_KEY}`);

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const dateHeader = amzDate(new Date());
		const headersToSign: Array<readonly [string, string]> = [
			["host", host],
			["x-amz-checksum-algorithm", "SHA256"],
			["x-amz-content-sha256", EMPTY_SHA256],
			["x-amz-copy-source", copySource],
			["x-amz-date", dateHeader],
			["x-amz-meta-ledgermath-seeded-at", seededAtIso],
			["x-amz-metadata-directive", "REPLACE"],
			["x-amz-server-side-encryption", "AES256"],
			["x-amz-storage-class", "STANDARD"],
			...(credentials.sessionToken ? ([["x-amz-security-token", credentials.sessionToken]] as const) : []),
		];
		const signed = signV4({
			method: "PUT",
			canonicalUri,
			canonicalQuery: "",
			headers: headersToSign,
			payloadSha256: EMPTY_SHA256,
			amzDate: dateHeader,
			region: target.region,
			service: "s3",
			accessKeyId: credentials.accessKeyId,
			secretAccessKey: credentials.secretAccessKey,
		});
		const headers: Record<string, string> = { Authorization: signed.authorization };
		for (const [name, value] of headersToSign) {
			if (name !== "host") headers[name] = value;
		}
		try {
			const response = await fetcher(`${endpoint}${canonicalUri}`, { method: "PUT", headers });
			const body = await response.text();
			// S3 CopyObject can return HTTP 200 with an <Error> body on transient internal errors.
			if (response.ok && body.includes("<CopyObjectResult") && !body.includes("<Error>")) return;
			const retriable = response.status >= 500 || response.status === 429 || (response.ok && body.includes("<Error>"));
			if (!retriable || attempt === MAX_ATTEMPTS) {
				throw new Error(`CopyObject ${target.bucket}/${key} (${target.region}) failed: HTTP ${response.status}: ${body.slice(0, 300)}`);
			}
		} catch (error) {
			if (attempt === MAX_ATTEMPTS) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, attempt * 250));
	}
}

export async function seedBucket(
	target: AgedBucketTarget,
	date: string,
	seededAtIso: string,
	credentials: AwsCredentials = lambdaCredentials(),
	fetcher: typeof fetch = fetch,
): Promise<{ region: string; bucket: string; copied: number }> {
	const keys = agedObjectKeys(date);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (true) {
			const idx = next++;
			if (idx >= keys.length) return;
			await copyAgedObject(target, keys[idx]!, seededAtIso, credentials, fetcher);
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, keys.length) }, () => worker()));
	return { region: target.region, bucket: target.bucket, copied: keys.length };
}

export async function handler(event: SeedEvent = {}): Promise<SeedResult> {
	const now = new Date();
	const date = event?.date ?? utcDate(now);
	if (!DATE_RE.test(date)) throw new Error(`event.date must be YYYY-MM-DD, got ${JSON.stringify(date)}`);
	const targets = parseAgedBuckets(process.env.LEDGERMATH_AGED_BUCKETS);
	const seededAtIso = now.toISOString();
	const credentials = lambdaCredentials();
	const buckets = await Promise.all(targets.map((target) => seedBucket(target, date, seededAtIso, credentials)));
	const totalCopied = buckets.reduce((sum, item) => sum + item.copied, 0);
	const result: SeedResult = { date, buckets, totalCopied };
	console.log(JSON.stringify({ message: "seeded aged S3 fixture objects", ...result }));
	return result;
}
