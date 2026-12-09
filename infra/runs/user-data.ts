/**
 * The user-data a box of a `-runs` stage boots with: a few variables, a marker
 * line, then runner/box.sh without its first line. The box checks that what
 * follows the marker is runner/box.sh in the source archive it fetched.
 *
 * A peer box (net_peer_same_az, net_peer_cross_az) boots the same script with
 * LEDGERMATH_BOX_ROLE=peer and no Service's values: it serves the benchmarks
 * its type's peer entries name and records nothing.
 *
 * Shared by the launch Lambda and scripts/box-in-container.sh, so the
 * container test boots exactly what a box would.
 */

import { REMOTE_S3_REGIONS, remoteS3EndpointEnvVar, type RemoteS3Region } from "./fixtures";
import { DEFAULT_RUN_MINUTES, MAX_RUN_MINUTES, targetShutdownMinutes } from "./schedule";

/** EC2 rejects user-data larger than this, before base64. */
export const USER_DATA_LIMIT_BYTES = 16384;

/** Must equal MARKER in runner/box.sh. */
export const BOX_MARKER = "# ---- runner/box.sh follows ----";

/** What a box does: run the schedule and record it, or serve as a peer of another box. */
export type BoxRole = "box" | "peer";

export interface BoxVariables {
	bucket: string;
	stage: string;
	sourceKey: string;
	sourceCommit: string;
	region: string;
	/** "box" when absent. */
	role?: BoxRole;
	/** The s3_fixtures Service, as runner/run.py gives it to a benchmark (infra/runs/fixtures.ts). Absent on a peer. */
	fixtures?: {
		/** LM_SERVICE_ENDPOINT: https://<fixtures bucket>.s3.<region>.amazonaws.com on a box. */
		endpoint: string;
		/** LM_SERVICE_REGION. */
		region: string;
		/** The role run.py assumes for the keys. */
		role: string;
	};
	/** Cross-region S3 fixtures endpoints, keyed by Region (e.g. "eu-west-1" -> "https://..."). */
	remoteFixtures?: Partial<Record<RemoteS3Region, string>>;
	/** The s3_scratch Service: the fixtures bucket's endpoint and Region, and this role's keys. */
	scratch?: { role: string };
	/** The s3_express Service: the directory bucket's zonal endpoint, its name and zone ID, and the role whose keys open sessions. */
	express?: { endpoint: string; bucket: string; zoneId: string; role: string };
	/** The ec2_api Service: EC2's endpoint, and the role whose keys read spot prices. */
	ec2?: { endpoint: string; role: string };
	/** The box's peers, each a private address and its zone, when the launch started them. */
	peers?: { sameAz?: { host: string; zone: string }; crossAz?: { host: string; zone: string } };
	/** When launched as an additional primary-Region AZ probe (schedule.json's az_targets), its intended zone so runner/run.py fails closed even if IMDS lacks placement/availability-zone. */
	azZone?: string;
	/** Per-boot work budget in minutes when extended beyond DEFAULT_RUN_MINUTES (55): exports LEDGERMATH_RUN_SECONDS and LEDGERMATH_SHUTDOWN_MINUTES for runner/box.sh. */
	runMinutes?: number;
}

