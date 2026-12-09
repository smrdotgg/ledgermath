import {
	type BlockDeviceMapping,
	EC2Client,
	RunInstancesCommand,
	type RunInstancesCommandInput,
	type _InstanceType,
	type Tag,
	TerminateInstancesCommand,
	type VolumeType,
} from "@aws-sdk/client-ec2";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ec2Endpoint, fixturesEndpoint, REMOTE_S3_REGIONS, type RemoteS3Region, s3ExpressEndpoint } from "./fixtures";
import { clientToken, lateness, peerClientToken, requestedArch, requestedInstanceType, requestedZone, unscheduledType } from "./launch-event";
import { AZ_TARGETS, type LaunchPlan, launchPlan, REMOTE_TARGETS } from "./placement";
import { DEFAULT_RUN_MINUTES, MAX_AGE_MINUTES_TAG, MAX_BOX_AGE_MINUTES, type PeerScope, targetMaxBoxAgeMinutes, type TargetVolume } from "./schedule";
import { type BoxVariables, buildUserData } from "./user-data";

/**
 * Launches one box of a -runs stage: invoked by the schedule of one of the
 * stage's targets, or by hand. Its configuration is the function's
 * environment, set in infra/runs/stack.ts. Every payload names its instance
 * type. A scheduled payload also carries the scheduled time, from which, with
 * the stage and the type, the launch's client token comes
 * (infra/runs/launch-event.ts), and its type must be one of the deployed
 * schedule's targets. A launch by hand, such as {"instanceType": "c6i.large"},
 * may name any type (and, for a type that is not a target, "arch": "arm64");
 * its Runs are real Runs of that type. The function is never retried, Lambda
 * drops an asynchronous event older than a minute (infra/runs/stack.ts), and
 * a scheduled launch more than ten minutes late is refused here, so a late box
 * never overlaps the boots the schedule keeps apart.
 *
 * The schedule says the rest (infra/runs/placement.ts, launchPlan): the image
 * of the type's architecture, the EBS volumes it is launched with (each
 * deleted with the instance), and its peers. A peer is a box of the same type,
 * in the box's own zone (same_az) or in the schedule's peer_zone (cross_az),
 * launched first so that the box's user-data can name its private address. A
 * peer that cannot be launched is said in the log and the result, and the box
 * is launched without it: its peer entries are then not run, and say why. A
 * box that EC2 certainly did not launch takes its peers down with it; when that
 * is not certain, the peers are left to the reaper (endPeersOfFailedBox).
 */

export interface LaunchedPeer {
	scope: PeerScope;
	instanceId: string;
	host: string;
}

export interface LaunchResult {
	launched: true;
	instanceId: string;
	instanceType: string;
	imageId: string;
	sourceCommit: string;
	stage: string;
	clientToken: string | null;
	peers: LaunchedPeer[];
	/** Peers that could not be launched, each with why. */
	peerFailures: Array<{ scope: PeerScope; error: string }>;
}

export interface RefusedLaunch {
	launched: false;
	reason: string;
}

/**
 * The tags on a box and its volumes. infra/runs/reap-boxes.ts finds boxes and
 * orphaned volumes by ledgermath-box and ledgermath-stage. July's reaper
 * requires ledgermath-runner=true, which a box never carries.
 */
export function boxTags(stage: string, sourceCommit: string, maxAgeMinutes?: number): Tag[] {
	return [
		{ Key: "Name", Value: `ledgermath-box-${stage}` },
		{ Key: "ledgermath-box", Value: "true" },
		{ Key: "ledgermath-stage", Value: stage },
		{ Key: "ledgermath-source-commit", Value: sourceCommit },
		...(maxAgeMinutes !== undefined && maxAgeMinutes !== MAX_BOX_AGE_MINUTES
			? [{ Key: MAX_AGE_MINUTES_TAG, Value: String(maxAgeMinutes) }]
			: []),
	];
}

