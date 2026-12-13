import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	AGED_EXPIRY_DAYS,
	AGED_POOL_SIZE,
	AGED_PREFIX,
	AGED_SLOTS,
	agedSeederPolicy,
	crc32c,
	directoryBucketName,
	ec2Endpoint,
	ec2ProbePolicy,
	fixtureBytes,
	fixtureBytesRange,
	fixtureWord,
	fixturesBucketPolicy,
	fixturesEndpoint,
	fixturesReaderPolicy,
	fixturesReaderTrustPolicy,
	fixturesScratchPolicy,
	HTTP_GET_FIXTURES,
	HTTP_GET_POOL_FIXTURES,
	REMOTE_S3_REGIONS,
	remoteFixturesReaderPolicy,
	S3_THROUGHPUT_LARGE_FIXTURES,
	S3_THROUGHPUT_POOL_PREFIX,
	S3_THROUGHPUT_POOLS,
	s3Checksum,
	s3Crc32cChecksum,
	s3ExpressEndpoint,
	s3ExpressLifecyclePolicy,
	s3ExpressPolicy,
	s3ExpressZoneProblem,
	s3ThroughputPoolKey,
	s3ThroughputPoolKeys,
	s3ThroughputSeederPolicy,
	SCRATCH_PREFIX,
	writeFixtureFiles,
} from "../infra/runs/fixtures";
import { agedObjectKeys, copyAgedObject, SEED_AGED_SCHEDULE, seedBucket } from "../infra/runs/seed-aged-s3";
import { seedS3ThroughputFixtures, uploadFixtureMultipart } from "../infra/runs/seed-s3-throughput-fixtures";
import { AWS_LC_LOCK, readLock, tlsArchive } from "../infra/runs/tls-archive";

// The stage's side of the s3_fixtures Service (infra/runs/fixtures.ts) and of
// AWS-LC's source archive (infra/runs/tls-archive.ts).

const ROOT = join(import.meta.dir, "..");
const STACK = readFileSync(join(ROOT, "infra", "runs", "stack.ts"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "fixtures-stage-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The text of one resource declaration in stack.ts: from `new aws.s3.<type>(` with that name to its closing parenthesis. */
function declaration(type: string, name: string): string {
	const opening = new RegExp(`new aws\\.s3\\.${type}\\(\\s*${name.replace(/[$.*+?^{}()|[\]\\`]/g, "\\$&")},`).exec(STACK);
	if (!opening) throw new Error(`no ${type} ${name} in stack.ts`);
	let depth = 0;
	for (let i = opening.index; i < STACK.length; i++) {
		if (STACK[i] === "(") depth++;
		if (STACK[i] === ")" && --depth === 0) return STACK.slice(opening.index, i + 1);
	}
	throw new Error(`${type} ${name} is not closed`);
}

/** Building runner/fixture.c and writing 16 MiB with O_DIRECT: seconds, more on a loaded machine. */
const C_TIMEOUT_MS = 120_000;
// Several tests make the 16 MiB Fixture in TypeScript; on a loaded machine that takes longer than bun's five-second default.
setDefaultTimeout(C_TIMEOUT_MS);

describe("the Fixture objects", () => {
	test("are the keys, sizes and digests benchmarks/http_get/README.md lists, and S3's base64 of each digest", () => {
		expect(HTTP_GET_FIXTURES.map(({ key, bytes }) => [key, bytes])).toEqual([
			["http_get/v1/4096", 4096],
			["http_get/v1/131072", 131072],
			["http_get/v1/16777216", 16777216],
		]);
		// The README's table, "As S3 returns it".
		expect(HTTP_GET_FIXTURES.map((fixture) => s3Checksum(fixture.sha256))).toEqual([
			"cvhAw65QHxnDCDEBweechLE/rgKJB3VJ1ztGR8JT74w=",
			"6SZq57pPdGPsmz95Gxa86VmG93Vm2ZUpi6575c8i+jg=",
			"WauE0emsaC5NVMOwy4wGvzqLVnNPqBeNcHUSENXmHeM=",
		]);
	});

	test("are what benchmarks/http_get/README.md says the binary expects: key, SHA-256, and S3's base64 of it", () => {
		const readme = readFileSync(join(ROOT, "benchmarks", "http_get", "README.md"), "utf8");
		const rows = [...readme.matchAll(/^ *\| `(\d+)` \| `([0-9a-f]{64})` \| `([A-Za-z0-9+/=]+)` \|$/gm)].map((match) => match.slice(1, 4));
		expect(rows).toEqual(HTTP_GET_FIXTURES.map((fixture) => [String(fixture.bytes), fixture.sha256, s3Checksum(fixture.sha256)]));
		for (const fixture of HTTP_GET_FIXTURES) expect(readme).toContain(`\`${fixture.key}\``);
	});

	test("made in TypeScript, have those digests, and each is the start of the largest", () => {
		const largest = fixtureBytes(16777216);
		for (const fixture of HTTP_GET_FIXTURES) {
			const bytes = fixtureBytes(fixture.bytes);
			expect(bytes.length).toBe(fixture.bytes);
			expect(sha256(bytes)).toBe(fixture.sha256);
			expect(Buffer.from(bytes).equals(Buffer.from(largest.subarray(0, fixture.bytes)))).toBe(true);
		}
		// Lengths that are not a whole number of words end mid-word.
		expect(Buffer.from(fixtureBytes(13)).equals(Buffer.from(largest.subarray(0, 13)))).toBe(true);
	});

	test(
		"are byte for byte what runner/fixture.c writes with lm_fixture.h's pattern",
		() => {
			const tool = join(scratch, "fixture");
			const built = spawnSync("cc", ["-O2", "-I", join(ROOT, "benchmarks", "harness", "c"), "-o", tool, join(ROOT, "runner", "fixture.c")], {
				encoding: "utf8",
			});
			expect(built.stderr).toBe("");
			expect(built.status).toBe(0);
			// fixture.c writes whole MiBs with O_DIRECT, which /tmp's file system must allow.
			const path = join(scratch, "sixteen-mib");
			const written = spawnSync(tool, [path, String(16 << 20)], { encoding: "utf8" });
			expect(written.stderr).toBe("");
			expect(written.status).toBe(0);
			const fromC = readFileSync(path);
			expect(Buffer.from(fixtureBytes(16 << 20)).equals(fromC)).toBe(true);
			for (const fixture of HTTP_GET_FIXTURES) expect(sha256(fromC.subarray(0, fixture.bytes))).toBe(fixture.sha256);
		},
		C_TIMEOUT_MS,
	);

	test("are written once to files named by their hash, and a list whose digest is wrong stops the deploy", () => {
		const directory = join(scratch, "files");
		const files = writeFixtureFiles(directory);
		expect(files.map((file) => [file.path, file.blobKey])).toEqual(
			HTTP_GET_FIXTURES.map((fixture) => [join(directory, fixture.sha256), `blobs/sha256/${fixture.sha256}`]),
		);
		for (const file of files) expect(sha256(readFileSync(file.path))).toBe(file.sha256);
		const before = statSync(files[2]?.path as string).mtimeMs;
		writeFixtureFiles(directory);
		expect(statSync(files[2]?.path as string).mtimeMs).toBe(before);
		// A file that holds other bytes under a Fixture's name is made again.
		writeFileSync(files[0]?.path as string, "other bytes");
		writeFixtureFiles(directory);
		expect(sha256(readFileSync(files[0]?.path as string))).toBe(HTTP_GET_FIXTURES[0]?.sha256 as string);
		expect(() => writeFixtureFiles(join(scratch, "wrong"), [{ key: "http_get/v1/4096", bytes: 4096, sha256: "0".repeat(64) }])).toThrow(
			"the Fixture http_get/v1/4096 made here has sha256 72f840c3",
		);
	});

	test("are copied by S3 from their blob in the Runs bucket, with a SHA-256 over the whole object, into a bucket of their own", () => {
		expect(STACK).toContain('const fixturesBucket = new sst.aws.Bucket("FixturesBucket", {');
		expect(STACK).toContain("enforceHttps: false,");
		expect(STACK).toContain("JSON.stringify(fixturesBucketPolicy(`arn:aws:s3:::${bucketName}`, vpceId))");
		expect(STACK).toContain("const fixtureFiles = writeFixtureFiles(join($cli.paths.root, \".sst\", \"ledgermath-fixtures\"));");
		expect(declaration("BucketObjectv2", "`FixtureBlob${fixture.bytes}`")).toContain(
			"{\n\t\t\t\tbucket: bucket.name,\n\t\t\t\tkey: fixture.blobKey,\n\t\t\t\tsource: $asset(fixture.path),",
		);
		const start = STACK.indexOf("new aws.s3.ObjectCopy(`Fixture${fixture.bytes}`, {");
		expect(start).toBeGreaterThan(0);
		const copy = STACK.slice(start, STACK.indexOf("\t\t});", start));
		for (const line of [
			"bucket: fixturesBucket.name,",
			"key: fixture.key,",
			"source: $interpolate`${bucket.name}/${blob.key}`,",
			'checksumAlgorithm: "SHA256",',
			'storageClass: "STANDARD",',
			'serverSideEncryption: "AES256",',
			// No tags, so S3 Express can copy it: the blob's are replaced by none,
			// and the provider's default tags are dropped.
			'taggingDirective: "REPLACE",',
			"overrideProvider: { defaultTags: { tags: {} } },",
		]) {
			expect(copy).toContain(line);
		}
		// The stage's own provider: moving the copy to another would replace it,
		// and the old copy's delete would take the new one's object, under the same key.
		expect(copy).not.toContain("provider:");
		expect(STACK).toContain("fixtureCopies.set(fixture.key, copy);");
		// Not versioned: no versioning argument at all, and nothing uploaded into it but by copy:
		// the Fixtures, the key pool, the lifecycle rules that empty scratch/ and aged/, and the aged seeder target list.
		expect(STACK).not.toMatch(/FixturesBucket", \{[^}]*versioning/);
		expect(STACK.match(/bucket: fixturesBucket\.name/g)?.length).toBe(4);
		const pool = STACK.slice(STACK.indexOf("new aws.s3.ObjectCopy(`FixturePool$"), STACK.indexOf("\t\t});", STACK.indexOf("new aws.s3.ObjectCopy(`FixturePool$")));
		for (const line of ["bucket: fixturesBucket.name,", "key: fixture.key,", "source: $interpolate`${bucket.name}/${blob.key}`,", 'checksumAlgorithm: "SHA256",']) expect(pool).toContain(line);
		expect(STACK).toContain('id: "scratch-after-a-day",');
		expect(STACK).toContain("abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },");
		expect(STACK).toContain('{ id: "aged-after-five-days", status: "Enabled", filter: { prefix: `${AGED_PREFIX}/` }, expiration: { days: AGED_EXPIRY_DAYS } },');
	});

	test("are copied into the S3 Express directory bucket from the untagged Fixtures, with the same checksum, in its one zone", () => {
		const copy = declaration("ObjectCopy", "`S3ExpressFixture${fixture.bytes}`");
		for (const line of [
			"bucket: expressBucket.bucket,",
			"key: fixture.key,",
			// From the Fixture in the fixtures bucket, which has no tags, not from the tagged blob.
			"source: $interpolate`${fixtureCopy.bucket}/${fixtureCopy.key}`,",
			'checksumAlgorithm: "SHA256",',
			'storageClass: "EXPRESS_ONEZONE",',
			'serverSideEncryption: "AES256",',
			"overrideProvider: { defaultTags: { tags: {} } },",
			"{ dependsOn: [fixtureCopy] },",
		]) {
			expect(copy).toContain(line);
		}
		// A directory bucket refuses any tagging directive, and a source with tags.
		expect(copy).not.toContain("taggingDirective");
		expect(copy).not.toContain("blob.key");
		expect(STACK).toContain("const fixtureCopy = fixtureCopies.get(fixture.key);");
		expect(STACK).toContain('location: { name: expressZoneId, type: "AvailabilityZone" },');
		expect(STACK).toContain("bucket: directoryBucketName($app.stage, accountId, expressZoneId),");
	});
});

