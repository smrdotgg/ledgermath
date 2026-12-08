/**
 * The s3_fixtures Service: the private bucket http_get reads, the objects in
 * it, and the role whose short-lived keys may read them and nothing else.
 * infra/runs/stack.ts makes them from this file; tests/fixtures-stage.test.ts
 * checks it.
 *
 * The objects are the first N bytes of the Fixture pattern of
 * benchmarks/harness/c/lm_fixture.h (the 64-bit little-endian word at byte
 * offset o is mix64(o ^ 0x8d6d2f9d5f9d1b37)), the pattern runner/fixture.c
 * writes to disk. http_get checks every body it receives against the same
 * pattern and against the x-amz-checksum-sha256 S3 returns, so each object
 * must have a full-object SHA-256 checksum. A deploy gives it one in two
 * steps: the bytes go to the Runs bucket as a content-addressed blob
 * (blobs/sha256/<hex>), then S3 copies that blob into the fixtures bucket with
 * CopyObject and the SHA256 checksum algorithm. A copy is one object in a
 * single part whatever the source was, and its checksum is computed over the
 * whole object. Uploading straight into the fixtures bucket would not do: the
 * provider uploads anything over 5 MiB in parts, and a SHA-256 checksum of a
 * multipart object is a checksum of the parts' checksums.
 *
 * Plain data and node: built-ins only, so tests and the launch Lambda can
 * import it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { PolicyDocument } from "./github-role";

/** The name a schedule entry gives this Service: "service": "s3_fixtures". */
export const S3_FIXTURES = "s3_fixtures";
/** The fixtures bucket's scratch/ prefix, written by http_put: keys that write, read and delete there alone. */
export const S3_SCRATCH = "s3_scratch";
/** The stage's S3 Express One Zone directory bucket, holding copies of HTTP_GET_FIXTURES and a scratch/ prefix. */
export const S3_EXPRESS = "s3_express";
/** A peer box in the target's own zone. */
export const NET_PEER_SAME_AZ = "net_peer_same_az";
/** A peer box in the schedule's peer_zone. */
export const NET_PEER_CROSS_AZ = "net_peer_cross_az";
/** EC2's API, with keys that may read spot prices and instance type offerings. */
export const EC2_API = "ec2_api";

/** Where http_put writes, in the fixtures bucket and the directory bucket alike. A lifecycle rule empties it in the fixtures bucket. */
export const SCRATCH_PREFIX = "scratch/";

/** Remote AWS Regions where cross-region S3 fixture buckets are provisioned alongside us-east-2. */
export const REMOTE_S3_REGIONS = [
	"us-east-1",
	"us-west-2",
	"eu-west-1",
	"eu-central-1",
	"ap-northeast-1",
	"ap-southeast-1",
] as const;
export type RemoteS3Region = (typeof REMOTE_S3_REGIONS)[number];

/** Every AWS Region participating in the 7x7 S3 mesh (primary us-east-2 + all 6 remote Regions). */
export const ALL_S3_REGIONS = ["us-east-2", ...REMOTE_S3_REGIONS] as const;
export type AllS3Region = (typeof ALL_S3_REGIONS)[number];

/**
 * The aged read-once objects prefix: http_get/v1/aged/4096/<YYYY-MM-DD>/<slot>/<0000..0050>.
 * Each slot is scoped by source region, connection mode, and 6-hour UTC round
 * (<source_region>-<connection>-r<0..3>) so no two Regions or rounds ever read
 * the same aged object. Seeded once per day by infra/runs/seed-aged-s3.ts, left
 * untouched for aged_days (2) days, read once per slot by http_get, and expired
 * by S3 Lifecycle after AGED_EXPIRY_DAYS.
 */
export const AGED_PREFIX = "http_get/v1/aged/4096";
export const AGED_EXPIRY_DAYS = 5;
export const AGED_POOL_SIZE = 51;
export const AGED_SLOTS: readonly string[] = ALL_S3_REGIONS.flatMap((sourceRegion) =>
	(["reused", "new"] as const).flatMap((connection) =>
		([0, 1, 2, 3] as const).map((round) => `${sourceRegion}-${connection}-r${round}`),
	),
);

/** The schedule Service name for a remote Region's S3 fixtures bucket, e.g. s3_fixtures_eu_west_1. */
export function remoteS3ServiceName(region: RemoteS3Region): `s3_fixtures_${string}` {
	return `s3_fixtures_${region.replaceAll("-", "_")}`;
}

