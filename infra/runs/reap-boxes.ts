import {
	DeleteVolumeCommand,
	EC2Client,
	type Instance,
	paginateDescribeInstances,
	paginateDescribeVolumes,
	TerminateInstancesCommand,
	type Volume,
} from "@aws-sdk/client-ec2";

import { MAX_AGE_MINUTES_TAG, MAX_BOX_AGE_MINUTES, MAX_EXTENDED_BOX_AGE_MINUTES } from "./schedule";

/**
 * Terminates boxes of this -runs stage that are still up long after they should
 * have ended themselves. A box sets a 65-minute shutdown timer as its first
 * act (runner/box.sh); one still up at 70 minutes has failed to end, and would otherwise bill
 * all day and still hold its vCPUs of the quota when its target's next boot
 * comes, which could then be refused. A peer box carries a box's tags, so it
 * is ended the same way.
 *
 * It also deletes this stage's EBS volumes left behind: a target's volumes
 * (schedule.json) are deleted with their instance, so one that is detached
 * ("available") and older than MAX_AGE_MS outlived its box, and would
 * otherwise bill its provisioned IOPS all day (an io2 volume of 32000 IOPS
 * costs about $2.85 an hour).
 *
 * It only ever touches this stage's boxes and volumes: the describe filters,
 * the checks in staleBoxes and staleVolumes, and its IAM policy
 * (infra/runs/stack.ts) each require the tags ledgermath-box=true and
 * ledgermath-stage=<this stage>.
 */

/** infra/runs/schedule.ts's default quota window counts a box this old, and the reaper's interval after it. */
export const MAX_AGE_MS = MAX_BOX_AGE_MINUTES * 60 * 1000;
/** Hard upper bound on any tagged extended reaper age, so a corrupt tag can never disable reaping. */
export const MAX_EXTENDED_AGE_MS = MAX_EXTENDED_BOX_AGE_MINUTES * 60 * 1000;

function tagsOf(resource: { Tags?: Array<{ Key?: string; Value?: string }> }): Map<string | undefined, string | undefined> {
	return new Map((resource.Tags ?? []).map((tag) => [tag.Key, tag.Value]));
}

function ours(resource: { Tags?: Array<{ Key?: string; Value?: string }> }, stage: string): boolean {
	const tags = tagsOf(resource);
	return tags.get("ledgermath-box") === "true" && tags.get("ledgermath-stage") === stage;
}

/** Max age in ms for a box or volume: MAX_AGE_MS by default, or its ledgermath-max-age-minutes tag clamped to [MAX_BOX_AGE_MINUTES, MAX_EXTENDED_BOX_AGE_MINUTES]. */
export function maxAgeMsFor(resource: { Tags?: Array<{ Key?: string; Value?: string }> }): number {
	const raw = tagsOf(resource).get(MAX_AGE_MINUTES_TAG);
	if (raw === undefined || !/^\d+$/.test(raw)) return MAX_AGE_MS;
	const minutes = Number(raw);
	if (minutes <= MAX_BOX_AGE_MINUTES) return MAX_AGE_MS;
	return Math.min(minutes, MAX_EXTENDED_BOX_AGE_MINUTES) * 60 * 1000;
}

/** The ids of this stage's boxes launched more than their max age before `now`. */
export function staleBoxes(instances: Instance[], stage: string, now: number): string[] {
	const stale: string[] = [];
	for (const instance of instances) {
		if (!ours(instance, stage)) continue;
		const launched = instance.LaunchTime?.getTime();
		if (instance.InstanceId && launched !== undefined && now - launched > maxAgeMsFor(instance)) {
			stale.push(instance.InstanceId);
		}
	}
	return stale;
}