describe("the key pool", () => {
	test("is 64 keys of one 4096-byte blob: nothing new to upload, every key a Fixture the reader may read", () => {
		expect(HTTP_GET_POOL_FIXTURES.length).toBe(64);
		expect(HTTP_GET_POOL_FIXTURES[0]).toEqual({ key: "http_get/v1/pool/4096/0000", bytes: 4096, sha256: HTTP_GET_FIXTURES[0]?.sha256 as string });
		expect(HTTP_GET_POOL_FIXTURES[63]?.key).toBe("http_get/v1/pool/4096/0063");
		expect(new Set(HTTP_GET_POOL_FIXTURES.map((fixture) => fixture.key)).size).toBe(64);
		expect(writeFixtureFiles(join(scratch, "pool"), HTTP_GET_POOL_FIXTURES.slice(0, 2)).map((file) => file.blobKey)).toEqual([
			`blobs/sha256/${HTTP_GET_FIXTURES[0]?.sha256}`,
			`blobs/sha256/${HTTP_GET_FIXTURES[0]?.sha256}`,
		]);
	});
});

describe("the S3 Express directory bucket", () => {
	test("is named <stage>-<account>--<zone ID>--x-s3, one DNS label of at most 63 characters", () => {
		expect(directoryBucketName("production-runs", "318273660034", "use2-az2")).toBe("lm-production-runs-318273660034--use2-az2--x-s3");
		expect(directoryBucketName("a".repeat(31), "318273660034", "use2-az2").length).toBe(63);
		expect(() => directoryBucketName("a".repeat(32), "318273660034", "use2-az2")).toThrow("S3 takes at most 63");
		expect(() => directoryBucketName("smr-runs", "3182", "use2-az2")).toThrow("not an account ID");
		expect(() => directoryBucketName("smr-runs", "318273660034", "us-east-2b")).toThrow("not a zone ID");
	});

	test("has a zonal endpoint, virtual-hosted, as the s3_express Service's LM_SERVICE_ENDPOINT", () => {
		const bucket = "lm-smr-runs-318273660034--use2-az2--x-s3";
		expect(s3ExpressEndpoint(bucket, "use2-az2", "us-east-2")).toBe(`https://${bucket}.s3express-use2-az2.us-east-2.amazonaws.com`);
		expect(() => s3ExpressEndpoint(bucket, "use2-az1", "us-east-2")).toThrow("is not in use2-az1");
		expect(() => s3ExpressEndpoint("lm.smr", "use2-az2", "us-east-2")).toThrow("one DNS label");
	});

	test("is only made in a zone S3 Express has: us-east-2c is use2-az3 in both of the project's accounts, which S3 Express lacks", () => {
		expect(s3ExpressZoneProblem("us-east-2", "use2-az2")).toBeNull();
		expect(s3ExpressZoneProblem("us-east-2", "use2-az1")).toBeNull();
		expect(s3ExpressZoneProblem("us-east-2", "use2-az3")).toContain("not in use2-az3");
		expect(s3ExpressZoneProblem("eu-west-3", "euw3-az1")).toContain("no zone this project knows of");
		expect(STACK).toContain("const problem = s3ExpressZoneProblem(region, expressZoneId);");
	});

	test("is reached through a role that may open sessions on it and do nothing else", () => {
		const arn = "arn:aws:s3express:us-east-2:318273660034:bucket/lm-smr-runs-318273660034--use2-az2--x-s3";
		expect(s3ExpressPolicy(arn)).toEqual({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: ["s3express:CreateSession"], Resource: [arn] }] });
	});

	test("empties scratch/ after a day, as the fixtures bucket does: a lifecycle rule, and a bucket policy letting S3 Lifecycle open read-write sessions, and nothing else", () => {
		const arn = "arn:aws:s3express:us-east-2:318273660034:bucket/lm-smr-runs-318273660034--use2-az2--x-s3";
		expect(s3ExpressLifecyclePolicy(arn)).toEqual({
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Principal: { Service: "lifecycle.s3.amazonaws.com" },
					Action: ["s3express:CreateSession"],
					Resource: [arn],
					Condition: { StringEquals: { "s3express:SessionMode": "ReadWrite" } },
				},
			],
		});
		const start = STACK.indexOf('new aws.s3.BucketPolicy("S3ExpressLifecycleAccess", {');
		expect(start).toBeGreaterThan(STACK.indexOf("if (expressBucket !== null) {"));
		const block = STACK.slice(start, STACK.indexOf("for (const fixture of S3_EXPRESS_FIXTURES)", start));
		expect(block).toContain("bucket: expressBucket.bucket,\n\t\t\tpolicy: expressBucket.arn.apply((arn) => JSON.stringify(s3ExpressLifecyclePolicy(arn))),");
		expect(block).toContain('"S3ExpressScratchExpiry",');
		expect(block).toContain('id: "scratch-after-a-day",');
		expect(block).toContain("filter: { prefix: SCRATCH_PREFIX },");
		expect(block).toContain("expiration: { days: 1 },");
		expect(block).toContain("abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },");
		expect(block).toContain("{ dependsOn: [expressLifecycleAccess] },");
		// http_put's scratch keys are under the prefix the rule empties.
		expect(SCRATCH_PREFIX).toBe("scratch/");
		expect(readFileSync(join(import.meta.dir, "..", "benchmarks", "http_put", "http_put.c"), "utf8")).toContain('lm_param("key_prefix", "scratch/http_put/v1")');
	});
});

