/**
 * Where and when a -runs stage launches its boxes: the targets of
 * schedule.json, checked by infra/runs/schedule.ts. infra/runs/stack.ts makes
 * one launch schedule from each in the scheduled stage (infra/runs/stages.ts)
 * and none in any other, and an invalid schedule.json stops the deploy here. scripts/alarm.ts reads the same targets from the schedule it is given.
 * Nothing else names an instance type or a boot time.
 *
 * Plain data: no SST global is used, so tests and scripts can import it.
 * schedule.json is imported, not read, so the deploy's bundle holds the file
 * as committed.
 */

import scheduleFile from "../../schedule.json";

import { type ScheduledEvent, scheduledEvent } from "./launch-event";
import { type Arch, type AzTarget, DAYS_OF_WEEK, type DayOfWeek, DEFAULT_RUN_MINUTES, parseSchedule, type PeerScope, peerScopes, type RemoteTarget, type Schedule, type Target, targetArch, targetRunMinutes, type TargetVolume } from "./schedule";
import { isScheduledStage } from "./stages";

/** schedule.json, checked. */
export const SCHEDULE: Schedule = parseSchedule(scheduleFile);

/** Every primary target the stage launches. */
export const TARGETS: readonly Target[] = SCHEDULE.targets;

/** Every same-Region AZ probe target the stage launches. */
export const AZ_TARGETS: readonly AzTarget[] = SCHEDULE.az_targets ?? [];

/** Every remote-region probe target the stage launches. */
export const REMOTE_TARGETS: readonly RemoteTarget[] = SCHEDULE.remote_targets ?? [];

/** The zone of every target; the schedule's check allows one. */
export const ZONE: string = SCHEDULE.targets[0]?.zone as string;

/** The zone of the cross-AZ peers, or null when the schedule names none (it then has no net_peer_cross_az entry). */
export const PEER_ZONE: string | null = SCHEDULE.peer_zone ?? null;

/** The zone of the S3 Express directory bucket, or null when the schedule names none (it then has no s3_express entry). */
export const S3_EXPRESS_ZONE: string | null = SCHEDULE.s3_express_zone ?? null;

/** What a launch of one instance type needs from the schedule: its image's architecture, its volumes, its peers, and its work budget. */
export interface LaunchPlan {
	arch: Arch;
	volumes: TargetVolume[];
	peers: PeerScope[];
	runMinutes: number;
}

/**
 * The launch plan of a type: a target's own; for any other type, launched by
 * hand, the architecture the payload names (x86_64 when it names none), no
 * volumes, the peers the entries for every type would need, and the default
 * work budget.
 */
export function launchPlan(instanceType: string, requestedArch?: Arch, schedule: Schedule = SCHEDULE): LaunchPlan {
	const target = schedule.targets.find((candidate) => candidate.instance_type === instanceType);
	return {
		arch: target !== undefined ? targetArch(target) : (requestedArch ?? "x86_64"),
		volumes: target?.volumes ?? [],
		peers: peerScopes(schedule, instanceType),
		runMinutes: target !== undefined ? targetRunMinutes(target) : DEFAULT_RUN_MINUTES,
	};
}

/** One EventBridge schedule: the boots of one target that fall at the same minute past the hour. */
export interface LaunchSchedule {
	/** The SST component's name, from the instance type and the minute: BoxLaunchC6i8xlargeAt10. */
	name: string;
	instanceType: string;
	zone: string;
	/** The boot times it covers, as HH:MM, in order. */
	boots: string[];
	/** An EventBridge Scheduler cron expression, read in UTC. */
	expression: `cron(${string})`;
	/** What the schedule invokes the launch Lambda with. */
	event: ScheduledEvent;
}

/** c6i.8xlarge as part of a name: C6i8xlarge. */
function pascal(instanceType: string): string {
	return instanceType
		.split(/[^a-z0-9]+/i)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
}

/** Build an EventBridge Scheduler UTC cron expression for a target's boot minute, hours, and optional days of week. */
function launchCron(minute: string, hours: number[], daysOfWeek?: readonly DayOfWeek[]): `cron(${string})` {
	if (daysOfWeek === undefined || daysOfWeek.length === DAYS_OF_WEEK.length) {
		return `cron(${Number(minute)} ${hours.join(",")} * * ? *)`;
	}
	const sortedDays = DAYS_OF_WEEK.filter((day) => daysOfWeek.includes(day));
	return `cron(${Number(minute)} ${hours.join(",")} ? * ${sortedDays.join(",")} *)`;
}

/**
 * The launch schedules of some targets. A cron expression has one list of
 * minutes and one list of hours and fires at every pair, so a target's boots
 * are grouped by their minute, and each group is one schedule listing its
 * hours. A target whose boots all fall at one minute, as every target's do
 * today, has one schedule.
 */
