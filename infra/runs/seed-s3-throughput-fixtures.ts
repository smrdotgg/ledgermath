import { createHash } from "node:crypto";

import { amzDate, encodeUriPath, sha256Hex, signV4 } from "../../scripts/lib/sigv4";
import {
	crc32c,
	fixtureBytesRange,
	fixturesEndpoint,
	S3_THROUGHPUT_LARGE_FIXTURES,
	S3_THROUGHPUT_POOLS,
	s3Checksum,
	s3Crc32cChecksum,
	s3ExpressEndpoint,
	s3ThroughputPoolKeys,
	SCRATCH_PREFIX,
	type LargeFixture,
	type S3ThroughputPool,
} from "./fixtures";

/**
 * Idempotent seeder for large s3_throughput fixtures (64 MiB, 1 GiB, 10 GiB)
 * and 256-key single-prefix / spread-prefix pools in us-east-2 (s3_fixtures
 * and s3_express).
 *
 * Every byte of 64 MiB, 1 GiB, and 10 GiB is generated deterministically from
 * fixtureBytesRange(offset, size) (exact lm_fixture_word(o) = mix64(o ^ seed)
 * across the full [0, object_bytes) range):
 *   - 64 MiB: single PutObject with full-object SHA-256 checksum
 *   - 1 GiB: streaming 64 MiB-part MPU into scratch/seed/1073741824, then
 *     server-side CopyObject to http_get/v1/1073741824 with full-object
 *     SHA-256 checksum, then delete staging key (peak RAM <= 128 MiB)
 *   - 10 GiB: streaming 64 MiB-part MPU (160 parts) directly to
 *     http_get/v1/10737418240 with per-part CRC32C checksums (peak RAM <= 128 MiB)
 *   - S3 Express 10 GiB: 100% server-side Multipart UploadPartCopy (10 x 1 GiB
 *     parts) from fixturesBucket -> expressBucket (zero client data transfer)
 *   - All 4 key pools (256 keys each, 64 MiB + 4 KiB, single_prefix +
 *     spread_prefix): 100% server-side CopyObject within each bucket
 *
 * Runs as an on-demand Lambda in us-east-2 (SeedS3ThroughputFixturesHandler in
 * infra/runs/stack.ts) or directly via scripts/seed-s3-throughput-fixtures.ts.
 */

export interface AwsCredentials {
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
}

export interface ExpressTarget {
	bucket: string;
	zoneId: string;
	region: string;
}

export interface SeedThroughputTarget {
	region: string;
	fixturesBucket: string;
	express?: ExpressTarget | null;
}

export interface SeedThroughputOptions {
	force?: boolean;
	/** Streaming upload part size in bytes (default 64 MiB). */
	uploadPartBytes?: number;
	/** Server-side UploadPartCopy part size in bytes (default 1 GiB). */
	copyPartBytes?: number;
	/** Maximum object size eligible for single-request CopyObject (default 5 GiB). */
	singleCopyMaxBytes?: number;
	/** Concurrent CopyObject workers for pools (default 32). */
	poolConcurrency?: number;
	/** Concurrent UploadPart workers for streaming MPU (default 2 -> <= 128 MiB RAM). */
	uploadConcurrency?: number;
	largeFixtures?: readonly LargeFixture[];
	pools?: readonly S3ThroughputPool[];
}

export interface BucketSeedStats {
	bucket: string;
	created: string[];
	skipped: number;
}

export interface SeedThroughputResult {
	fixtures: BucketSeedStats;
	express: BucketSeedStats | null;
}

type AuthMode = "default" | "iam";

interface ExpectedFixtureIdentity {
	bytes: number;
	sha256: string | null;
	crc32c: string;
}

interface BucketClient {
	bucket: string;
	region: string;
	endpoint: string;
	service: "s3" | "s3express";
	storageClass: "STANDARD" | "EXPRESS_ONEZONE";
	getCredentials: () => Promise<AwsCredentials>;
	/** Caller IAM credentials for operations that refuse S3 Express session auth (CopyObject, UploadPartCopy). */
	iamCredentials: AwsCredentials;
}