describe("the other Services' roles", () => {
	const bucketArn = "arn:aws:s3:::ledgermath-smr-runs-fixturesbucketbucket-abcdefgh";

	test("s3_scratch: put, get, delete and abort multipart upload under scratch/ alone, never a Fixture, never a listing", () => {
		expect(fixturesScratchPolicy(bucketArn)).toEqual({
			Version: "2012-10-17",
			Statement: [{ Effect: "Allow", Action: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"], Resource: [`${bucketArn}/scratch/*`] }],
		});
	});

	test("ec2_api: the two reads ec2_launch_probe's spot_price mode calls, nothing that launches or changes anything", () => {
		expect(ec2ProbePolicy()).toEqual({
			Version: "2012-10-17",
			Statement: [{ Effect: "Allow", Action: ["ec2:DescribeSpotPriceHistory", "ec2:DescribeInstanceTypeOfferings"], Resource: ["*"] }],
		});
		expect(ec2Endpoint("us-east-2")).toBe("https://ec2.us-east-2.amazonaws.com");
	});

	test("are the stack's, each trusted by the box's role alone, with sessions of an hour at most", () => {
		expect(STACK).toContain("assumeRolePolicy: boxRole.arn.apply((arn) => JSON.stringify(fixturesReaderTrustPolicy(arn))),\n\t\t\tmaxSessionDuration: 3600,");
		for (const name of ['"FixturesScratchRole"', '"S3ExpressRole"', '"Ec2ProbeRole"']) expect(STACK).toContain(name);
		expect(STACK).toContain("fixturesBucket.arn.apply((arn) => JSON.stringify(fixturesScratchPolicy(arn))),");
		expect(STACK).toContain("expressBucket.arn.apply((arn) => JSON.stringify(s3ExpressPolicy(arn))),");
		expect(STACK).toContain("JSON.stringify(ec2ProbePolicy()),");
	});
});

describe("the blobs the deploy puts in the Runs bucket", () => {
	test("are never deleted by a deploy or by sst remove: AWS-LC's archive and each Fixture's bytes are retained on delete", () => {
		for (const [type, name] of [
			["BucketObjectv2", '"TlsArchive"'],
			["BucketObjectv2", "`FixtureBlob${fixture.bytes}`"],
		] as const) {
			expect(declaration(type, name)).toMatch(/\{ retainOnDelete: true \},\n\t*\)$/);
		}
		// Every object the stack puts under blobs/ is one of those two declarations.
		const blobKeys = [...STACK.matchAll(/key: ([a-zA-Z.]+),/g)].map((match) => match[1]).filter((key) => key === "tls.key" || key === "fixture.blobKey");
		expect(blobKeys.sort()).toEqual(["fixture.blobKey", "tls.key"]);
	});
});

describe("the fixtures endpoint", () => {
	test("is virtual-hosted, the bucket as the host's first label, as http_get's LM_SERVICE_ENDPOINT", () => {
		expect(fixturesEndpoint("ledgermath-smr-runs-fixturesbucketbucket-abcdefgh", "us-east-2")).toBe(
			"https://ledgermath-smr-runs-fixturesbucketbucket-abcdefgh.s3.us-east-2.amazonaws.com",
		);
	});

	test("refuses a bucket name with a dot, which S3's one-label certificate would not cover", () => {
		expect(() => fixturesEndpoint("ledgermath.fixtures", "us-east-2")).toThrow("one DNS label without dots");
		expect(() => fixturesEndpoint("Upper", "us-east-2")).toThrow();
		expect(() => fixturesEndpoint("ledgermath-fixtures", "us-east-2; reboot")).toThrow("not a Region");
	});

	test("is built by the launch from the stage's bucket and the function's own Region", () => {
		const launch = readFileSync(join(ROOT, "infra", "runs", "launch-box.ts"), "utf8");
		expect(launch).toContain('fixturesBucket: required("LEDGERMATH_FIXTURES_BUCKET"),');
		expect(launch).toContain('region: required("AWS_REGION"),');
		expect(launch).toContain("fixtures: { endpoint: fixturesEndpoint(settings.fixturesBucket, settings.region), region: settings.region, role: settings.fixturesRole },");
		expect(launch).toContain('fixturesRole: required("LEDGERMATH_FIXTURES_ROLE"),');
		expect(STACK).toContain("LEDGERMATH_FIXTURES_BUCKET: fixturesBucket.name,");
		expect(STACK).toContain("LEDGERMATH_FIXTURES_ROLE: fixturesRole.arn,");
	});
});

describe("the fixtures reader role", () => {
	const boxRole = "arn:aws:iam::123456789012:role/BoxRole-0123456";
	const bucketArn = "arn:aws:s3:::ledgermath-smr-runs-fixturesbucketbucket-abcdefgh";

	test("may be assumed by the box's role alone", () => {
		expect(fixturesReaderTrustPolicy(boxRole)).toEqual({
			Version: "2012-10-17",
			Statement: [{ Effect: "Allow", Principal: { AWS: boxRole }, Action: ["sts:AssumeRole"] }],
		});
		expect(JSON.stringify(fixturesReaderTrustPolicy(boxRole))).not.toContain("*");
	});

	test("may do one thing: s3:GetObject on each Fixture object, each key of the pool, aged objects, large throughput fixtures, and multi-prefix pools", () => {
		expect(fixturesReaderPolicy(bucketArn)).toEqual({
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Action: ["s3:GetObject"],
					Resource: [
						`${bucketArn}/http_get/v1/4096`,
						`${bucketArn}/http_get/v1/131072`,
						`${bucketArn}/http_get/v1/16777216`,
						...Array.from({ length: 64 }, (_, index) => `${bucketArn}/http_get/v1/pool/4096/${String(index).padStart(4, "0")}`),
						`${bucketArn}/${AGED_PREFIX}/*`,
						`${bucketArn}/http_get/v1/67108864`,
						`${bucketArn}/http_get/v1/1073741824`,
						`${bucketArn}/http_get/v1/10737418240`,
						`${bucketArn}/${S3_THROUGHPUT_POOL_PREFIX}/*`,
						`${bucketArn}/??/${S3_THROUGHPUT_POOL_PREFIX}/*`,
					],
				},
			],
		});
		// An inline policy of a role holds at most 10,240 characters, with a long bucket ARN.
		expect(JSON.stringify(fixturesReaderPolicy(`arn:aws:s3:::${"x".repeat(63)}`)).length).toBeLessThan(10_240);
		// Remote reader policy covers all 6 remote buckets cleanly under the 10,240-byte inline limit.
		const remoteArns = REMOTE_S3_REGIONS.map((r) => `arn:aws:s3:::remotefixtures-${r}-${"x".repeat(20)}`);
		const remotePolicy = remoteFixturesReaderPolicy(remoteArns);
		expect(remotePolicy.Statement[0]?.Resource?.length).toBe(REMOTE_S3_REGIONS.length * (HTTP_GET_FIXTURES.length + 1));
		expect(JSON.stringify(remotePolicy).length).toBeLessThan(10_240);
	});

	test("daily aged-object seeder copies 4 KiB Fixture into every dated slot with SigV4 and SHA256 checksum", async () => {
		const keys = agedObjectKeys("2026-12-02");
		expect(keys.length).toBe(AGED_SLOTS.length * AGED_POOL_SIZE);
		expect(keys[0]).toBe(`${AGED_PREFIX}/2026-12-02/us-east-2-reused-r0/0000`);
		expect(keys.at(-1)).toBe(`${AGED_PREFIX}/2026-12-02/ap-southeast-1-new-r3/0050`);

		const policy = agedSeederPolicy([bucketArn]);
		expect(policy.Statement).toEqual([
			{ Effect: "Allow", Action: ["s3:GetObject"], Resource: [`${bucketArn}/http_get/v1/4096`] },
			{ Effect: "Allow", Action: ["s3:PutObject"], Resource: [`${bucketArn}/${AGED_PREFIX}/*`] },
		]);

		let attempts = 0;
		const seen: Array<{ url: string; headers: Record<string, string> }> = [];
		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			attempts++;
			seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
			// First attempt simulates S3 returning HTTP 200 with an XML <Error> body (must retry).
			if (attempts === 1) return new Response("<Error><Code>InternalError</Code></Error>", { status: 200 });
			return new Response("<CopyObjectResult><ETag>\"ok\"</ETag></CopyObjectResult>", { status: 200 });
		}) as unknown as typeof fetch;

		await copyAgedObject(
			{ region: "eu-west-1", bucket: "remotefixtureseuwest1-abc" },
			`${AGED_PREFIX}/2026-12-02/reused-r0/0000`,
			"2026-12-02T00:05:00.000Z",
			{ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", sessionToken: "tok" },
			fakeFetch,
		);
		expect(attempts).toBe(2);
		expect(seen[0]?.url).toBe(`https://remotefixtureseuwest1-abc.s3.eu-west-1.amazonaws.com/${AGED_PREFIX}/2026-12-02/reused-r0/0000`);
		expect(seen[0]?.headers["x-amz-copy-source"]).toBe("/remotefixtureseuwest1-abc/http_get/v1/4096");
		expect(seen[0]?.headers["x-amz-checksum-algorithm"]).toBe("SHA256");
		expect(seen[0]?.headers["x-amz-meta-ledgermath-seeded-at"]).toBe("2026-12-02T00:05:00.000Z");
		expect(seen[0]?.headers["Authorization"]).toContain("/eu-west-1/s3/aws4_request");

		const okFetch = (async () => new Response("<CopyObjectResult/>", { status: 200 })) as unknown as typeof fetch;
		const seeded = await seedBucket(
			{ region: "us-east-2", bucket: "fixtures-bucket" },
			"2026-12-02",
			"2026-12-02T00:05:00.000Z",
			{ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
			okFetch,
		);
		expect(seeded).toEqual({ region: "us-east-2", bucket: "fixtures-bucket", copied: AGED_SLOTS.length * AGED_POOL_SIZE });
	});

	test("is the stack's: trusted by the box role, sessions of an hour at most", () => {
		expect(STACK).toContain('const fixturesRole = new aws.iam.Role("FixturesReaderRole", {');
		expect(STACK).toContain("assumeRolePolicy: boxRole.arn.apply((arn) => JSON.stringify(fixturesReaderTrustPolicy(arn))),");
		expect(STACK).toContain("maxSessionDuration: 3600,");
		expect(STACK).toContain("policy: fixturesBucket.arn.apply((arn) => JSON.stringify(fixturesReaderPolicy(arn))),");
	});
});