/** The environment variable carrying a remote Region's S3 fixtures endpoint in user-data, e.g. LEDGERMATH_FIXTURES_EU_WEST_1_ENDPOINT. */
export function remoteS3EndpointEnvVar(region: RemoteS3Region): string {
	return `LEDGERMATH_FIXTURES_${region.replaceAll("-", "_").toUpperCase()}_ENDPOINT`;
}

export const REMOTE_S3_SERVICES = [
	"s3_fixtures_us_east_1",
	"s3_fixtures_us_west_2",
	"s3_fixtures_eu_west_1",
	"s3_fixtures_eu_central_1",
	"s3_fixtures_ap_northeast_1",
	"s3_fixtures_ap_southeast_1",
] as const;
export type RemoteS3Service = (typeof REMOTE_S3_SERVICES)[number];

export const REMOTE_EC2_SERVICES = [
	"ec2_api_us_east_1",
	"ec2_api_us_west_2",
	"ec2_api_eu_west_1",
	"ec2_api_eu_central_1",
	"ec2_api_ap_northeast_1",
	"ec2_api_ap_southeast_1",
] as const;
export type RemoteEc2Service = (typeof REMOTE_EC2_SERVICES)[number];

export interface Fixture {
	/** The object's key in the fixtures bucket. */
	key: string;
	bytes: number;
	/** The SHA-256 of its bytes, in hex: the digests benchmarks/http_get/README.md lists. */
	sha256: string;
}

/**
 * The objects http_get's parameter sets name (LM_PARAM_KEY). A new pattern or
 * size gets a new key; an object is never overwritten with other bytes.
 */
export const HTTP_GET_FIXTURES: readonly Fixture[] = [
	{ key: "http_get/v1/4096", bytes: 4096, sha256: "72f840c3ae501f19c3083101c1e79c84b13fae0289077549d73b4647c253ef8c" },
	{ key: "http_get/v1/131072", bytes: 131072, sha256: "e9266ae7ba4f7463ec9b3f791b16bce95986f77566d995298bae7be5cf22fa38" },
	{ key: "http_get/v1/16777216", bytes: 16777216, sha256: "59ab84d1e9ac682e4d54c3b0cb8c06bf3a8b56734fa8178d70751210d5e61de3" },
];

/** The key pool's base key and size: http_get's key_pool_size set reads <base>/0000 to <base>/0063. */
export const HTTP_GET_POOL = { key: "http_get/v1/pool/4096", size: 64 } as const;

/**
 * The key pool: 64 distinct objects of the same 4096 bytes, so a Run of
 * key_pool_size 64 asks S3 for objects it has not just served. Each is a copy
 * of the one blob of http_get/v1/4096: the deploy uploads nothing new for them.
 */
export const HTTP_GET_POOL_FIXTURES: readonly Fixture[] = Array.from({ length: HTTP_GET_POOL.size }, (_, index) => ({
	key: `${HTTP_GET_POOL.key}/${String(index).padStart(4, "0")}`,
	bytes: 4096,
	sha256: (HTTP_GET_FIXTURES[0] as Fixture).sha256,
}));

/** What the s3_fixtures Service's keys read: the Fixtures and the key pool. */
export const READER_FIXTURES: readonly Fixture[] = [...HTTP_GET_FIXTURES, ...HTTP_GET_POOL_FIXTURES];

/** The objects of the directory bucket, under the same keys: copies of the same blobs. */
export const S3_EXPRESS_FIXTURES: readonly Fixture[] = HTTP_GET_FIXTURES;

export interface LargeFixture {
	/** The object's key in the fixtures bucket and S3 Express directory bucket. */
	key: string;
	bytes: number;
	/** Full-object SHA-256 hex digest when verified as a single-part object; null for multipart-only objects (>5 GiB). */
	sha256: string | null;
	/** Full-object Castagnoli CRC32C (8 lower-case hex digits) of the deterministic mix64 Fixture bytes [0, bytes). */
	crc32c: string;
}

/**
 * Large deterministic mix64 fixtures for s3_throughput (64 MiB, 1 GiB, 10 GiB)
 * in us-east-2 (s3_fixtures and s3_express). Every 8-byte little-endian word at
 * byte offset o in [0, bytes) is lm_fixture_word(o) = mix64(o ^ 0x8d6d2f9d5f9d1b37),
 * matching benchmarks/harness/c/lm_fixture.h. Seeded server-side in AWS by
 * infra/runs/seed-s3-throughput-fixtures.ts without holding 10 GiB in RAM or
 * uploading 10 GiB from a developer machine.
 */
