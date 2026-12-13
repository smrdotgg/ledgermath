/// <reference path="../../.sst/platform/config.d.ts" />

/**
 * The stack of a -runs stage. sst.config.ts sends every stage whose name ends
 * in -runs here; every other stage gets July's stack, unchanged.
 *
 * schedule.json names the targets: instance types, their zone, and the times
 * of day each boots (infra/runs/placement.ts). In the one scheduled stage
 * (infra/runs/stages.ts) each target gets an EventBridge schedule, and every
 * schedule invokes the one launch Lambda, which launches
 * one box of that type. The box boots the pinned image with runner/box.sh as
 * its user-data, fetches the source archive of the deployed commit, runs the
 * schedule's entries for its type, uploads to this stage's bucket and
 * terminates:
 *
 *     runs/<yyyy>/<mm>/<dd>/<id>.json      one Run
 *     blobs/sha256/<hex>                   every blob a Run cites
 *     boots/<yyyy>/<mm>/<dd>/<boot>.json   what one boot did
 *     logs/<yyyy>/<mm>/<dd>/<boot>.log     the box's log
 *     source/<commit>.tar.gz               git archive of the deployed commit
 *
 * The deploy also puts blobs there itself: AWS-LC's source archive, which the
 * box fetches to build http_get (infra/runs/tls-archive.ts), and the bytes of
 * each Fixture of the s3_fixtures Service, which S3 copies into a private
 * fixtures bucket of its own (infra/runs/fixtures.ts). A box may assume a
 * role that reads those objects and nothing else; runner/run.py does, once
 * per boot, and gives the keys to http_get alone.
 *
 * The other Services (infra/runs/fixtures.ts) are made here too: the fixtures
 * bucket's scratch/ (emptied after a day) and a role that writes there; an S3
 * Express One Zone directory bucket in schedule.json's s3_express_zone,
 * holding copies of the same blobs, and a role that opens sessions on it; a
 * role that reads EC2's spot prices. A target's arch picks its image, its
 * volumes are attached at launch, and its peers (net_peer_*) are launched
 * beside it, in its subnet or peer_zone's; the security group lets its own
 * members reach the peer ports and nothing else.
 *
 * A second Lambda terminates any box of this stage that outlives its own
 * 65-minute timer, and deletes this stage's detached volumes left behind.
 *
 * GitHub's OIDC provider and a role that only this repository's workflows on
 * main can assume let .github/workflows/runs.yml read Runs, boot summaries
 * and blobs from the bucket (infra/runs/github-role.ts).
 *
 * The API bucket, private, holds the data API's tree (ADR-0030) under v1/,
 * which the workflow uploads after every run that checked it; the same role
 * may list it and read and write its v1/, nothing more, and still only reads
 * the Runs bucket (infra/runs/api-bucket.ts, ADR-0031).
 *
 * On the one stage PUBLIC_API names, and only when it says so, a CloudFront
 * distribution on the Free flat-rate plan serves the tree and its evidence at
 * https://api.ledgermath.com: v1/ of the API bucket, and runs/, boots/ and
 * blobs/sha256/ of the Runs bucket, nothing else of either, both private
 * (infra/runs/public-blobs.ts). It is off by default, and on every other
 * stage nothing of it exists: then the Runs bucket's arguments are as they
 * were without it, and the API bucket grants nothing to anyone.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { apiBucketArgs, apiUploadPolicy } from "./api-bucket";
import { boxPolicy } from "./box-role";
import { confirmDeployAccount } from "./deploy-account";
import {
	AGED_EXPIRY_DAYS,
	AGED_PREFIX,
	agedSeederPolicy,
	directoryBucketName,
	ec2ProbePolicy,
	fixturesBucketPolicy,
	fixturesReaderPolicy,
	fixturesReaderTrustPolicy,
	fixturesScratchPolicy,
	HTTP_GET_POOL_FIXTURES,
	REMOTE_S3_REGIONS,
	remoteFixturesReaderPolicy,
	S3_EXPRESS_FIXTURES,
	s3ExpressLifecyclePolicy,
	s3ExpressPolicy,
	s3ExpressZoneProblem,
	s3ThroughputSeederPolicy,
	SCRATCH_PREFIX,
	writeFixtureFiles,
} from "./fixtures";
import { GITHUB_OIDC_AUDIENCE, GITHUB_OIDC_URL, readPolicy, trustPolicy } from "./github-role";
import { AZ_TARGETS, PEER_ZONE, REMOTE_TARGETS, S3_EXPRESS_ZONE, scheduledAzTargets, scheduledRemoteTargets, scheduledTargetTypes, stageLaunchSchedules, TARGETS, ZONE } from "./placement";
import { PUBLIC_API, runsBucketArgs } from "./public-blobs";
import { preparePublicApi } from "./public-blobs-stack";
import { PEER_PORT_COUNT, PEER_PORT_FIRST } from "./schedule";
import { SEED_AGED_SCHEDULE } from "./seed-aged-s3";
import { isScheduledStage, RUNS_REGION, stageProfile } from "./stages";
import { tlsArchive } from "./tls-archive";

/**
 * Amazon Linux 2023 2023.12.20260710.0, kernel 6.1: the image July's pipeline
 * booted from 2026-07-18 until it was retired. The image, and with it the
 * kernel and the compiler, changes only when this line does.
 */
