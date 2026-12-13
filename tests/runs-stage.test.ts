import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Instance, Tag, Volume } from "@aws-sdk/client-ec2";

import {
	GITHUB_OIDC_AUDIENCE,
	GITHUB_OIDC_URL,
	type PolicyDocument,
	readPolicy,
	trustPolicy,
} from "../infra/runs/github-role";
import { BOX_EC2_READS, BOX_WRITES, boxPolicy } from "../infra/runs/box-role";
import { boxTags, definitelyNotLaunched, type Ec2, endPeersOfFailedBox, type LaunchSettings, launch, peerTags } from "../infra/runs/launch-box";
import {
	clientToken,
	LATEST_START_MS,
	lateness,
	peerClientToken,
	requestedArch,
	requestedInstanceType,
	SCHEDULED_TIME_PLACEHOLDER,
	scheduledEvent,
	unscheduledType,
} from "../infra/runs/launch-event";
import { REMOTE_S3_REGIONS } from "../infra/runs/fixtures";
import { LAUNCH_SCHEDULES, launchPlan, launchSchedules, PEER_ZONE, REMOTE_TARGETS, S3_EXPRESS_ZONE, SCHEDULE, TARGETS, ZONE } from "../infra/runs/placement";
import { MAX_AGE_MS, MAX_EXTENDED_AGE_MS, maxAgeMsFor, staleBoxes, staleVolumes } from "../infra/runs/reap-boxes";
import {
	DEFAULT_RUN_MINUTES,
	MAX_AGE_MINUTES_TAG,
	MAX_BOX_AGE_MINUTES,
	MAX_EXTENDED_BOX_AGE_MINUTES,
	PEER_PORT_COUNT,
	PEER_PORT_FIRST,
	SHUTDOWN_GRACE_MINUTES,
	targetMaxBoxAgeMinutes,
	targetShutdownMinutes,
} from "../infra/runs/schedule";
import { BOX_MARKER, buildUserData, USER_DATA_LIMIT_BYTES } from "../infra/runs/user-data";

const BOX_SH = readFileSync(join(import.meta.dir, "..", "runner", "box.sh"), "utf8");
const STACK = readFileSync(join(import.meta.dir, "..", "infra", "runs", "stack.ts"), "utf8");
const COMMIT = "537d4f1bd2fa883c897456d16a9b7c9a49548b05";
const VARIABLES = {
	bucket: "ledgermath-smr-runs-runsbucketbucket-abcdefgh",
	stage: "smr-runs",
	sourceKey: `source/${COMMIT}.tar.gz`,
	sourceCommit: COMMIT,
	region: "us-east-2",
	fixtures: {
		endpoint: "https://ledgermath-smr-runs-fixturesbucketbucket-abcdefgh.s3.us-east-2.amazonaws.com",
		region: "us-east-2",
		role: "arn:aws:iam::123456789012:role/FixturesReaderRole-0123456",
	},
};

describe("the user-data", () => {
	const userData = buildUserData(BOX_SH, VARIABLES);

	test("is the variables, the marker, then runner/box.sh without its first line", () => {
		const [header, body] = userData.split(`${BOX_MARKER}\n`);
		expect(header).toBe(
			[
				"#!/usr/bin/env bash",
				`export LEDGERMATH_BUCKET=${VARIABLES.bucket}`,
				"export LEDGERMATH_STAGE=smr-runs",
				`export LEDGERMATH_SOURCE_KEY=source/${COMMIT}.tar.gz`,
				`export LEDGERMATH_SOURCE_COMMIT=${COMMIT}`,
				"export AWS_DEFAULT_REGION=us-east-2",
				`export LEDGERMATH_FIXTURES_ENDPOINT=${VARIABLES.fixtures.endpoint}`,
				"export LEDGERMATH_FIXTURES_REGION=us-east-2",
				`export LEDGERMATH_FIXTURES_ROLE=${VARIABLES.fixtures.role}`,
				"",
			].join("\n"),
		);
		expect(body).toBe(BOX_SH.slice(BOX_SH.indexOf("\n") + 1));
	});

	test("uses the marker runner/box.sh looks for", () => {
		expect(BOX_SH).toContain(`MARKER="${BOX_MARKER}"`);
	});

	test("fits EC2's user-data limit with room to spare", () => {
		expect(Buffer.byteLength(userData)).toBeLessThan(USER_DATA_LIMIT_BYTES * 0.75);
	});

	test("refuses values a shell would read as more than a word", () => {
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, bucket: "a b" })).toThrow();
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, stage: "$(reboot)" })).toThrow();
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, sourceCommit: "537d4f1" })).toThrow();
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, fixtures: { ...VARIABLES.fixtures, endpoint: "https://a b" } })).toThrow();
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, fixtures: { ...VARIABLES.fixtures, role: "`id`" } })).toThrow();
	});
});

describe("the launch", () => {
	test("launches the instance type the payload names, any type for a launch by hand", () => {
		expect(requestedInstanceType({ instanceType: "c6i.large" })).toBe("c6i.large");
		expect(requestedInstanceType({ instanceType: "u-6tb1.metal" })).toBe("u-6tb1.metal");
	});

	test("refuses a payload that names no instance type, so none is launched by omission", () => {
		expect(() => requestedInstanceType(undefined)).toThrow("the payload must name an EC2 instance type");
		expect(() => requestedInstanceType({})).toThrow("the payload must name an EC2 instance type");
		expect(() => requestedInstanceType({ scheduledTime: "2026-11-12T22:10:00Z" })).toThrow();
	});

	test("refuses an instance type that is not one", () => {
		expect(() => requestedInstanceType({ instanceType: 5 })).toThrow();
		expect(() => requestedInstanceType({ instanceType: "c6i.large --dry-run" })).toThrow();
	});
});

/** One target's payload as EventBridge Scheduler delivers it at `time`. */
const delivered = (time: string, instanceType = "c6i.8xlarge"): unknown =>
	JSON.parse(JSON.stringify(scheduledEvent(instanceType)).replace(SCHEDULED_TIME_PLACEHOLDER, time));

describe("a late scheduled launch", () => {
	const slot = delivered("2026-11-12T22:10:00Z");
	const at = (time: string): Date => new Date(time);

	test("is started up to ten minutes after its scheduled time", () => {
		expect(LATEST_START_MS).toBe(10 * 60 * 1000);
		expect(lateness(slot, at("2026-11-12T22:10:00Z"))).toBeUndefined();
		expect(lateness(slot, at("2026-11-12T22:20:00Z"))).toBeUndefined();
		expect(lateness(slot, at("2026-11-12T22:09:00Z"))).toBeUndefined(); // a clock a little behind
	});

	test("is refused after that, saying why", () => {
		expect(lateness(slot, at("2026-11-12T22:20:01Z"))).toContain("601 s late");
		expect(lateness(slot, at("2026-11-12T23:00:00Z"))).toContain("2026-11-12T22:10:00Z");
	});

	test("never applies to a launch by hand", () => {
		expect(lateness({}, at("2030-01-01T00:00:00Z"))).toBeUndefined();
		expect(lateness({ instanceType: "c6i.large" }, at("2030-01-01T00:00:00Z"))).toBeUndefined();
	});

	test("is refused by the handler without launching, and without throwing", async () => {
		// Nothing of the launch's configuration is set here, and no AWS call can
		// succeed: the refusal has to come before either is needed.
		const outcome = await launch(slot, at("2026-11-12T23:00:00Z"));
		expect(outcome.launched).toBe(false);
		expect(outcome.launched === false && outcome.reason).toContain("3000 s late");
	});
});

describe("a scheduled launch of a type that is not a target", () => {
	const targets = ["c6i.8xlarge", "m5.large"];

	test("is refused, saying why", () => {
		expect(unscheduledType(delivered("2026-11-12T22:10:00Z", "c6i.8xlarge"), targets)).toBeUndefined();
		expect(unscheduledType(delivered("2026-11-12T22:20:00Z", "m5.large"), targets)).toBeUndefined();
		const reason = unscheduledType(delivered("2026-11-12T22:10:00Z", "c6i.32xlarge"), targets);
		expect(reason).toContain("names c6i.32xlarge, which is not a target of the deployed schedule (c6i.8xlarge, m5.large)");
	});

	test("is any type at all when launched by hand, without a scheduled time", () => {
		expect(unscheduledType({ instanceType: "c6i.32xlarge" }, targets)).toBeUndefined();
		expect(unscheduledType({ instanceType: "c6i.large" }, [])).toBeUndefined();
	});

	test("is refused by the handler before any configuration or AWS call is needed", async () => {
		const before = process.env.LEDGERMATH_TARGET_INSTANCE_TYPES;
		process.env.LEDGERMATH_TARGET_INSTANCE_TYPES = targets.join(",");
		try {
			const outcome = await launch(delivered("2026-11-12T22:10:00Z", "c6i.32xlarge"), new Date("2026-11-12T22:10:01Z"));
			expect(outcome.launched).toBe(false);
			expect(outcome.launched === false && outcome.reason).toContain("c6i.32xlarge, which is not a target");
		} finally {
			if (before === undefined) delete process.env.LEDGERMATH_TARGET_INSTANCE_TYPES;
			else process.env.LEDGERMATH_TARGET_INSTANCE_TYPES = before;
		}
	});
});