/** A peer's tags: a box's, so the reaper ends it as it ends a box, and which peer it is. */
export function peerTags(stage: string, sourceCommit: string, scope: PeerScope, maxAgeMinutes?: number): Tag[] {
	return [
		{ Key: "Name", Value: `ledgermath-peer-${stage}` },
		...boxTags(stage, sourceCommit, maxAgeMinutes).filter((tag) => tag.Key !== "Name"),
		{ Key: "ledgermath-peer", Value: scope },
	];
}

/** A target's volumes, as RunInstances takes them: each deleted with the instance. */
export function blockDeviceMappings(volumes: readonly TargetVolume[]): BlockDeviceMapping[] {
	return volumes.map((volume) => ({
		DeviceName: volume.device,
		Ebs: {
			VolumeType: volume.type as VolumeType,
			VolumeSize: volume.size_gib,
			Iops: volume.iops,
			...(volume.throughput_mib_s === undefined ? {} : { Throughput: volume.throughput_mib_s }),
			DeleteOnTermination: true,
		},
	}));
}

/** Per-zone network and AMI settings for remote-region probe boxes. */
export interface RemoteRegionConfig {
	region: string;
	subnetId: string;
	securityGroupId: string;
	imageId: string;
	imageIdArm64: string;
}

/** What a launch reads from the function's environment (infra/runs/stack.ts). */
export interface LaunchSettings {
	stage: string;
	imageId: string;
	imageIdArm64: string;
	sourceCommit: string;
	bucket: string;
	sourceKey: string;
	region: string;
	targetTypes: string[];
	/** Scheduled remote targets as instanceType@zone pairs. */
	remoteTargets?: string[];
	/** Scheduled additional primary-Region AZ probe targets as instanceType@zone pairs. */
	azTargets?: string[];
	/** Per-zone default subnet IDs for additional primary-Region AZ probe launches. */
	azSubnets?: Record<string, string>;
	/** Per-zone config for remote-region probe launches. */
	remoteRegions?: Record<string, RemoteRegionConfig>;
	/** Cross-region S3 fixtures buckets, keyed by Region. */
	remoteFixturesBuckets?: Partial<Record<RemoteS3Region, string>>;
	subnetId: string;
	zone: string;
	/** Set when launching an additional primary-Region AZ probe so user-data passes LEDGERMATH_AZ_ZONE. */
	azZone?: string;
	/** The cross-AZ peers' subnet and zone; null when the schedule names no peer_zone. */
	peerSubnetId: string | null;
	peerZone: string | null;
	securityGroupId: string;
	instanceProfile: string;
	fixturesBucket: string;
	fixturesRole: string;
	scratchRole: string;
	/** The directory bucket; null when the stage has none (the schedule names no s3_express_zone). */
	express: { bucket: string; zoneId: string; role: string } | null;
	ec2Role: string;
	/** runner/box.sh, copied into the bundle. */
	boxScript: string;
}

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