const IMAGE_ID = "ami-03499a87bbb39a09a";
/** The same release for arm64 (al2023-ami-2023.12.20260710.0-kernel-6.1-arm64), for the targets whose arch is arm64. */
const IMAGE_ID_ARM64 = "ami-0c733c932f5acc836";
/** The exact same pinned AL2023 2023.12.20260710.0 kernel 6.1 images in each remote Region. */
const REMOTE_IMAGES: Readonly<Record<string, { x86_64: string; arm64: string }>> = {
	"us-east-1": { x86_64: "ami-0fd6240f599091088", arm64: "ami-02e447f4c654c7179" },
	"us-west-2": { x86_64: "ami-0b787142aa56d54db", arm64: "ami-0f67ee33b59cb8565" },
	"eu-west-1": { x86_64: "ami-083366ec0ea814e87", arm64: "ami-03f3d4425e4c6a63c" },
	"eu-central-1": { x86_64: "ami-028acd58719b05107", arm64: "ami-07bcecd13a160173f" },
	"ap-northeast-1": { x86_64: "ami-09b226c0a2ed06329", arm64: "ami-05151a526896cf708" },
	"ap-southeast-1": { x86_64: "ami-01dd42537a9804edd", arm64: "ami-05211c1a8a58f23f1" },
};
const REAP_SCHEDULE = "rate(5 minutes)";

function pascalRegion(region: string): string {
	return region
		.split("-")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
}

/** SST commands that change nothing in AWS, which may run from a tree that differs from HEAD. */
const NON_DEPLOYING = new Set(["diff", "remove", "refresh"]);

interface SourceArchive {
	commit: string;
	path: string;
	key: string;
}

/**
 * A git archive of HEAD. A box runs exactly this, and its Runs record this
 * commit, so a deploy from a tree that differs from HEAD stops here: the
 * box's user-data (runner/box.sh, copied from the working tree) or anything
 * else deployed might then not be what the commit holds. sst-env.d.ts is
 * exempt; SST rewrites it on every deploy, and no box reads it.
 */
function sourceArchive(): SourceArchive {
	const root = $cli.paths.root;
	const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });
	const changes = git("status", "--porcelain", "--untracked-files=all")
		.split("\n")
		.filter((line) => line !== "" && !line.endsWith("sst-env.d.ts"));
	if (changes.length > 0) {
		const message = [
			"The working tree differs from HEAD, so a box would not run the commit its Runs record:",
			...changes.map((line) => `  ${line}`),
			"Commit or remove these changes, then deploy again.",
		].join("\n");
		if (!NON_DEPLOYING.has($cli.command)) throw new Error(message);
		console.warn(`${message}\n(sst ${$cli.command} goes on; a deploy would stop here.)`);
	}
	const commit = git("rev-parse", "HEAD").trim();
	const directory = join(root, ".sst", "ledgermath-source");
	mkdirSync(directory, { recursive: true });
	const path = join(directory, `${commit}.tar.gz`);
	git("archive", "--format=tar.gz", "-o", path, commit);
	return { commit, path, key: `source/${commit}.tar.gz` };
}