/** The ids of this stage's detached volumes created more than their max age before `now`. */
export function staleVolumes(volumes: Volume[], stage: string, now: number): string[] {
	const stale: string[] = [];
	for (const volume of volumes) {
		if (!ours(volume, stage) || volume.State !== "available" || (volume.Attachments ?? []).length > 0) continue;
		const created = volume.CreateTime?.getTime();
		if (volume.VolumeId && created !== undefined && now - created > maxAgeMsFor(volume)) stale.push(volume.VolumeId);
	}
	return stale;
}

const defaultEc2 = new EC2Client({});
const regionalEc2 = new Map<string, EC2Client>();

function ec2ForRegion(region?: string): EC2Client {
	if (!region) return defaultEc2;
	let client = regionalEc2.get(region);
	if (client === undefined) {
		client = new EC2Client({ region });
		regionalEc2.set(region, client);
	}
	return client;
}

async function reapInRegion(client: EC2Client, stage: string, now: number, regionLabel: string): Promise<{ seen: number; terminated: string[]; volumesSeen: number; deletedVolumes: string[] }> {
	const instances: Instance[] = [];
	const pages = paginateDescribeInstances(
		{ client },
		{
			Filters: [
				{ Name: "tag:ledgermath-box", Values: ["true"] },
				{ Name: "tag:ledgermath-stage", Values: [stage] },
				{ Name: "instance-state-name", Values: ["pending", "running", "stopping", "stopped"] },
			],
		},
	);
	for await (const page of pages) {
		for (const reservation of page.Reservations ?? []) instances.push(...(reservation.Instances ?? []));
	}

	const terminated = staleBoxes(instances, stage, now);
	if (terminated.length > 0) {
		await client.send(new TerminateInstancesCommand({ InstanceIds: terminated }));
	}

	const volumes: Volume[] = [];
	const volumePages = paginateDescribeVolumes(
		{ client },
		{
			Filters: [
				{ Name: "status", Values: ["available"] },
				{ Name: "tag:ledgermath-box", Values: ["true"] },
				{ Name: "tag:ledgermath-stage", Values: [stage] },
			],
		},
	);
	for await (const page of volumePages) volumes.push(...(page.Volumes ?? []));
	const deletedVolumes: string[] = [];
	for (const volumeId of staleVolumes(volumes, stage, now)) {
		// One at a time: DeleteVolume takes one. A failure is logged and the rest go on.
		try {
			await client.send(new DeleteVolumeCommand({ VolumeId: volumeId }));
			deletedVolumes.push(volumeId);
		} catch (error) {
			console.log(JSON.stringify({ message: "could not delete a ledgermath volume", stage, region: regionLabel, volumeId, error: String(error) }));
		}
	}
	return { seen: instances.length, terminated, volumesSeen: volumes.length, deletedVolumes };
}

export async function handler(): Promise<{ stage: string; terminated: string[]; deletedVolumes: string[] }> {
	const stage = process.env.LEDGERMATH_STAGE;
	if (!stage) throw new Error("LEDGERMATH_STAGE is not set");

	const now = Date.now();
	const primaryRegion = process.env.AWS_REGION || "default";
	const remoteRegions = (process.env.LEDGERMATH_REMOTE_REGIONS || "")
		.split(",")
		.map((r) => r.trim())
		.filter((r) => r !== "" && r !== primaryRegion);

	const results = await Promise.all([
		reapInRegion(defaultEc2, stage, now, primaryRegion),
		...remoteRegions.map((region) => reapInRegion(ec2ForRegion(region), stage, now, region)),
	]);

	const terminated = results.flatMap((r) => r.terminated);
	const deletedVolumes = results.flatMap((r) => r.deletedVolumes);
	const seen = results.reduce((sum, r) => sum + r.seen, 0);
	const volumesSeen = results.reduce((sum, r) => sum + r.volumesSeen, 0);
	console.log(JSON.stringify({ message: "reaped ledgermath boxes", stage, regions: [primaryRegion, ...remoteRegions], seen, terminated, volumesSeen, deletedVolumes }));
	return { stage, terminated, deletedVolumes };
}