/** The function's environment, as LaunchSettings. */
export function settingsFromEnvironment(): LaunchSettings {
	const remoteRegionsRaw = process.env.LEDGERMATH_REMOTE_REGIONS;
	const remoteFixturesRaw = process.env.LEDGERMATH_REMOTE_FIXTURES;
	const remoteTargetsRaw = process.env.LEDGERMATH_REMOTE_TARGETS;
	const azTargetsRaw = process.env.LEDGERMATH_AZ_TARGETS;
	const azSubnetsRaw = process.env.LEDGERMATH_AZ_SUBNETS;
	return {
		stage: required("LEDGERMATH_STAGE"),
		imageId: required("LEDGERMATH_IMAGE_ID"),
		imageIdArm64: required("LEDGERMATH_IMAGE_ID_ARM64"),
		sourceCommit: required("LEDGERMATH_SOURCE_COMMIT"),
		bucket: required("LEDGERMATH_BUCKET"),
		sourceKey: required("LEDGERMATH_SOURCE_KEY"),
		// The buckets are in this function's region: the stage made them all.
		region: required("AWS_REGION"),
		targetTypes: required("LEDGERMATH_TARGET_INSTANCE_TYPES").split(","),
		remoteTargets: remoteTargetsRaw ? remoteTargetsRaw.split(",").filter(Boolean) : [],
		azTargets: azTargetsRaw ? azTargetsRaw.split(",").filter(Boolean) : [],
		azSubnets: azSubnetsRaw ? (JSON.parse(azSubnetsRaw) as Record<string, string>) : {},
		remoteRegions: remoteRegionsRaw ? (JSON.parse(remoteRegionsRaw) as Record<string, RemoteRegionConfig>) : {},
		remoteFixturesBuckets: remoteFixturesRaw ? (JSON.parse(remoteFixturesRaw) as Partial<Record<RemoteS3Region, string>>) : {},
		subnetId: required("LEDGERMATH_SUBNET_ID"),
		zone: required("LEDGERMATH_ZONE"),
		peerSubnetId: process.env.LEDGERMATH_PEER_SUBNET_ID || null,
		peerZone: process.env.LEDGERMATH_PEER_ZONE || null,
		securityGroupId: required("LEDGERMATH_SECURITY_GROUP_ID"),
		instanceProfile: required("LEDGERMATH_INSTANCE_PROFILE"),
		fixturesBucket: required("LEDGERMATH_FIXTURES_BUCKET"),
		fixturesRole: required("LEDGERMATH_FIXTURES_ROLE"),
		scratchRole: required("LEDGERMATH_SCRATCH_ROLE"),
		express: process.env.LEDGERMATH_S3EXPRESS_BUCKET
			? {
					bucket: required("LEDGERMATH_S3EXPRESS_BUCKET"),
					zoneId: required("LEDGERMATH_S3EXPRESS_ZONE_ID"),
					role: required("LEDGERMATH_S3EXPRESS_ROLE"),
				}
			: null,
		ec2Role: required("LEDGERMATH_EC2_ROLE"),
		// Copied into the bundle from runner/box.sh (copyFiles in infra/runs/stack.ts).
		boxScript: readFileSync(join(process.cwd(), "box.sh"), "utf8"),
	};
}

/** The user-data variables of a box (with its Services and its peers) or of a peer (with none). */
export function boxVariables(settings: LaunchSettings, peers: readonly LaunchedPeer[] | null, runMinutes = DEFAULT_RUN_MINUTES): BoxVariables {
	const base = {
		bucket: settings.bucket,
		stage: settings.stage,
		sourceKey: settings.sourceKey,
		sourceCommit: settings.sourceCommit,
		region: settings.region,
		...(runMinutes === DEFAULT_RUN_MINUTES ? {} : { runMinutes }),
	};
	if (peers === null) return { ...base, role: "peer" };
	const sameAz = peers.find((peer) => peer.scope === "same_az");
	const crossAz = peers.find((peer) => peer.scope === "cross_az");
	const remoteFixtures: Partial<Record<RemoteS3Region, string>> = {};
	for (const region of REMOTE_S3_REGIONS) {
		const bucket = settings.remoteFixturesBuckets?.[region];
		if (bucket) remoteFixtures[region] = fixturesEndpoint(bucket, region);
	}
	return {
		...base,
		fixtures: { endpoint: fixturesEndpoint(settings.fixturesBucket, settings.region), region: settings.region, role: settings.fixturesRole },
		...(Object.keys(remoteFixtures).length > 0 ? { remoteFixtures } : {}),
		scratch: { role: settings.scratchRole },
		...(settings.express === null
			? {}
			: {
					express: {
						endpoint: s3ExpressEndpoint(settings.express.bucket, settings.express.zoneId, settings.region),
						bucket: settings.express.bucket,
						zoneId: settings.express.zoneId,
						role: settings.express.role,
					},
				}),
		ec2: { endpoint: ec2Endpoint(settings.region), role: settings.ec2Role },
		...(sameAz === undefined && crossAz === undefined
			? {}
			: {
					peers: {
						...(sameAz === undefined ? {} : { sameAz: { host: sameAz.host, zone: settings.zone } }),
						...(crossAz === undefined ? {} : { crossAz: { host: crossAz.host, zone: settings.peerZone as string } }),
					},
				}),
		...(settings.azZone === undefined ? {} : { azZone: settings.azZone }),
	};
}