export const S3_THROUGHPUT_LARGE_FIXTURES: readonly LargeFixture[] = [
	{
		key: "http_get/v1/67108864",
		bytes: 67_108_864,
		sha256: "252d74d0116741f7e349c17fd63dd3a300181c58981c60a057ac3639fe564617",
		crc32c: "e53efafd",
	},
	{
		key: "http_get/v1/1073741824",
		bytes: 1_073_741_824,
		sha256: "4e9361644c697aec9c7cde335919223c737c89e7c4527c9cdd4f3c841ea7446c",
		crc32c: "ea860fa3",
	},
	{
		key: "http_get/v1/10737418240",
		bytes: 10_737_418_240,
		sha256: null,
		crc32c: "ae269e45",
	},
];

export type S3ThroughputPoolMode = "single_prefix" | "spread_prefix";

export interface S3ThroughputPool {
	name: string;
	mode: S3ThroughputPoolMode;
	/** Base key passed as LM_PARAM_KEY to s3_throughput. */
	baseKey: string;
	/** Source fixture key in the same bucket for fast server-side CopyObject. */
	sourceKey: string;
	bytes: number;
	size: number;
	crc32c: string;
	sha256: string;
}

/** Shared path segment for s3_throughput multi-key pools (under single prefix or 00..ff spread prefixes). */
export const S3_THROUGHPUT_POOL_PREFIX = "s3_throughput/v1/pool";
export const S3_THROUGHPUT_POOL_SIZE = 256;

/**
 * Multi-key 64 MiB, 16 MiB, and 4 KiB pools in us-east-2 (s3_fixtures and s3_express):
 *   - single_prefix: 256 objects under one prefix (<baseKey>/000 .. <baseKey>/255)
 *   - spread_prefix: 256 objects across 256 leading hex prefixes (00/<baseKey> .. ff/<baseKey>)
 * All copies are made server-side inside S3 from http_get/v1/67108864,
 * http_get/v1/16777216, and http_get/v1/4096.
 */