describe("AWS-LC's source archive", () => {
	/** A tree holding a lock that pins `archive`'s bytes, and the lock's values. */
	function tree(name: string, archiveBytes = "a stand-in archive\n"): { root: string; sha256: string } {
		const root = join(scratch, name);
		mkdirSync(join(root, "benchmarks", "harness", "c", "vendor"), { recursive: true });
		const digest = sha256(Buffer.from(archiveBytes));
		writeFileSync(
			join(root, AWS_LC_LOCK),
			[
				"# a comment line := not a value",
				"AWS_LC_VERSION := 5.14.0",
				"AWS_LC_URL := https://github.com/aws/aws-lc/archive/refs/tags/v5.14.0.tar.gz",
				`AWS_LC_SHA256 := ${digest}`,
				"AWS_LC_ARCHIVE_ROOT := aws-lc-5.14.0",
				"",
			].join("\n"),
		);
		return { root, sha256: digest };
	}

	test("is read from the lock's KEY := value lines and nothing else", () => {
		expect(readLock("# AWS_LC_VERSION := 1\nAWS_LC_VERSION := 5.14.0\nAWS_LC_FLAGS := -DA=1 -DB=2\n")).toEqual({
			AWS_LC_VERSION: "5.14.0",
			AWS_LC_FLAGS: "-DA=1 -DB=2",
		});
	});

	test("is found at AWS_LC_ARCHIVE, or in .sst/ledgermath-vendor, and kept as a blob named by its hash", () => {
		const { root, sha256: digest } = tree("archive-ok");
		const given = join(scratch, "given.tar.gz");
		writeFileSync(given, "a stand-in archive\n");
		expect(tlsArchive(root, { AWS_LC_ARCHIVE: given })).toEqual({ version: "5.14.0", sha256: digest, path: given, key: `blobs/sha256/${digest}` });
		const fallback = join(root, ".sst", "ledgermath-vendor", "aws-lc-5.14.0.tar.gz");
		mkdirSync(join(root, ".sst", "ledgermath-vendor"), { recursive: true });
		writeFileSync(fallback, "a stand-in archive\n");
		expect(tlsArchive(root, {}).path).toBe(fallback);
	});

	test("stops the deploy when it is missing, saying how to fetch it", () => {
		const { root } = tree("archive-missing");
		expect(() => tlsArchive(root, {})).toThrow(
			"AWS-LC 5.14.0's source archive is not at .sst/ledgermath-vendor/aws-lc-5.14.0.tar.gz. Fetch it from https://github.com/aws/aws-lc/archive/refs/tags/v5.14.0.tar.gz with: benchmarks/harness/c/vendor/fetch-aws-lc.sh .sst/ledgermath-vendor/aws-lc-5.14.0.tar.gz (or set AWS_LC_ARCHIVE to the path of a copy)",
		);
		expect(() => tlsArchive(root, { AWS_LC_ARCHIVE: join(scratch, "nowhere.tar.gz") })).toThrow(
			`with: benchmarks/harness/c/vendor/fetch-aws-lc.sh ${join(scratch, "nowhere.tar.gz")}`,
		);
	});

	test("stops the deploy when its hash is not the lock's", () => {
		const { root, sha256: digest } = tree("archive-wrong");
		const given = join(scratch, "wrong.tar.gz");
		writeFileSync(given, "other bytes\n");
		expect(() => tlsArchive(root, { AWS_LC_ARCHIVE: given })).toThrow(
			`${given} has sha256 ${sha256(Buffer.from("other bytes\n"))}, and ${AWS_LC_LOCK} pins ${digest}. Fetch it again with:`,
		);
	});

	test("stops the deploy when the tree has no lock: http_get's source is not in it", () => {
		const root = join(scratch, "no-lock");
		mkdirSync(root, { recursive: true });
		expect(() => tlsArchive(root, {})).toThrow(`${AWS_LC_LOCK} is missing: http_get's source is not in this tree`);
	});

	test("is checked by the stack before anything is made, uploaded as a blob, and readable by the box", () => {
		expect(STACK).toContain("const tls = tlsArchive($cli.paths.root);");
		expect(STACK.indexOf("const tls = tlsArchive($cli.paths.root);")).toBeLessThan(STACK.indexOf("new sst.aws.Bucket"));
		expect(declaration("BucketObjectv2", '"TlsArchive"')).toContain("{\n\t\t\tbucket: bucket.name,\n\t\t\tkey: tls.key,\n\t\t\tsource: $asset(tls.path),");
	});

	test("this tree's lock pins a release, a URL and a 64-digit SHA-256, and the stack reads it", () => {
		const lock = readLock(readFileSync(join(ROOT, AWS_LC_LOCK), "utf8"));
		expect(lock.AWS_LC_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(lock.AWS_LC_URL).toStartWith("https://");
		expect(lock.AWS_LC_SHA256).toMatch(/^[0-9a-f]{64}$/);
		// Without a local copy the deploy stops, naming this lock's release.
		expect(() => tlsArchive(ROOT, { AWS_LC_ARCHIVE: join(scratch, "absent.tar.gz") })).toThrow(`AWS-LC ${lock.AWS_LC_VERSION}'s source archive is not at`);
	});
});

describe("s3_throughput large fixtures, multi-prefix pools, and idempotent seeder", () => {
	test("fixtureBytesRange matches BigInt fixtureWord across >4 GiB offsets and crc32c matches Castagnoli vectors", () => {
		expect(crc32c(new TextEncoder().encode("123456789"))).toBe(0xe3069283);
		expect(s3Crc32cChecksum(0xe3069283)).toBe(Buffer.from([0xe3, 0x06, 0x92, 0x83]).toString("base64"));
		expect(crc32c(fixtureBytes(4096)).toString(16).padStart(8, "0")).toBe("4b209ed3");
		expect(crc32c(fixtureBytes(16777216)).toString(16).padStart(8, "0")).toBe("72db7510");

		// Verify offsets past 32-bit boundary (4 GiB and 10 GiB - 64) match BigInt mix64 exactly.
		for (const offset of [0, 8, 67_108_864, 1_073_741_824, 4_294_967_296, 10_737_418_240 - 64]) {
			const slice = fixtureBytesRange(offset, 64);
			const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
			for (let i = 0; i < 64; i += 8) {
				expect(view.getBigUint64(i, true)).toBe(fixtureWord(BigInt(offset + i)));
			}
		}
		expect(() => fixtureBytesRange(3, 8)).toThrow("multiple of 8");
	});

	test("large fixtures and pools define deterministic keys for 64 MiB, 1 GiB, 10 GiB, single_prefix, and spread_prefix", () => {
		expect(S3_THROUGHPUT_LARGE_FIXTURES.map((f) => [f.key, f.bytes, f.crc32c])).toEqual([
			["http_get/v1/67108864", 67_108_864, "e53efafd"],
			["http_get/v1/1073741824", 1_073_741_824, "ea860fa3"],
			["http_get/v1/10737418240", 10_737_418_240, "ae269e45"],
		]);
		expect(S3_THROUGHPUT_POOLS.map((p) => [p.name, p.mode, p.bytes, p.size])).toEqual([
			["single_64m", "single_prefix", 67_108_864, 256],
			["spread_64m", "spread_prefix", 67_108_864, 256],
			["spread_16m", "spread_prefix", 16_777_216, 256],
			["single_4k", "single_prefix", 4_096, 256],
			["spread_4k", "spread_prefix", 4_096, 256],
		]);
		const singleKeys = s3ThroughputPoolKeys(S3_THROUGHPUT_POOLS[0]!);
		expect(singleKeys[0]).toBe("s3_throughput/v1/pool/single/67108864/000");
		expect(singleKeys[255]).toBe("s3_throughput/v1/pool/single/67108864/255");
		const spreadKeys = s3ThroughputPoolKeys(S3_THROUGHPUT_POOLS[1]!);
		expect(spreadKeys[0]).toBe("00/s3_throughput/v1/pool/67108864");
		expect(spreadKeys[255]).toBe("ff/s3_throughput/v1/pool/67108864");
		expect(new Set(spreadKeys.map((k) => k.slice(0, 2))).size).toBe(256);
		const spread16mKeys = s3ThroughputPoolKeys(S3_THROUGHPUT_POOLS[2]!);
		expect(spread16mKeys[0]).toBe("00/s3_throughput/v1/pool/16777216");
		expect(spread16mKeys[255]).toBe("ff/s3_throughput/v1/pool/16777216");
		expect(() => s3ThroughputPoolKey("spread_prefix", "s3_throughput/v1/pool/4096", 256)).toThrow("0..255");
	});

	test("seeder policy and stack wiring cover fixturesBucket and expressBucket", () => {
		const fArn = "arn:aws:s3:::fixtures-bucket";
		const eArn = "arn:aws:s3express:us-east-2:123456789012:bucket/lm-stage-123456789012--use2-az2--x-s3";
		const policy = s3ThroughputSeederPolicy(fArn, eArn);
		expect(policy.Statement).toHaveLength(2);
		expect(policy.Statement[0]?.Resource).toContain(`${fArn}/http_get/v1/16777216`);
		expect(policy.Statement[0]?.Resource).toContain(`${fArn}/http_get/v1/10737418240`);
		expect(policy.Statement[0]?.Resource).toContain(`${fArn}/${S3_THROUGHPUT_POOL_PREFIX}/*`);
		expect(policy.Statement[0]?.Resource).toContain(`${fArn}/??/${S3_THROUGHPUT_POOL_PREFIX}/*`);
		expect(policy.Statement[1]).toEqual({ Effect: "Allow", Action: ["s3express:CreateSession"], Resource: [eArn] });
		expect(STACK).toContain('new sst.aws.Function("SeedS3ThroughputFixturesHandler"');
		expect(STACK).toContain("seedS3ThroughputFixturesFunction: seedThroughputFixtures.name");
	});

	test("S3 VPC Gateway Endpoints cover Ohio S3 Standard, Ohio S3 Express, and all 6 remote Regions' S3 Standard, while FixturesBucket policy scopes plaintext HTTP strictly to non-aged http_get/* GETs and scratch/* writes via the primary S3 VPCE", () => {
		expect(STACK).toContain("const vpcRouteTables = aws.ec2.getRouteTablesOutput({ vpcId: vpc.id });");
		expect(STACK).toContain('const s3GatewayEndpoint = new aws.ec2.VpcEndpoint("S3GatewayEndpoint", {');
		expect(STACK).toContain("vpcId: vpc.id,");
		expect(STACK).toContain("serviceName: `com.amazonaws.${region}.s3`,");
		expect(STACK).toContain('vpcEndpointType: "Gateway",');
		expect(STACK).toContain("routeTableIds: vpcRouteTables.ids,");
		expect(STACK).toContain("s3GatewayEndpoint: s3GatewayEndpoint.id,");
		// Ohio S3 Express Gateway VPC Endpoint attached to the same primary VPC and route tables.
		expect(STACK).toContain('const s3ExpressGatewayEndpoint = new aws.ec2.VpcEndpoint("S3ExpressGatewayEndpoint", {');
		expect(STACK).toContain("serviceName: `com.amazonaws.${region}.s3express`,");
		expect(STACK).toContain("s3ExpressGatewayEndpoint: s3ExpressGatewayEndpoint.id,");
		// All 6 remote Regions get a Standard S3 Gateway VPC Endpoint on their default VPC's main route table via their explicit regional provider.
		expect(STACK).toContain("const remoteS3GatewayEndpoints = new Map<string, aws.ec2.VpcEndpoint>();");
		expect(STACK).toContain('{ name: "association.main", values: ["true"] }');
		expect(STACK).toContain("`RemoteS3GatewayEndpoint${suffix}`");
		expect(STACK).toContain("serviceName: `com.amazonaws.${remoteRegion}.s3`,");
		expect(STACK).toContain("routeTableIds: remoteRouteTables.ids,");
		expect(STACK).toContain("remoteS3GatewayEndpoints: Object.fromEntries([...remoteS3GatewayEndpoints.entries()].map(([remoteRegion, endpoint]) => [remoteRegion, endpoint.id])),");
		// No separate aws.s3.BucketPolicy for FixturesBucket (transform.policy modifies SST's single BucketPolicy in place).
		expect(STACK).not.toMatch(/new aws\.s3\.BucketPolicy\([^)]*Fixtures/);

		const bucketArn = "arn:aws:s3:::ledgermath-production-runs-fixturesbucket";
		const vpceId = "vpce-0123456789abcdef0";
		const doc = fixturesBucketPolicy(bucketArn, vpceId);
		const scratchHttpActions = [
			"s3:PutObject",
			"s3:DeleteObject",
			"s3:AbortMultipartUpload",
			"s3:ListMultipartUploadParts",
		];
		expect(doc.Version).toBe("2012-10-17");
		expect(doc.Statement).toHaveLength(5);

		// (a) Blocks ALL non-VPCE plaintext (public internet or any other VPCE).
		expect(doc.Statement[0]).toEqual({
			Sid: "DenyInsecureOutsideVpcEndpoint",
			Effect: "Deny",
			Principal: "*",
			Action: "s3:*",
			Resource: [bucketArn, `${bucketArn}/*`],
			Condition: {
				Bool: { "aws:SecureTransport": "false" },
				StringNotEqualsIfExists: { "aws:SourceVpce": vpceId },
			},
		});
		// (b) Blocks all other plaintext actions (e.g., ListBucket, PutObjectAcl), even via the VPCE.
		expect(doc.Statement[1]).toEqual({
			Sid: "DenyInsecureDisallowedActions",
			Effect: "Deny",
			Principal: "*",
			NotAction: ["s3:GetObject", ...scratchHttpActions],
			Resource: [bucketArn, `${bucketArn}/*`],
			Condition: { Bool: { "aws:SecureTransport": "false" } },
		});
		// (c) Blocks plaintext GET on any non-http_get/* key (scratch/*, pools, etc.) and on aged/* keys.
		expect(doc.Statement[2]).toEqual({
			Sid: "DenyInsecureNonFixtureGetObject",
			Effect: "Deny",
			Principal: "*",
			Action: "s3:GetObject",
			NotResource: `${bucketArn}/http_get/*`,
			Condition: { Bool: { "aws:SecureTransport": "false" } },
		});
		expect(doc.Statement[3]).toEqual({
			Sid: "DenyInsecureAgedGetObject",
			Effect: "Deny",
			Principal: "*",
			Action: "s3:GetObject",
			Resource: `${bucketArn}/${AGED_PREFIX}/*`,
			Condition: { Bool: { "aws:SecureTransport": "false" } },
		});
		// (d) Blocks plaintext write/delete/MPU actions anywhere outside scratch/*.
		expect(doc.Statement[4]).toEqual({
			Sid: "DenyInsecureNonScratchWrite",
			Effect: "Deny",
			Principal: "*",
			Action: scratchHttpActions,
			NotResource: `${bucketArn}/${SCRATCH_PREFIX}*`,
			Condition: { Bool: { "aws:SecureTransport": "false" } },
		});

		// Evaluate all five Deny statements directly across representative request contexts.
		const wildcardMatch = (pattern: string, value: string): boolean => {
			const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
			return re.test(value);
		};
		const isDenied = (req: { action: string; resource: string; secureTransport: boolean; sourceVpce?: string }): boolean => {
			for (const stmt of doc.Statement) {
				const actions = stmt.Action ? (Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action]) : null;
				const notActions = stmt.NotAction ? (Array.isArray(stmt.NotAction) ? stmt.NotAction : [stmt.NotAction]) : null;
				const actionMatches = actions !== null ? actions.some((a) => wildcardMatch(a, req.action)) : !(notActions ?? []).some((a) => wildcardMatch(a, req.action));
				if (!actionMatches) continue;

				const resources = stmt.Resource ? (Array.isArray(stmt.Resource) ? stmt.Resource : [stmt.Resource]) : null;
				const notResources = stmt.NotResource ? (Array.isArray(stmt.NotResource) ? stmt.NotResource : [stmt.NotResource]) : null;
				const resourceMatches = resources !== null ? resources.some((r) => wildcardMatch(r, req.resource)) : !(notResources ?? []).some((r) => wildcardMatch(r, req.resource));
				if (!resourceMatches) continue;

				let condOk = true;
				for (const [op, kv] of Object.entries(stmt.Condition)) {
					for (const [key, expected] of Object.entries(kv)) {
						if (op === "Bool" && key === "aws:SecureTransport") {
							if (String(req.secureTransport) !== expected) condOk = false;
						} else if (op === "StringNotEqualsIfExists" && key === "aws:SourceVpce") {
							// ...IfExists evaluates true when the key is absent, and true when present and != expected.
							if (req.sourceVpce !== undefined && req.sourceVpce === expected) condOk = false;
						}
					}
				}
				if (condOk) return true;
			}
			return false;
		};

		// Plaintext GET on non-aged fixture via our VPCE: ALLOWED.
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/http_get/v1/16777216`, secureTransport: false, sourceVpce: vpceId })).toBe(false);
		// Plaintext scratch write/delete/MPU actions under scratch/* via our VPCE: ALLOWED.
		for (const action of scratchHttpActions) {
			expect(isDenied({ action, resource: `${bucketArn}/scratch/s3_put_throughput/v1/00/obj`, secureTransport: false, sourceVpce: vpceId })).toBe(false);
		}
		// Plaintext GET or scratch write without VPCE (public internet) or wrong VPCE: DENIED.
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/http_get/v1/16777216`, secureTransport: false })).toBe(true);
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/http_get/v1/16777216`, secureTransport: false, sourceVpce: "vpce-other" })).toBe(true);
		for (const action of scratchHttpActions) {
			expect(isDenied({ action, resource: `${bucketArn}/scratch/x`, secureTransport: false })).toBe(true);
			expect(isDenied({ action, resource: `${bucketArn}/scratch/x`, secureTransport: false, sourceVpce: "vpce-other" })).toBe(true);
		}
		// Plaintext write/delete/MPU actions on http_get/*, aged/*, pools, or bucket root even via our VPCE: DENIED.
		for (const action of scratchHttpActions) {
			expect(isDenied({ action, resource: `${bucketArn}/http_get/v1/16777216`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
			expect(isDenied({ action, resource: `${bucketArn}/${AGED_PREFIX}/2026-12-08/slot/0000`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
			expect(isDenied({ action, resource: `${bucketArn}/00/${S3_THROUGHPUT_POOL_PREFIX}/16777216`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		}
		// Plaintext disallowed actions (ListBucket, PutObjectAcl, GetBucketPolicy) even via our VPCE: DENIED.
		expect(isDenied({ action: "s3:ListBucket", resource: bucketArn, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		expect(isDenied({ action: "s3:PutObjectAcl", resource: `${bucketArn}/scratch/x`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		expect(isDenied({ action: "s3:GetBucketPolicy", resource: bucketArn, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		// Plaintext GET on scratch/*, aged/*, or pool keys even via our VPCE: DENIED.
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/scratch/http_put/v1/abc`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/${AGED_PREFIX}/2026-12-08/us-east-2-reused-r0/0000`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/${S3_THROUGHPUT_POOL_PREFIX}/single/67108864/000`, secureTransport: false, sourceVpce: vpceId })).toBe(true);
		// HTTPS on any key/action (with or without VPCE): NOT denied.
		expect(isDenied({ action: "s3:PutObject", resource: `${bucketArn}/scratch/x`, secureTransport: true })).toBe(false);
		expect(isDenied({ action: "s3:GetObject", resource: `${bucketArn}/http_get/v1/16777216`, secureTransport: true })).toBe(false);
		expect(isDenied({ action: "s3:ListBucket", resource: bucketArn, secureTransport: true })).toBe(false);
	});

	test("seedS3ThroughputFixtures exercises Express IAM-signed CopyObject & UploadPartCopy, HEAD identity verification, and idempotency", async () => {
		interface StoredObject {
			bytes: Uint8Array;
			meta: Record<string, string>;
			checksumSha256?: string;
			checksumCrc32c?: string;
		}
		interface RecordedCall {
			op: string;
			method: string;
			bucket: string;
			key: string;
			search: string;
			headers: Record<string, string>;
		}
		const objects = new Map<string, StoredObject>();
		const mpus = new Map<string, { bucket: string; key: string; meta: Record<string, string>; parts: Map<number, Uint8Array> }>();
		let uploadSeq = 0;
		const calls: RecordedCall[] = [];

		// Pre-seed the 4 KiB core object in both buckets (created by SST stack).
		const expressBucket = "lm-test-123456789012--use2-az2--x-s3";
		const standardBucket = "fixtures-bucket";
		const b4k = fixtureBytes(4096);
		objects.set(`${standardBucket}/http_get/v1/4096`, { bytes: b4k, meta: {}, checksumSha256: s3Checksum(sha256(b4k)) });
		objects.set(`${expressBucket}/http_get/v1/4096`, { bytes: b4k, meta: {}, checksumSha256: s3Checksum(sha256(b4k)) });

		const extractMeta = (hdrs: Record<string, string>): Record<string, string> => {
			const meta: Record<string, string> = {};
			for (const [k, v] of Object.entries(hdrs)) {
				if (k.toLowerCase().startsWith("x-amz-meta-")) meta[k.toLowerCase()] = v;
			}
			return meta;
		};

		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const headers = (init?.headers ?? {}) as Record<string, string>;
			const bucket = url.hostname.split(".")[0] as string;
			const key = decodeURIComponent(url.pathname.slice(1));

			// S3 Express CreateSession
			if (method === "GET" && url.searchParams.has("session")) {
				calls.push({ op: "CreateSession", method, bucket, key, search: url.search, headers });
				return new Response(
					"<CreateSessionResult><Credentials><AccessKeyId>ASIAEXPRESSSESSION01</AccessKeyId><SecretAccessKey>expressSecretKey0123456789</SecretAccessKey><SessionToken>expressSessionToken0123456789</SessionToken></Credentials></CreateSessionResult>",
					{ status: 200 },
				);
			}
			// HEAD
			if (method === "HEAD") {
				calls.push({ op: "HeadObject", method, bucket, key, search: url.search, headers });
				const obj = objects.get(`${bucket}/${key}`);
				if (!obj) return new Response("", { status: 404 });
				const resHeaders: Record<string, string> = { "content-length": String(obj.bytes.length), ...obj.meta };
				if (headers["x-amz-checksum-mode"] === "ENABLED") {
					if (obj.checksumSha256) resHeaders["x-amz-checksum-sha256"] = obj.checksumSha256;
					if (obj.checksumCrc32c) resHeaders["x-amz-checksum-crc32c"] = obj.checksumCrc32c;
				}
				return new Response("", { status: 200, headers: resHeaders });
			}
			// DELETE
			if (method === "DELETE") {
				const uploadId = url.searchParams.get("uploadId");
				calls.push({ op: uploadId ? "AbortMultipartUpload" : "DeleteObject", method, bucket, key, search: url.search, headers });
				if (uploadId) mpus.delete(uploadId);
				else objects.delete(`${bucket}/${key}`);
				return new Response("", { status: 204 });
			}
			// CreateMultipartUpload
			if (method === "POST" && url.searchParams.has("uploads")) {
				calls.push({ op: "CreateMultipartUpload", method, bucket, key, search: url.search, headers });
				const id = `mpu-${++uploadSeq}`;
				mpus.set(id, { bucket, key, meta: extractMeta(headers), parts: new Map() });
				return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
			}
			// CompleteMultipartUpload
			if (method === "POST" && url.searchParams.has("uploadId")) {
				calls.push({ op: "CompleteMultipartUpload", method, bucket, key, search: url.search, headers });
				const id = url.searchParams.get("uploadId") as string;
				const mpu = mpus.get(id)!;
				const ordered = [...mpu.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
				const total = ordered.reduce((s, b) => s + b.length, 0);
				const merged = new Uint8Array(total);
				let off = 0;
				for (const part of ordered) {
					merged.set(part, off);
					off += part.length;
				}
				objects.set(`${mpu.bucket}/${mpu.key}`, {
					bytes: merged,
					meta: mpu.meta,
					checksumCrc32c: `composite-${ordered.length}`,
				});
				mpus.delete(id);
				return new Response(`<CompleteMultipartUploadResult><ETag>"done-${id}"</ETag></CompleteMultipartUploadResult>`, { status: 200 });
			}
			// UploadPart / UploadPartCopy
			if (method === "PUT" && url.searchParams.has("uploadId")) {
				const id = url.searchParams.get("uploadId") as string;
				const partNum = Number(url.searchParams.get("partNumber"));
				const mpu = mpus.get(id)!;
				const copySrc = headers["x-amz-copy-source"];
				if (copySrc) {
					calls.push({ op: "UploadPartCopy", method, bucket, key, search: url.search, headers });
					const srcPath = decodeURIComponent(copySrc.replace(/^\//, ""));
					const srcBytes = objects.get(srcPath)!.bytes;
					const rangeMatch = /^bytes=(\d+)-(\d+)$/.exec(headers["x-amz-copy-source-range"] ?? "");
					const slice = rangeMatch ? srcBytes.subarray(Number(rangeMatch[1]), Number(rangeMatch[2]) + 1) : srcBytes;
					mpu.parts.set(partNum, new Uint8Array(slice));
					return new Response(`<CopyPartResult><ETag>"cp-${partNum}"</ETag><ChecksumCRC32C>${s3Crc32cChecksum(crc32c(slice))}</ChecksumCRC32C></CopyPartResult>`, { status: 200 });
				}
				calls.push({ op: "UploadPart", method, bucket, key, search: url.search, headers });
				const body = new Uint8Array(init?.body as Uint8Array);
				mpu.parts.set(partNum, body);
				return new Response("", { status: 200, headers: { etag: `"up-${partNum}"` } });
			}
			// CopyObject
			if (method === "PUT" && headers["x-amz-copy-source"]) {
				calls.push({ op: "CopyObject", method, bucket, key, search: url.search, headers });
				const srcPath = decodeURIComponent(headers["x-amz-copy-source"].replace(/^\//, ""));
				const srcObj = objects.get(srcPath);
				if (!srcObj) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
				const copied = new Uint8Array(srcObj.bytes);
				const algo = headers["x-amz-checksum-algorithm"];
				objects.set(`${bucket}/${key}`, {
					bytes: copied,
					meta: extractMeta(headers),
					...(algo === "SHA256" ? { checksumSha256: s3Checksum(sha256(copied)) } : {}),
					...(algo === "CRC32C" ? { checksumCrc32c: s3Crc32cChecksum(crc32c(copied)) } : {}),
				});
				return new Response('<CopyObjectResult><ETag>"copied"</ETag></CopyObjectResult>', { status: 200 });
			}
			// PutObject
			if (method === "PUT") {
				calls.push({ op: "PutObject", method, bucket, key, search: url.search, headers });
				const body = new Uint8Array(init?.body as Uint8Array);
				objects.set(`${bucket}/${key}`, {
					bytes: body,
					meta: extractMeta(headers),
					checksumSha256: headers["x-amz-checksum-sha256"],
				});
				return new Response("", { status: 200, headers: { etag: '"put"' } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;

		const testLarge = [
			{ key: "http_get/v1/8192", bytes: 8192, sha256: sha256(fixtureBytes(8192)), crc32c: crc32c(fixtureBytes(8192)).toString(16).padStart(8, "0") },
			{ key: "http_get/v1/24576", bytes: 24576, sha256: sha256(fixtureBytes(24576)), crc32c: crc32c(fixtureBytes(24576)).toString(16).padStart(8, "0") },
			{ key: "http_get/v1/32768", bytes: 32768, sha256: null, crc32c: crc32c(fixtureBytes(32768)).toString(16).padStart(8, "0") },
		] as const;
		const testPools = [
			{ name: "single_test", mode: "single_prefix" as const, baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/single/8192`, sourceKey: "http_get/v1/8192", bytes: 8192, size: 4, crc32c: testLarge[0].crc32c, sha256: testLarge[0].sha256 },
			{ name: "spread_test", mode: "spread_prefix" as const, baseKey: `${S3_THROUGHPUT_POOL_PREFIX}/8192`, sourceKey: "http_get/v1/8192", bytes: 8192, size: 4, crc32c: testLarge[0].crc32c, sha256: testLarge[0].sha256 },
		];
		const creds = {
			accessKeyId: "ASIAIAMCALLEREXAMPLE",
			secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
			sessionToken: "iamCallerSessionToken0123456789",
		};
		const target = { region: "us-east-2", fixturesBucket: standardBucket, express: { bucket: expressBucket, zoneId: "use2-az2", region: "us-east-2" } };
		// singleCopyMaxBytes: 24576 forces 32768 to exercise Express UploadPartCopy (4 x 8192 parts).
		const opts = {
			uploadPartBytes: 8192,
			copyPartBytes: 8192,
			singleCopyMaxBytes: 24576,
			poolConcurrency: 4,
			uploadConcurrency: 2,
			largeFixtures: testLarge,
			pools: testPools,
		};

		const first = await seedS3ThroughputFixtures(target, opts, creds, fakeFetch);
		expect(first.fixtures.created).toHaveLength(3 + 8);
		expect(first.fixtures.skipped).toBe(0);
		expect(first.express?.created).toHaveLength(3 + 8);
		expect(first.express?.skipped).toBe(0);

		// Verify Express UploadPartCopy actually executed (4 parts for 32768 / 8192).
		const expressCalls = calls.filter((c) => c.bucket === expressBucket);
		const expressUploadPartCopies = expressCalls.filter((c) => c.op === "UploadPartCopy");
		const expressCopyObjects = expressCalls.filter((c) => c.op === "CopyObject");
		const expressSessionOps = expressCalls.filter((c) =>
			c.op === "HeadObject" || c.op === "CreateMultipartUpload" || c.op === "CompleteMultipartUpload",
		);
		expect(expressUploadPartCopies).toHaveLength(4);
		expect(expressCopyObjects.length).toBe(2 + 8); // 8192 + 24576 + 8 pool objects
		expect(expressSessionOps.length).toBeGreaterThan(0);

		// AWS S3 Express rule: CopyObject and UploadPartCopy MUST be signed with caller IAM credentials
		// (x-amz-security-token, NO x-amz-s3session-token), service s3express.
		for (const call of [...expressCopyObjects, ...expressUploadPartCopies]) {
			expect(call.headers["x-amz-s3session-token"]).toBeUndefined();
			expect(call.headers["x-amz-security-token"]).toBe(creds.sessionToken);
			expect(call.headers["Authorization"]).toContain(`Credential=${creds.accessKeyId}/`);
			expect(call.headers["Authorization"]).toContain("/us-east-2/s3express/aws4_request");
		}
		// Session-authenticated data-plane operations MUST carry x-amz-s3session-token and NO x-amz-security-token.
		for (const call of expressSessionOps) {
			expect(call.headers["x-amz-s3session-token"]).toBe("expressSessionToken0123456789");
			expect(call.headers["x-amz-security-token"]).toBeUndefined();
			expect(call.headers["Authorization"]).toContain("Credential=ASIAEXPRESSSESSION01/");
			expect(call.headers["Authorization"]).toContain("/us-east-2/s3express/aws4_request");
		}

		// Verify byte-for-byte deterministic mix64 contents in both standard and express buckets.
		for (const f of testLarge) {
			const expected = fixtureBytes(f.bytes);
			expect(Buffer.from(objects.get(`${standardBucket}/${f.key}`)!.bytes).equals(Buffer.from(expected))).toBe(true);
			expect(Buffer.from(objects.get(`${expressBucket}/${f.key}`)!.bytes).equals(Buffer.from(expected))).toBe(true);
		}
		// Staging key for 24576 must have been cleaned up.
		expect(objects.has(`${standardBucket}/scratch/seed/24576`)).toBe(false);
		// Verify spread-prefix keys were populated in both buckets.
		expect(objects.has(`${standardBucket}/03/${S3_THROUGHPUT_POOL_PREFIX}/8192`)).toBe(true);
		expect(objects.has(`${expressBucket}/03/${S3_THROUGHPUT_POOL_PREFIX}/8192`)).toBe(true);

		// Second run must be 100% idempotent (0 created, all 11 skipped per bucket).
		const second = await seedS3ThroughputFixtures(target, opts, creds, fakeFetch);
		expect(second.fixtures.created).toEqual([]);
		expect(second.fixtures.skipped).toBe(11);
		expect(second.express?.created).toEqual([]);
		expect(second.express?.skipped).toBe(11);

		// Corrupt a same-length object in standard (wrong SHA-256) and a same-length >5 GiB object in express (missing metadata) -> must re-seed both!
		objects.set(`${standardBucket}/http_get/v1/8192`, {
			bytes: new Uint8Array(8192),
			meta: {},
			checksumSha256: s3Checksum(sha256(new Uint8Array(8192))),
		});
		objects.set(`${expressBucket}/http_get/v1/32768`, {
			bytes: new Uint8Array(32768),
			meta: {},
		});
		const third = await seedS3ThroughputFixtures(target, opts, creds, fakeFetch);
		expect(third.fixtures.created).toEqual(["http_get/v1/8192"]);
		expect(third.fixtures.skipped).toBe(10);
		expect(third.express?.created).toEqual(["http_get/v1/32768"]);
		expect(third.express?.skipped).toBe(10);
		expect(Buffer.from(objects.get(`${standardBucket}/http_get/v1/8192`)!.bytes).equals(Buffer.from(fixtureBytes(8192)))).toBe(true);
		expect(Buffer.from(objects.get(`${expressBucket}/http_get/v1/32768`)!.bytes).equals(Buffer.from(fixtureBytes(32768)))).toBe(true);
	});

	test("uploadFixtureMultipart waits for all in-flight sibling parts to settle before calling AbortMultipartUpload", async () => {
		const events: string[] = [];
		let releasePart2!: () => void;
		const part2Started = new Promise<void>((resolve) => {
			releasePart2 = resolve;
		});
		let finishPart2!: () => void;
		const part2Hold = new Promise<void>((resolve) => {
			finishPart2 = resolve;
		});

		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			if (method === "POST" && url.searchParams.has("uploads")) {
				events.push("init");
				return new Response("<InitiateMultipartUploadResult><UploadId>mpu-race</UploadId></InitiateMultipartUploadResult>", { status: 200 });
			}
			if (method === "PUT" && url.searchParams.has("partNumber")) {
				const part = url.searchParams.get("partNumber");
				if (part === "1") {
					await part2Started;
					events.push("part1-fail");
					// Trigger part2 completion shortly after part1 fails; Abort MUST wait for part2!
					setTimeout(() => finishPart2(), 25);
					return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
				}
				events.push("part2-start");
				releasePart2();
				await part2Hold;
				events.push("part2-done");
				return new Response("", { status: 200, headers: { etag: '"p2"' } });
			}
			if (method === "DELETE" && url.searchParams.has("uploadId")) {
				events.push("abort");
				return new Response("", { status: 204 });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;

		const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
		await expect(
			uploadFixtureMultipart(
				{
					bucket: "fixtures-bucket",
					region: "us-east-2",
					endpoint: fixturesEndpoint("fixtures-bucket", "us-east-2"),
					service: "s3",
					storageClass: "STANDARD",
					getCredentials: async () => creds,
					iamCredentials: creds,
				},
				"http_get/v1/32768",
				32768,
				8192,
				"CRC32C",
				2,
				fakeFetch,
			),
		).rejects.toThrow("UploadPart 1/4");

		expect(events.indexOf("part2-done")).toBeGreaterThan(-1);
		expect(events.indexOf("abort")).toBeGreaterThan(events.indexOf("part2-done"));
	});

	test("SEED_AGED_SCHEDULE seeds every Friday at 00:05 UTC, two days before Sunday's aged c8gn.8xlarge runs", () => {
		expect(SEED_AGED_SCHEDULE).toBe("cron(5 0 ? * FRI *)");
	});
});