export async function runsStack() {
	// Before anything is declared: the provider must act in the account the
	// stage's profile reaches (infra/runs/deploy-account.ts).
	confirmDeployAccount($app.stage, (await aws.getCallerIdentity({})).accountId);
	// The account, confirmed: the directory bucket's name holds it.
	const accountId = (await aws.getCallerIdentity({})).accountId;
	const archive = sourceArchive();
	// Checked before anything is made: a missing or wrong copy stops the deploy
	// here, saying how to fetch it.
	const tls = tlsArchive($cli.paths.root);
	// The S3 Express zone, by its ID (a zone's name is the account's own), and
	// checked before anything is made: S3 Express is in only some zones.
	const region = (await aws.getRegion({})).name;
	const expressZoneId = S3_EXPRESS_ZONE === null ? null : (await aws.getAvailabilityZone({ name: S3_EXPRESS_ZONE })).zoneId;
	if (expressZoneId !== null) {
		const problem = s3ExpressZoneProblem(region, expressZoneId);
		if (problem !== null) throw new Error(`schedule.json's s3_express_zone ${S3_EXPRESS_ZONE} is ${expressZoneId} in this account: ${problem}`);
	}
	// null on every stage but PUBLIC_API.stage, and there while "off". On
	// that stage it first reads what is deployed and stops a deploy the
	// transition rules refuse (infra/runs/public-blobs-guard.ts). A setting
	// naming another stage stops every deploy.
	const publicApi = preparePublicApi(PUBLIC_API, $cli.command);

	// Runs are added and never edited: versioning keeps every earlier object
	// even if a key is written twice. No CORS configuration, as the API bucket
	// has none: the distribution's evidence function gives the evidence its
	// own (infra/runs/public-blobs.ts, runsBucketArgs). With the public API
	// "on", the bucket policy also lets the distribution read runs/*, boots/*
	// and blobs/sha256/*; otherwise the arguments are { versioning: true,
	// cors: false }.
	const bucket = new sst.aws.Bucket("RunsBucket", runsBucketArgs(publicApi?.runsBucketPolicy ?? null));
	// The data API's tree, under v1/, uploaded by the workflow after every run
	// that checked it: private, not versioned, no CORS (infra/runs/api-bucket.ts).
	// With the public API "on", its policy also lets the distribution read
	// v1/*; otherwise it is SST's alone, HTTPS only, granting nothing.
	const apiBucket = new sst.aws.Bucket("ApiBucket", apiBucketArgs(publicApi?.apiBucketPolicy ?? null));
	// The key is HEAD's commit (sourceArchive). A new commit gives a new key, so
	// the resource is replaced and, without retainOnDelete, the previous
	// source/ object is deleted: every version of it, or, for an object whose
	// version is "null", behind a delete marker. A redeploy of the same commit
	// keeps the key and deletes nothing. Under blobs/ a deploy writes only
	// TlsArchive and the FixtureBlobs below, each when its key is new, and
	// deletes nothing there (retainOnDelete). No Run loses its source: every box puts the archive it ran from under
	// blobs/sha256/ (runner/run.py), and that blob is what its Runs name
	// (README, "Deploy").
	const source = new aws.s3.BucketObjectv2("Source", {
		bucket: bucket.name,
		key: archive.key,
		source: $asset(archive.path),
		contentType: "application/gzip",
	});
	// AWS-LC's source archive, a blob like any other, named by its hash. Blobs
	// are kept for ever: a new pin gives a new key, so the resource is replaced,
	// and without retainOnDelete the provider would delete every version of the
	// old archive, which a reader needs to rebuild an older binary. With it, a
	// replacement, a resource taken out of this file, and `sst remove` all
	// leave the object in the bucket and only drop it from the stage's state.
	// (The stage's removal "retain" covers the bucket itself, not its objects.)
	new aws.s3.BucketObjectv2(
		"TlsArchive",
		{
			bucket: bucket.name,
			key: tls.key,
			source: $asset(tls.path),
			contentType: "application/gzip",
		},
		{ retainOnDelete: true },
	);

	const vpc = aws.ec2.getVpcOutput({ default: true });
	const vpcRouteTables = aws.ec2.getRouteTablesOutput({ vpcId: vpc.id });
	// Free S3 VPC Gateway Endpoint ($0.00/hr, $0.00/GB) attached to the default
	// VPC's route tables so EC2 boxes reach S3 over AWS's private network and
	// FixturesBucket can scope plaintext HTTP strictly to fixture GETs via it.
	const s3GatewayEndpoint = new aws.ec2.VpcEndpoint("S3GatewayEndpoint", {
		vpcId: vpc.id,
		serviceName: `com.amazonaws.${region}.s3`,
		vpcEndpointType: "Gateway",
		routeTableIds: vpcRouteTables.ids,
	});
	// Free S3 Express One Zone VPC Gateway Endpoint ($0.00/hr, $0.00/GB)
	// attached to the same default VPC route tables so EC2 boxes reach S3
	// Express directory buckets over AWS's private network rather than over
	// the Internet Gateway.
	const s3ExpressGatewayEndpoint = new aws.ec2.VpcEndpoint("S3ExpressGatewayEndpoint", {
		vpcId: vpc.id,
		serviceName: `com.amazonaws.${region}.s3express`,
		vpcEndpointType: "Gateway",
		routeTableIds: vpcRouteTables.ids,
	});

	// The s3_fixtures and s3_scratch Services (infra/runs/fixtures.ts). Its
	// bucket holds the Fixtures, the key pools, and scratch/, which http_put
	// writes and a lifecycle rule empties after a day: never versioned,
	// private, SSE-S3 by default, no CORS, no logging. enforceHttps is false
	// only so SST does not emit its broad Deny; transform.policy replaces the
	// bucket's single BucketPolicy with fixturesBucketPolicy, denying plaintext
	// HTTP everywhere except s3:GetObject on http_get/* (non-aged) via
	// s3GatewayEndpoint. Each Fixture's bytes are a blob in the Runs bucket; S3
	// copies the blob into the fixtures bucket with a SHA-256 checksum over the
	// whole object, as one part. The copy carries no tags, neither the blob's
	// nor the provider's default ones (SST's sst:app and sst:stage), so that S3
	// Express, which takes no object tags at all, can copy it in turn (below).
	const fixturesBucket = new sst.aws.Bucket("FixturesBucket", {
		cors: false,
		enforceHttps: false,
		transform: {
			policy: (args) => {
				args.policy = $resolve({ bucketName: $output(args.bucket), vpceId: s3GatewayEndpoint.id }).apply(
					({ bucketName, vpceId }) => JSON.stringify(fixturesBucketPolicy(`arn:aws:s3:::${bucketName}`, vpceId)),
				);
			},
		},
	});
	new aws.s3.BucketLifecycleConfiguration("FixturesScratchExpiry", {
		bucket: fixturesBucket.name,
		rules: [
			{
				id: "scratch-after-a-day",
				status: "Enabled",
				filter: { prefix: SCRATCH_PREFIX },
				expiration: { days: 1 },
				abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
			},
			{ id: "aged-after-five-days", status: "Enabled", filter: { prefix: `${AGED_PREFIX}/` }, expiration: { days: AGED_EXPIRY_DAYS } },
		],
	});
	const fixtureFiles = writeFixtureFiles(join($cli.paths.root, ".sst", "ledgermath-fixtures"));
	const blobs = new Map<string, aws.s3.BucketObjectv2>();
	const fixtureCopies = new Map<string, aws.s3.ObjectCopy>();
	for (const fixture of fixtureFiles) {
		// A blob too, kept for ever: see TlsArchive.
		const blob = new aws.s3.BucketObjectv2(
			`FixtureBlob${fixture.bytes}`,
			{
				bucket: bucket.name,
				key: fixture.blobKey,
				source: $asset(fixture.path),
				contentType: "application/octet-stream",
			},
			{ retainOnDelete: true },
		);
		blobs.set(fixture.sha256, blob);
		const copy = new aws.s3.ObjectCopy(`Fixture${fixture.bytes}`, {
			bucket: fixturesBucket.name,
			key: fixture.key,
			source: $interpolate`${bucket.name}/${blob.key}`,
			checksumAlgorithm: "SHA256",
			storageClass: "STANDARD",
			serverSideEncryption: "AES256",
			metadataDirective: "COPY",
			// No tags: REPLACE drops the blob's, and the override drops the
			// provider's default tags, which would otherwise be sent with the copy.
			// The provider stays the stage's own: a resource moved to another
			// provider is replaced, and a replaced copy, made before the old one
			// is deleted under the same key, would be deleted with it.
			taggingDirective: "REPLACE",
			overrideProvider: { defaultTags: { tags: {} } },
		});
		fixtureCopies.set(fixture.key, copy);
	}
	const blobOf = (sha256: string): aws.s3.BucketObjectv2 => {
		const blob = blobs.get(sha256);
		if (blob === undefined) throw new Error(`no FixtureBlob holds the bytes of sha256 ${sha256}`);
		return blob;
	};
	// The key pool: 64 copies of http_get/v1/4096's blob, each an object of its own.
	HTTP_GET_POOL_FIXTURES.forEach((fixture, index) => {
		const blob = blobOf(fixture.sha256);
		new aws.s3.ObjectCopy(`FixturePool${String(index).padStart(4, "0")}`, {
			bucket: fixturesBucket.name,
			key: fixture.key,
			source: $interpolate`${bucket.name}/${blob.key}`,
			checksumAlgorithm: "SHA256",
			storageClass: "STANDARD",
			serverSideEncryption: "AES256",
			metadataDirective: "COPY",
		});
	});

	// Cross-region S3 fixtures buckets and remote-region providers (one provider per remote Region).
	const remoteRegionsNeeded = [
		...new Set<string>([...REMOTE_S3_REGIONS, ...REMOTE_TARGETS.map((target) => target.zone.slice(0, -1))]),
	];
	const remoteProviders = new Map<string, aws.Provider>();
	for (const remoteRegion of remoteRegionsNeeded) {
		remoteProviders.set(
			remoteRegion,
			new aws.Provider(`RemoteAws${pascalRegion(remoteRegion)}`, {
				region: remoteRegion as aws.Region,
				profile: stageProfile($app.stage),
			}),
		);
	}
	const remoteFixturesBuckets = new Map<string, aws.s3.Bucket>();
	for (const remoteRegion of REMOTE_S3_REGIONS) {
		const provider = remoteProviders.get(remoteRegion)!;
		const suffix = pascalRegion(remoteRegion);
		const remoteBucket = new aws.s3.Bucket(`RemoteFixtures${suffix}`, {}, { provider });
		new aws.s3.BucketPublicAccessBlock(
			`RemoteFixturesPab${suffix}`,
			{
				bucket: remoteBucket.bucket,
				blockPublicAcls: true,
				blockPublicPolicy: true,
				ignorePublicAcls: true,
				restrictPublicBuckets: true,
			},
			{ provider },
		);
		new aws.s3.BucketLifecycleConfiguration(
			`RemoteFixturesAgedExpiry${suffix}`,
			{
				bucket: remoteBucket.bucket,
				rules: [{ id: "aged-after-five-days", status: "Enabled", filter: { prefix: `${AGED_PREFIX}/` }, expiration: { days: AGED_EXPIRY_DAYS } }],
			},
			{ provider },
		);
		for (const fixture of fixtureFiles) {
			const blob = blobOf(fixture.sha256);
			new aws.s3.ObjectCopy(
				`RemoteFixture${suffix}${fixture.bytes}`,
				{
					bucket: remoteBucket.bucket,
					key: fixture.key,
					source: $interpolate`${bucket.name}/${blob.key}`,
					checksumAlgorithm: "SHA256",
					storageClass: "STANDARD",
					serverSideEncryption: "AES256",
					metadataDirective: "COPY",
					taggingDirective: "REPLACE",
				},
				{ provider, dependsOn: [blob] },
			);
		}
		remoteFixturesBuckets.set(remoteRegion, remoteBucket);
	}

	// The s3_express Service: a directory bucket in schedule.json's
	// s3_express_zone, holding copies of the same blobs under the same keys,
	// and scratch/ for http_put. The schedule's check requires the zone when
	// an entry names the Service.
	const expressBucket =
		expressZoneId === null
			? null
			: new aws.s3.DirectoryBucket("S3ExpressBucket", {
					bucket: directoryBucketName($app.stage, accountId, expressZoneId),
					location: { name: expressZoneId, type: "AvailabilityZone" },
					dataRedundancy: "SingleAvailabilityZone",
					type: "Directory",
				});
	if (expressBucket !== null) {
		// scratch/ empties after a day here too, as in the fixtures bucket. A
		// directory bucket's lifecycle needs S3 Lifecycle allowed to open
		// read-write sessions on it, by the bucket's own policy.
		const expressLifecycleAccess = new aws.s3.BucketPolicy("S3ExpressLifecycleAccess", {
			bucket: expressBucket.bucket,
			policy: expressBucket.arn.apply((arn) => JSON.stringify(s3ExpressLifecyclePolicy(arn))),
		});
		new aws.s3.BucketLifecycleConfiguration(
			"S3ExpressScratchExpiry",
			{
				bucket: expressBucket.bucket,
				rules: [
					{
						id: "scratch-after-a-day",
						status: "Enabled",
						filter: { prefix: SCRATCH_PREFIX },
						expiration: { days: 1 },
						abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
					},
				],
			},
			{ dependsOn: [expressLifecycleAccess] },
		);
		// A directory bucket takes no object tags: it refuses a copy that sends
		// tags, a tagging directive, or a source that has tags. So each object
		// is copied from the untagged Fixture in the fixtures bucket, not from
		// the tagged blob, with the provider's default tags dropped and no
		// tagging directive. The checksum stays the whole object's SHA-256.
		for (const fixture of S3_EXPRESS_FIXTURES) {
			const fixtureCopy = fixtureCopies.get(fixture.key);
			if (fixtureCopy === undefined) throw new Error(`no Fixture copy holds ${fixture.key} in the fixtures bucket`);
			new aws.s3.ObjectCopy(
				`S3ExpressFixture${fixture.bytes}`,
				{
					bucket: expressBucket.bucket,
					key: fixture.key,
					source: $interpolate`${fixtureCopy.bucket}/${fixtureCopy.key}`,
					checksumAlgorithm: "SHA256",
					storageClass: "EXPRESS_ONEZONE",
					serverSideEncryption: "AES256",
					metadataDirective: "COPY",
					overrideProvider: { defaultTags: { tags: {} } },
				},
				{ dependsOn: [fixtureCopy] },
			);
		}
	}

	const subnet = aws.ec2.getSubnetOutput({
		filters: [
			{ name: "vpc-id", values: [vpc.id] },
			{ name: "availability-zone", values: [ZONE] },
			{ name: "default-for-az", values: ["true"] },
		],
	});
	// The cross-AZ peers' subnet: the default subnet of schedule.json's
	// peer_zone, when it names one.
	const peerSubnet =
		PEER_ZONE === null
			? null
			: aws.ec2.getSubnetOutput({
					filters: [
						{ name: "vpc-id", values: [vpc.id] },
						{ name: "availability-zone", values: [PEER_ZONE] },
						{ name: "default-for-az", values: ["true"] },
					],
				});
	// Egress anywhere; ingress only from the group's own members, only on the
	// ports a peer serves its benchmarks on (infra/runs/schedule.ts), so a box
	// reaches its peers and nothing else reaches either. The description is
	// what it was before the peers: a new one would replace the group, which a
	// running box holds.
	const securityGroup = new aws.ec2.SecurityGroup("BoxSg", {
		vpcId: vpc.id,
		description: "LedgerMath box - egress only",
		egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"], ipv6CidrBlocks: ["::/0"] }],
		ingress: [
			{
				description: "LedgerMath peers: a box to its peers, from this group alone",
				protocol: "tcp",
				fromPort: PEER_PORT_FIRST,
				toPort: PEER_PORT_FIRST + PEER_PORT_COUNT - 1,
				self: true,
			},
		],
	});

	// The box reads its source and AWS-LC's archive, lists blobs/ (so it
	// uploads only the blobs the bucket does not hold yet), writes its
	// prefixes, reads what EC2 says about its instance type, volumes, instance
	// and path to S3, and assumes the fixtures reader role; nothing else
	// (infra/runs/box-role.ts).
	const boxRole = new aws.iam.Role("BoxRole", {
		assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: "ec2.amazonaws.com" }),
	});
	// Only the box's role may assume it, and it may only read the Fixtures. A
	// session from a role a box already holds is role chaining, so it lasts at
	// most an hour.
	const fixturesRole = new aws.iam.Role("FixturesReaderRole", {
		description: "Assumed by the LedgerMath box's role for http_get: s3:GetObject on the Fixture objects, nothing else",
		assumeRolePolicy: boxRole.arn.apply((arn) => JSON.stringify(fixturesReaderTrustPolicy(arn))),
		maxSessionDuration: 3600,
	});
	new aws.iam.RolePolicy("FixturesReaderPolicy", {
		role: fixturesRole.id,
		policy: fixturesBucket.arn.apply((arn) => JSON.stringify(fixturesReaderPolicy(arn))),
	});
	const remoteFixtureArns = [...remoteFixturesBuckets.values()].map((b) => b.arn);
	if (remoteFixtureArns.length > 0) {
		new aws.iam.RolePolicy("RemoteFixturesReaderPolicy", {
			role: fixturesRole.id,
			policy: $resolve(remoteFixtureArns).apply((arns) => JSON.stringify(remoteFixturesReaderPolicy(arns))),
		});
	}
	// The other Services' roles, each assumed by the box's role alone, each
	// for what its Service is and nothing more (infra/runs/fixtures.ts).
	const serviceRole = (name: string, description: string, policy: $util.Input<string>) => {
		const role = new aws.iam.Role(name, {
			description,
			assumeRolePolicy: boxRole.arn.apply((arn) => JSON.stringify(fixturesReaderTrustPolicy(arn))),
			maxSessionDuration: 3600,
		});
		new aws.iam.RolePolicy(`${name.replace(/Role$/, "")}Policy`, { role: role.id, policy });
		return role;
	};
	const scratchRole = serviceRole(
		"FixturesScratchRole",
		"Assumed by the LedgerMath box's role for http_put: put, get and delete under the fixtures bucket's scratch/, nothing else",
		fixturesBucket.arn.apply((arn) => JSON.stringify(fixturesScratchPolicy(arn))),
	);
	const expressRole =
		expressBucket === null
			? null
			: serviceRole(
					"S3ExpressRole",
					"Assumed by the LedgerMath box's role for the s3_express Service: s3express:CreateSession on the directory bucket, nothing else",
					expressBucket.arn.apply((arn) => JSON.stringify(s3ExpressPolicy(arn))),
				);
	const ec2ProbeRole = serviceRole(
		"Ec2ProbeRole",
		"Assumed by the LedgerMath box's role for ec2_launch_probe: ec2:DescribeSpotPriceHistory and ec2:DescribeInstanceTypeOfferings, nothing else",
		JSON.stringify(ec2ProbePolicy()),
	);
	new aws.iam.RolePolicy("BoxPolicy", {
		role: boxRole.id,
		policy: $resolve({
			arn: bucket.arn,
			fixturesRoleArn: fixturesRole.arn,
			fixturesScratchRoleArn: scratchRole.arn,
			// Without the Service, a role that does not exist: nothing can assume it.
			s3ExpressRoleArn: expressRole?.arn ?? `arn:aws:iam::${accountId}:role/ledgermath-no-s3-express`,
			ec2ProbeRoleArn: ec2ProbeRole.arn,
		}).apply(({ arn, ...roles }) => JSON.stringify(boxPolicy(arn, archive.key, { tlsArchiveKey: tls.key, ...roles }))),
	});
	const boxProfile = new aws.iam.InstanceProfile("BoxProfile", { role: boxRole.name });

	// A retried launch could start a second box, or a late one that overlaps
	// the boots the schedule keeps apart. `retries: 0` makes the Lambda
	// event-invoke config that stops Lambda retrying an asynchronous
	// invocation, twice by default, and its transform sets the oldest event
	// Lambda will still run to a minute, the least it allows (six hours by
	// default). The handler refuses a scheduled launch more than ten minutes
	// after its time, or of a type that is not a target.
	//
	// Until step 4 this function was the child of a CronV2 named BoxLaunch.
	// The alias says it is the same function, so a deploy updates it in place,
	// keeping its name and its log group (where #38's dated checks read the
	// launches), instead of deleting it and making a new one. Once every
	// -runs stage has been deployed with it, the alias does nothing.
	// Remote-region network setup (default VPC subnet, egress-only security group,
	// and S3 Gateway VPC Endpoint) for remote_targets.
	const remoteZoneEntries: Array<[string, $util.Input<{ region: string; subnetId: string; securityGroupId: string; imageId: string; imageIdArm64: string }>]> = [];
	const remoteSgs = new Map<string, aws.ec2.SecurityGroup>();
	const remoteS3GatewayEndpoints = new Map<string, aws.ec2.VpcEndpoint>();
	for (const remoteZone of [...new Set(REMOTE_TARGETS.map((target) => target.zone))]) {
		const remoteRegion = remoteZone.slice(0, -1);
		const provider = remoteProviders.get(remoteRegion)!;
		const images = REMOTE_IMAGES[remoteRegion];
		if (images === undefined) {
			throw new Error(`no pinned AL2023 AMI IDs are configured in infra/runs/stack.ts for remote Region ${remoteRegion}`);
		}
		const suffix = pascalRegion(remoteRegion);
		const remoteVpc = aws.ec2.getVpcOutput({ default: true }, { provider });
		const remoteSubnet = aws.ec2.getSubnetOutput(
			{
				filters: [
					{ name: "vpc-id", values: [remoteVpc.id] },
					{ name: "availability-zone", values: [remoteZone] },
					{ name: "default-for-az", values: ["true"] },
				],
			},
			{ provider },
		);
		let remoteSg = remoteSgs.get(remoteRegion);
		if (remoteSg === undefined) {
			remoteSg = new aws.ec2.SecurityGroup(
				`RemoteBoxSg${suffix}`,
				{
					vpcId: remoteVpc.id,
					description: "LedgerMath remote probe box - egress only",
					egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"], ipv6CidrBlocks: ["::/0"] }],
					ingress: [],
				},
				{ provider },
			);
			remoteSgs.set(remoteRegion, remoteSg);
		}
		if (!remoteS3GatewayEndpoints.has(remoteRegion)) {
			// Free S3 VPC Gateway Endpoint ($0.00/hr, $0.00/GB) attached to each
			// remote default VPC's main route table so all 6 remote Regions route
			// same-Region S3 traffic over AWS's private network just like us-east-2.
			const remoteRouteTables = aws.ec2.getRouteTablesOutput(
				{
					vpcId: remoteVpc.id,
					filters: [{ name: "association.main", values: ["true"] }],
				},
				{ provider },
			);
			const remoteS3GatewayEndpoint = new aws.ec2.VpcEndpoint(
				`RemoteS3GatewayEndpoint${suffix}`,
				{
					vpcId: remoteVpc.id,
					serviceName: `com.amazonaws.${remoteRegion}.s3`,
					vpcEndpointType: "Gateway",
					routeTableIds: remoteRouteTables.ids,
				},
				{ provider },
			);
			remoteS3GatewayEndpoints.set(remoteRegion, remoteS3GatewayEndpoint);
		}
		remoteZoneEntries.push([
			remoteZone,
			$resolve({ subnetId: remoteSubnet.id, securityGroupId: remoteSg.id }).apply(({ subnetId, securityGroupId }) => ({
				region: remoteRegion,
				subnetId,
				securityGroupId,
				imageId: images.x86_64,
				imageIdArm64: images.arm64,
			})),
		]);
	}
	// Default subnets for additional primary-Region AZ probe targets (az_targets).
	// Reuses peerSubnet when a probe zone is also peer_zone.
	const azSubnetEntries: Array<[string, $util.Input<string>]> = [];
	for (const azZone of [...new Set(AZ_TARGETS.map((target) => target.zone))]) {
		if (peerSubnet !== null && azZone === PEER_ZONE) {
			azSubnetEntries.push([azZone, peerSubnet.id]);
		} else {
			const azSubnet = aws.ec2.getSubnetOutput({
				filters: [
					{ name: "vpc-id", values: [vpc.id] },
					{ name: "availability-zone", values: [azZone] },
					{ name: "default-for-az", values: ["true"] },
				],
			});
			azSubnetEntries.push([azZone, azSubnet.id]);
		}
	}
	const azSubnetsJson = $resolve(Object.fromEntries(azSubnetEntries)).apply((resolved) => JSON.stringify(resolved));
	const remoteRegionsJson = $resolve(Object.fromEntries(remoteZoneEntries)).apply((resolved) => JSON.stringify(resolved));
	const remoteFixturesJson = $resolve(
		Object.fromEntries([...remoteFixturesBuckets.entries()].map(([region, b]) => [region, b.bucket])),
	).apply((resolved) => JSON.stringify(resolved));
	const remoteReapRegions = [...new Set(REMOTE_TARGETS.map((target) => target.zone.slice(0, -1)))].join(",");

	const launchAliases = [{ parent: `urn:pulumi:${$app.stage}::${$app.name}::sst:aws:CronV2::BoxLaunch` }];
	const launch = new sst.aws.Function("BoxLaunchHandler", {
		handler: "infra/runs/launch-box.handler",
		timeout: "60 seconds",
		retries: 0,
		transform: { eventInvokeConfig: { maximumEventAgeInSeconds: 60 } },
		copyFiles: [{ from: "runner/box.sh", to: "box.sh" }],
		environment: {
			LEDGERMATH_STAGE: $app.stage,
			LEDGERMATH_BUCKET: bucket.name,
			LEDGERMATH_SOURCE_KEY: source.key,
			LEDGERMATH_SOURCE_COMMIT: archive.commit,
			LEDGERMATH_IMAGE_ID: IMAGE_ID,
			LEDGERMATH_IMAGE_ID_ARM64: IMAGE_ID_ARM64,
			LEDGERMATH_TARGET_INSTANCE_TYPES: scheduledTargetTypes($app.stage),
			LEDGERMATH_REMOTE_TARGETS: scheduledRemoteTargets($app.stage),
			LEDGERMATH_AZ_TARGETS: scheduledAzTargets($app.stage),
			LEDGERMATH_AZ_SUBNETS: azSubnetsJson,
			LEDGERMATH_REMOTE_REGIONS: remoteRegionsJson,
			LEDGERMATH_REMOTE_FIXTURES: remoteFixturesJson,
			LEDGERMATH_SUBNET_ID: subnet.id,
			LEDGERMATH_ZONE: ZONE,
			...(peerSubnet === null || PEER_ZONE === null ? {} : { LEDGERMATH_PEER_SUBNET_ID: peerSubnet.id, LEDGERMATH_PEER_ZONE: PEER_ZONE }),
			LEDGERMATH_SECURITY_GROUP_ID: securityGroup.id,
			LEDGERMATH_INSTANCE_PROFILE: boxProfile.name,
			LEDGERMATH_FIXTURES_BUCKET: fixturesBucket.name,
			LEDGERMATH_FIXTURES_ROLE: fixturesRole.arn,
			LEDGERMATH_SCRATCH_ROLE: scratchRole.arn,
			...(expressBucket === null || expressRole === null || expressZoneId === null
				? {}
				: { LEDGERMATH_S3EXPRESS_BUCKET: expressBucket.bucket, LEDGERMATH_S3EXPRESS_ZONE_ID: expressZoneId, LEDGERMATH_S3EXPRESS_ROLE: expressRole.arn }),
			LEDGERMATH_EC2_ROLE: ec2ProbeRole.arn,
		},
		permissions: [
			{ actions: ["ec2:RunInstances"], resources: ["*"] },
			{
				actions: ["ec2:CreateTags"],
				resources: ["*"],
				conditions: [{ test: "StringEquals", variable: "ec2:CreateAction", values: ["RunInstances"] }],
			},
			{ actions: ["iam:PassRole"], resources: [boxRole.arn] },
			// The peers of a box launched by hand that did not launch: only this stage's boxes.
			{
				actions: ["ec2:TerminateInstances"],
				resources: ["*"],
				conditions: [
					{ test: "StringEquals", variable: "aws:ResourceTag/ledgermath-box", values: ["true"] },
					{ test: "StringEquals", variable: "aws:ResourceTag/ledgermath-stage", values: [$app.stage] },
				],
			},
		],
		nodejs: { install: ["@aws-sdk/client-ec2"] },
	}, { aliases: launchAliases });

	// One schedule per target (per minute past the hour its boots fall at; one
	// per target today), each with its own role allowed to invoke the launch
	// Lambda. Scheduler's own delivery retries are 0. The payload carries the
	// scheduled time and the instance type: the launch's client token comes
	// from both, so one slot of one target can only ever start one box. Only
	// the scheduled stage has them (infra/runs/stages.ts); in any other, boxes
	// start by hand, and the launch refuses a scheduled payload.
	const launchSchedules = stageLaunchSchedules($app.stage);
	for (const schedule of launchSchedules) {
		new sst.aws.CronV2(schedule.name, {
			schedule: schedule.expression,
			timezone: "UTC",
			retries: 0,
			event: schedule.event,
			function: launch,
		});
	}

	const reaper = new sst.aws.CronV2("BoxReaper", {
		schedule: REAP_SCHEDULE,
		timezone: "UTC",
		function: {
			handler: "infra/runs/reap-boxes.handler",
			timeout: "60 seconds",
			environment: {
				LEDGERMATH_STAGE: $app.stage,
				...(remoteReapRegions ? { LEDGERMATH_REMOTE_REGIONS: remoteReapRegions } : {}),
			},
			permissions: [
				{ actions: ["ec2:DescribeInstances", "ec2:DescribeVolumes"], resources: ["*"] },
				{
					actions: ["ec2:TerminateInstances", "ec2:DeleteVolume"],
					resources: ["*"],
					conditions: [
						{ test: "StringEquals", variable: "aws:ResourceTag/ledgermath-box", values: ["true"] },
						{ test: "StringEquals", variable: "aws:ResourceTag/ledgermath-stage", values: [$app.stage] },
					],
				},
			],
			nodejs: { install: ["@aws-sdk/client-ec2"] },
		},
	});

	// Weekly seeder for aged read-once S3 objects across all 7 fixture buckets
	// (Fridays at 00:05 UTC, 2 days before Sunday's c8gn.8xlarge aged runs; SST
	// logical name kept as SeedAgedS3Daily so the schedule updates in place).
	const allAgedBucketEntries = [
		$resolve({ region: RUNS_REGION, bucket: fixturesBucket.name }),
		...[...remoteFixturesBuckets.entries()].map(([region, b]) => $resolve({ region, bucket: b.bucket })),
	];
	const allAgedBucketArns = [fixturesBucket.arn, ...remoteFixtureArns];
	const seedAged = new sst.aws.Function("SeedAgedS3Handler", {
		handler: "infra/runs/seed-aged-s3.handler",
		timeout: "300 seconds",
		memory: "512 MB",
		retries: 0,
		environment: {
			LEDGERMATH_AGED_BUCKETS: $resolve(allAgedBucketEntries).apply((entries) => JSON.stringify(entries)),
		},
		permissions: $resolve(allAgedBucketArns).apply((arns) =>
			agedSeederPolicy(arns).Statement.map((s) => ({ actions: s.Action, resources: s.Resource ?? [] })),
		),
	});
	if (isScheduledStage($app.stage)) {
		new sst.aws.CronV2("SeedAgedS3Daily", {
			schedule: SEED_AGED_SCHEDULE,
			timezone: "UTC",
			retries: 0,
			function: seedAged,
		});
	}

	// On-demand idempotent seeder for large s3_throughput fixtures (64 MiB,
	// 1 GiB, 10 GiB) and 256-key single-prefix / spread-prefix pools in
	// us-east-2 (s3_fixtures and s3_express). Runs inside us-east-2 so 10 GiB
	// is streamed directly to S3 and assembled server-side into S3 Express via
	// Multipart UploadPartCopy without uploading from a developer machine.
	const seedThroughputFixtures = new sst.aws.Function("SeedS3ThroughputFixturesHandler", {
		handler: "infra/runs/seed-s3-throughput-fixtures.handler",
		timeout: "900 seconds",
		memory: "2048 MB",
		retries: 0,
		environment: {
			LEDGERMATH_FIXTURES_REGION: RUNS_REGION,
			LEDGERMATH_FIXTURES_BUCKET: fixturesBucket.name,
			...(expressBucket === null || expressZoneId === null
				? {}
				: { LEDGERMATH_S3EXPRESS_BUCKET: expressBucket.bucket, LEDGERMATH_S3EXPRESS_ZONE_ID: expressZoneId }),
		},
		permissions: $resolve({
			fixturesArn: fixturesBucket.arn,
			expressArn: expressBucket === null ? null : expressBucket.arn,
		}).apply(({ fixturesArn, expressArn }) =>
			s3ThroughputSeederPolicy(fixturesArn, expressArn).Statement.map((s) => ({ actions: s.Action, resources: s.Resource ?? [] })),
		),
	});

	// The workflow's way in: GitHub's OIDC provider (one per account; AWS checks
	// GitHub's certificate against its own trusted CAs, so no thumbprint) and a
	// role that only workflows of this repository on main can assume, which
	// may list the bucket and read runs/, boots/ and blobs/.
	const githubOidc = new aws.iam.OpenIdConnectProvider("GitHubOidc", {
		url: GITHUB_OIDC_URL,
		clientIdLists: [GITHUB_OIDC_AUDIENCE],
	});
	const readerRole = new aws.iam.Role("RunsReaderRole", {
		description: "Assumed by .github/workflows/runs.yml on main: lists the bucket, reads runs/, boots/, blobs/",
		assumeRolePolicy: githubOidc.arn.apply((arn) => JSON.stringify(trustPolicy(arn))),
		maxSessionDuration: 3600,
	});
	new aws.iam.RolePolicy("RunsReaderPolicy", {
		role: readerRole.id,
		policy: bucket.arn.apply((arn) => JSON.stringify(readPolicy(arn))),
	});
	// A second policy of the same role, so the first, and the role itself, are
	// unchanged: list the API bucket, read and write objects under its v1/;
	// nothing of the Runs bucket, no delete (infra/runs/api-bucket.ts).
	new aws.iam.RolePolicy("RunsApiUploadPolicy", {
		role: readerRole.id,
		policy: apiBucket.arn.apply((arn) => JSON.stringify(apiUploadPolicy(arn))),
	});

	const publicApiOutputs = publicApi === null ? null : publicApi.create(bucket, apiBucket).outputs;

	return {
		bucket: bucket.name,
		/** The repository variable API_BUCKET: the runs workflow uploads the data API's tree here once it is set. */
		apiBucket: apiBucket.name,
		runsReaderRole: readerRole.arn,
		launchFunction: launch.name,
		reaperFunction: reaper.nodes.function.name,
		/** Every target, with its boot times and the schedules that launch it. */
		targets: TARGETS.map((target) => ({
			instanceType: target.instance_type,
			zone: target.zone,
			bootsUtc: target.boots_utc,
			schedules: launchSchedules
				.filter((schedule) => schedule.instanceType === target.instance_type && schedule.zone === target.zone)
				.map((schedule) => ({
					name: schedule.name,
					expression: `${schedule.expression} UTC`,
					payload: schedule.event,
				})),
		})),
		azTargets: AZ_TARGETS.map((target) => ({
			instanceType: target.instance_type,
			zone: target.zone,
			bootsUtc: target.boots_utc,
			benchmarks: target.benchmarks,
			schedules: launchSchedules
				.filter((schedule) => schedule.instanceType === target.instance_type && schedule.zone === target.zone)
				.map((schedule) => ({
					name: schedule.name,
					expression: `${schedule.expression} UTC`,
					payload: schedule.event,
				})),
		})),
		imageId: IMAGE_ID,
		imageIdArm64: IMAGE_ID_ARM64,
		zone: ZONE,
		subnet: subnet.id,
		peerZone: PEER_ZONE,
		peerSubnet: peerSubnet?.id ?? null,
		s3ExpressBucket: expressBucket?.bucket ?? null,
		s3ExpressZoneId: expressZoneId,
		scratchRole: scratchRole.arn,
		s3ExpressRole: expressRole?.arn ?? null,
		ec2ProbeRole: ec2ProbeRole.arn,
		sourceCommit: archive.commit,
		sourceKey: source.key,
		tlsArchiveKey: tls.key,
		fixturesBucket: fixturesBucket.name,
		fixturesRole: fixturesRole.arn,
		s3GatewayEndpoint: s3GatewayEndpoint.id,
		s3ExpressGatewayEndpoint: s3ExpressGatewayEndpoint.id,
		remoteS3GatewayEndpoints: Object.fromEntries([...remoteS3GatewayEndpoints.entries()].map(([remoteRegion, endpoint]) => [remoteRegion, endpoint.id])),
		remoteFixturesBuckets: Object.fromEntries([...remoteFixturesBuckets.entries()].map(([region, b]) => [region, b.bucket])),
		remoteTargets: REMOTE_TARGETS.map((target) => ({
			instanceType: target.instance_type,
			zone: target.zone,
			bootsUtc: target.boots_utc,
			benchmarks: target.benchmarks,
		})),
		seedAgedFunction: seedAged.name,
		seedS3ThroughputFixturesFunction: seedThroughputFixtures.name,
		// Absent while off.
		...(publicApiOutputs === null ? {} : { publicApi: publicApiOutputs }),
	};
}