const EMPTY_SHA256 = sha256Hex("");
const DEFAULT_UPLOAD_PART_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_COPY_PART_BYTES = 1024 * 1024 * 1024; // 1 GiB (<= 5 GiB S3 limit)
const DEFAULT_SINGLE_COPY_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB S3 CopyObject limit
const META_CRC32C_HEADER = "x-amz-meta-lm-fixture-crc32c";
const META_SHA256_HEADER = "x-amz-meta-lm-fixture-sha256";
const DEFAULT_POOL_CONCURRENCY = 32;
const DEFAULT_UPLOAD_CONCURRENCY = 2;
const MAX_ATTEMPTS = 4;
const SESSION_TTL_MS = 3 * 60 * 1000; // refresh before S3 Express's 5-minute expiry

function xmlTag(xml: string, tag: string): string | null {
	const m = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml);
	return m?.[1] ?? null;
}

function lambdaCredentials(): AwsCredentials {
	const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
	const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
	const sessionToken = process.env.AWS_SESSION_TOKEN;
	if (!accessKeyId || !secretAccessKey) {
		throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set");
	}
	return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

function canonicalQueryOf(params: ReadonlyArray<readonly [string, string]>): string {
	return [...params]
		.sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join("&");
}

async function signedS3Fetch(
	client: BucketClient,
	method: string,
	key: string,
	query: ReadonlyArray<readonly [string, string]>,
	extraHeaders: ReadonlyArray<readonly [string, string]>,
	body: Uint8Array | string | null,
	fetcher: typeof fetch,
	expectXmlResultTag?: string,
	authMode: AuthMode = "default",
): Promise<{ status: number; headers: Headers; text: string }> {
	const host = new URL(client.endpoint).host;
	const canonicalUri = key === "" ? "/" : encodeUriPath(`/${key}`);
	const canonicalQuery = canonicalQueryOf(query);
	const url = `${client.endpoint}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
	const payloadBytes = body === null ? null : typeof body === "string" ? Buffer.from(body, "utf8") : body;
	const payloadSha256 = payloadBytes === null ? EMPTY_SHA256 : createHash("sha256").update(payloadBytes).digest("hex");

	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const useIam = authMode === "iam";
		const creds = useIam ? client.iamCredentials : await client.getCredentials();
		const dateHeader = amzDate(new Date());
		const tokenHeader = !useIam && client.service === "s3express" ? "x-amz-s3session-token" : "x-amz-security-token";
		const headersToSign: Array<readonly [string, string]> = [
			["host", host],
			["x-amz-content-sha256", payloadSha256],
			["x-amz-date", dateHeader],
			...(creds.sessionToken ? ([[tokenHeader, creds.sessionToken]] as const) : []),
			...extraHeaders,
		];
		const signed = signV4({
			method,
			canonicalUri,
			canonicalQuery,
			headers: headersToSign,
			payloadSha256,
			amzDate: dateHeader,
			region: client.region,
			service: client.service,
			accessKeyId: creds.accessKeyId,
			secretAccessKey: creds.secretAccessKey,
		});
		const headers: Record<string, string> = { Authorization: signed.authorization };
		for (const [name, value] of headersToSign) {
			if (name !== "host") headers[name] = value;
		}
		try {
			const response = await fetcher(url, {
				method,
				headers,
				...(payloadBytes !== null ? { body: payloadBytes } : {}),
			});
			const text = method === "HEAD" ? "" : await response.text();
			const ok200Error = response.ok && text.includes("<Error>");
			const missingResult = expectXmlResultTag !== undefined && response.ok && !text.includes(`<${expectXmlResultTag}`);
			const retriable = response.status >= 500 || response.status === 429 || ok200Error || missingResult;
			if (!retriable || attempt === MAX_ATTEMPTS) {
				return { status: response.status, headers: response.headers, text };
			}
		} catch (error) {
			if (attempt === MAX_ATTEMPTS) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, attempt * 250));
	}
	throw new Error(`signedS3Fetch exhausted attempts for ${method} ${client.bucket}/${key}`);
}

/** Opens a ReadWrite session on an S3 Express directory bucket via CreateSession (GET /?session). */
export async function createS3ExpressSession(
	express: ExpressTarget,
	baseCredentials: AwsCredentials,
	fetcher: typeof fetch = fetch,
): Promise<AwsCredentials> {
	const endpoint = s3ExpressEndpoint(express.bucket, express.zoneId, express.region);
	const host = new URL(endpoint).host;
	const dateHeader = amzDate(new Date());
	const headersToSign: Array<readonly [string, string]> = [
		["host", host],
		["x-amz-content-sha256", EMPTY_SHA256],
		["x-amz-create-session-mode", "ReadWrite"],
		["x-amz-date", dateHeader],
		...(baseCredentials.sessionToken ? ([["x-amz-security-token", baseCredentials.sessionToken]] as const) : []),
	];
	const signed = signV4({
		method: "GET",
		canonicalUri: "/",
		canonicalQuery: "session=",
		headers: headersToSign,
		payloadSha256: EMPTY_SHA256,
		amzDate: dateHeader,
		region: express.region,
		service: "s3express",
		accessKeyId: baseCredentials.accessKeyId,
		secretAccessKey: baseCredentials.secretAccessKey,
	});
	const headers: Record<string, string> = { Authorization: signed.authorization };
	for (const [name, value] of headersToSign) {
		if (name !== "host") headers[name] = value;
	}
	const response = await fetcher(`${endpoint}/?session=`, { method: "GET", headers });
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`CreateSession on ${express.bucket} failed: HTTP ${response.status}: ${text.slice(0, 300)}`);
	}
	const accessKeyId = xmlTag(text, "AccessKeyId");
	const secretAccessKey = xmlTag(text, "SecretAccessKey");
	const sessionToken = xmlTag(text, "SessionToken");
	if (!accessKeyId || !secretAccessKey || !sessionToken) {
		throw new Error(`CreateSession on ${express.bucket} returned incomplete credentials XML`);
	}
	return { accessKeyId, secretAccessKey, sessionToken };
}

function makeStandardClient(bucket: string, region: string, credentials: AwsCredentials): BucketClient {
	return {
		bucket,
		region,
		endpoint: fixturesEndpoint(bucket, region),
		service: "s3",
		storageClass: "STANDARD",
		getCredentials: async () => credentials,
		iamCredentials: credentials,
	};
}

function makeExpressClient(express: ExpressTarget, baseCredentials: AwsCredentials, fetcher: typeof fetch): BucketClient {
	let cached: { creds: AwsCredentials; expiresAt: number } | null = null;
	let inFlight: Promise<AwsCredentials> | null = null;
	return {
		bucket: express.bucket,
		region: express.region,
		endpoint: s3ExpressEndpoint(express.bucket, express.zoneId, express.region),
		service: "s3express",
		storageClass: "EXPRESS_ONEZONE",
		iamCredentials: baseCredentials,
		getCredentials: async () => {
			const now = Date.now();
			if (cached !== null && now < cached.expiresAt) return cached.creds;
			if (inFlight === null) {
				inFlight = createS3ExpressSession(express, baseCredentials, fetcher)
					.then((creds) => {
						cached = { creds, expiresAt: Date.now() + SESSION_TTL_MS };
						inFlight = null;
						return creds;
					})
					.catch((err) => {
						inFlight = null;
						throw err;
					});
			}
			return inFlight;
		},
	};
}

function fixtureIdentityHeaders(identity: ExpectedFixtureIdentity): Array<readonly [string, string]> {
	return [
		[META_CRC32C_HEADER, identity.crc32c.toLowerCase()],
		...(identity.sha256 !== null ? ([[META_SHA256_HEADER, identity.sha256.toLowerCase()]] as const) : []),
	];
}

async function headObjectMatches(
	client: BucketClient,
	key: string,
	expected: ExpectedFixtureIdentity,
	fetcher: typeof fetch,
): Promise<boolean> {
	const res = await signedS3Fetch(client, "HEAD", key, [], [["x-amz-checksum-mode", "ENABLED"]], null, fetcher);
	if (res.status === 404 || res.status === 403) return false;
	if (res.status !== 200) {
		throw new Error(`HEAD ${client.bucket}/${key} failed: HTTP ${res.status}`);
	}
	const raw = res.headers.get("content-length");
	if (raw === null || !/^\d+$/.test(raw) || Number(raw) !== expected.bytes) return false;

	const metaCrc = res.headers.get(META_CRC32C_HEADER)?.trim().toLowerCase() ?? null;
	const metaSha = res.headers.get(META_SHA256_HEADER)?.trim().toLowerCase() ?? null;
	const hdrSha = res.headers.get("x-amz-checksum-sha256")?.trim() ?? null;
	const hdrCrc = res.headers.get("x-amz-checksum-crc32c")?.trim() ?? null;

	const expectedCrcHex = expected.crc32c.toLowerCase();
	const expectedCrcB64 = s3Crc32cChecksum(Number.parseInt(expectedCrcHex, 16) >>> 0);
	const expectedShaHex = expected.sha256?.toLowerCase() ?? null;
	const expectedShaB64 = expectedShaHex !== null ? s3Checksum(expectedShaHex) : null;

	// Any present non-composite checksum or deterministic metadata tag that disagrees forces a re-seed.
	if (metaCrc !== null && metaCrc !== expectedCrcHex) return false;
	if (metaSha !== null && (expectedShaHex === null || metaSha !== expectedShaHex)) return false;
	if (hdrSha !== null && !hdrSha.includes("-") && (expectedShaB64 === null || hdrSha !== expectedShaB64)) return false;
	if (hdrCrc !== null && !hdrCrc.includes("-") && hdrCrc !== expectedCrcB64) return false;

	if (expectedShaB64 !== null) {
		const shaHeaderMatches = hdrSha !== null && !hdrSha.includes("-") && hdrSha === expectedShaB64;
		const metaMatches = metaSha === expectedShaHex && (metaCrc === null || metaCrc === expectedCrcHex);
		return shaHeaderMatches || metaMatches;
	}
	const crcHeaderMatches = hdrCrc !== null && !hdrCrc.includes("-") && hdrCrc === expectedCrcB64;
	return crcHeaderMatches || metaCrc === expectedCrcHex;
}

async function putObjectBytes(
	client: BucketClient,
	key: string,
	bytes: Uint8Array,
	identity: ExpectedFixtureIdentity & { sha256: string },
	fetcher: typeof fetch,
): Promise<void> {
	const res = await signedS3Fetch(
		client,
		"PUT",
		key,
		[],
		[
			["content-type", "application/octet-stream"],
			["x-amz-checksum-algorithm", "SHA256"],
			["x-amz-checksum-sha256", s3Checksum(identity.sha256)],
			["x-amz-server-side-encryption", "AES256"],
			["x-amz-storage-class", client.storageClass],
			...fixtureIdentityHeaders(identity),
		],
		bytes,
		fetcher,
	);
	if (res.status < 200 || res.status >= 300) {
		throw new Error(`PutObject ${client.bucket}/${key} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
	}
}