export const S3_THROUGHPUT_POOLS: readonly S3ThroughputPool[] = [
	{
		name: "single_64m",
		mode: "single_prefix",
		baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/single/67108864`,
		sourceKey: "http_get/v1/67108864",
		bytes: 67_108_864,
		size: S3_THROUGHPUT_POOL_SIZE,
		crc32c: "e53efafd",
		sha256: "252d74d0116741f7e349c17fd63dd3a300181c58981c60a057ac3639fe564617",
	},
	{
		name: "spread_64m",
		mode: "spread_prefix",
		baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/67108864`,
		sourceKey: "http_get/v1/67108864",
		bytes: 67_108_864,
		size: S3_THROUGHPUT_POOL_SIZE,
		crc32c: "e53efafd",
		sha256: "252d74d0116741f7e349c17fd63dd3a300181c58981c60a057ac3639fe564617",
	},
	{
		name: "spread_16m",
		mode: "spread_prefix",
		baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/16777216`,
		sourceKey: "http_get/v1/16777216",
		bytes: 16_777_216,
		size: S3_THROUGHPUT_POOL_SIZE,
		crc32c: "72db7510",
		sha256: (HTTP_GET_FIXTURES[2] as Fixture).sha256,
	},
	{
		name: "single_4k",
		mode: "single_prefix",
		baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/single/4096`,
		sourceKey: "http_get/v1/4096",
		bytes: 4_096,
		size: S3_THROUGHPUT_POOL_SIZE,
		crc32c: "4b209ed3",
		sha256: (HTTP_GET_FIXTURES[0] as Fixture).sha256,
	},
	{
		name: "spread_4k",
		mode: "spread_prefix",
		baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/4096`,
		sourceKey: "http_get/v1/4096",
		bytes: 4_096,
		size: S3_THROUGHPUT_POOL_SIZE,
		crc32c: "4b209ed3",
		sha256: (HTTP_GET_FIXTURES[0] as Fixture).sha256,
	},
];

/** Formats one object key in an s3_throughput key pool. */
export function s3ThroughputPoolKey(mode: S3ThroughputPoolMode, baseKey: string, index: number): string {
	if (!Number.isInteger(index) || index < 0) throw new Error(`pool index must be a non-negative integer, got ${index}`);
	if (mode === "spread_prefix") {
		if (index >= 256) throw new Error(`spread_prefix index must be 0..255, got ${index}`);
		return `${index.toString(16).padStart(2, "0")}/${baseKey}`;
	}
	return `${baseKey}/${String(index).padStart(3, "0")}`;
}

/** Every object key in an s3_throughput key pool, in index order. */
export function s3ThroughputPoolKeys(pool: Pick<S3ThroughputPool, "mode" | "baseKey" | "size">): string[] {
	return Array.from({ length: pool.size }, (_, index) => s3ThroughputPoolKey(pool.mode, pool.baseKey, index));
}

const MASK = (1n << 64n) - 1n;
const SEED = 0x8d6d2f9d5f9d1b37n;

/** Reference 64-bit SplitMix64 word at byte `offset`, matching lm_fixture_word(offset) in lm_fixture.h. */
export function fixtureWord(offset: bigint): bigint {
	let x = (offset ^ SEED) & MASK;
	x ^= x >> 30n;
	x = (x * 0xbf58476d1ce4e5b9n) & MASK;
	x ^= x >> 27n;
	x = (x * 0x94d049bb133111ebn) & MASK;
	x ^= x >> 31n;
	return x;
}

/**
 * Fast 32-bit unsigned multiplication of two 64-bit integers (hi/lo pairs) for
 * SplitMix64 without BigInt allocations: exact match with mix64(BigInt) across
 * the full 64-bit offset space [0, 2^53).
 */
function mul64LoHi(aLo: number, aHi: number, bLo: number, bHi: number): [number, number] {
	const a00 = aLo & 0xffff;
	const a16 = aLo >>> 16;
	const b00 = bLo & 0xffff;
	const b16 = bLo >>> 16;

	const p00 = Math.imul(a00, b00) >>> 0;
	const p01 = Math.imul(a00, b16) >>> 0;
	const p10 = Math.imul(a16, b00) >>> 0;
	const p11 = Math.imul(a16, b16) >>> 0;

	const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
	const lo = ((p00 & 0xffff) | (mid << 16)) >>> 0;
	const carry = (mid >>> 16) + (p01 >>> 16) + (p10 >>> 16) + p11;
	const hi = (carry + Math.imul(aLo, bHi) + Math.imul(aHi, bLo)) >>> 0;
	return [lo, hi];
}

const SEED_LO = 0x5f9d1b37;
const SEED_HI = 0x8d6d2f9d;
const M1_LO = 0x1ce4e5b9;
const M1_HI = 0xbf58476d;
const M2_LO = 0x133111eb;
const M2_HI = 0x94d049bb;

/**
 * Generates `size` deterministic Fixture bytes starting at 8-byte-aligned byte
 * `offset` (up to 2^53 - 8). Every 64-bit little-endian word at byte offset o
 * is mix64(o ^ 0x8d6d2f9d5f9d1b37), identical to benchmarks/harness/c/lm_fixture.h.
 */
export function fixtureBytesRange(offset: number, size: number): Uint8Array {
	if (!Number.isSafeInteger(offset) || offset < 0 || offset % 8 !== 0) {
		throw new Error(`offset must be a non-negative multiple of 8, got ${offset}`);
	}
	if (!Number.isSafeInteger(size) || size < 0) {
		throw new Error(`size must be a non-negative safe integer, got ${size}`);
	}
	const words = Math.ceil(size / 8);
	const buffer = new ArrayBuffer(words * 8);
	const out = new Uint32Array(buffer);
	let curLo = (offset % 0x100000000) >>> 0;
	let curHi = Math.floor(offset / 0x100000000) >>> 0;
	for (let w = 0; w < words; w++) {
		let lo = (curLo ^ SEED_LO) >>> 0;
		let hi = (curHi ^ SEED_HI) >>> 0;
		// x ^= x >> 30
		lo = (lo ^ ((lo >>> 30) | (hi << 2))) >>> 0;
		hi = (hi ^ (hi >>> 30)) >>> 0;
		// x *= 0xbf58476d1ce4e5b9
		[lo, hi] = mul64LoHi(lo, hi, M1_LO, M1_HI);
		// x ^= x >> 27
		lo = (lo ^ ((lo >>> 27) | (hi << 5))) >>> 0;
		hi = (hi ^ (hi >>> 27)) >>> 0;
		// x *= 0x94d049bb133111eb
		[lo, hi] = mul64LoHi(lo, hi, M2_LO, M2_HI);
		// x ^= x >> 31
		lo = (lo ^ ((lo >>> 31) | (hi << 1))) >>> 0;
		hi = (hi ^ (hi >>> 31)) >>> 0;
		// Little-endian uint64 = [lo, hi] on little-endian hosts (DataView fallback if big-endian).
		out[w * 2] = lo;
		out[w * 2 + 1] = hi;
		const nextLo = (curLo + 8) >>> 0;
		if (nextLo < curLo) curHi = (curHi + 1) >>> 0;
		curLo = nextLo;
	}
	return new Uint8Array(buffer, 0, size);
}

/** The first `size` bytes of the Fixture pattern. */
export function fixtureBytes(size: number): Uint8Array {
	return fixtureBytesRange(0, size);
}

const CRC32C_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0x82f63b78 ^ (c >>> 1)) >>> 0 : c >>> 1;
		table[i] = c;
	}
	return table;
})();

/** Castagnoli CRC32C (unsigned 32-bit integer). Pass previous CRC as `prev` for incremental updates. */
export function crc32c(bytes: Uint8Array, prev = 0): number {
	let c = (prev ^ 0xffffffff) >>> 0;
	for (let i = 0; i < bytes.length; i++) {
		c = ((CRC32C_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8)) >>> 0;
	}
	return (c ^ 0xffffffff) >>> 0;
}

/** Castagnoli CRC32C formatted as S3's base64 x-amz-checksum-crc32c (4 big-endian bytes). */
export function s3Crc32cChecksum(crc: number): string {
	const buf = Buffer.alloc(4);
	buf.writeUInt32BE(crc >>> 0, 0);
	return buf.toString("base64");
}

/** The digest as S3 returns it in x-amz-checksum-sha256: base64. */
export function s3Checksum(sha256Hex: string): string {
	return Buffer.from(sha256Hex, "hex").toString("base64");
}

export interface FixtureFile extends Fixture {
	/** A local file holding the bytes, for the deploy to upload. */
	path: string;
	/** Where the bytes are kept in the Runs bucket, by their hash. */
	blobKey: string;
}

/**
 * Writes each Fixture's bytes to DIRECTORY/<sha256>, unless a file of that
 * name already holds them, and returns where. Throws if the bytes made here
 * do not have the digest the list gives: the deploy then stops before
 * anything is uploaded.
 */
export function writeFixtureFiles(directory: string, fixtures: readonly Fixture[] = HTTP_GET_FIXTURES): FixtureFile[] {
	mkdirSync(directory, { recursive: true });
	return fixtures.map((fixture) => {
		const path = join(directory, fixture.sha256);
		const held = existsSync(path) ? createHash("sha256").update(new Uint8Array(readFileSync(path))).digest("hex") : null;
		if (held !== fixture.sha256) {
			const bytes = fixtureBytes(fixture.bytes);
			const made = createHash("sha256").update(bytes).digest("hex");
			if (made !== fixture.sha256) {
				throw new Error(`the Fixture ${fixture.key} made here has sha256 ${made}; ${fixture.sha256} was expected`);
			}
			writeFileSync(`${path}.partial`, bytes);
			renameSync(`${path}.partial`, path);
		}
		return { ...fixture, path, blobKey: `blobs/sha256/${fixture.sha256}` };
	});
}

/**
 * The endpoint http_get is given as LM_SERVICE_ENDPOINT: virtual-hosted
 * style, so the bucket is the host's first label. S3's certificate,
 * *.s3.<region>.amazonaws.com, covers one label, so a name with a dot would
 * fail verification.
 */
export function fixturesEndpoint(bucket: string, region: string): string {
	if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
		throw new Error(`the fixtures bucket's name must be one DNS label without dots, got ${JSON.stringify(bucket)}`);
	}
	if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(region)) throw new Error(`not a Region: ${JSON.stringify(region)}`);
	return `https://${bucket}.s3.${region}.amazonaws.com`;
}