/** The RunInstances request of a box (peers given, maybe none) or of a peer (scope given). */
export function runRequest(
	settings: LaunchSettings,
	instanceType: string,
	plan: LaunchPlan,
	who: { peers: readonly LaunchedPeer[] } | { peer: PeerScope },
	token: string | undefined,
): RunInstancesCommandInput {
	const peer = "peer" in who ? who.peer : null;
	const subnet = peer === "cross_az" ? settings.peerSubnetId : settings.subnetId;
	if (subnet === null) throw new Error("a cross-AZ peer needs LEDGERMATH_PEER_SUBNET_ID: the schedule names no peer_zone");
	const maxAgeMinutes = targetMaxBoxAgeMinutes({ run_minutes: plan.runMinutes });
	const tags =
		peer === null
			? boxTags(settings.stage, settings.sourceCommit, maxAgeMinutes)
			: peerTags(settings.stage, settings.sourceCommit, peer, maxAgeMinutes);
	const userData = buildUserData(
		settings.boxScript,
		boxVariables(settings, peer === null ? (who as { peers: readonly LaunchedPeer[] }).peers : null, plan.runMinutes),
	);
	return {
		ImageId: plan.arch === "arm64" ? settings.imageIdArm64 : settings.imageId,
		InstanceType: instanceType as _InstanceType,
		MinCount: 1,
		MaxCount: 1,
		ClientToken: token,
		IamInstanceProfile: { Name: settings.instanceProfile },
		// A public address reaches the package repository and S3 without a NAT gateway.
		NetworkInterfaces: [
			{
				DeviceIndex: 0,
				AssociatePublicIpAddress: true,
				SubnetId: subnet,
				Groups: [settings.securityGroupId],
			},
		],
		// A box's volumes beside its root volume; a peer needs none. Without
		// volumes the request is as it always was: the image's root volume alone.
		...(peer === null && plan.volumes.length > 0 ? { BlockDeviceMappings: blockDeviceMappings(plan.volumes) } : {}),
		UserData: Buffer.from(userData, "utf8").toString("base64"),
		InstanceInitiatedShutdownBehavior: "terminate",
		MetadataOptions: { HttpTokens: "required", HttpEndpoint: "enabled" },
		TagSpecifications: [
			{ ResourceType: "instance", Tags: tags },
			{ ResourceType: "volume", Tags: tags },
		],
	};
}

/** The EC2 calls the launch makes, so a test can stand in for EC2. */
export interface Ec2 {
	send(command: RunInstancesCommand | TerminateInstancesCommand): Promise<{
		Instances?: Array<{ InstanceId?: string; PrivateIpAddress?: string }>;
	}>;
}

/** The error's code, as the AWS SDK names it (its `name`), or "" for none. */
function errorCode(error: unknown): string {
	return error instanceof Error ? error.name : typeof error === "object" && error !== null && typeof (error as { name?: unknown }).name === "string" ? (error as { name: string }).name : "";
}

/**
 * Whether a RunInstances error says EC2 launched nothing: a capacity refusal,
 * or any other 4xx answer but IdempotentParameterMismatch, which says an
 * instance with this client token exists already, launched with other
 * parameters. A 5xx, a timeout, a dropped connection or an answer with no
 * instance ID say nothing of the kind: the instance may be up.
 */
export function definitelyNotLaunched(error: unknown): boolean {
	const code = errorCode(error);
	if (code === "IdempotentParameterMismatch") return false;
	if (/^Insufficient[A-Za-z]*Capacity$/.test(code)) return true;
	const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata?.httpStatusCode;
	return typeof status === "number" && status >= 400 && status < 500;
}