async function deleteObject(client: BucketClient, key: string, fetcher: typeof fetch): Promise<void> {
	const res = await signedS3Fetch(client, "DELETE", key, [], [], null, fetcher);
	if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
		throw new Error(`DeleteObject ${client.bucket}/${key} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
	}
}

async function copyObject(
	dest: BucketClient,
	destKey: string,
	sourceBucket: string,
	sourceKey: string,
	checksumAlgorithm: "SHA256" | "CRC32C" | null,
	identity: ExpectedFixtureIdentity,
	fetcher: typeof fetch,
): Promise<void> {
	const headers: Array<readonly [string, string]> = [
		["x-amz-copy-source", encodeUriPath(`/${sourceBucket}/${sourceKey}`)],
		["x-amz-metadata-directive", "REPLACE"],
		["content-type", "application/octet-stream"],
		["x-amz-server-side-encryption", "AES256"],
		["x-amz-storage-class", dest.storageClass],
		...fixtureIdentityHeaders(identity),
		...(checksumAlgorithm !== null ? ([["x-amz-checksum-algorithm", checksumAlgorithm]] as const) : []),
		// Directory buckets refuse any tagging directive.
		...(dest.service === "s3" ? ([["x-amz-tagging-directive", "REPLACE"]] as const) : []),
	];
	// AWS S3 Express One Zone requires caller IAM credentials (DisableS3ExpressSessionAuth)
	// for CopyObject instead of CreateSession / x-amz-s3session-token.
	const res = await signedS3Fetch(dest, "PUT", destKey, [], headers, null, fetcher, "CopyObjectResult", "iam");
	if (res.status < 200 || res.status >= 300 || !res.text.includes("<CopyObjectResult") || res.text.includes("<Error>")) {
		throw new Error(`CopyObject ${sourceBucket}/${sourceKey} -> ${dest.bucket}/${destKey} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
	}
}