/** Who may assume the fixtures reader role: the box's instance role, and nothing else. */
export function fixturesReaderTrustPolicy(boxRoleArn: string): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [{ Effect: "Allow", Principal: { AWS: boxRoleArn }, Action: ["sts:AssumeRole"] }],
	};
}

/**
 * Bucket policy statement for FixturesBucket, which supports NotAction and
 * NotResource to scope plaintext HTTP strictly to deterministic fixture GETs
 * traversing the default VPC's S3 Gateway Endpoint.
 */
export interface FixturesBucketPolicyStatement {
	Sid: string;
	Effect: "Deny";
	Principal: "*";
	Action?: string | string[];
	NotAction?: string | string[];
	Resource?: string | string[];
	NotResource?: string | string[];
	Condition: Record<string, Record<string, string>>;
}

export interface FixturesBucketPolicyDocument {
	Version: "2012-10-17";
	Statement: FixturesBucketPolicyStatement[];
}

/**
 * Bucket policy for FixturesBucket: denies plaintext HTTP (`aws:SecureTransport`
 * == "false") on all actions and resources EXCEPT when the request traverses
 * `s3VpcEndpointId` for:
 *   1. `s3:GetObject` on `<bucket>/http_get/*` (excluding aged keys), or
 *   2. `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`, and
 *      `s3:ListMultipartUploadParts` on `<bucket>/scratch/*`.
 * Keeps HTTPS strictly enforced everywhere else (outside `s3VpcEndpointId`,
 * on `aged/*`, on `http_get/*` writes, on `scratch/*` reads, and on all other
 * actions or paths).
 */