describe("the launch's client token", () => {
	test("is the same for every invocation of one scheduled slot, so EC2 starts one box", () => {
		const first = clientToken("smr-runs", delivered("2026-11-12T22:10:00Z"));
		const again = clientToken("smr-runs", delivered("2026-11-12T22:10:00Z"));
		expect(first).toBeDefined();
		expect(again).toBe(first);
		expect(first?.length).toBeLessThanOrEqual(64); // EC2's limit
	});

	test("differs from slot to slot, from stage to stage, and from type to type", () => {
		const tokens = new Set([
			clientToken("smr-runs", delivered("2026-11-12T22:10:00Z")),
			clientToken("smr-runs", delivered("2026-11-13T22:10:00Z")),
			clientToken("smr-runs", delivered("2026-11-13T04:10:00Z")),
			clientToken("dev-runs", delivered("2026-11-12T22:10:00Z")),
			clientToken("smr-runs", delivered("2026-11-12T22:10:00Z", "m5.large")),
		]);
		expect(tokens.size).toBe(5);
	});

	test("comes from the stage, the instance type and the scheduled time", () => {
		const expected = createHash("sha256").update("ledgermath-box smr-runs c8i.2xlarge 2026-11-12T04:30:00Z").digest("hex");
		expect(clientToken("smr-runs", delivered("2026-11-12T04:30:00Z", "c8i.2xlarge"))).toBe(expected);
	});

	test("is two tokens, so two boxes, for two targets that boot at the same minute", () => {
		const schedules = launchSchedules([
			{ instance_type: "c8i.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["04:30"] },
			{ instance_type: "c8a.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["04:30"] },
		]);
		expect(schedules.map((schedule) => [schedule.expression, schedule.event])).toEqual([
			["cron(30 4 * * ? *)", { scheduledTime: "<aws.scheduler.scheduled-time>", instanceType: "c8i.2xlarge" }],
			["cron(30 4 * * ? *)", { scheduledTime: "<aws.scheduler.scheduled-time>", instanceType: "c8a.2xlarge" }],
		]);
		// What each schedule delivers at 04:30, and the token each launch uses.
		const payloads = schedules.map((schedule) =>
			JSON.parse(JSON.stringify(schedule.event).replace(SCHEDULED_TIME_PLACEHOLDER, "2026-11-12T04:30:00Z")),
		);
		expect(payloads).toEqual([
			{ scheduledTime: "2026-11-12T04:30:00Z", instanceType: "c8i.2xlarge" },
			{ scheduledTime: "2026-11-12T04:30:00Z", instanceType: "c8a.2xlarge" },
		]);
		const [first, second] = payloads.map((payload) => clientToken("smr-runs", payload));
		expect(first).toHaveLength(64);
		expect(second).toHaveLength(64);
		expect(first).not.toBe(second);
		// And each is stable across repeated invocations of its slot.
		expect(clientToken("smr-runs", payloads[0])).toBe(first);
	});

	test("is left to the SDK, fresh each time, for a launch by hand", () => {
		expect(clientToken("smr-runs", {})).toBeUndefined();
		expect(clientToken("smr-runs", { instanceType: "c6i.large" })).toBeUndefined();
		expect(clientToken("smr-runs", undefined)).toBeUndefined();
	});

	test("refuses a payload whose placeholder was not replaced, rather than reuse one token every day", () => {
		expect(() => clientToken("smr-runs", scheduledEvent("c6i.8xlarge"))).toThrow();
		expect(() => clientToken("smr-runs", { scheduledTime: "yesterday", instanceType: "c6i.8xlarge" })).toThrow();
	});

	test("refuses a scheduled payload that names no instance type", () => {
		expect(() => clientToken("smr-runs", { scheduledTime: "2026-11-12T22:10:00Z" })).toThrow("the payload must name an EC2 instance type");
	});
});

describe("the reaper", () => {
	const now = Date.parse("2026-11-12T23:00:00Z");
	const instance = (id: string, tags: Tag[], minutesOld: number): Instance => ({
		InstanceId: id,
		Tags: tags,
		LaunchTime: new Date(now - minutesOld * 60 * 1000),
	});
	const julysTags: Tag[] = [
		{ Key: "ledgermath-runner", Value: "true" },
		{ Key: "ledgermath-stage", Value: "smr" },
	];

	test("terminates this stage's boxes that outlived their own timer, and nothing else", () => {
		const instances = [
			instance("i-stuck", boxTags("smr-runs", COMMIT), 71),
			instance("i-running", boxTags("smr-runs", COMMIT), 30),
			instance("i-at-its-timer", boxTags("smr-runs", COMMIT), 65),
			instance("i-other-stage", boxTags("dev-runs", COMMIT), 300),
			instance("i-july", julysTags, 300),
			instance("i-untagged", [], 300),
		];
		expect(staleBoxes(instances, "smr-runs", now)).toEqual(["i-stuck"]);
	});

	test("waits past the box's own shutdown timer (65m default / 95m for 85m targets), which follows its work budget and peers' 2m margin", () => {
		const timer = Number(/^SHUTDOWN_MINUTES="\$\{LEDGERMATH_SHUTDOWN_MINUTES:-(\d+)\}"$/m.exec(BOX_SH)?.[1]);
		expect(timer).toBe(DEFAULT_RUN_MINUTES + SHUTDOWN_GRACE_MINUTES);
		expect(timer).toBe(65);
		expect(BOX_SH).toContain('SHUTDOWN_SECONDS=$((SHUTDOWN_MINUTES * 60))');
		expect(BOX_SH).toContain('if shutdown -h "+$SHUTDOWN_MINUTES"');
		expect(BOX_SH).toContain('nohup sh -c "sleep $SHUTDOWN_SECONDS; poweroff -f"');
		expect(BOX_SH).toContain("${LEDGERMATH_RUN_SECONDS:-3300}");
		expect(BOX_SH).toContain("PEER_SECONDS=$((SHUTDOWN_SECONDS - 120))");
		expect(BOX_SH).toContain("$((BOX_STARTED + PEER_SECONDS - $(date +%s)))");
		// The budget, then 10 minutes for the TERM's grace and the uploads; a peer stops 2 minutes before the timer.
		expect(3300 + 10 * 60).toBe(timer * 60);
		expect(MAX_AGE_MS).toBeGreaterThan(timer * 60 * 1000);
		// Extended 85m targets: 85m work -> 95m shutdown -> 100m reaper (clamped at 105m max).
		expect(targetShutdownMinutes({ run_minutes: 85 })).toBe(95);
		expect(targetMaxBoxAgeMinutes({ run_minutes: 85 })).toBe(100);
		expect(MAX_EXTENDED_AGE_MS).toBe(MAX_EXTENDED_BOX_AGE_MINUTES * 60 * 1000);
	});

	test("honors ledgermath-max-age-minutes tags for extended-budget boxes and volumes, clamped to MAX_EXTENDED_BOX_AGE_MINUTES", () => {
		const extendedTags = boxTags("smr-runs", COMMIT, 100);
		expect(extendedTags).toContainEqual({ Key: MAX_AGE_MINUTES_TAG, Value: "100" });
		expect(boxTags("smr-runs", COMMIT, MAX_BOX_AGE_MINUTES).map((t) => t.Key)).not.toContain(MAX_AGE_MINUTES_TAG);
		const bogusTags = [...boxTags("smr-runs", COMMIT), { Key: MAX_AGE_MINUTES_TAG, Value: "99999" }];
		const invalidTags = [...boxTags("smr-runs", COMMIT), { Key: MAX_AGE_MINUTES_TAG, Value: "never" }];
		expect(maxAgeMsFor({ Tags: extendedTags })).toBe(100 * 60_000);
		expect(maxAgeMsFor({ Tags: bogusTags })).toBe(MAX_EXTENDED_AGE_MS);
		expect(maxAgeMsFor({ Tags: invalidTags })).toBe(MAX_AGE_MS);

		const instances = [
			instance("i-ext-ok-75m", extendedTags, 75),
			instance("i-ext-ok-99m", extendedTags, 99),
			instance("i-ext-stale-101m", extendedTags, 101),
			instance("i-bogus-clamped-106m", bogusTags, 106),
			instance("i-invalid-default-71m", invalidTags, 71),
		];
		expect(staleBoxes(instances, "smr-runs", now)).toEqual(["i-ext-stale-101m", "i-bogus-clamped-106m", "i-invalid-default-71m"]);

		const volume = (id: string, tags: Tag[], minutesOld: number): Volume => ({
			VolumeId: id,
			Tags: tags,
			State: "available",
			CreateTime: new Date(now - minutesOld * 60 * 1000),
			Attachments: [],
		});
		expect(
			staleVolumes([volume("vol-ext-ok", extendedTags, 95), volume("vol-ext-stale", extendedTags, 101)], "smr-runs", now),
		).toEqual(["vol-ext-stale"]);
	});

	test("a box never carries the tag July's reaper selects on", () => {
		expect(boxTags("smr-runs", COMMIT).map((tag) => tag.Key)).not.toContain("ledgermath-runner");
	});

	test("ends a peer as it ends a box: a peer carries a box's tags", () => {
		expect(staleBoxes([instance("i-peer", peerTags("smr-runs", COMMIT, "cross_az"), 71)], "smr-runs", now)).toEqual(["i-peer"]);
	});

	test("deletes this stage's detached volumes that outlived their box, and nothing else", () => {
		const volume = (id: string, tags: Tag[], minutesOld: number, state = "available", attached = false): Volume => ({
			VolumeId: id,
			Tags: tags,
			State: state as Volume["State"],
			CreateTime: new Date(now - minutesOld * 60 * 1000),
			Attachments: attached ? [{ InstanceId: "i-1", State: "attached" }] : [],
		});
		const volumes = [
			volume("vol-orphan", boxTags("smr-runs", COMMIT), 71),
			volume("vol-young", boxTags("smr-runs", COMMIT), 30),
			volume("vol-in-use", boxTags("smr-runs", COMMIT), 300, "in-use", true),
			volume("vol-attached-available", boxTags("smr-runs", COMMIT), 300, "available", true),
			volume("vol-other-stage", boxTags("dev-runs", COMMIT), 300),
			volume("vol-july", julysTags, 300),
			volume("vol-untagged", [], 300),
		];
		expect(staleVolumes(volumes, "smr-runs", now)).toEqual(["vol-orphan"]);
	});

	test("is allowed to describe volumes, and to delete only this stage's", () => {
		expect(STACK).toContain('{ actions: ["ec2:DescribeInstances", "ec2:DescribeVolumes"], resources: ["*"] },');
		const reaper = STACK.slice(STACK.indexOf('new sst.aws.CronV2("BoxReaper"'));
		expect(reaper).toContain('actions: ["ec2:TerminateInstances", "ec2:DeleteVolume"],');
		expect(reaper).toContain('{ test: "StringEquals", variable: "aws:ResourceTag/ledgermath-stage", values: [$app.stage] },');
	});
});

/** A launch's settings, as the stack's environment gives them, with the committed box.sh. */
const SETTINGS: LaunchSettings = {
	stage: "smr-runs",
	imageId: "ami-03499a87bbb39a09a",
	imageIdArm64: "ami-0c733c932f5acc836",
	sourceCommit: COMMIT,
	bucket: VARIABLES.bucket,
	sourceKey: VARIABLES.sourceKey,
	region: "us-east-2",
	targetTypes: ["c6i.8xlarge", "c8g.2xlarge", "m6id.2xlarge"],
	subnetId: "subnet-aaaa",
	zone: "us-east-2c",
	peerSubnetId: "subnet-bbbb",
	peerZone: "us-east-2b",
	securityGroupId: "sg-1234",
	instanceProfile: "BoxProfile-1234",
	fixturesBucket: "ledgermath-smr-runs-fixturesbucketbucket-abcdefgh",
	fixturesRole: "arn:aws:iam::123456789012:role/FixturesReaderRole-0123456",
	scratchRole: "arn:aws:iam::123456789012:role/FixturesScratchRole-0123456",
	express: { bucket: "lm-smr-runs-123456789012--use2-az2--x-s3", zoneId: "use2-az2", role: "arn:aws:iam::123456789012:role/S3ExpressRole-0123456" },
	ec2Role: "arn:aws:iam::123456789012:role/Ec2ProbeRole-0123456",
	boxScript: BOX_SH,
};

/** An error as the AWS SDK throws one: its code as `name`, and the HTTP status. */
function ec2Error(code: string, httpStatusCode: number | undefined): Error {
	const error = new Error(code);
	error.name = code;
	if (httpStatusCode !== undefined) Object.assign(error, { $metadata: { httpStatusCode } });
	return error;
}

/**
 * A stand-in for EC2 that records each request and answers RunInstances with
 * an instance and an address. As EC2 does, a RunInstances with a client token
 * it has seen returns the same instance, or throws IdempotentParameterMismatch
 * when its other parameters differ. `failOn` throws `failWith` (a capacity refusal by
 * default) for the requests it picks.
 */
function fakeEc2(failOn: (input: Record<string, unknown>, index: number) => boolean = () => false, failWith: () => unknown = () => ec2Error("InsufficientInstanceCapacity", 500)) {
	const sent: Array<{ kind: string; input: Record<string, unknown> }> = [];
	const launched = new Map<string, { id: string; host: string; request: string }>();
	return {
		sent,
		launched,
		client: {
			async send(command: { input: unknown; constructor: { name: string } }) {
				const input = command.input as Record<string, unknown>;
				const index = sent.length;
				sent.push({ kind: command.constructor.name, input });
				if (failOn(input, index)) throw failWith();
				if (command.constructor.name === "RunInstancesCommand" && typeof input.ClientToken === "string") {
					const request = JSON.stringify(input);
					const before = launched.get(input.ClientToken);
					if (before !== undefined && before.request !== request) throw ec2Error("IdempotentParameterMismatch", 400);
					if (before !== undefined) return { Instances: [{ InstanceId: before.id, PrivateIpAddress: before.host }] };
					launched.set(input.ClientToken, { id: `i-${index}`, host: `10.0.${index}.7`, request });
				}
				return { Instances: [{ InstanceId: `i-${index}`, PrivateIpAddress: `10.0.${index}.7` }] };
			},
		} as unknown as Ec2,
	};
}

const userDataOf = (input: Record<string, unknown>): string => Buffer.from(String(input.UserData), "base64").toString("utf8");
const headerOf = (input: Record<string, unknown>): string => userDataOf(input).split(`${BOX_MARKER}\n`)[0] as string;

describe("the launch of a box, its volumes and its peers", () => {
	const now = new Date("2026-11-12T01:10:01Z");

	test("launches a box of a type without peers or volumes as it always did: one request, the x86_64 image, no block devices", async () => {
		const ec2 = fakeEc2();
		const outcome = await launch(delivered("2026-11-12T04:10:00Z", "c6i.8xlarge"), new Date("2026-11-12T04:10:01Z"), ec2.client, SETTINGS);
		expect(outcome).toMatchObject({ launched: true, instanceId: "i-0", imageId: SETTINGS.imageId, peers: [], peerFailures: [] });
		expect(ec2.sent.map((call) => call.kind)).toEqual(["RunInstancesCommand"]);
		const input = ec2.sent[0]?.input ?? {};
		expect(input.BlockDeviceMappings).toBeUndefined();
		expect(input.ImageId).toBe(SETTINGS.imageId);
		expect(input.ClientToken).toBe(clientToken("smr-runs", delivered("2026-11-12T04:10:00Z", "c6i.8xlarge")));
		expect(headerOf(input)).not.toContain("LEDGERMATH_PEER_");
		expect(headerOf(input)).not.toContain("LEDGERMATH_BOX_ROLE");
		for (const name of ["LEDGERMATH_FIXTURES_ROLE", "LEDGERMATH_SCRATCH_ROLE", "LEDGERMATH_S3EXPRESS_ENDPOINT", "LEDGERMATH_EC2_ENDPOINT"]) expect(headerOf(input)).toContain(`export ${name}=`);
		expect(headerOf(input)).toContain(`export LEDGERMATH_S3EXPRESS_ENDPOINT=https://${SETTINGS.express?.bucket}.s3express-use2-az2.us-east-2.amazonaws.com`);
		expect(headerOf(input)).toContain("export LEDGERMATH_EC2_ENDPOINT=https://ec2.us-east-2.amazonaws.com");
	});

	test("launches an arm64 target's two peers first, each of its own type, one in each zone, then the box naming their addresses", async () => {
		const ec2 = fakeEc2();
		const slot = delivered("2026-11-12T01:10:00Z", "c8g.2xlarge");
		const outcome = await launch(slot, now, ec2.client, SETTINGS);
		expect(outcome).toMatchObject({
			launched: true,
			instanceId: "i-2",
			imageId: SETTINGS.imageIdArm64,
			peers: [
				{ scope: "same_az", instanceId: "i-0", host: "10.0.0.7" },
				{ scope: "cross_az", instanceId: "i-1", host: "10.0.1.7" },
			],
		});
		const [same, cross, box] = ec2.sent.map((call) => call.input);
		for (const input of [same, cross, box]) {
			expect(input?.InstanceType).toBe("c8g.2xlarge");
			expect(input?.ImageId).toBe(SETTINGS.imageIdArm64);
			expect(input?.BlockDeviceMappings).toBeUndefined();
			expect(input?.InstanceInitiatedShutdownBehavior).toBe("terminate");
		}
		const subnets = [same, cross, box].map((input) => (input?.NetworkInterfaces as Array<{ SubnetId: string; Groups: string[] }>)[0]);
		expect(subnets.map((nic) => nic?.SubnetId)).toEqual(["subnet-aaaa", "subnet-bbbb", "subnet-aaaa"]);
		for (const nic of subnets) expect(nic?.Groups).toEqual(["sg-1234"]);
		// Each its own token, from the slot: a repeated invocation starts each at most once.
		const tokens = [same, cross, box].map((input) => input?.ClientToken);
		expect(new Set(tokens).size).toBe(3);
		expect(tokens).toEqual([peerClientToken("smr-runs", slot, "same_az"), peerClientToken("smr-runs", slot, "cross_az"), clientToken("smr-runs", slot)]);
		// A peer is told it is one, and given no Service.
		for (const input of [same, cross]) {
			expect(headerOf(input ?? {})).toContain("export LEDGERMATH_BOX_ROLE=peer");
			expect(headerOf(input ?? {})).not.toMatch(/FIXTURES|SCRATCH|S3EXPRESS|EC2_|PEER_SAME|PEER_CROSS/);
			const tags = ((input?.TagSpecifications as Array<{ Tags: Tag[] }>)[0]?.Tags ?? []).map((tag) => [tag.Key, tag.Value]);
			expect(tags).toContainEqual(["ledgermath-box", "true"]);
			expect(tags).toContainEqual(["ledgermath-stage", "smr-runs"]);
		}
		expect(headerOf(box ?? {})).toContain("export LEDGERMATH_PEER_SAME_AZ=10.0.0.7\nexport LEDGERMATH_PEER_SAME_AZ_ZONE=us-east-2c\nexport LEDGERMATH_PEER_CROSS_AZ=10.0.1.7\nexport LEDGERMATH_PEER_CROSS_AZ_ZONE=us-east-2b");
		expect(Buffer.byteLength(userDataOf(box ?? {}))).toBeLessThan(USER_DATA_LIMIT_BYTES * 0.75);
	});

	test("launches a target's EBS volumes with it, each deleted with the instance and tagged as the box is", async () => {
		const ec2 = fakeEc2();
		await launch(delivered("2026-11-12T01:30:00Z", "m6id.2xlarge"), new Date("2026-11-12T01:30:01Z"), ec2.client, SETTINGS);
		const input = ec2.sent[0]?.input ?? {};
		expect(ec2.sent.length).toBe(1);
		expect(input.ImageId).toBe(SETTINGS.imageId);
		expect(input.BlockDeviceMappings).toEqual([
			{ DeviceName: "/dev/sdf", Ebs: { VolumeType: "gp3", VolumeSize: 32, Iops: 16000, Throughput: 1000, DeleteOnTermination: true } },
			{ DeviceName: "/dev/sdg", Ebs: { VolumeType: "io2", VolumeSize: 32, Iops: 16000, DeleteOnTermination: true } },
			{ DeviceName: "/dev/sdh", Ebs: { VolumeType: "io2", VolumeSize: 64, Iops: 32000, DeleteOnTermination: true } },
		]);
		expect(input.TagSpecifications).toEqual([
			{ ResourceType: "instance", Tags: boxTags("smr-runs", COMMIT) },
			{ ResourceType: "volume", Tags: boxTags("smr-runs", COMMIT) },
		]);
	});

	test("launches the box without a peer that could not be launched, saying so; its peer entries then say why they were not run", async () => {
		const ec2 = fakeEc2((_input, index) => index === 1);
		const outcome = await launch(delivered("2026-11-12T01:10:00Z", "c8g.2xlarge"), now, ec2.client, SETTINGS);
		expect(outcome).toMatchObject({ launched: true, peers: [{ scope: "same_az" }], peerFailures: [{ scope: "cross_az", error: "InsufficientInstanceCapacity" }] });
		const box = ec2.sent[2]?.input ?? {};
		expect(headerOf(box)).toContain("export LEDGERMATH_PEER_SAME_AZ=10.0.0.7");
		expect(headerOf(box)).not.toContain("LEDGERMATH_PEER_CROSS_AZ");
	});

	test("a scheduled launch whose box EC2 refused, with DescribeInstances (eventually consistent) listing nothing for its token: its peers are NOT terminated, but left to their shutdown timer and the reaper", async () => {
		const ec2 = fakeEc2((_input, index) => index === 2);
		const slot = delivered("2026-11-12T01:10:00Z", "c8g.2xlarge");
		expect(launch(slot, now, ec2.client, SETTINGS)).rejects.toThrow("InsufficientInstanceCapacity");
		await new Promise((resolve) => setTimeout(resolve, 10));
		// No instance holds the box's client token, as DescribeInstances may say while the box launches: no matter.
		expect(ec2.launched.has(clientToken("smr-runs", slot) as string)).toBe(false);
		expect(ec2.sent.map((call) => call.kind)).toEqual(["RunInstancesCommand", "RunInstancesCommand", "RunInstancesCommand"]);
		expect(await endPeersOfFailedBox(ec2.client, [{ scope: "same_az", instanceId: "i-0", host: "10.0.0.7" }], clientToken("smr-runs", slot), ec2Error("InsufficientInstanceCapacity", 500))).toMatch(/^left to the reaper: a scheduled launch/);
		expect(ec2.sent.some((call) => call.kind === "TerminateInstancesCommand" || call.kind === "DescribeInstancesCommand")).toBe(false);
		// The launcher asks EC2 nothing about client tokens, so needs no DescribeInstances; it may still end a hand launch's peers.
		expect(STACK).toMatch(/\{\n\t{4}actions: \["ec2:TerminateInstances"\],\n\t{4}resources: \["\*"\],\n\t{4}conditions: \[\n\t{5}\{ test: "StringEquals", variable: "aws:ResourceTag\/ledgermath-box", values: \["true"\] \},/);
		expect(STACK).not.toContain('{ actions: ["ec2:DescribeInstances"], resources: ["*"] },');
	});

	test("a replayed slot whose box is at work: EC2 gives the replay that box's peers back, refuses the box with IdempotentParameterMismatch, and the peers are NOT terminated", async () => {
		// The first invocation: the cross-AZ peer is refused, so the box is launched naming the same-AZ peer alone.
		const slot = delivered("2026-11-12T01:10:00Z", "c8g.2xlarge");
		let invocation = 1;
		const ec2 = fakeEc2((input) => invocation === 1 && input.ClientToken === peerClientToken("smr-runs", slot, "cross_az"));
		const first = await launch(slot, now, ec2.client, SETTINGS);
		expect(first).toMatchObject({ launched: true, instanceId: "i-2", peers: [{ scope: "same_az", instanceId: "i-0" }], peerFailures: [{ scope: "cross_az" }] });
		// The replay (the same scheduled time, so the same tokens): the same-AZ peer comes back as i-0,
		// the cross-AZ peer launches now, and the box's request, naming both, no longer matches its token's.
		invocation = 2;
		const before = ec2.sent.length;
		expect(launch(slot, now, ec2.client, SETTINGS)).rejects.toThrow("IdempotentParameterMismatch");
		await new Promise((resolve) => setTimeout(resolve, 10));
		const replay = ec2.sent.slice(before);
		expect(replay.map((call) => call.kind)).toEqual(["RunInstancesCommand", "RunInstancesCommand", "RunInstancesCommand"]);
		expect(ec2.sent.some((call) => call.kind === "TerminateInstancesCommand")).toBe(false);
		// The box at work still has its peer: i-0, the instance the replay got back.
		expect(ec2.launched.get(peerClientToken("smr-runs", slot, "same_az") as string)?.id).toBe("i-0");
		expect(ec2.launched.get(clientToken("smr-runs", slot) as string)?.id).toBe("i-2");
	});

	test("leaves a launch by hand's peers to the reaper when the box's error does not say EC2 launched nothing", async () => {
		// A 5xx, a dropped connection: the box may be up.
		for (const failWith of [() => ec2Error("InternalError", 500), () => ec2Error("TimeoutError", undefined), () => ec2Error("RequestLimitExceeded", 503)]) {
			const ec2 = fakeEc2((_input, index) => index === 2, failWith);
			expect(launch({ instanceType: "c8g.2xlarge" }, now, ec2.client, SETTINGS)).rejects.toThrow();
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(ec2.sent.map((call) => call.kind)).toEqual(["RunInstancesCommand", "RunInstancesCommand", "RunInstancesCommand"]);
		}
		// What says EC2 launched nothing, and what does not.
		expect(definitelyNotLaunched(ec2Error("InsufficientInstanceCapacity", 500))).toBe(true);
		expect(definitelyNotLaunched(ec2Error("InvalidParameterValue", 400))).toBe(true);
		expect(definitelyNotLaunched(ec2Error("IdempotentParameterMismatch", 400))).toBe(false);
		expect(definitelyNotLaunched(ec2Error("InternalError", 500))).toBe(false);
		expect(definitelyNotLaunched(new Error("RunInstances returned no instance id"))).toBe(false);
	});

	test("a launch by hand (no client token) whose box EC2 refused: its peers are terminated, there being no token to look for", async () => {
		const ec2 = fakeEc2((_input, index) => index === 2);
		expect(launch({ instanceType: "c8g.2xlarge" }, now, ec2.client, SETTINGS)).rejects.toThrow("InsufficientInstanceCapacity");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ec2.sent.map((call) => call.kind)).toEqual(["RunInstancesCommand", "RunInstancesCommand", "RunInstancesCommand", "TerminateInstancesCommand"]);
	});

	test("picks the image by the target's arch, or by what a launch by hand names for a type that is not a target", async () => {
		const ec2 = fakeEc2();
		await launch({ instanceType: "c7g.large", arch: "arm64" }, now, ec2.client, SETTINGS);
		await launch({ instanceType: "c7i.large" }, now, ec2.client, SETTINGS);
		expect(ec2.sent.map((call) => call.input.ImageId)).toEqual([SETTINGS.imageIdArm64, SETTINGS.imageId]);
		expect(() => requestedArch({ instanceType: "c7g.large", arch: "aarch64" })).toThrow("arch must be one of x86_64, arm64");
	});

	test("refuses to give a peer any Service's values", () => {
		expect(() => buildUserData(BOX_SH, { ...VARIABLES, role: "peer" })).toThrow("a peer box is given no Service's values");
		expect(headerOf({ UserData: Buffer.from(buildUserData(BOX_SH, { ...VARIABLES, fixtures: undefined, role: "peer" })).toString("base64") })).toContain("export LEDGERMATH_BOX_ROLE=peer");
	});

	test("launches a remote-region probe box with regional AMI, subnet, SG, and remote S3 endpoints", async () => {
		const remoteFake = fakeEc2();
		const remoteRes = await launch(
			{ instanceType: "m5.large", zone: "eu-west-1a" },
			new Date("2026-12-02T01:40:00Z"),
			remoteFake.client,
			{
				...SETTINGS,
				remoteRegions: {
					"eu-west-1a": {
						region: "eu-west-1",
						subnetId: "subnet-euw1",
						securityGroupId: "sg-euw1",
						imageId: "ami-083366ec0ea814e87",
						imageIdArm64: "ami-03f3d4425e4c6a63c",
					},
				},
				remoteFixturesBuckets: { "eu-west-1": "remotefixtureseuwest1-abc" },
			},
		);
		expect(remoteRes.launched).toBe(true);
		expect(remoteFake.sent).toHaveLength(1);
		const req = remoteFake.sent[0]?.input as { ImageId?: string; NetworkInterfaces?: Array<{ SubnetId?: string; Groups?: string[] }>; UserData?: string };
		expect(req.ImageId).toBe("ami-083366ec0ea814e87");
		expect(req.NetworkInterfaces?.[0]?.SubnetId).toBe("subnet-euw1");
		expect(req.NetworkInterfaces?.[0]?.Groups).toEqual(["sg-euw1"]);
		const remoteUserData = Buffer.from(req.UserData ?? "", "base64").toString("utf8");
		expect(remoteUserData).toContain("export LEDGERMATH_FIXTURES_EU_WEST_1_ENDPOINT=https://remotefixtureseuwest1-abc.s3.eu-west-1.amazonaws.com");
		expect(remoteUserData).toContain("export AWS_DEFAULT_REGION=us-east-2");
	});

	test("launches an additional primary-Region AZ probe box in its zone's subnet with primary SG/AMI/S3 Express and no peers or extra volumes", async () => {
		const azFake = fakeEc2();
		const slotA = { scheduledTime: "2026-12-07T04:35:00Z", instanceType: "c8i.2xlarge", zone: "us-east-2a" };
		const slotB = { scheduledTime: "2026-12-07T04:35:00Z", instanceType: "c8i.2xlarge", zone: "us-east-2b" };
		const slotC = { scheduledTime: "2026-12-07T04:35:00Z", instanceType: "c8i.2xlarge" };
		// Unique client tokens per (instanceType, zone, scheduledTime) across all 3 AZs.
		expect(new Set([clientToken("production-runs", slotA), clientToken("production-runs", slotB), clientToken("production-runs", slotC)]).size).toBe(3);

		// Scheduled AZ target is accepted when in azTargets, refused otherwise.
		expect(unscheduledType(slotA, SETTINGS.targetTypes, [], ["c8i.2xlarge@us-east-2a", "c8i.2xlarge@us-east-2b"])).toBeUndefined();
		expect(unscheduledType(slotA, SETTINGS.targetTypes, [], [])).toContain("c8i.2xlarge@us-east-2a");

		const azRes = await launch(slotA, new Date("2026-12-07T04:35:05Z"), azFake.client, {
			...SETTINGS,
			azTargets: ["c8i.2xlarge@us-east-2a", "c8i.2xlarge@us-east-2b"],
			azSubnets: { "us-east-2a": "subnet-use2a", "us-east-2b": "subnet-use2b" },
		});
		expect(azRes.launched).toBe(true);
		expect(azFake.sent).toHaveLength(1);
		const req = azFake.sent[0]?.input as {
			ImageId?: string;
			BlockDeviceMappings?: unknown;
			NetworkInterfaces?: Array<{ SubnetId?: string; Groups?: string[] }>;
			UserData?: string;
		};
		expect(req.ImageId).toBe(SETTINGS.imageId);
		expect(req.BlockDeviceMappings).toBeUndefined();
		expect(req.NetworkInterfaces?.[0]?.SubnetId).toBe("subnet-use2a");
		expect(req.NetworkInterfaces?.[0]?.Groups).toEqual([SETTINGS.securityGroupId]);
		const azUserData = Buffer.from(req.UserData ?? "", "base64").toString("utf8");
		expect(azUserData).toContain("export LEDGERMATH_S3EXPRESS_BUCKET=");
		expect(azUserData).toContain("export LEDGERMATH_AZ_ZONE=us-east-2a");
		expect(azUserData).not.toContain("LEDGERMATH_PEER_SAME_AZ");
		expect(azUserData).not.toContain("LEDGERMATH_PEER_CROSS_AZ");
	});

	test("launches an extended-budget target (c8gn.24xlarge, 85m) with 5100s run budget, 95m shutdown timer, and 100m reaper tag on instance and volumes", async () => {
		const ec2 = fakeEc2();
		await launch(
			delivered("2026-11-12T00:15:00Z", "c8gn.24xlarge"),
			new Date("2026-11-12T00:15:01Z"),
			ec2.client,
			{ ...SETTINGS, targetTypes: [...SETTINGS.targetTypes, "c8gn.24xlarge"] },
		);
		const input = ec2.sent[0]?.input ?? {};
		expect(input.ImageId).toBe(SETTINGS.imageIdArm64);
		expect(headerOf(input)).toContain("export LEDGERMATH_RUN_SECONDS=5100");
		expect(headerOf(input)).toContain("export LEDGERMATH_SHUTDOWN_MINUTES=95");
		expect(input.TagSpecifications).toEqual([
			{ ResourceType: "instance", Tags: boxTags("smr-runs", COMMIT, 100) },
			{ ResourceType: "volume", Tags: boxTags("smr-runs", COMMIT, 100) },
		]);
		expect(Buffer.byteLength(userDataOf(input))).toBeLessThan(USER_DATA_LIMIT_BYTES * 0.75);
	});

	test("is given every setting it reads by the stack", () => {
		for (const name of [
			"LEDGERMATH_IMAGE_ID_ARM64: IMAGE_ID_ARM64,",
			"LEDGERMATH_ZONE: ZONE,",
			"LEDGERMATH_PEER_SUBNET_ID: peerSubnet.id, LEDGERMATH_PEER_ZONE: PEER_ZONE",
			"LEDGERMATH_SCRATCH_ROLE: scratchRole.arn,",
			"LEDGERMATH_S3EXPRESS_BUCKET: expressBucket.bucket, LEDGERMATH_S3EXPRESS_ZONE_ID: expressZoneId, LEDGERMATH_S3EXPRESS_ROLE: expressRole.arn",
			"LEDGERMATH_EC2_ROLE: ec2ProbeRole.arn,",
		]) {
			expect(STACK).toContain(name);
		}
		const launchBox = readFileSync(join(import.meta.dir, "..", "infra", "runs", "launch-box.ts"), "utf8");
		const read = [...launchBox.matchAll(/(?:required\(|process\.env\.)"?(LEDGERMATH_[A-Z0-9_]+)/g)].map((match) => match[1] as string);
		for (const name of new Set(read)) expect({ name, set: STACK.includes(`${name}:`) }).toEqual({ name, set: true });
	});
});

describe("the security group", () => {
	test("lets a box reach its peers on the peer ports, from its own group alone, and nothing else in", () => {
		const group = STACK.slice(STACK.indexOf('new aws.ec2.SecurityGroup("BoxSg"'), STACK.indexOf("});", STACK.indexOf('new aws.ec2.SecurityGroup("BoxSg"')));
		expect(group).toContain('description: "LedgerMath box - egress only",');
		expect(group).toContain('protocol: "tcp",\n\t\t\t\tfromPort: PEER_PORT_FIRST,\n\t\t\t\ttoPort: PEER_PORT_FIRST + PEER_PORT_COUNT - 1,\n\t\t\t\tself: true,');
		expect(group.match(/fromPort/g)?.length).toBe(2); // the egress rule and the peers' one
		expect(group).not.toMatch(/ingress: \[[^\]]*cidrBlocks/);
		expect(PEER_PORT_FIRST).toBe(19700);
		expect(PEER_PORT_COUNT).toBe(2);
	});
	test("provisions Gateway VPC Endpoints for Ohio S3 Standard, Ohio S3 Express, and all 6 remote Regions' S3 Standard", () => {
		expect(STACK).toContain('const s3GatewayEndpoint = new aws.ec2.VpcEndpoint("S3GatewayEndpoint", {');
		expect(STACK).toContain('const s3ExpressGatewayEndpoint = new aws.ec2.VpcEndpoint("S3ExpressGatewayEndpoint", {');
		expect(STACK).toContain("serviceName: `com.amazonaws.${region}.s3express`,");
		expect(STACK).toContain("s3ExpressGatewayEndpoint: s3ExpressGatewayEndpoint.id,");
		const remoteSection = STACK.slice(STACK.indexOf("const remoteS3GatewayEndpoints = new Map"), STACK.indexOf("// Default subnets for additional primary-Region AZ probe targets"));
		expect(remoteSection).toContain("aws.ec2.getRouteTablesOutput(");
		expect(remoteSection).toContain('{ name: "association.main", values: ["true"] }');
		expect(remoteSection).toContain("`RemoteS3GatewayEndpoint${suffix}`");
		expect(remoteSection).toContain("serviceName: `com.amazonaws.${remoteRegion}.s3`,");
		expect(remoteSection).toContain('vpcEndpointType: "Gateway",');
		expect(remoteSection).toContain("routeTableIds: remoteRouteTables.ids,");
		expect(remoteSection).toContain("{ provider },");
		expect(STACK).toContain("remoteS3GatewayEndpoints:");
		const remoteTargetRegions = [...new Set(REMOTE_TARGETS.map((target) => target.zone.slice(0, -1)))];
		expect(remoteTargetRegions).toEqual([...REMOTE_S3_REGIONS]);
	});
});

describe("where and when the stage launches", () => {
	test("is schedule.json's targets, checked, in one zone", () => {
		expect(TARGETS).toEqual(SCHEDULE.targets);
		expect(TARGETS.map((target) => target.instance_type)).toEqual([
			"c6i.8xlarge",
			"m5.large",
			"c8i.2xlarge",
			"c8a.2xlarge",
			"i4i.2xlarge",
			"c8g.2xlarge",
			"i4g.2xlarge",
			"m6id.2xlarge",
			"c8gn.24xlarge",
			"i8g.4xlarge",
			"i7i.4xlarge",
			"c8i.24xlarge",
			"c8a.24xlarge",
			"c8gn.16xlarge",
			"c8gn.8xlarge",
		]);
		expect(ZONE).toBe("us-east-2c");
		expect(PEER_ZONE).toBe("us-east-2b");
		expect(S3_EXPRESS_ZONE).toBe("us-east-2b");
	});

	test("gives each type its image's architecture, its volumes, its peers, and its work budget; a type launched by hand the architecture it names", () => {
		expect(launchPlan("c8g.2xlarge")).toEqual({ arch: "arm64", volumes: [], peers: ["same_az", "cross_az"], runMinutes: 55 });
		expect(launchPlan("c8gn.16xlarge")).toEqual({ arch: "arm64", volumes: [], peers: ["same_az", "cross_az"], runMinutes: 55 });
		expect(launchPlan("i4g.2xlarge")).toEqual({ arch: "arm64", volumes: [], peers: [], runMinutes: 55 });
		expect(launchPlan("c6i.8xlarge")).toEqual({ arch: "x86_64", volumes: [], peers: [], runMinutes: 55 });
		expect(launchPlan("m6id.2xlarge").volumes.map((volume) => volume.name)).toEqual(["gp3_16k", "io2_16k", "io2_32k"]);
		expect(launchPlan("c8gn.24xlarge").volumes.map((volume) => volume.name)).toEqual(["gp3_16k", "io2_16k", "io2_32k"]);
		expect(launchPlan("c8gn.24xlarge").runMinutes).toBe(85);
		expect(launchPlan("c8i.24xlarge").runMinutes).toBe(85);
		// A target's own arch wins over what a payload says.
		expect(launchPlan("c8g.2xlarge", "x86_64").arch).toBe("arm64");
		expect(launchPlan("c7g.large", "arm64")).toEqual({ arch: "arm64", volumes: [], peers: [], runMinutes: 55 });
		expect(launchPlan("c7i.large")).toEqual({ arch: "x86_64", volumes: [], peers: [], runMinutes: 55 });
	});

	test("is one EventBridge schedule per target, a cron of its boot times, invoking the launch with the scheduled time and the type", () => {
		const payload = (instanceType: string, zone?: string) =>
			zone === undefined ? { scheduledTime: "<aws.scheduler.scheduled-time>", instanceType } : { scheduledTime: "<aws.scheduler.scheduled-time>", instanceType, zone };
		expect(LAUNCH_SCHEDULES).toEqual([
			{ name: "BoxLaunchC6i8xlargeAt30", instanceType: "c6i.8xlarge", zone: "us-east-2c", boots: ["04:30", "10:30", "16:30", "22:30"], expression: "cron(30 4,10,16,22 ? * FRI *)", event: payload("c6i.8xlarge") },
			{ name: "BoxLaunchM5LargeAt35", instanceType: "m5.large", zone: "us-east-2c", boots: ["00:35", "06:35", "12:35", "18:35"], expression: "cron(35 0,6,12,18 ? * SUN *)", event: payload("m5.large") },
			{ name: "BoxLaunchC8i2xlargeAt40", instanceType: "c8i.2xlarge", zone: "us-east-2c", boots: ["00:40", "06:40", "12:40", "18:40"], expression: "cron(40 0,6,12,18 ? * SAT *)", event: payload("c8i.2xlarge") },
			{ name: "BoxLaunchC8a2xlargeAt45", instanceType: "c8a.2xlarge", zone: "us-east-2c", boots: ["00:45", "06:45", "12:45", "18:45"], expression: "cron(45 0,6,12,18 ? * WED *)", event: payload("c8a.2xlarge") },
			{ name: "BoxLaunchI4i2xlargeAt50", instanceType: "i4i.2xlarge", zone: "us-east-2c", boots: ["00:50", "06:50", "12:50", "18:50"], expression: "cron(50 0,6,12,18 ? * MON *)", event: payload("i4i.2xlarge") },
			{ name: "BoxLaunchC8g2xlargeAt40", instanceType: "c8g.2xlarge", zone: "us-east-2c", boots: ["02:40", "08:40", "14:40", "20:40"], expression: "cron(40 2,8,14,20 ? * FRI *)", event: payload("c8g.2xlarge") },
			{ name: "BoxLaunchI4g2xlargeAt45", instanceType: "i4g.2xlarge", zone: "us-east-2c", boots: ["02:45", "08:45", "14:45", "20:45"], expression: "cron(45 2,8,14,20 ? * TUE *)", event: payload("i4g.2xlarge") },
			{ name: "BoxLaunchM6id2xlargeAt50", instanceType: "m6id.2xlarge", zone: "us-east-2c", boots: ["02:50"], expression: "cron(50 2 ? * THU *)", event: payload("m6id.2xlarge") },
			{ name: "BoxLaunchC8gn24xlargeAt15", instanceType: "c8gn.24xlarge", zone: "us-east-2c", boots: ["00:15", "06:15", "12:15", "18:15"], expression: "cron(15 0,6,12,18 ? * MON *)", event: payload("c8gn.24xlarge") },
			{ name: "BoxLaunchI8g4xlargeAt20", instanceType: "i8g.4xlarge", zone: "us-east-2c", boots: ["00:20", "06:20", "12:20", "18:20"], expression: "cron(20 0,6,12,18 ? * FRI *)", event: payload("i8g.4xlarge") },
			{ name: "BoxLaunchI7i4xlargeAt25", instanceType: "i7i.4xlarge", zone: "us-east-2c", boots: ["00:25", "06:25", "12:25", "18:25"], expression: "cron(25 0,6,12,18 ? * SAT *)", event: payload("i7i.4xlarge") },
			{ name: "BoxLaunchC8i24xlargeAt30", instanceType: "c8i.24xlarge", zone: "us-east-2c", boots: ["02:30", "08:30", "14:30", "20:30"], expression: "cron(30 2,8,14,20 ? * TUE *)", event: payload("c8i.24xlarge") },
			{ name: "BoxLaunchC8a24xlargeAt35", instanceType: "c8a.24xlarge", zone: "us-east-2c", boots: ["02:35", "08:35", "14:35", "20:35"], expression: "cron(35 2,8,14,20 ? * WED *)", event: payload("c8a.24xlarge") },
			{ name: "BoxLaunchC8gn16xlargeAt30", instanceType: "c8gn.16xlarge", zone: "us-east-2c", boots: ["04:30", "10:30", "16:30", "22:30"], expression: "cron(30 4,10,16,22 ? * THU *)", event: payload("c8gn.16xlarge") },
			{ name: "BoxLaunchC8gn8xlargeAt55", instanceType: "c8gn.8xlarge", zone: "us-east-2c", boots: ["00:55", "12:55"], expression: "cron(55 0,12 ? * SUN *)", event: payload("c8gn.8xlarge") },
			{ name: "BoxLaunchAzUsEast2aC8i2xlargeAt25", instanceType: "c8i.2xlarge", zone: "us-east-2a", boots: ["04:25", "10:25", "16:25", "22:25"], expression: "cron(25 4,10,16,22 ? * SAT *)", event: payload("c8i.2xlarge", "us-east-2a") },
			{ name: "BoxLaunchAzUsEast2bC8i2xlargeAt30", instanceType: "c8i.2xlarge", zone: "us-east-2b", boots: ["04:30", "10:30", "16:30", "22:30"], expression: "cron(30 4,10,16,22 ? * SAT *)", event: payload("c8i.2xlarge", "us-east-2b") },
			{ name: "BoxLaunchRemoteUsEast1aC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "us-east-1a", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "us-east-1a") },
			{ name: "BoxLaunchRemoteUsWest2aC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "us-west-2a", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "us-west-2a") },
			{ name: "BoxLaunchRemoteEuWest1aC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "eu-west-1a", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "eu-west-1a") },
			{ name: "BoxLaunchRemoteEuCentral1aC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "eu-central-1a", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "eu-central-1a") },
			{ name: "BoxLaunchRemoteApNortheast1dC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "ap-northeast-1d", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "ap-northeast-1d") },
			{ name: "BoxLaunchRemoteApSoutheast1aC8gn8xlargeAt40", instanceType: "c8gn.8xlarge", zone: "ap-southeast-1a", boots: ["01:40", "13:40"], expression: "cron(40 1,13 ? * SUN *)", event: payload("c8gn.8xlarge", "ap-southeast-1a") },
		]);
		expect(new Set(LAUNCH_SCHEDULES.map((schedule) => schedule.name)).size).toBe(LAUNCH_SCHEDULES.length);
	});

	test("fires at exactly the boot times: a target whose boots fall at two minutes gets a schedule for each", () => {
		const schedules = launchSchedules([{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["22:10", "13:45", "04:10", "00:00"] }]);
		expect(schedules.map((schedule) => [schedule.name, schedule.expression, schedule.boots])).toEqual([
			["BoxLaunchC6i8xlargeAt00", "cron(0 0 * * ? *)", ["00:00"]],
			["BoxLaunchC6i8xlargeAt10", "cron(10 4,22 * * ? *)", ["04:10", "22:10"]],
			["BoxLaunchC6i8xlargeAt45", "cron(45 13 * * ? *)", ["13:45"]],
		]);
	});

	test("emits EventBridge day-of-week cron expressions when days_of_week_utc is a subset, sorted in SUN..SAT order, and daily cron when all 7 days are listed", () => {
		const schedules = launchSchedules(
			[
				{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10", "16:10"], days_of_week_utc: ["FRI", "MON", "WED"] },
				{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["00:35"], days_of_week_utc: ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] },
			],
			[{ instance_type: "c8gn.8xlarge", zone: "eu-west-1a", boots_utc: ["01:40"], days_of_week_utc: ["SUN"], benchmarks: ["http_get"] }],
			[{ instance_type: "c8i.2xlarge", vcpus: 8, zone: "us-east-2a", boots_utc: ["04:35"], days_of_week_utc: ["SAT"], benchmarks: ["http_get"] }],
		);
		expect(schedules.map((schedule) => [schedule.name, schedule.expression])).toEqual([
			["BoxLaunchC6i8xlargeAt10", "cron(10 4,16 ? * MON,WED,FRI *)"],
			["BoxLaunchM5LargeAt35", "cron(35 0 * * ? *)"],
			["BoxLaunchAzUsEast2aC8i2xlargeAt35", "cron(35 4 ? * SAT *)"],
			["BoxLaunchRemoteEuWest1aC8gn8xlargeAt40", "cron(40 1 ? * SUN *)"],
		]);
	});

	test("is made by the stack from placement.ts alone: one launch function, a CronV2 per schedule of the stage, nothing hard-coded", () => {
		expect(STACK).toContain('import { AZ_TARGETS, PEER_ZONE, REMOTE_TARGETS, S3_EXPRESS_ZONE, scheduledAzTargets, scheduledRemoteTargets, scheduledTargetTypes, stageLaunchSchedules, TARGETS, ZONE } from "./placement";');
		expect(STACK).toContain('{ name: "availability-zone", values: [PEER_ZONE] }');
		expect(STACK).toContain("(await aws.getAvailabilityZone({ name: S3_EXPRESS_ZONE })).zoneId");
		expect(STACK).toContain('new sst.aws.Function("BoxLaunchHandler", {');
		// The function of step 2's CronV2 BoxLaunch, kept rather than replaced.
		expect(STACK).toContain("const launchAliases = [{ parent: `urn:pulumi:${$app.stage}::${$app.name}::sst:aws:CronV2::BoxLaunch` }];");
		expect(STACK).toContain("}, { aliases: launchAliases });");
		// Only the scheduled stage's are made (tests/runs-stages.test.ts).
		expect(STACK).toContain("const launchSchedules = stageLaunchSchedules($app.stage);\n\tfor (const schedule of launchSchedules) {");
		expect(STACK).toContain("new sst.aws.CronV2(schedule.name, {");
		expect(STACK).toContain("schedule: schedule.expression,");
		expect(STACK).toContain("event: schedule.event,");
		expect(STACK).toContain("function: launch,");
		expect(STACK).toContain("LEDGERMATH_TARGET_INSTANCE_TYPES: scheduledTargetTypes($app.stage),");
		expect(STACK).toContain('{ name: "availability-zone", values: [ZONE] }');
		// Never retried; an event older than a minute is dropped.
		expect(STACK).toMatch(/new sst\.aws\.Function\("BoxLaunchHandler", \{[^]*?retries: 0,\n\t\ttransform: \{ eventInvokeConfig: \{ maximumEventAgeInSeconds: 60 \} \},/);
		expect(STACK).toContain('\t\t\ttimezone: "UTC",\n\t\t\tretries: 0,\n\t\t\tevent: schedule.event,');
		// No instance type, zone, launch time or launch cron of its own.
		expect(STACK).not.toMatch(/"[a-z][a-z0-9-]*\.[0-9]*(nano|micro|small|medium|large|xlarge|metal)"|"us-east-2[a-z]"|cron\(|LEDGERMATH_INSTANCE_TYPE:/);
	});

	test("lists every target and its schedules among the stack's outputs", () => {
		expect(STACK).toContain("targets: TARGETS.map((target) => ({");
		expect(STACK).toContain("azTargets: AZ_TARGETS.map((target) => ({");
		expect(STACK).toContain(".filter((schedule) => schedule.instanceType === target.instance_type && schedule.zone === target.zone)");
		expect(STACK).toContain("expression: `${schedule.expression} UTC`,");
		expect(STACK).toContain("payload: schedule.event,");
	});
});

/**
 * Whether a policy allows an action on a resource, by IAM's rules for what
 * these documents use: Allow statements, exact actions, and resources where *
 * matches anything. Conditions are left out; trust policies are checked apart.
 */
function allows(policy: PolicyDocument, action: string, resource: string): boolean {
	const matches = (pattern: string, value: string): boolean =>
		new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(value);
	return policy.Statement.some(
		(statement) =>
			statement.Effect === "Allow" &&
			statement.Action.some((allowed) => matches(allowed, action)) &&
			(statement.Resource ?? []).some((allowed) => matches(allowed, resource)),
	);
}

describe("the box's role", () => {
	const bucketArn = "arn:aws:s3:::ledgermath-smr-runs-runsbucketbucket-abcdefgh";
	const sourceKey = `source/${COMMIT}.tar.gz`;
	const tlsArchiveKey = `blobs/sha256/${"8".repeat(64)}`;
	const fixturesRoleArn = "arn:aws:iam::123456789012:role/FixturesReaderRole-0123456";
	const roles = {
		fixturesRoleArn,
		fixturesScratchRoleArn: "arn:aws:iam::123456789012:role/FixturesScratchRole-0123456",
		s3ExpressRoleArn: "arn:aws:iam::123456789012:role/S3ExpressRole-0123456",
		ec2ProbeRoleArn: "arn:aws:iam::123456789012:role/Ec2ProbeRole-0123456",
	};
	const policy = boxPolicy(bucketArn, sourceKey, { tlsArchiveKey, ...roles });

	test("reads its source archive and AWS-LC's, lists blobs/, and writes runs/, blobs/, boots/ and logs/, and nothing else of the bucket", () => {
		expect(allows(policy, "s3:GetObject", `${bucketArn}/${sourceKey}`)).toBe(true);
		expect(allows(policy, "s3:GetObject", `${bucketArn}/${tlsArchiveKey}`)).toBe(true);
		expect(allows(policy, "s3:GetObject", `${bucketArn}/source/another.tar.gz`)).toBe(false);
		expect(allows(policy, "s3:GetObject", `${bucketArn}/runs/2026/11/10/a.json`)).toBe(false);
		expect(allows(policy, "s3:GetObject", `${bucketArn}/blobs/sha256/${"9".repeat(64)}`)).toBe(false);
		expect(allows(policy, "s3:ListBucket", bucketArn)).toBe(true);
		const listing = policy.Statement.find((statement) => statement.Action.includes("s3:ListBucket"));
		expect(listing?.Condition).toEqual({ StringLike: { "s3:prefix": ["blobs/", "blobs/*"] } });
		for (const prefix of BOX_WRITES) expect(allows(policy, "s3:PutObject", `${bucketArn}/${prefix}x`)).toBe(true);
		for (const key of ["source/x.tar.gz", "other", "runsx/a"]) expect(allows(policy, "s3:PutObject", `${bucketArn}/${key}`)).toBe(false);
		for (const action of ["s3:DeleteObject", "s3:GetObjectVersion", "s3:PutBucketPolicy", "iam:PassRole"]) {
			expect(allows(policy, action, `${bucketArn}/runs/a.json`)).toBe(false);
		}
	});

	test("calls exactly six read-only EC2 actions: the catalog record, the volumes and their status, the instance, its route tables and the VPC's endpoints", () => {
		const ec2 = policy.Statement.filter((statement) => statement.Action.some((action) => action.startsWith("ec2:")));
		expect(ec2).toEqual([
			{
				Effect: "Allow",
				Action: [
					"ec2:DescribeInstanceTypes",
					"ec2:DescribeVolumes",
					"ec2:DescribeVolumeStatus",
					"ec2:DescribeInstances",
					"ec2:DescribeRouteTables",
					"ec2:DescribeVpcEndpoints",
				],
				Resource: ["*"],
			},
		]);
		for (const action of BOX_EC2_READS) expect(allows(policy, action, "*")).toBe(true);
		for (const action of ["ec2:RunInstances", "ec2:TerminateInstances", "ec2:CreateTags", "ec2:DescribeSnapshots", "ec2:ModifyVolume", "ec2:CreateRoute", "ec2:*"]) {
			expect(allows(policy, action, "*")).toBe(false);
		}
		expect(policy.Statement.flatMap((statement) => statement.Action).sort()).toEqual(
			[...BOX_EC2_READS, "s3:GetObject", "s3:ListBucket", "s3:PutObject", "sts:AssumeRole"].sort(),
		);
	});

	test("may assume the four Service roles and no other, and touches the fixtures bucket, the directory bucket and EC2's probes only through them", () => {
		expect(policy.Statement.filter((statement) => statement.Action.includes("sts:AssumeRole"))).toEqual([
			{ Effect: "Allow", Action: ["sts:AssumeRole"], Resource: [roles.fixturesRoleArn, roles.fixturesScratchRoleArn, roles.s3ExpressRoleArn, roles.ec2ProbeRoleArn] },
		]);
		expect(allows(policy, "sts:AssumeRole", "arn:aws:iam::123456789012:role/Another")).toBe(false);
		const fixturesBucket = "arn:aws:s3:::ledgermath-smr-runs-fixturesbucketbucket-abcdefgh";
		expect(allows(policy, "s3:GetObject", `${fixturesBucket}/http_get/v1/4096`)).toBe(false);
		expect(allows(policy, "s3:PutObject", `${fixturesBucket}/scratch/x`)).toBe(false);
		expect(allows(policy, "s3:ListBucket", fixturesBucket)).toBe(false);
		for (const action of ["s3express:CreateSession", "ec2:DescribeSpotPriceHistory", "ec2:DescribeInstanceTypeOfferings"]) expect(allows(policy, action, "*")).toBe(false);
	});

	test("is the stack's, and the container's aws stand-in allows the same EC2 actions", () => {
		expect(STACK).toContain("}).apply(({ arn, ...roles }) => JSON.stringify(boxPolicy(arn, archive.key, { tlsArchiveKey: tls.key, ...roles }))),");
		for (const role of ["fixturesRoleArn: fixturesRole.arn", "fixturesScratchRoleArn: scratchRole.arn", "s3ExpressRoleArn: expressRole?.arn", "ec2ProbeRoleArn: ec2ProbeRole.arn"]) expect(STACK).toContain(role);
		const stub = readFileSync(join(import.meta.dir, "..", "scripts", "box-in-container", "aws"), "utf8");
		const listed = /^EC2_ACTIONS = \(([^)]*)\)$/m.exec(stub)?.[1] ?? "";
		const stubActions = [...listed.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]);
		const camel = (action: string): string => `ec2:${action.split("-").map((word) => word[0]?.toUpperCase() + word.slice(1)).join("")}`;
		expect(stubActions.map((action) => camel(action as string)).sort()).toEqual([...BOX_EC2_READS].sort());
	});
});

describe("the role the runs workflow assumes", () => {
	const providerArn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com";
	const bucketArn = "arn:aws:s3:::ledgermath-smr-runs-runsbucketbucket-abcdefgh";

	test("trusts GitHub's OIDC provider, for this repository's workflows on main alone", () => {
		const policy = trustPolicy(providerArn);
		expect(policy.Statement).toEqual([
			{
				Effect: "Allow",
				Principal: { Federated: providerArn },
				Action: ["sts:AssumeRoleWithWebIdentity"],
				Condition: {
					StringEquals: {
						"token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
						"token.actions.githubusercontent.com:sub": "repo:smrdotgg/ledgermath:ref:refs/heads/main",
					},
				},
			},
		]);
		// An exact match: no StringLike, no wildcard that a branch, a tag, a pull
		// request or another repository could satisfy.
		expect(JSON.stringify(policy)).not.toContain("*");
		expect(JSON.stringify(policy)).not.toContain("StringLike");
	});

	test("may list the bucket and read Runs, boot summaries and blobs, and nothing else", () => {
		const policy = readPolicy(bucketArn);
		expect(allows(policy, "s3:ListBucket", bucketArn)).toBe(true);
		for (const key of ["runs/2026/11/10/a.json", "boots/2026/11/10/b.json", "blobs/sha256/0123"]) {
			expect(allows(policy, "s3:GetObject", `${bucketArn}/${key}`)).toBe(true);
		}
		for (const key of ["logs/2026/11/10/b.log", "source/abc.tar.gz", "runsx/a", "other"]) {
			expect(allows(policy, "s3:GetObject", `${bucketArn}/${key}`)).toBe(false);
		}
		for (const action of ["s3:PutObject", "s3:DeleteObject", "s3:GetObjectVersion", "s3:ListBucketVersions", "s3:PutBucketPolicy", "iam:PassRole"]) {
			expect(allows(policy, action, bucketArn)).toBe(false);
			expect(allows(policy, action, `${bucketArn}/runs/a.json`)).toBe(false);
		}
		expect(allows(policy, "s3:ListBucket", "arn:aws:s3:::another-bucket")).toBe(false);
		expect(policy.Statement.flatMap((statement) => statement.Action).sort()).toEqual(["s3:GetObject", "s3:ListBucket"]);
	});

	test("is made by the stack: GitHub's provider, the role from these documents, and its ARN as an output", () => {
		expect(GITHUB_OIDC_URL).toBe("https://token.actions.githubusercontent.com");
		expect(GITHUB_OIDC_AUDIENCE).toBe("sts.amazonaws.com");
		expect(STACK).toContain('new aws.iam.OpenIdConnectProvider("GitHubOidc"');
		expect(STACK).toContain("clientIdLists: [GITHUB_OIDC_AUDIENCE]");
		expect(STACK).toContain("JSON.stringify(trustPolicy(arn))");
		expect(STACK).toContain("JSON.stringify(readPolicy(arn))");
		expect(STACK).toContain("runsReaderRole: readerRole.arn");
	});
});