/**
 * Streams a deterministic mix64 Fixture object of `totalBytes` into `client`
 * using Multipart Upload, keeping at most `concurrency` parts in RAM at once.
 */
export async function uploadFixtureMultipart(
	client: BucketClient,
	key: string,
	totalBytes: number,
	partBytes: number,
	checksumAlgorithm: "SHA256" | "CRC32C",
	concurrency: number,
	fetcher: typeof fetch,
	identity?: ExpectedFixtureIdentity,
): Promise<void> {
	const initRes = await signedS3Fetch(
		client,
		"POST",
		key,
		[["uploads", ""]],
		[
			["content-type", "application/octet-stream"],
			["x-amz-checksum-algorithm", checksumAlgorithm],
			["x-amz-server-side-encryption", "AES256"],
			["x-amz-storage-class", client.storageClass],
			...(identity ? fixtureIdentityHeaders(identity) : []),
		],
		null,
		fetcher,
		"InitiateMultipartUploadResult",
	);
	if (initRes.status < 200 || initRes.status >= 300) {
		throw new Error(`CreateMultipartUpload ${client.bucket}/${key} failed: HTTP ${initRes.status}: ${initRes.text.slice(0, 300)}`);
	}
	const uploadId = xmlTag(initRes.text, "UploadId");
	if (!uploadId) throw new Error(`CreateMultipartUpload ${client.bucket}/${key} returned no UploadId`);

	const partCount = Math.ceil(totalBytes / partBytes);
	const completed: Array<{ partNumber: number; etag: string; checksum: string }> = new Array(partCount);
	let nextPart = 0;
	let aborted = false;

	try {
		const worker = async (): Promise<void> => {
			while (!aborted) {
				const idx = nextPart++;
				if (idx >= partCount) return;
				const partNumber = idx + 1;
				const offset = idx * partBytes;
				const len = Math.min(partBytes, totalBytes - offset);
				const data = fixtureBytesRange(offset, len);
				const checksumValue =
					checksumAlgorithm === "CRC32C"
						? s3Crc32cChecksum(crc32c(data))
						: s3Checksum(createHash("sha256").update(data).digest("hex"));
				const checksumHeader = checksumAlgorithm === "CRC32C" ? "x-amz-checksum-crc32c" : "x-amz-checksum-sha256";
				const upRes = await signedS3Fetch(
					client,
					"PUT",
					key,
					[
						["partNumber", String(partNumber)],
						["uploadId", uploadId],
					],
					[[checksumHeader, checksumValue]],
					data,
					fetcher,
				);
				if (upRes.status < 200 || upRes.status >= 300) {
					aborted = true;
					throw new Error(`UploadPart ${partNumber}/${partCount} for ${client.bucket}/${key} failed: HTTP ${upRes.status}: ${upRes.text.slice(0, 300)}`);
				}
				const etag = upRes.headers.get("etag");
				if (!etag) {
					aborted = true;
					throw new Error(`UploadPart ${partNumber} for ${client.bucket}/${key} returned no ETag`);
				}
				completed[idx] = { partNumber, etag, checksum: checksumValue };
			}
		};
		// Wait for all in-flight sibling part requests to settle before calling AbortMultipartUpload.
		const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, partCount) }, () => worker()));
		const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
		if (rejected !== undefined) throw rejected.reason;

		const checksumXmlTag = checksumAlgorithm === "CRC32C" ? "ChecksumCRC32C" : "ChecksumSHA256";
		const partsXml = completed
			.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag><${checksumXmlTag}>${p.checksum}</${checksumXmlTag}></Part>`)
			.join("");
		const completeBody = `<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
		const doneRes = await signedS3Fetch(
			client,
			"POST",
			key,
			[["uploadId", uploadId]],
			[["content-type", "application/xml"]],
			completeBody,
			fetcher,
			"CompleteMultipartUploadResult",
		);
		if (doneRes.status < 200 || doneRes.status >= 300 || doneRes.text.includes("<Error>")) {
			throw new Error(`CompleteMultipartUpload ${client.bucket}/${key} failed: HTTP ${doneRes.status}: ${doneRes.text.slice(0, 300)}`);
		}
	} catch (error) {
		await signedS3Fetch(client, "DELETE", key, [["uploadId", uploadId]], [], null, fetcher).catch(() => undefined);
		throw error;
	}
}