export function fixturesBucketPolicy(fixturesBucketArn: string, s3VpcEndpointId: string): FixturesBucketPolicyDocument {
	const scratchHttpActions = [
		"s3:PutObject",
		"s3:DeleteObject",
		"s3:AbortMultipartUpload",
		"s3:ListMultipartUploadParts",
	];
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Sid: "DenyInsecureOutsideVpcEndpoint",
				Effect: "Deny",
				Principal: "*",
				Action: "s3:*",
				Resource: [fixturesBucketArn, `${fixturesBucketArn}/*`],
				Condition: {
					Bool: { "aws:SecureTransport": "false" },
					StringNotEqualsIfExists: { "aws:SourceVpce": s3VpcEndpointId },
				},
			},
			{
				Sid: "DenyInsecureDisallowedActions",
				Effect: "Deny",
				Principal: "*",
				NotAction: ["s3:GetObject", ...scratchHttpActions],
				Resource: [fixturesBucketArn, `${fixturesBucketArn}/*`],
				Condition: {
					Bool: { "aws:SecureTransport": "false" },
				},
			},
			{
				Sid: "DenyInsecureNonFixtureGetObject",
				Effect: "Deny",
				Principal: "*",
				Action: "s3:GetObject",
				NotResource: `${fixturesBucketArn}/http_get/*`,
				Condition: {
					Bool: { "aws:SecureTransport": "false" },
				},
			},
			{
				Sid: "DenyInsecureAgedGetObject",
				Effect: "Deny",
				Principal: "*",
				Action: "s3:GetObject",
				Resource: `${fixturesBucketArn}/${AGED_PREFIX}/*`,
				Condition: {
					Bool: { "aws:SecureTransport": "false" },
				},
			},
			{
				Sid: "DenyInsecureNonScratchWrite",
				Effect: "Deny",
				Principal: "*",
				Action: scratchHttpActions,
				NotResource: `${fixturesBucketArn}/${SCRATCH_PREFIX}*`,
				Condition: {
					Bool: { "aws:SecureTransport": "false" },
				},
			},
		],
	};
}

/**
 * What the fixtures reader role may do: s3:GetObject on the core Fixture
 * objects, the 4 KiB http_get key pool, aged objects under AGED_PREFIX/*, the
 * large s3_throughput objects (64 MiB, 1 GiB, 10 GiB), and the single-prefix
 * and spread-prefix s3_throughput key pools, and nothing else. Wildcards keep
 * the inline role policy well under IAM's 10,240-byte limit while never
 * reaching scratch/. Without s3:ListBucket a missing object is a 403, not a
 * 404; either is an event in the Run. SSE-S3 needs no KMS action.
 */
export function fixturesReaderPolicy(fixturesBucketArn: string, fixtures: readonly Fixture[] = READER_FIXTURES): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:GetObject"],
				Resource: [
					...fixtures.map((fixture) => `${fixturesBucketArn}/${fixture.key}`),
					`${fixturesBucketArn}/${AGED_PREFIX}/*`,
					...S3_THROUGHPUT_LARGE_FIXTURES.map((fixture) => `${fixturesBucketArn}/${fixture.key}`),
					`${fixturesBucketArn}/${S3_THROUGHPUT_POOL_PREFIX}/*`,
					`${fixturesBucketArn}/??/${S3_THROUGHPUT_POOL_PREFIX}/*`,
				],
			},
		],
	};
}

