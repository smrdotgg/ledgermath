import {
	DeleteVolumeCommand,
	EC2Client,
	type Instance,
	paginateDescribeInstances,
	paginateDescribeVolumes,
	TerminateInstancesCommand,
	type Volume,
} from "@aws-sdk/client-ec2";

import { MAX_BOX_AGE_MINUTES } from "./schedule";

/**
 * Terminates boxes of this -runs stage that are still up long after they should
 * have ended themselves. A box sets a 45-minute shutdown timer as its first
 * act; one still up at 50 minutes has failed to end, and would otherwise bill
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

/** infra/runs/schedule.ts's quota window counts a box this old, and the reaper's interval after it. */
export const MAX_AGE_MS = MAX_BOX_AGE_MINUTES * 60 * 1000;

function tagsOf(resource: { Tags?: Array<{ Key?: string; Value?: string }> }): Map<string | undefined, string | undefined> {
	return new Map((resource.Tags ?? []).map((tag) => [tag.Key, tag.Value]));
}

function ours(resource: { Tags?: Array<{ Key?: string; Value?: string }> }, stage: string): boolean {
	const tags = tagsOf(resource);
	return tags.get("ledgermath-box") === "true" && tags.get("ledgermath-stage") === stage;
}

/** The ids of this stage's boxes launched more than MAX_AGE_MS before `now`. */
export function staleBoxes(instances: Instance[], stage: string, now: number): string[] {
	const stale: string[] = [];
	for (const instance of instances) {
		if (!ours(instance, stage)) continue;
		const launched = instance.LaunchTime?.getTime();
		if (instance.InstanceId && launched !== undefined && now - launched > MAX_AGE_MS) {
			stale.push(instance.InstanceId);
		}
	}
	return stale;
}

/** The ids of this stage's detached volumes created more than MAX_AGE_MS before `now`. */
export function staleVolumes(volumes: Volume[], stage: string, now: number): string[] {
	const stale: string[] = [];
	for (const volume of volumes) {
		if (!ours(volume, stage) || volume.State !== "available" || (volume.Attachments ?? []).length > 0) continue;
		const created = volume.CreateTime?.getTime();
		if (volume.VolumeId && created !== undefined && now - created > MAX_AGE_MS) stale.push(volume.VolumeId);
	}
	return stale;
}

const ec2 = new EC2Client({});

export async function handler(): Promise<{ stage: string; terminated: string[]; deletedVolumes: string[] }> {
	const stage = process.env.LEDGERMATH_STAGE;
	if (!stage) throw new Error("LEDGERMATH_STAGE is not set");

	const instances: Instance[] = [];
	const pages = paginateDescribeInstances(
		{ client: ec2 },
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

	const now = Date.now();
	const terminated = staleBoxes(instances, stage, now);
	if (terminated.length > 0) {
		await ec2.send(new TerminateInstancesCommand({ InstanceIds: terminated }));
	}

	const volumes: Volume[] = [];
	const volumePages = paginateDescribeVolumes(
		{ client: ec2 },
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
			await ec2.send(new DeleteVolumeCommand({ VolumeId: volumeId }));
			deletedVolumes.push(volumeId);
		} catch (error) {
			console.log(JSON.stringify({ message: "could not delete a ledgermath volume", stage, volumeId, error: String(error) }));
		}
	}
	console.log(JSON.stringify({ message: "reaped ledgermath boxes", stage, seen: instances.length, terminated, volumesSeen: volumes.length, deletedVolumes }));
	return { stage, terminated, deletedVolumes };
}