/** Characters that need no quoting in a shell word. */
const SHELL_SAFE = /^[A-Za-z0-9._/:-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;

/** The variables the user-data exports, by name, in order; a Service or peer absent exports none of its own. */
export function boxAssignments(variables: BoxVariables): Array<[string, string]> {
	const assignments: Array<[string, string]> = [
		["LEDGERMATH_BUCKET", variables.bucket],
		["LEDGERMATH_STAGE", variables.stage],
		["LEDGERMATH_SOURCE_KEY", variables.sourceKey],
		["LEDGERMATH_SOURCE_COMMIT", variables.sourceCommit],
		["AWS_DEFAULT_REGION", variables.region],
	];
	if (variables.role === "peer") assignments.push(["LEDGERMATH_BOX_ROLE", "peer"]);
	if (variables.fixtures !== undefined) {
		assignments.push(
			["LEDGERMATH_FIXTURES_ENDPOINT", variables.fixtures.endpoint],
			["LEDGERMATH_FIXTURES_REGION", variables.fixtures.region],
			["LEDGERMATH_FIXTURES_ROLE", variables.fixtures.role],
		);
	}
	if (variables.remoteFixtures !== undefined) {
		for (const region of REMOTE_S3_REGIONS) {
			const endpoint = variables.remoteFixtures[region];
			if (endpoint !== undefined) assignments.push([remoteS3EndpointEnvVar(region), endpoint]);
		}
	}
	if (variables.scratch !== undefined) assignments.push(["LEDGERMATH_SCRATCH_ROLE", variables.scratch.role]);
	if (variables.express !== undefined) {
		assignments.push(
			["LEDGERMATH_S3EXPRESS_ENDPOINT", variables.express.endpoint],
			["LEDGERMATH_S3EXPRESS_BUCKET", variables.express.bucket],
			["LEDGERMATH_S3EXPRESS_ZONE_ID", variables.express.zoneId],
			["LEDGERMATH_S3EXPRESS_ROLE", variables.express.role],
		);
	}
	if (variables.ec2 !== undefined) assignments.push(["LEDGERMATH_EC2_ENDPOINT", variables.ec2.endpoint], ["LEDGERMATH_EC2_ROLE", variables.ec2.role]);
	const { sameAz, crossAz } = variables.peers ?? {};
	if (sameAz !== undefined) assignments.push(["LEDGERMATH_PEER_SAME_AZ", sameAz.host], ["LEDGERMATH_PEER_SAME_AZ_ZONE", sameAz.zone]);
	if (crossAz !== undefined) assignments.push(["LEDGERMATH_PEER_CROSS_AZ", crossAz.host], ["LEDGERMATH_PEER_CROSS_AZ_ZONE", crossAz.zone]);
	if (variables.azZone !== undefined) assignments.push(["LEDGERMATH_AZ_ZONE", variables.azZone]);
	if (variables.runMinutes !== undefined && variables.runMinutes !== DEFAULT_RUN_MINUTES) {
		if (!Number.isInteger(variables.runMinutes) || variables.runMinutes < DEFAULT_RUN_MINUTES || variables.runMinutes > MAX_RUN_MINUTES) {
			throw new Error(`runMinutes must be a whole number from ${DEFAULT_RUN_MINUTES} to ${MAX_RUN_MINUTES}, got ${JSON.stringify(variables.runMinutes)}`);
		}
		assignments.push(
			["LEDGERMATH_RUN_SECONDS", String(variables.runMinutes * 60)],
			["LEDGERMATH_SHUTDOWN_MINUTES", String(targetShutdownMinutes({ run_minutes: variables.runMinutes }))],
		);
	}
	return assignments;
}

export function buildUserData(boxScript: string, variables: BoxVariables): string {
	if (!boxScript.startsWith("#!")) {
		throw new Error("runner/box.sh must start with a #! line");
	}
	if (!COMMIT.test(variables.sourceCommit)) {
		throw new Error(
			`sourceCommit must be a full git commit id, got ${JSON.stringify(variables.sourceCommit)}`,
		);
	}
	if (variables.role === "peer" && (variables.fixtures ?? variables.remoteFixtures ?? variables.scratch ?? variables.express ?? variables.ec2 ?? variables.peers ?? variables.azZone) !== undefined) {
		throw new Error("a peer box is given no Service's values and no peers: it serves, and records nothing");
	}
	const assignments = boxAssignments(variables);
	for (const [name, value] of assignments) {
		if (!SHELL_SAFE.test(value)) {
			throw new Error(`${name} is not safe to put in a shell script: ${JSON.stringify(value)}`);
		}
	}

	const header = [
		"#!/usr/bin/env bash",
		...assignments.map(([name, value]) => `export ${name}=${value}`),
		BOX_MARKER,
	].join("\n");
	const body = boxScript.slice(boxScript.indexOf("\n") + 1);
	const userData = `${header}\n${body}`;

	const size = Buffer.byteLength(userData, "utf8");
	if (size > USER_DATA_LIMIT_BYTES) {
		throw new Error(`user-data is ${size} bytes; EC2 accepts at most ${USER_DATA_LIMIT_BYTES}`);
	}
	return userData;
}