/**
 * Assembles an object >5 GiB (such as 10 GiB) 100% server-side using
 * Multipart UploadPartCopy (`x-amz-copy-source-range`).
 */
export async function copyObjectMultipart(
	dest: BucketClient,
	destKey: string,
	sourceBucket: string,
	sourceKey: string,
	totalBytes: number,
	partBytes: number,
	concurrency: number,
	fetcher: typeof fetch,
	identity?: ExpectedFixtureIdentity,
): Promise<void> {
	const initRes = await signedS3Fetch(
		dest,
		"POST",
		destKey,
		[["uploads", ""]],
		[
			["content-type", "application/octet-stream"],
			["x-amz-checksum-algorithm", "CRC32C"],
			["x-amz-server-side-encryption", "AES256"],
			["x-amz-storage-class", dest.storageClass],
			...(identity ? fixtureIdentityHeaders(identity) : []),
		],
		null,
		fetcher,
		"InitiateMultipartUploadResult",
	);
	if (initRes.status < 200 || initRes.status >= 300) {
		throw new Error(`CreateMultipartUpload (copy) ${dest.bucket}/${destKey} failed: HTTP ${initRes.status}: ${initRes.text.slice(0, 300)}`);
	}
	const uploadId = xmlTag(initRes.text, "UploadId");
	if (!uploadId) throw new Error(`CreateMultipartUpload (copy) ${dest.bucket}/${destKey} returned no UploadId`);

	const partCount = Math.ceil(totalBytes / partBytes);
	const completed: Array<{ partNumber: number; etag: string; checksum: string | null }> = new Array(partCount);
	const copySource = encodeUriPath(`/${sourceBucket}/${sourceKey}`);
	let nextPart = 0;
	let aborted = false;

	try {
		const worker = async (): Promise<void> => {
			while (!aborted) {
				const idx = nextPart++;
				if (idx >= partCount) return;
				const partNumber = idx + 1;
				const start = idx * partBytes;
				const end = Math.min(start + partBytes, totalBytes) - 1;
				// AWS S3 Express One Zone requires caller IAM credentials (DisableS3ExpressSessionAuth)
				// for UploadPartCopy instead of CreateSession / x-amz-s3session-token.
				const copyRes = await signedS3Fetch(
					dest,
					"PUT",
					destKey,
					[
						["partNumber", String(partNumber)],
						["uploadId", uploadId],
					],
					[
						["x-amz-copy-source", copySource],
						["x-amz-copy-source-range", `bytes=${start}-${end}`],
					],
					null,
					fetcher,
					"CopyPartResult",
					"iam",
				);
				if (copyRes.status < 200 || copyRes.status >= 300 || copyRes.text.includes("<Error>")) {
					aborted = true;
					throw new Error(`UploadPartCopy ${partNumber}/${partCount} for ${dest.bucket}/${destKey} failed: HTTP ${copyRes.status}: ${copyRes.text.slice(0, 300)}`);
				}
				const etag = xmlTag(copyRes.text, "ETag");
				if (!etag) {
					aborted = true;
					throw new Error(`UploadPartCopy ${partNumber} for ${dest.bucket}/${destKey} returned no ETag`);
				}
				const checksum = xmlTag(copyRes.text, "ChecksumCRC32C");
				completed[idx] = { partNumber, etag, checksum };
			}
		};
		// Wait for all in-flight sibling part copy requests to settle before calling AbortMultipartUpload.
		const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, partCount) }, () => worker()));
		const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
		if (rejected !== undefined) throw rejected.reason;

		const partsXml = completed
			.map(
				(p) =>
					`<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag>${p.checksum ? `<ChecksumCRC32C>${p.checksum}</ChecksumCRC32C>` : ""}</Part>`,
			)
			.join("");
		const doneRes = await signedS3Fetch(
			dest,
			"POST",
			destKey,
			[["uploadId", uploadId]],
			[["content-type", "application/xml"]],
			`<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`,
			fetcher,
			"CompleteMultipartUploadResult",
		);
		if (doneRes.status < 200 || doneRes.status >= 300 || doneRes.text.includes("<Error>")) {
			throw new Error(`CompleteMultipartUpload (copy) ${dest.bucket}/${destKey} failed: HTTP ${doneRes.status}: ${doneRes.text.slice(0, 300)}`);
		}
	} catch (error) {
		await signedS3Fetch(dest, "DELETE", destKey, [["uploadId", uploadId]], [], null, fetcher).catch(() => undefined);
		throw error;
	}
}