/**
 * What becomes of the peers of a box whose RunInstances failed. A scheduled
 * launch's peers are never terminated here: its client tokens are those of the
 * slot, so a replayed invocation of a slot whose box did launch gets back that
 * box's very peers (EC2 returns the instances it already started for those
 * tokens), and then, for the box, IdempotentParameterMismatch, a capacity
 * refusal or an error that says nothing. Nor can DescribeInstances by the
 * box's client token tell: EC2 is eventually consistent, and may list nothing
 * while the box is launching. Terminating the peers then would take them from
 * a box at work. They are left to their own shutdown timer (runner/box.sh)
 * and to the reaper (infra/runs/reap-boxes.ts), which ends them, tagged as
 * boxes, after MAX_AGE_MS. Only a launch by hand (no client token), whose
 * peers this very invocation started, has them terminated, and only when the
 * error says EC2 launched nothing. Returns what was done, for the log.
 */
export async function endPeersOfFailedBox(client: Ec2, peers: readonly LaunchedPeer[], token: string | undefined, error: unknown): Promise<string> {
	const ids = peers.map((peer) => peer.instanceId);
	const leave = (why: string) => {
		console.log(JSON.stringify({ message: "left the peers of a box that did not launch to the reaper", peers, why }));
		return `left to the reaper: ${why}`;
	};
	if (token !== undefined) return leave(`a scheduled launch (client token ${token}): its peers may be those of a box at work`);
	if (!definitelyNotLaunched(error)) return leave(`the error (${errorCode(error) || String(error)}) does not say EC2 launched nothing`);
	try {
		await client.send(new TerminateInstancesCommand({ InstanceIds: ids }));
		console.log(JSON.stringify({ message: "terminated the peers of a box that did not launch", peers }));
		return "terminated";
	} catch (terminating) {
		console.log(JSON.stringify({ message: "could not terminate the peers of a box that did not launch", peers, error: String(terminating) }));
		return `not terminated: ${String(terminating)}`;
	}
}

let defaultClient: Ec2 | null = null;
const regionalClients = new Map<string, Ec2>();

function clientForRegion(region: string, injected?: Ec2): Ec2 {
	if (injected !== undefined) return injected;
	let client = regionalClients.get(region);
	if (client === undefined) {
		client = new EC2Client({ region }) as unknown as Ec2;
		regionalClients.set(region, client);
	}
	return client;
}

export async function handler(event: unknown): Promise<LaunchResult | RefusedLaunch> {
	return launch(event, new Date());
}