export function launchSchedules(
	targets: readonly Target[],
	remoteTargets: readonly RemoteTarget[] = [],
	azTargets: readonly AzTarget[] = [],
): LaunchSchedule[] {
	const schedules: LaunchSchedule[] = [];
	for (const target of targets) {
		const byMinute = new Map<string, string[]>();
		for (const time of [...target.boots_utc].sort()) {
			const minute = time.slice(3, 5);
			byMinute.set(minute, [...(byMinute.get(minute) ?? []), time]);
		}
		for (const [minute, boots] of [...byMinute].sort(([a], [b]) => a.localeCompare(b))) {
			const hours = boots.map((time) => Number(time.slice(0, 2)));
			schedules.push({
				name: `BoxLaunch${pascal(target.instance_type)}At${minute}`,
				instanceType: target.instance_type,
				zone: target.zone,
				boots,
				expression: launchCron(minute, hours, target.days_of_week_utc),
				event: scheduledEvent(target.instance_type),
			});
		}
	}
	for (const target of azTargets) {
		const byMinute = new Map<string, string[]>();
		for (const time of [...target.boots_utc].sort()) {
			const minute = time.slice(3, 5);
			byMinute.set(minute, [...(byMinute.get(minute) ?? []), time]);
		}
		for (const [minute, boots] of [...byMinute].sort(([a], [b]) => a.localeCompare(b))) {
			const hours = boots.map((time) => Number(time.slice(0, 2)));
			schedules.push({
				name: `BoxLaunchAz${pascal(target.zone)}${pascal(target.instance_type)}At${minute}`,
				instanceType: target.instance_type,
				zone: target.zone,
				boots,
				expression: launchCron(minute, hours, target.days_of_week_utc),
				event: scheduledEvent(target.instance_type, target.zone),
			});
		}
	}
	for (const target of remoteTargets) {
		const byMinute = new Map<string, string[]>();
		for (const time of [...target.boots_utc].sort()) {
			const minute = time.slice(3, 5);
			byMinute.set(minute, [...(byMinute.get(minute) ?? []), time]);
		}
		for (const [minute, boots] of [...byMinute].sort(([a], [b]) => a.localeCompare(b))) {
			const hours = boots.map((time) => Number(time.slice(0, 2)));
			schedules.push({
				name: `BoxLaunchRemote${pascal(target.zone)}${pascal(target.instance_type)}At${minute}`,
				instanceType: target.instance_type,
				zone: target.zone,
				boots,
				expression: launchCron(minute, hours, target.days_of_week_utc),
				event: scheduledEvent(target.instance_type, target.zone),
			});
		}
	}
	return schedules;
}

/** The launch schedules of the targets (plus same-Region AZ probes and remote targets): what the scheduled stage makes. */
export const LAUNCH_SCHEDULES: readonly LaunchSchedule[] = launchSchedules(TARGETS, REMOTE_TARGETS, AZ_TARGETS);

/**
 * The launch schedules a stage makes: every one for the scheduled stage
 * (infra/runs/stages.ts), none for any other, whose boxes start only by hand.
 */
export function stageLaunchSchedules(stage: string): readonly LaunchSchedule[] {
	return isScheduledStage(stage) ? LAUNCH_SCHEDULES : [];
}

/**
 * Stands in for the list of target types in a stage without launch
 * schedules. The launch refuses a scheduled launch of a type the list does
 * not name (unscheduledType, infra/runs/launch-event.ts), and this names
 * none, so even a schedule left behind in such a stage launches nothing; a
 * launch by hand names its type and is never refused for it. It is not empty
 * because the launch takes an empty value for one never set.
 */
export const NO_SCHEDULED_TYPES = "none (this stage is not the scheduled stage)";

/**
 * The launch function's LEDGERMATH_TARGET_INSTANCE_TYPES: the targets' types,
 * comma-separated, for the scheduled stage; NO_SCHEDULED_TYPES for any other.
 */
export function scheduledTargetTypes(stage: string): string {
	return isScheduledStage(stage) ? TARGETS.map((target) => target.instance_type).join(",") : NO_SCHEDULED_TYPES;
}

/** The launch function's LEDGERMATH_AZ_TARGETS: instance_type@zone pairs for the scheduled stage; NO_SCHEDULED_TYPES otherwise. */
export function scheduledAzTargets(stage: string): string {
	return isScheduledStage(stage) ? AZ_TARGETS.map((target) => `${target.instance_type}@${target.zone}`).join(",") : NO_SCHEDULED_TYPES;
}

/** The launch function's LEDGERMATH_REMOTE_TARGETS: instance_type@zone pairs for the scheduled stage; NO_SCHEDULED_TYPES otherwise. */
export function scheduledRemoteTargets(stage: string): string {
	return isScheduledStage(stage) ? REMOTE_TARGETS.map((target) => `${target.instance_type}@${target.zone}`).join(",") : NO_SCHEDULED_TYPES;
}