async function seedPoolsInBucket(
	client: BucketClient,
	pools: readonly S3ThroughputPool[],
	force: boolean,
	concurrency: number,
	fetcher: typeof fetch,
	stats: BucketSeedStats,
): Promise<void> {
	for (const pool of pools) {
		const keys = s3ThroughputPoolKeys(pool);
		const identity: ExpectedFixtureIdentity = { bytes: pool.bytes, sha256: pool.sha256, crc32c: pool.crc32c };
		let next = 0;
		const worker = async (): Promise<void> => {
			while (true) {
				const idx = next++;
				if (idx >= keys.length) return;
				const key = keys[idx] as string;
				if (!force && (await headObjectMatches(client, key, identity, fetcher))) {
					stats.skipped++;
					continue;
				}
				await copyObject(client, key, client.bucket, pool.sourceKey, "SHA256", identity, fetcher);
				stats.created.push(key);
			}
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, () => worker()));
	}
}

/**
 * Idempotently seeds large fixtures (64 MiB, 1 GiB, 10 GiB) and all 4 multi-key
 * pools into `fixturesBucket` and (when configured) `express`.
 */
export async function seedS3ThroughputFixtures(
	target: SeedThroughputTarget,
	options: SeedThroughputOptions = {},
	credentials: AwsCredentials = lambdaCredentials(),
	fetcher: typeof fetch = fetch,
): Promise<SeedThroughputResult> {
	const force = options.force ?? false;
	const uploadPartBytes = options.uploadPartBytes ?? DEFAULT_UPLOAD_PART_BYTES;
	const copyPartBytes = options.copyPartBytes ?? DEFAULT_COPY_PART_BYTES;
	const singleCopyMaxBytes = options.singleCopyMaxBytes ?? DEFAULT_SINGLE_COPY_MAX_BYTES;
	const poolConcurrency = options.poolConcurrency ?? DEFAULT_POOL_CONCURRENCY;
	const uploadConcurrency = options.uploadConcurrency ?? DEFAULT_UPLOAD_CONCURRENCY;
	const largeFixtures = options.largeFixtures ?? S3_THROUGHPUT_LARGE_FIXTURES;
	const pools = options.pools ?? S3_THROUGHPUT_POOLS;

	const standard = makeStandardClient(target.fixturesBucket, target.region, credentials);
	const fixturesStats: BucketSeedStats = { bucket: target.fixturesBucket, created: [], skipped: 0 };

	for (const fixture of largeFixtures) {
		const identity: ExpectedFixtureIdentity = { bytes: fixture.bytes, sha256: fixture.sha256, crc32c: fixture.crc32c };
		if (!force && (await headObjectMatches(standard, fixture.key, identity, fetcher))) {
			fixturesStats.skipped++;
			continue;
		}
		if (fixture.bytes <= uploadPartBytes && fixture.sha256 !== null) {
			const data = fixtureBytesRange(0, fixture.bytes);
			await putObjectBytes(standard, fixture.key, data, { ...identity, sha256: fixture.sha256 }, fetcher);
		} else if (fixture.sha256 !== null && fixture.bytes <= singleCopyMaxBytes) {
			// Stream via MPU to scratch/seed/, then CopyObject to create a single-part
			// object with a full-object SHA-256 checksum, then delete the staging key.
			const stagingKey = `${SCRATCH_PREFIX}seed/${fixture.bytes}`;
			await uploadFixtureMultipart(standard, stagingKey, fixture.bytes, uploadPartBytes, "SHA256", uploadConcurrency, fetcher, identity);
			await copyObject(standard, fixture.key, standard.bucket, stagingKey, "SHA256", identity, fetcher);
			await deleteObject(standard, stagingKey, fetcher);
		} else {
			// > 5 GiB (10 GiB): stream directly via MPU with per-part CRC32C checksums.
			await uploadFixtureMultipart(standard, fixture.key, fixture.bytes, uploadPartBytes, "CRC32C", uploadConcurrency, fetcher, identity);
		}
		fixturesStats.created.push(fixture.key);
	}

	await seedPoolsInBucket(standard, pools, force, poolConcurrency, fetcher, fixturesStats);

	let expressStats: BucketSeedStats | null = null;
	if (target.express) {
		const express = makeExpressClient(target.express, credentials, fetcher);
		expressStats = { bucket: target.express.bucket, created: [], skipped: 0 };
		for (const fixture of largeFixtures) {
			const identity: ExpectedFixtureIdentity = { bytes: fixture.bytes, sha256: fixture.sha256, crc32c: fixture.crc32c };
			if (!force && (await headObjectMatches(express, fixture.key, identity, fetcher))) {
				expressStats.skipped++;
				continue;
			}
			if (fixture.bytes <= singleCopyMaxBytes) {
				await copyObject(express, fixture.key, standard.bucket, fixture.key, fixture.sha256 !== null ? "SHA256" : "CRC32C", identity, fetcher);
			} else {
				await copyObjectMultipart(express, fixture.key, standard.bucket, fixture.key, fixture.bytes, copyPartBytes, Math.min(8, poolConcurrency), fetcher, identity);
			}
			expressStats.created.push(fixture.key);
		}
		await seedPoolsInBucket(express, pools, force, poolConcurrency, fetcher, expressStats);
	}

	return { fixtures: fixturesStats, express: expressStats };
}