/**
 * What the s3_throughput fixture seeder Lambda (infra/runs/seed-s3-throughput-fixtures.ts)
 * may do: read/write/assemble the large fixtures and 256-key pools in the
 * primary fixtures bucket (plus scratch/seed/* staging) and, when present, open
 * sessions on the S3 Express directory bucket.
 */
export function s3ThroughputSeederPolicy(fixturesBucketArn: string, expressBucketArn: string | null): PolicyDocument {
	const fixtureObjects = [
		`${fixturesBucketArn}/${(HTTP_GET_FIXTURES[0] as Fixture).key}`,
		`${fixturesBucketArn}/${(HTTP_GET_FIXTURES[2] as Fixture).key}`,
		...S3_THROUGHPUT_LARGE_FIXTURES.map((fixture) => `${fixturesBucketArn}/${fixture.key}`),
		`${fixturesBucketArn}/${S3_THROUGHPUT_POOL_PREFIX}/*`,
		`${fixturesBucketArn}/??/${S3_THROUGHPUT_POOL_PREFIX}/*`,
		`${fixturesBucketArn}/${SCRATCH_PREFIX}seed/*`,
	];
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
				Resource: fixtureObjects,
			},
			...(expressBucketArn === null
				? []
				: [
						{
							Effect: "Allow" as const,
							Action: ["s3express:CreateSession"],
							Resource: [expressBucketArn],
						},
					]),
		],
	};
}

/**
 * What the fixtures reader role may read in the remote-region fixture buckets:
 * the three core Fixtures (4 KiB, 128 KiB, 16 MiB) plus the daily aged objects
 * under AGED_PREFIX/*.
 */
export function remoteFixturesReaderPolicy(remoteBucketArns: readonly string[]): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:GetObject"],
				Resource: remoteBucketArns.flatMap((arn) => [
					...HTTP_GET_FIXTURES.map((fixture) => `${arn}/${fixture.key}`),
					`${arn}/${AGED_PREFIX}/*`,
				]),
			},
		],
	};
}

/**
 * What the daily aged-object seeder Lambda may do: copy the 4 KiB Fixture in
 * each fixtures bucket into AGED_PREFIX/* in that same bucket.
 */
export function agedSeederPolicy(bucketArns: readonly string[]): PolicyDocument {
	const sourceKey = (HTTP_GET_FIXTURES[0] as Fixture).key;
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:GetObject"],
				Resource: bucketArns.map((arn) => `${arn}/${sourceKey}`),
			},
			{
				Effect: "Allow",
				Action: ["s3:PutObject"],
				Resource: bucketArns.map((arn) => `${arn}/${AGED_PREFIX}/*`),
			},
		],
	};
}

/**
 * What the s3_scratch Service's role may do: write, read, delete and abort
 * multipart uploads under scratch/ of the fixtures bucket, nothing else; never
 * list, never touch a Fixture. The bucket's lifecycle rule deletes objects and
 * aborts incomplete multipart uploads there after a day.
 */
export function fixturesScratchPolicy(fixturesBucketArn: string): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Action: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
				Resource: [`${fixturesBucketArn}/${SCRATCH_PREFIX}*`],
			},
		],
	};
}

/**
 * The zone IDs where S3 Express One Zone has directory buckets, by Region, as
 * AWS lists them (https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-express-Endpoints.html).
 * The deploy refuses a schedule whose s3_express_zone is not one of them
 * before it makes anything: a zone name is the account's own, so it is
 * looked up as an ID first (infra/runs/stack.ts). Only the stages' Region is
 * listed; a stage in another adds its zones from that page. us-east-2c is
 * use2-az3 in both of the project's accounts, which is why the bucket is not
 * in the targets' zone.
 */
export const S3_EXPRESS_ZONE_IDS: Readonly<Record<string, readonly string[]>> = {
	"us-east-2": ["use2-az1", "use2-az2"],
};

/** Why S3 Express cannot have a directory bucket in this zone, or null when it can. */
export function s3ExpressZoneProblem(region: string, zoneId: string): string | null {
	const zones = S3_EXPRESS_ZONE_IDS[region];
	if (zones === undefined) return `S3 Express One Zone has no zone this project knows of in ${region}`;
	if (!zones.includes(zoneId)) return `S3 Express One Zone has directory buckets in ${zones.join(" and ")} of ${region}, not in ${zoneId}: name another s3_express_zone in schedule.json`;
	return null;
}