/** The launch, with the time it runs at given, so a test can say when that is. */
export async function launch(event: unknown, now: Date, ec2?: Ec2, settings?: LaunchSettings): Promise<LaunchResult | RefusedLaunch> {
	const late = lateness(event, now);
	if (late !== undefined) {
		console.log(JSON.stringify({ message: "refused a late scheduled launch", reason: late }));
		return { launched: false, reason: late };
	}
	const instanceType = requestedInstanceType(event);
	const zone = requestedZone(event);
	const remoteTargets = settings?.remoteTargets ?? (process.env.LEDGERMATH_REMOTE_TARGETS ? process.env.LEDGERMATH_REMOTE_TARGETS.split(",").filter(Boolean) : []);
	const azTargets = settings?.azTargets ?? (process.env.LEDGERMATH_AZ_TARGETS ? process.env.LEDGERMATH_AZ_TARGETS.split(",").filter(Boolean) : []);
	const unscheduled = unscheduledType(event, settings?.targetTypes ?? required("LEDGERMATH_TARGET_INSTANCE_TYPES").split(","), remoteTargets, azTargets);
	if (unscheduled !== undefined) {
		console.log(JSON.stringify({ message: "refused a scheduled launch of a type that is not a target", reason: unscheduled }));
		return { launched: false, reason: unscheduled };
	}

	const baseConfig = settings ?? settingsFromEnvironment();
	let config = baseConfig;
	let client: Ec2;
	let plan: LaunchPlan;

	if (zone !== undefined && zone !== baseConfig.zone) {
		const azSubnet = baseConfig.azSubnets?.[zone];
		if (azSubnet !== undefined) {
			config = {
				...baseConfig,
				zone,
				azZone: zone,
				subnetId: azSubnet,
				peerSubnetId: null,
				peerZone: null,
			};
			client = ec2 ?? (defaultClient ??= new EC2Client({}) as unknown as Ec2);
			const azTarget = AZ_TARGETS.find((candidate) => candidate.instance_type === instanceType && candidate.zone === zone);
			plan = {
				arch: azTarget?.arch ?? requestedArch(event) ?? "x86_64",
				volumes: [],
				peers: [],
				runMinutes: DEFAULT_RUN_MINUTES,
			};
		} else {
			const remote = baseConfig.remoteRegions?.[zone];
			if (remote === undefined) {
				const configured = [...Object.keys(baseConfig.azSubnets ?? {}), ...Object.keys(baseConfig.remoteRegions ?? {})];
				throw new Error(`no subnet or remote Region is configured for zone ${zone} (configured: ${configured.join(", ") || "none"})`);
			}
			config = {
				...baseConfig,
				zone,
				subnetId: remote.subnetId,
				securityGroupId: remote.securityGroupId,
				imageId: remote.imageId,
				imageIdArm64: remote.imageIdArm64,
				peerSubnetId: null,
				peerZone: null,
			};
			client = clientForRegion(remote.region, ec2);
			const remoteTarget = REMOTE_TARGETS.find((candidate) => candidate.instance_type === instanceType && candidate.zone === zone);
			plan = {
				arch: remoteTarget?.arch ?? requestedArch(event) ?? "x86_64",
				volumes: [],
				peers: [],
				runMinutes: DEFAULT_RUN_MINUTES,
			};
		}
	} else {
		client = ec2 ?? (defaultClient ??= new EC2Client({}) as unknown as Ec2);
		plan = launchPlan(instanceType, requestedArch(event));
	}
	const token = clientToken(config.stage, event);

	const peers: LaunchedPeer[] = [];
	const peerFailures: Array<{ scope: PeerScope; error: string }> = [];
	for (const scope of plan.peers) {
		try {
			const result = await client.send(new RunInstancesCommand(runRequest(config, instanceType, plan, { peer: scope }, peerClientToken(config.stage, event, scope))));
			const instance = result.Instances?.[0];
			if (!instance?.InstanceId || !instance.PrivateIpAddress) throw new Error("RunInstances returned no instance id or private address");
			peers.push({ scope, instanceId: instance.InstanceId, host: instance.PrivateIpAddress });
			console.log(JSON.stringify({ message: "launched a ledgermath peer", scope, instanceId: instance.InstanceId, host: instance.PrivateIpAddress }));
		} catch (error) {
			const said = error instanceof Error ? error.message : String(error);
			peerFailures.push({ scope, error: said });
			console.log(JSON.stringify({ message: "could not launch a ledgermath peer; the box goes without it", scope, error: said }));
		}
	}

	let instanceId: string | undefined;
	try {
		const result = await client.send(new RunInstancesCommand(runRequest(config, instanceType, plan, { peers }, token)));
		instanceId = result.Instances?.[0]?.InstanceId;
		if (!instanceId) throw new Error("RunInstances returned no instance id");
	} catch (error) {
		// A peer without its box would serve nobody until its own timer; but a
		// peer may be a box's at work, given back to a replay (endPeersOfFailedBox).
		if (peers.length > 0) await endPeersOfFailedBox(client, peers, token, error);
		throw error;
	}
	const launched: LaunchResult = {
		launched: true,
		instanceId,
		instanceType,
		imageId: plan.arch === "arm64" ? config.imageIdArm64 : config.imageId,
		sourceCommit: config.sourceCommit,
		stage: config.stage,
		clientToken: token ?? null,
		peers,
		peerFailures,
	};
	console.log(JSON.stringify({ message: "launched a ledgermath box", ...launched }));
	return launched;
}