export interface SeedThroughputEvent {
	force?: boolean;
}

export async function handler(event: SeedThroughputEvent = {}): Promise<SeedThroughputResult> {
	const region = process.env.LEDGERMATH_FIXTURES_REGION || process.env.AWS_REGION || "us-east-2";
	const fixturesBucket = process.env.LEDGERMATH_FIXTURES_BUCKET;
	if (!fixturesBucket) throw new Error("LEDGERMATH_FIXTURES_BUCKET is not set");
	const expressBucket = process.env.LEDGERMATH_S3EXPRESS_BUCKET || null;
	const expressZoneId = process.env.LEDGERMATH_S3EXPRESS_ZONE_ID || null;
	const express: ExpressTarget | null =
		expressBucket && expressZoneId ? { bucket: expressBucket, zoneId: expressZoneId, region } : null;
	const result = await seedS3ThroughputFixtures({ region, fixturesBucket, express }, { force: event?.force === true });
	console.log(
		JSON.stringify({
			message: "seeded s3_throughput fixtures",
			fixturesCreated: result.fixtures.created.length,
			fixturesSkipped: result.fixtures.skipped,
			expressCreated: result.express?.created.length ?? 0,
			expressSkipped: result.express?.skipped ?? 0,
		}),
	);
	return result;
}