const ZONE_ID = /^[a-z0-9]+-az[0-9]+$/;

/**
 * The directory bucket's name, which S3 requires to end in --<zone ID>--x-s3
 * and to be unique in its zone: the stage and the account make it so. At
 * most 63 characters, one DNS label (it is the endpoint's first).
 */
export function directoryBucketName(stage: string, accountId: string, zoneId: string): string {
	if (!/^[a-z0-9-]+$/.test(stage)) throw new Error(`a stage's name must be lower case, digits and -, got ${JSON.stringify(stage)}`);
	if (!/^[0-9]{12}$/.test(accountId)) throw new Error(`not an account ID: ${JSON.stringify(accountId)}`);
	if (!ZONE_ID.test(zoneId)) throw new Error(`not a zone ID such as use2-az2: ${JSON.stringify(zoneId)}`);
	const name = `lm-${stage}-${accountId}--${zoneId}--x-s3`;
	if (name.length > 63) throw new Error(`the directory bucket's name ${name} is ${name.length} characters; S3 takes at most 63`);
	return name;
}

/**
 * The endpoint the s3_express Service gives as LM_SERVICE_ENDPOINT: the
 * directory bucket's zonal endpoint, virtual-hosted style, so the bucket is
 * the host's first label (S3's certificate covers one).
 */
export function s3ExpressEndpoint(bucket: string, zoneId: string, region: string): string {
	if (!/^[a-z0-9][a-z0-9-]*--[a-z0-9]+-az[0-9]+--x-s3$/.test(bucket) || bucket.length > 63) {
		throw new Error(`a directory bucket's name is <base>--<zone ID>--x-s3, one DNS label of at most 63 characters, got ${JSON.stringify(bucket)}`);
	}
	if (!ZONE_ID.test(zoneId)) throw new Error(`not a zone ID such as use2-az2: ${JSON.stringify(zoneId)}`);
	if (!bucket.endsWith(`--${zoneId}--x-s3`)) throw new Error(`the directory bucket ${bucket} is not in ${zoneId}`);
	if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(region)) throw new Error(`not a Region: ${JSON.stringify(region)}`);
	return `https://${bucket}.s3express-${zoneId}.${region}.amazonaws.com`;
}

/**
 * What the s3_express Service's role may do: open sessions on the directory
 * bucket (s3express:CreateSession), read and write, and nothing else. A
 * session's own keys then do what the bucket's objects allow; they last five
 * minutes, so runner/run.py opens one for each execution.
 */
export function s3ExpressPolicy(directoryBucketArn: string): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [{ Effect: "Allow", Action: ["s3express:CreateSession"], Resource: [directoryBucketArn] }],
	};
}

/**
 * The directory bucket's own policy: S3 Lifecycle (the service principal
 * lifecycle.s3.amazonaws.com) may open read-write sessions on it, and nothing
 * else. A directory bucket's lifecycle rules expire nothing without it (the S3
 * User Guide, on managing the lifecycle of objects in a directory bucket), and
 * its rule is what empties scratch/, which http_put writes, after a day.
 */
export function s3ExpressLifecyclePolicy(directoryBucketArn: string): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [
			{
				Effect: "Allow",
				Principal: { Service: "lifecycle.s3.amazonaws.com" },
				Action: ["s3express:CreateSession"],
				Resource: [directoryBucketArn],
				Condition: { StringEquals: { "s3express:SessionMode": "ReadWrite" } },
			},
		],
	};
}

/** EC2's endpoint in a Region, which the ec2_api Service gives as LM_SERVICE_ENDPOINT. */
export function ec2Endpoint(region: string): string {
	if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(region)) throw new Error(`not a Region: ${JSON.stringify(region)}`);
	return `https://ec2.${region}.amazonaws.com`;
}

/** The read-only EC2 actions ec2_launch_probe's spot_price mode calls; neither takes a resource. */
export const EC2_PROBE_ACTIONS = ["ec2:DescribeSpotPriceHistory", "ec2:DescribeInstanceTypeOfferings"] as const;

/** What the ec2_api Service's role may do: the two reads, nothing that launches or changes anything. */
export function ec2ProbePolicy(): PolicyDocument {
	return {
		Version: "2012-10-17",
		Statement: [{ Effect: "Allow", Action: [...EC2_PROBE_ACTIONS], Resource: ["*"] }],
	};
}
