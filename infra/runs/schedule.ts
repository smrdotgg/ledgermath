/**
 * The shape of schedule.json, and the one check of it. The stage reads the
 * targets from it at deploy (infra/runs/placement.ts), the alarm reads it to
 * know what it watches (scripts/alarm.ts), the tests check it
 * (tests/schedule.test.ts), and the box runs it (runner/run.py, which checks
 * only what it must to run safely and leaves the rest to this file).
 *
 *     {
 *       "vcpu_quota": { "limit": 64, "reserved_outside_schedule": 4 },
 *       "targets": [
 *         { "instance_type": "c6i.8xlarge", "vcpus": 32, "zone": "us-east-2c", "boots_utc": ["04:10", "22:10"] }
 *       ],
 *       "benchmarks": [
 *         { "name": "syscall", "builds": ["static"], "samples": 10, "timeout_seconds": 120,
 *           "params": [{ "call": "getpid" }], "instance_types": ["c6i.8xlarge"] }
 *       ]
 *     }
 *
 * A target is an instance type the stage launches, in a zone, at each of the
 * times of day in boots_utc; vcpus is how many vCPUs one box of it counts
 * against the account's quota (scripts/check-targets.ts compares it, and arch,
 * with AWS). arch picks the image (x86_64 when absent); volumes are EBS
 * volumes attached at launch beside the root volume, each prepared by
 * runner/provision.py at /mnt/lm/<name>. vcpu_quota is the account's quota of
 * vCPUs for these instances, and how many of them are held outside the
 * schedule (the dev machine). The check keeps every box the schedule launches
 * inside the quota: rule A, the most vCPUs up at once (every box, peers
 * included, counted for BOX_WINDOW_MINUTES from its boot) fit beside what is
 * reserved; rule B, a target's boots are far enough apart that it never
 * overlaps itself.
 *
 * A benchmark entry runs on every target unless it names instance_types, in
 * which case it runs only on those. Two entries may share a name, so one
 * benchmark can run different parameter sets on different types. An entry
 * may name a Service its benchmark measures, one of SERVICES; runner/run.py
 * then gives its executions that Service's inputs (LM_SERVICE_*). A target
 * that runs an entry of a peer Service (PEER_SERVICES) boots with a peer box
 * of its own type for each such Service: in its own zone for
 * net_peer_same_az, in peer_zone for net_peer_cross_az. The peers serve each
 * such benchmark, `<binary> --serve <port>`, on the ports peerPorts() gives.
 *
 * Plain data: no SST global and no file access, so the launch Lambda, tests
 * and scripts can import it.
 */

export type ParamValue = string | number | boolean;

/** The CPU architectures a target may have; each has an image of its own (infra/runs/stack.ts). */
export const ARCHES = ["x86_64", "arm64"] as const;
export type Arch = (typeof ARCHES)[number];

/** The days of the week (UTC) a target may boot on, in EventBridge Scheduler order. */
export const DAYS_OF_WEEK = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"] as const;
export type DayOfWeek = (typeof DAYS_OF_WEEK)[number];

/** An EBS volume a box of a target is launched with, beside its root volume, and deleted with it. */
export interface TargetVolume {
	/** The disk's name: the `disk` of the parameter sets that use it, and its mount point /mnt/lm/<name>. */
	name: string;
	/** The device name it is attached as: /dev/sdf to /dev/sdp. */
	device: string;
	type: "gp3" | "io2";
	size_gib: number;
	/** Provisioned IOPS. */
	iops: number;
	/** Provisioned throughput, gp3 only (125 when absent). */
	throughput_mib_s?: number;
}

export interface Target {
	/** An EC2 instance type, in AWS's words. */
	instance_type: string;
	/** The vCPUs one box of this type counts against the quota: AWS's DefaultVCpus for the type. */
	vcpus: number;
	/** The availability zone whose default subnet the box is launched in. */
	zone: string;
	/** The times of day, UTC, as HH:MM, at which the stage launches a box of this type. */
	boots_utc: string[];
	/** Optional UTC days of the week on which the stage launches a box of this type; every day when omitted. */
	days_of_week_utc?: DayOfWeek[];
	/** The type's architecture, which picks the image; x86_64 when absent. */
	arch?: Arch;
	/** EBS volumes attached at launch, beside the root volume. */
	volumes?: TargetVolume[];
	/** Per-boot work budget in minutes (DEFAULT_RUN_MINUTES = 55 when omitted; up to MAX_RUN_MINUTES = 90). */
	run_minutes?: number;
}

export interface BenchmarkEntry {
	/** The directory under benchmarks/. */
	name: string;
	builds: string[];
	samples: number;
	timeout_seconds: number;
	/** Each one is delivered to the binary as LM_PARAM_<KEY>=<value>. */
	params: Array<Record<string, ParamValue>>;
	/** The instance types this entry runs on. Absent means every target. */
	instance_types?: string[];
	/** The Service the benchmark measures, whose inputs runner/run.py delivers. */
	service?: (typeof SERVICES)[number];
	/** Optional target scope: "primary" (targets only), "remote" (remote_targets only), or omitted (both). */
	scope?: EntryScope;
	/** Opt-in flag: when true, same-Region AZ probe boxes (az_targets) run this entry if its benchmark is in their list. */
	az_probe?: boolean;
	/** Optional UTC boot hours (0..23) when this entry runs; omitted runs on every boot. */
	utc_hours?: number[];
}

export const ENTRY_SCOPES = ["primary", "remote"] as const;
export type EntryScope = (typeof ENTRY_SCOPES)[number];

/**
 * The Services runner/run.py can give a benchmark's executions
 * (infra/runs/fixtures.ts makes the AWS ones):
 *
 *   s3_fixtures        the stage's private bucket of Fixtures: LM_SERVICE_ENDPOINT,
 *                      LM_SERVICE_REGION and three short-lived keys that read them
 *   s3_scratch         the same bucket, keys that write, read and delete under scratch/
 *   s3_express         the stage's S3 Express One Zone directory bucket, in
 *                      s3_express_zone: its endpoint, the Region, the zone's ID,
 *                      and a session's keys
 *   net_peer_same_az   a peer box in the target's zone: LM_SERVICE_PEER_HOST and _PORT
 *   net_peer_cross_az  a peer box in peer_zone, the same
 *   ec2_api            EC2's endpoint, the Region, and keys that may read spot prices
 *                      and instance type offerings
 */
export const SERVICES = [
	"s3_fixtures",
	"s3_fixtures_us_east_1",
	"s3_fixtures_us_west_2",
	"s3_fixtures_eu_west_1",
	"s3_fixtures_eu_central_1",
	"s3_fixtures_ap_northeast_1",
	"s3_fixtures_ap_southeast_1",
	"s3_scratch",
	"s3_express",
	"net_peer_same_az",
	"net_peer_cross_az",
	"ec2_api",
	"ec2_api_us_east_1",
	"ec2_api_us_west_2",
	"ec2_api_eu_west_1",
	"ec2_api_eu_central_1",
	"ec2_api_ap_northeast_1",
	"ec2_api_ap_southeast_1",
] as const;
export type Service = (typeof SERVICES)[number];

/** The Services that need a peer box, and where each peer is. */
export const PEER_SERVICES = { net_peer_same_az: "same_az", net_peer_cross_az: "cross_az" } as const;
export type PeerScope = (typeof PEER_SERVICES)[keyof typeof PEER_SERVICES];

/**
 * The TCP ports a peer serves on: the first, and how many. The stage's
 * security group lets its own members reach these and nothing else
 * (infra/runs/stack.ts), so a target's peer Services may name at most
 * PEER_PORT_COUNT benchmarks.
 */
export const PEER_PORT_FIRST = 19700;
export const PEER_PORT_COUNT = 2;

/** The disks every box has, which a target's volumes may not be named. */
export const BUILT_IN_DISKS = ["root_volume", "instance_store"] as const;

/** Where runner/provision.py mounts a target's volume. */
export function volumeDirectory(name: string): string {
	return `/mnt/lm/${name}`;
}

/** The account's quota of vCPUs for the instances the schedule launches. */
export interface VcpuQuota {
	/** The quota's value: Running On-Demand Standard instances, L-1216C47A, in the stage's region. */
	limit: number;
	/** vCPUs held outside the schedule, all the time: the dev machine. */
	reserved_outside_schedule: number;
}

/** A lightweight same-Region AZ probe box in another Availability Zone of the primary Region. */
export interface AzTarget {
	instance_type: string;
	/** The vCPUs one box of this type counts against the primary Region's quota. */
	vcpus: number;
	/** An Availability Zone in the primary Region, other than the primary targets' zone. */
	zone: string;
	boots_utc: string[];
	/** Optional UTC days of the week on which this AZ probe launches; every day when omitted. */
	days_of_week_utc?: DayOfWeek[];
	arch?: Arch;
	/** Benchmark names from schedule.benchmarks (marked az_probe: true) this AZ probe runs. */
	benchmarks: string[];
}

/** A lightweight remote-region probe box that runs a subset of benchmarks (such as net_region_mesh) from another AWS Region. */
export interface RemoteTarget {
	instance_type: string;
	zone: string;
	boots_utc: string[];
	/** Optional UTC days of the week on which this remote probe launches; every day when omitted. */
	days_of_week_utc?: DayOfWeek[];
	arch?: Arch;
	/** Benchmark names from schedule.benchmarks this remote box runs. */
	benchmarks: string[];
}

export interface Schedule {
	vcpu_quota: VcpuQuota;
	/** The zone of the cross-AZ peers (net_peer_cross_az): another zone of the targets' Region. */
	peer_zone?: string;
	/**
	 * The zone of the S3 Express One Zone directory bucket (s3_express), in the
	 * targets' Region. S3 Express is in only some zones of a Region (in
	 * us-east-2, use2-az1 and use2-az2; the deploy checks the zone's ID, see
	 * infra/runs/fixtures.ts), so it may be another zone than the targets'; the
	 * Service's inputs then say which.
	 */
	s3_express_zone?: string;
	targets: Target[];
	/** Optional same-Region AZ probe targets in other Availability Zones of the primary Region. */
	az_targets?: AzTarget[];
	/** Optional remote-region probe targets, each in another AWS Region than `targets`. */
	remote_targets?: RemoteTarget[];
	benchmarks: BenchmarkEntry[];
}

/** An EC2 instance type, such as c6i.8xlarge or u-6tb1.metal. */
export const INSTANCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z0-9]+$/;
export const ZONE = /^[a-z]{2}-[a-z]+-[0-9][a-z]$/;
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
/** A directory name, a build name, or a parameter's key (which becomes LM_PARAM_<KEY>). */
const WORD = /^[a-z][a-z0-9_]*$/;
const DEVICE = /^\/dev\/sd[f-p]$/;

const TARGET_KEYS = new Set(["instance_type", "vcpus", "zone", "boots_utc", "days_of_week_utc", "arch", "volumes", "run_minutes"]);
const AZ_TARGET_KEYS = new Set(["instance_type", "vcpus", "zone", "boots_utc", "days_of_week_utc", "arch", "benchmarks"]);
const REMOTE_TARGET_KEYS = new Set(["instance_type", "zone", "boots_utc", "days_of_week_utc", "arch", "benchmarks"]);
const VOLUME_KEYS = new Set(["name", "device", "type", "size_gib", "iops", "throughput_mib_s"]);
const ENTRY_KEYS = new Set(["name", "builds", "samples", "timeout_seconds", "params", "instance_types", "service", "scope", "az_probe", "utc_hours"]);
const SCHEDULE_KEYS = new Set(["vcpu_quota", "peer_zone", "s3_express_zone", "targets", "az_targets", "remote_targets", "benchmarks"]);
const QUOTA_KEYS = new Set(["limit", "reserved_outside_schedule"]);

/** Default per-boot work budget in minutes (runner/box.sh, LEDGERMATH_RUN_SECONDS). */
export const DEFAULT_RUN_MINUTES = 55;
/** Minutes between the work budget ending and the box's own shutdown timer (3m TERM grace + 7m upload). */
export const SHUTDOWN_GRACE_MINUTES = 10;
/** Minutes after the box's shutdown timer before the reaper ends a stuck box. */
export const REAPER_GRACE_MINUTES = 5;
/** Upper bound on any target's per-boot work budget in minutes. */
export const MAX_RUN_MINUTES = 90;
/** EC2 instance/volume tag carrying a target's extended reaper age in minutes (infra/runs/reap-boxes.ts). */
export const MAX_AGE_MINUTES_TAG = "ledgermath-max-age-minutes";
/** A scheduled launch may start this late, and no later (infra/runs/launch-event.ts, LATEST_START_MS). */
export const MAX_LATENESS_MINUTES = 10;
/** Default age at which a box (or peer) is ended by the reaper (infra/runs/reap-boxes.ts, MAX_AGE_MS). */
export const MAX_BOX_AGE_MINUTES = DEFAULT_RUN_MINUTES + SHUTDOWN_GRACE_MINUTES + REAPER_GRACE_MINUTES;
/** Upper bound on any box's reaper age in minutes, even when tagged for an extended run_minutes target. */
export const MAX_EXTENDED_BOX_AGE_MINUTES = MAX_RUN_MINUTES + SHUTDOWN_GRACE_MINUTES + REAPER_GRACE_MINUTES;
/** How often the reaper runs (infra/runs/stack.ts, REAP_SCHEDULE). */
export const REAPER_INTERVAL_MINUTES = 5;
/** From TerminateInstances until the instance no longer counts against the vCPU quota. */
export const TERMINATION_MARGIN_MINUTES = 5;
/**
 * How long rule A counts a default-budget box, and its peers, as up from its
 * scheduled boot: the latest a launch may start, plus the longest it can then
 * live (its own 65-minute timer as a rule (runner/box.sh); the reaper ends it
 * once it is older than MAX_BOX_AGE_MINUTES, on a run up to
 * REAPER_INTERVAL_MINUTES later), plus the time a terminated instance still
 * counts. 10 + 70 + 5 + 5 = 90 minutes: a box scheduled at 01:10 may hold its
 * vCPUs until 02:40, so a boot at 02:30 is counted beside it. Targets with an
 * explicit `run_minutes` use targetBoxWindowMinutes(target) (e.g. 85m work ->
 * 95m shutdown -> 100m reaper -> 120m window). With rule A and rule B no box
 * the schedule launches can be refused for the quota.
 */
export const BOX_WINDOW_MINUTES = MAX_LATENESS_MINUTES + MAX_BOX_AGE_MINUTES + REAPER_INTERVAL_MINUTES + TERMINATION_MARGIN_MINUTES;
/**
 * Two boots of one default-budget target are at least this far apart, across
 * midnight too, so a box has ended, by the same reckoning, before the next of
 * its type starts.
 */
export const MIN_BOOT_GAP_MINUTES = BOX_WINDOW_MINUTES;
const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

/** Work budget for a target in minutes: DEFAULT_RUN_MINUTES (55) when run_minutes is omitted. */
export function targetRunMinutes(target: Pick<Target, "run_minutes">): number {
	return target.run_minutes ?? DEFAULT_RUN_MINUTES;
}

/** Shutdown backstop timer for a target in minutes: work budget + SHUTDOWN_GRACE_MINUTES (65 default, 95 for 85m). */
export function targetShutdownMinutes(target: Pick<Target, "run_minutes">): number {
	return targetRunMinutes(target) + SHUTDOWN_GRACE_MINUTES;
}

/** Reaper age threshold for a target in minutes: shutdown timer + REAPER_GRACE_MINUTES (70 default, 100 for 85m). */
export function targetMaxBoxAgeMinutes(target: Pick<Target, "run_minutes">): number {
	return targetShutdownMinutes(target) + REAPER_GRACE_MINUTES;
}

/** How long rule A and rule B count a target's boot (and its peers) against the vCPU quota. */
export function targetBoxWindowMinutes(target: Pick<Target, "run_minutes">): number {
	return MAX_LATENESS_MINUTES + targetMaxBoxAgeMinutes(target) + REAPER_INTERVAL_MINUTES + TERMINATION_MARGIN_MINUTES;
}

/** The architecture of a target: x86_64 when it does not say. */
export function targetArch(target: Pick<Target, "arch">): Arch {
	return target.arch ?? "x86_64";
}

/** The entries of a schedule that run on a box of this type. */
function entriesFor(schedule: Pick<Schedule, "benchmarks">, instanceType: string): BenchmarkEntry[] {
	return schedule.benchmarks.filter((entry) => appliesTo(entry, instanceType));
}

/** Where the peers of a box of this type are: one per peer Service its entries name, in PEER_SERVICES' order. */
export function peerScopes(schedule: Pick<Schedule, "benchmarks">, instanceType: string): PeerScope[] {
	const named = new Set(entriesFor(schedule, instanceType).map((entry) => entry.service));
	return (Object.keys(PEER_SERVICES) as Array<keyof typeof PEER_SERVICES>).filter((service) => named.has(service)).map((service) => PEER_SERVICES[service]);
}

/**
 * The benchmarks a peer of a box of this type serves, each on its port: the
 * names of the entries of a peer Service on that type, sorted, the first on
 * PEER_PORT_FIRST and each next on the port after. runner/run.py makes the same
 * list, on the peer to serve and on the box to connect.
 */
export function peerPorts(schedule: Pick<Schedule, "benchmarks">, instanceType: string): Array<{ benchmark: string; port: number }> {
	const names = new Set(entriesFor(schedule, instanceType).filter((entry) => entry.service !== undefined && entry.service in PEER_SERVICES).map((entry) => entry.name));
	return [...names].sort().map((benchmark, index) => ({ benchmark, port: PEER_PORT_FIRST + index }));
}

/** The vCPUs one boot of a target holds: its box and its peers, each of its own type. */
export function bootVcpus(schedule: Pick<Schedule, "benchmarks">, target: Pick<Target, "instance_type" | "vcpus">): number {
	return target.vcpus * (1 + peerScopes(schedule, target.instance_type).length);
}

/**
 * The most vCPUs the schedule's primary-Region boxes hold at once, and the
 * first minute (UTC) it happens: each primary target boot holds its box's and
 * its peers' vCPUs, and each az_target boot holds its own vCPUs, from its
 * minute for targetBoxWindowMinutes (BOX_WINDOW_MINUTES for az_targets),
 * wrapping across midnight and Saturday-to-Sunday. When any target names
 * days_of_week_utc, the peak is computed across the full 10,080-minute week
 * and includes `day`; otherwise it stays day-only for backwards compatibility.
 */
export function peakVcpus(schedule: Pick<Schedule, "benchmarks" | "targets" | "az_targets">): {
	vcpus: number;
	day?: DayOfWeek;
	minute: number;
	boots: string[];
} {
	const weekAware =
		schedule.targets.some((target) => target.days_of_week_utc !== undefined) ||
		(schedule.az_targets ?? []).some((target) => target.days_of_week_utc !== undefined);
	if (!weekAware) {
		const held = new Array<number>(MINUTES_PER_DAY).fill(0);
		const who: string[][] = Array.from({ length: MINUTES_PER_DAY }, () => []);
		for (const target of schedule.targets) {
			const vcpus = bootVcpus(schedule, target);
			const window = targetBoxWindowMinutes(target);
			for (const time of target.boots_utc) {
				const start = minuteOfDay(time);
				for (let offset = 0; offset < window; offset++) {
					const minute = (start + offset) % MINUTES_PER_DAY;
					held[minute] = (held[minute] as number) + vcpus;
					(who[minute] as string[]).push(`${target.instance_type} at ${time}`);
				}
			}
		}
		for (const target of schedule.az_targets ?? []) {
			for (const time of target.boots_utc) {
				const start = minuteOfDay(time);
				for (let offset = 0; offset < BOX_WINDOW_MINUTES; offset++) {
					const minute = (start + offset) % MINUTES_PER_DAY;
					held[minute] = (held[minute] as number) + target.vcpus;
					(who[minute] as string[]).push(`${target.instance_type}@${target.zone} at ${time}`);
				}
			}
		}
		let minute = 0;
		for (let m = 1; m < MINUTES_PER_DAY; m++) if ((held[m] as number) > (held[minute] as number)) minute = m;
		return { vcpus: held[minute] as number, minute, boots: who[minute] as string[] };
	}

	const held = new Array<number>(MINUTES_PER_WEEK).fill(0);
	const who: string[][] = Array.from({ length: MINUTES_PER_WEEK }, () => []);
	for (const target of schedule.targets) {
		const vcpus = bootVcpus(schedule, target);
		const window = targetBoxWindowMinutes(target);
		const days = DAYS_OF_WEEK.filter((day) => target.days_of_week_utc === undefined || target.days_of_week_utc.includes(day));
		for (const day of days) {
			const dayOffset = DAYS_OF_WEEK.indexOf(day) * MINUTES_PER_DAY;
			for (const time of target.boots_utc) {
				const start = dayOffset + minuteOfDay(time);
				for (let offset = 0; offset < window; offset++) {
					const minute = (start + offset) % MINUTES_PER_WEEK;
					held[minute] = (held[minute] as number) + vcpus;
					(who[minute] as string[]).push(`${target.instance_type} at ${day} ${time}`);
				}
			}
		}
	}
	for (const target of schedule.az_targets ?? []) {
		const days = DAYS_OF_WEEK.filter((day) => target.days_of_week_utc === undefined || target.days_of_week_utc.includes(day));
		for (const day of days) {
			const dayOffset = DAYS_OF_WEEK.indexOf(day) * MINUTES_PER_DAY;
			for (const time of target.boots_utc) {
				const start = dayOffset + minuteOfDay(time);
				for (let offset = 0; offset < BOX_WINDOW_MINUTES; offset++) {
					const minute = (start + offset) % MINUTES_PER_WEEK;
					held[minute] = (held[minute] as number) + target.vcpus;
					(who[minute] as string[]).push(`${target.instance_type}@${target.zone} at ${day} ${time}`);
				}
			}
		}
	}
	let best = 0;
	for (let m = 1; m < MINUTES_PER_WEEK; m++) if ((held[m] as number) > (held[best] as number)) best = m;
	const day = DAYS_OF_WEEK[Math.floor(best / MINUTES_PER_DAY)] as DayOfWeek;
	return { vcpus: held[best] as number, day, minute: best % MINUTES_PER_DAY, boots: who[best] as string[] };
}

function clock(minute: number): string {
	return `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** Minutes after midnight of an HH:MM time. */
export function minuteOfDay(time: string): number {
	return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

const isCount = (value: unknown, least: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= least;

/** Whether a schedule entry runs on a box of this instance type. An entry without instance_types runs on every type. */
export function appliesTo(entry: Pick<BenchmarkEntry, "instance_types">, instanceType: string | null | undefined): boolean {
	return entry.instance_types === undefined || (typeof instanceType === "string" && entry.instance_types.includes(instanceType));
}

/** Whether a schedule entry runs on a same-Region AZ probe target. Only entries explicitly opting in with az_probe: true run on AZ probes. */
export function appliesToAzTarget(
	entry: Pick<BenchmarkEntry, "name" | "instance_types" | "scope" | "az_probe">,
	target: Pick<AzTarget, "instance_type" | "benchmarks">,
): boolean {
	return entry.az_probe === true && entry.scope !== "remote" && target.benchmarks.includes(entry.name) && appliesTo(entry, target.instance_type);
}

/** JSON with object keys sorted, so two parameter sets that differ only in key order are the same. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const show = (value: unknown): string => JSON.stringify(value);

function unknownKeys(where: string, value: Record<string, unknown>, known: Set<string>, problems: string[]): void {
	for (const key of Object.keys(value)) if (!known.has(key)) problems.push(`${where}: unknown key ${show(key)}`);
}

/**
 * A target's volumes, as EC2 takes them: gp3 3000 to 16000 IOPS, 125 to 1000
 * MiB/s and at most 0.25 MiB/s per IOPS, at most 500 IOPS per GiB, 1 to 16384
 * GiB; io2 100 to 64000 IOPS, at most 1000 IOPS per GiB, 4 to 65536 GiB, and
 * no throughput of its own.
 */
function checkVolumes(where: string, volumes: unknown, problems: string[]): void {
	if (!Array.isArray(volumes) || volumes.length === 0) {
		problems.push(`${where}: volumes, when given, must be a non-empty list of { name, device, type, size_gib, iops }`);
		return;
	}
	const names = new Set<string>();
	const devices = new Set<string>();
	volumes.forEach((volume: unknown, index) => {
		const at = `${where}.volumes[${index}]`;
		if (!isObject(volume)) {
			problems.push(`${at}: must be an object`);
			return;
		}
		unknownKeys(at, volume, VOLUME_KEYS, problems);
		const { name, device, type, size_gib: size, iops, throughput_mib_s: throughput } = volume;
		if (typeof name !== "string" || !WORD.test(name) || (BUILT_IN_DISKS as readonly string[]).includes(name)) {
			problems.push(`${at}: name must be a disk's name of lower case, digits and _, not ${BUILT_IN_DISKS.join(" or ")}, got ${show(name)}`);
		} else if (names.has(name)) {
			problems.push(`${at}: name ${name} is given twice`);
		} else {
			names.add(name);
		}
		if (typeof device !== "string" || !DEVICE.test(device)) {
			problems.push(`${at}: device must be /dev/sdf to /dev/sdp, got ${show(device)}`);
		} else if (devices.has(device)) {
			problems.push(`${at}: device ${device} is given twice`);
		} else {
			devices.add(device);
		}
		if (!isCount(size, 1)) problems.push(`${at}: size_gib must be a whole number of GiB, got ${show(size)}`);
		if (!isCount(iops, 1)) problems.push(`${at}: iops must be a whole number, got ${show(iops)}`);
		if (type === "gp3") {
			if (isCount(iops, 1) && (iops < 3000 || iops > 16000)) problems.push(`${at}: a gp3 volume has 3000 to 16000 IOPS, got ${iops}`);
			if (throughput !== undefined && (!isCount(throughput, 1) || throughput < 125 || throughput > 1000)) {
				problems.push(`${at}: a gp3 volume's throughput_mib_s is 125 to 1000, got ${show(throughput)}`);
			} else if (isCount(throughput, 1) && isCount(iops, 1) && throughput * 4 > iops) {
				problems.push(`${at}: a gp3 volume has at most 0.25 MiB/s per IOPS: ${throughput} MiB/s needs at least ${throughput * 4} IOPS, got ${iops}`);
			}
			if (isCount(size, 1) && size > 16384) problems.push(`${at}: a gp3 volume holds 1 to 16384 GiB, got ${size}`);
			if (isCount(size, 1) && isCount(iops, 1) && size < Math.ceil(iops / 500)) {
				problems.push(`${at}: a gp3 volume has at most 500 IOPS per GiB: ${iops} IOPS needs at least ${Math.ceil(iops / 500)} GiB, got ${size}`);
			}
		} else if (type === "io2") {
			if (isCount(iops, 1) && (iops < 100 || iops > 64000)) problems.push(`${at}: an io2 volume has 100 to 64000 IOPS, got ${iops}`);
			if (throughput !== undefined) problems.push(`${at}: an io2 volume has no throughput_mib_s of its own`);
			if (isCount(size, 1) && (size < 4 || size > 65536)) problems.push(`${at}: an io2 volume holds 4 to 65536 GiB, got ${size}`);
			if (isCount(size, 1) && isCount(iops, 1) && size < Math.ceil(iops / 1000)) {
				problems.push(`${at}: an io2 volume has at most 1000 IOPS per GiB: ${iops} IOPS needs at least ${Math.ceil(iops / 1000)} GiB, got ${size}`);
			}
		} else {
			problems.push(`${at}: type must be gp3 or io2, got ${show(type)}`);
		}
	});
}

function checkDaysOfWeek(where: string, days: unknown, problems: string[]): days is DayOfWeek[] {
	if (!Array.isArray(days) || days.length === 0) {
		problems.push(`${where}: days_of_week_utc, when given, must be a non-empty list of days (${DAYS_OF_WEEK.join(", ")})`);
		return false;
	}
	const before = problems.length;
	const seen = new Set<string>();
	for (const day of days) {
		if (typeof day !== "string" || !(DAYS_OF_WEEK as readonly string[]).includes(day)) {
			problems.push(`${where}: days_of_week_utc holds ${show(day)}, which is not a day of the week (${DAYS_OF_WEEK.join(", ")})`);
		} else if (seen.has(day)) {
			problems.push(`${where}: days_of_week_utc lists ${day} twice`);
		} else {
			seen.add(day);
		}
	}
	return problems.length === before;
}

function weeklyBootMinutes(days: readonly DayOfWeek[], sortedDayMinutes: readonly number[]): number[] {
	const result: number[] = [];
	for (const day of DAYS_OF_WEEK) {
		if (!days.includes(day)) continue;
		const offset = DAYS_OF_WEEK.indexOf(day) * MINUTES_PER_DAY;
		for (const minute of sortedDayMinutes) result.push(offset + minute);
	}
	return result;
}

function weekClock(minute: number): string {
	const wrapped = ((minute % MINUTES_PER_WEEK) + MINUTES_PER_WEEK) % MINUTES_PER_WEEK;
	const day = DAYS_OF_WEEK[Math.floor(wrapped / MINUTES_PER_DAY)] as DayOfWeek;
	return `${day} ${clock(wrapped % MINUTES_PER_DAY)}`;
}

function checkTarget(where: string, target: unknown, problems: string[]): target is Target {
	if (!isObject(target)) {
		problems.push(`${where}: must be an object`);
		return false;
	}
	unknownKeys(where, target, TARGET_KEYS, problems);
	const before = problems.length;
	if (typeof target.instance_type !== "string" || !INSTANCE_TYPE.test(target.instance_type)) {
		problems.push(`${where}: instance_type must be an EC2 instance type such as "c6i.8xlarge", got ${show(target.instance_type)}`);
	}
	if (!isCount(target.vcpus, 1)) {
		problems.push(`${where}: vcpus must be the type's vCPUs as AWS counts them, a whole number of at least 1, got ${show(target.vcpus)}`);
	}
	if (typeof target.zone !== "string" || !ZONE.test(target.zone)) {
		problems.push(`${where}: zone must be an availability zone such as "us-east-2c", got ${show(target.zone)}`);
	}
	if (target.days_of_week_utc !== undefined) checkDaysOfWeek(where, target.days_of_week_utc, problems);
	if (target.arch !== undefined && !(ARCHES as readonly unknown[]).includes(target.arch)) {
		problems.push(`${where}: arch must be one of ${ARCHES.join(", ")} (x86_64 when absent), got ${show(target.arch)}`);
	}
	if (target.volumes !== undefined) checkVolumes(where, target.volumes, problems);
	if (target.run_minutes !== undefined && (!isCount(target.run_minutes, DEFAULT_RUN_MINUTES) || target.run_minutes > MAX_RUN_MINUTES)) {
		problems.push(`${where}: run_minutes must be a whole number from ${DEFAULT_RUN_MINUTES} to ${MAX_RUN_MINUTES}, got ${show(target.run_minutes)}`);
	}
	const boots = target.boots_utc;
	if (!Array.isArray(boots) || boots.length === 0) {
		problems.push(`${where}: boots_utc must be a non-empty list of times such as "22:10"`);
		return false;
	}
	const seen = new Set<string>();
	for (const time of boots) {
		if (typeof time !== "string" || !TIME.test(time)) {
			problems.push(`${where}: boots_utc holds ${show(time)}, which is not a time of day as HH:MM, 00:00 to 23:59`);
		} else if (seen.has(time)) {
			problems.push(`${where}: boots_utc lists ${time} twice`);
		} else {
			seen.add(time);
		}
	}
	return problems.length === before;
}

/** targetTypes is null when the schedule has no list of targets to check instance_types against. */
function checkEntry(where: string, entry: unknown, targetTypes: Set<string> | null, problems: string[]): entry is BenchmarkEntry {
	if (!isObject(entry)) {
		problems.push(`${where}: must be an object`);
		return false;
	}
	unknownKeys(where, entry, ENTRY_KEYS, problems);
	const before = problems.length;
	if (typeof entry.name !== "string" || !WORD.test(entry.name)) {
		problems.push(`${where}: name must be a benchmark's directory under benchmarks/, got ${show(entry.name)}`);
	}
	const builds = entry.builds;
	if (!Array.isArray(builds) || builds.length === 0) {
		problems.push(`${where}: builds must be a non-empty list, such as ["static"]`);
	} else {
		for (const build of builds) if (typeof build !== "string" || !WORD.test(build)) problems.push(`${where}: builds holds ${show(build)}, which is not a build name`);
		if (new Set(builds).size !== builds.length) problems.push(`${where}: builds lists a build twice`);
	}
	for (const key of ["samples", "timeout_seconds"] as const) {
		const value = entry[key];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1) problems.push(`${where}: ${key} must be a whole number of at least 1, got ${show(value)}`);
	}
	const params = entry.params;
	if (!Array.isArray(params) || params.length === 0) {
		problems.push(`${where}: params must be a non-empty list of parameter sets`);
	} else {
		params.forEach((set: unknown, index) => {
			if (!isObject(set)) {
				problems.push(`${where}.params[${index}]: must be an object`);
				return;
			}
			for (const [key, value] of Object.entries(set)) {
				if (!WORD.test(key)) problems.push(`${where}.params[${index}]: key ${show(key)} cannot be an LM_PARAM_ variable; use lower case, digits and _`);
				const isValue = typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
				if (!isValue) problems.push(`${where}.params[${index}]: ${key} must be a string, a number or a boolean, got ${show(value)}`);
			}
		});
	}
	if (entry.instance_types !== undefined) {
		const types = entry.instance_types;
		if (!Array.isArray(types) || types.length === 0) {
			problems.push(`${where}: instance_types, when given, must be a non-empty list of target instance types; leave it out to run on every target`);
		} else {
			for (const type of types) {
				if (typeof type !== "string" || (targetTypes !== null && !targetTypes.has(type))) {
					problems.push(`${where}: instance_types names ${show(type)}, which is not the instance_type of any target`);
				}
			}
			if (new Set(types).size !== types.length) problems.push(`${where}: instance_types lists a type twice`);
		}
	}
	if (entry.service !== undefined && !(SERVICES as readonly unknown[]).includes(entry.service)) {
		problems.push(`${where}: service must be one of ${SERVICES.join(", ")}, the Services runner/run.py can give, got ${show(entry.service)}`);
	}
	if (entry.scope !== undefined && !(ENTRY_SCOPES as readonly unknown[]).includes(entry.scope)) {
		problems.push(`${where}: scope must be one of ${ENTRY_SCOPES.join(", ")} (omitted runs on both primary and remote targets), got ${show(entry.scope)}`);
	}
	if (entry.az_probe !== undefined) {
		if (entry.az_probe !== true) {
			problems.push(`${where}: az_probe, when given, must be true (omit it when the entry does not run on az_targets), got ${show(entry.az_probe)}`);
		} else {
			if (entry.scope === "remote") {
				problems.push(`${where}: an az_probe entry cannot have scope "remote"`);
			}
			if (typeof entry.service === "string" && entry.service in PEER_SERVICES) {
				problems.push(`${where}: an az_probe entry cannot use peer service ${entry.service}`);
			}
		}
	}
	if (entry.utc_hours !== undefined) {
		const hours = entry.utc_hours;
		if (!Array.isArray(hours) || hours.length === 0) {
			problems.push(`${where}: utc_hours, when given, must be a non-empty list of UTC hours (0 to 23)`);
		} else {
			const seenHours = new Set<number>();
			for (const hour of hours) {
				if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) {
					problems.push(`${where}: utc_hours holds ${show(hour)}, which is not a whole UTC hour from 0 to 23`);
				} else if (seenHours.has(hour)) {
					problems.push(`${where}: utc_hours lists ${hour} twice`);
				} else {
					seenHours.add(hour);
				}
			}
		}
	}
	return problems.length === before;
}

/** Every problem with a schedule, each saying where it is; empty when the schedule is valid. */
export function scheduleProblems(value: unknown): string[] {
	const problems: string[] = [];
	if (!isObject(value)) return ["the schedule must be a JSON object with targets and benchmarks"];
	unknownKeys("the schedule", value, SCHEDULE_KEYS, problems);

	const listed: unknown[] = Array.isArray(value.targets) ? value.targets : [];
	if (listed.length === 0) problems.push("targets must be a non-empty list of { instance_type, vcpus, zone, boots_utc }");
	const targets: Target[] = [];
	listed.forEach((target, index) => {
		if (checkTarget(`targets[${index}]`, target, problems)) targets.push(target);
	});

	// Every type a target names, even a target with another problem, so that
	// one bad boot time is not also reported for every entry naming its type.
	const types = new Set<string>();
	for (const target of listed) {
		const type = isObject(target) ? target.instance_type : undefined;
		if (typeof type !== "string" || !INSTANCE_TYPE.test(type)) continue;
		if (types.has(type)) problems.push(`targets: ${type} is listed twice; give one target all of its boot times`);
		types.add(type);
	}
	const zones = [...new Set(targets.map((target) => target.zone))];
	if (zones.length > 1) {
		problems.push(`targets: every target must be in one zone, because the stage launches into one subnet; found ${zones.join(", ")}`);
	}

	const peerZone = value.peer_zone;
	if (peerZone !== undefined) {
		if (typeof peerZone !== "string" || !ZONE.test(peerZone)) {
			problems.push(`peer_zone must be an availability zone such as "us-east-2b", got ${show(peerZone)}`);
		} else if (zones.length === 1) {
			const zone = zones[0] as string;
			if (peerZone === zone) problems.push(`peer_zone must be another zone than the targets' ${zone}, or a cross-AZ peer would not cross a zone`);
			else if (peerZone.slice(0, -1) !== zone.slice(0, -1)) problems.push(`peer_zone ${peerZone} must be in the targets' Region, ${zone.slice(0, -1)}`);
		}
	}
	const expressZone = value.s3_express_zone;
	if (expressZone !== undefined) {
		if (typeof expressZone !== "string" || !ZONE.test(expressZone)) {
			problems.push(`s3_express_zone must be an availability zone such as "us-east-2b", got ${show(expressZone)}`);
		} else if (zones.length === 1 && expressZone.slice(0, -1) !== (zones[0] as string).slice(0, -1)) {
			problems.push(`s3_express_zone ${expressZone} must be in the targets' Region, ${(zones[0] as string).slice(0, -1)}`);
		}
	}

	// Rule A (checked below, once the entries say which targets have peers):
	// the most vCPUs up at once fit the quota beside what is reserved.
	const quota = value.vcpu_quota;
	let quotaValid = false;
	if (!isObject(quota)) {
		problems.push('vcpu_quota must be an object such as { "limit": 64, "reserved_outside_schedule": 4 }');
	} else {
		unknownKeys("vcpu_quota", quota, QUOTA_KEYS, problems);
		const before = problems.length;
		if (!isCount(quota.limit, 1)) problems.push(`vcpu_quota: limit must be the account's vCPU quota, a whole number of at least 1, got ${show(quota.limit)}`);
		if (!isCount(quota.reserved_outside_schedule, 0)) {
			problems.push(`vcpu_quota: reserved_outside_schedule must be a whole number of vCPUs, 0 or more, got ${show(quota.reserved_outside_schedule)}`);
		}
		quotaValid = problems.length === before;
	}
	// Rule B: a target never overlaps itself.
	let overlapsItself = false;
	for (const target of targets) {
		const minGap = targetBoxWindowMinutes(target);
		const minutes = target.boots_utc.map(minuteOfDay).sort((a, b) => a - b);
		if (target.days_of_week_utc === undefined) {
			if (minutes.length < 2) continue;
			minutes.forEach((minute, index) => {
				const next = index + 1 < minutes.length ? (minutes[index + 1] as number) : (minutes[0] as number) + MINUTES_PER_DAY;
				if (next - minute >= minGap) return;
				overlapsItself = true;
				problems.push(
					`targets: ${target.instance_type} boots at ${clock(minute)} and ${clock(next)}, ${next - minute} minute${next - minute === 1 ? "" : "s"} apart; a target's boots must be at least ${minGap} minutes apart, across midnight too, so one box has ended before the next starts`,
				);
			});
		} else {
			const weekMinutes = weeklyBootMinutes(target.days_of_week_utc, minutes);
			if (weekMinutes.length < 2) continue;
			weekMinutes.forEach((minute, index) => {
				const next = index + 1 < weekMinutes.length ? (weekMinutes[index + 1] as number) : (weekMinutes[0] as number) + MINUTES_PER_WEEK;
				if (next - minute >= minGap) return;
				overlapsItself = true;
				problems.push(
					`targets: ${target.instance_type} boots at ${weekClock(minute)} and ${weekClock(next)}, ${next - minute} minute${next - minute === 1 ? "" : "s"} apart; a target's boots must be at least ${minGap} minutes apart, across midnight too, so one box has ended before the next starts`,
				);
			});
		}
	}

	if (!Array.isArray(value.benchmarks)) {
		problems.push("benchmarks must be a list");
		return problems;
	}
	const entries: BenchmarkEntry[] = [];
	value.benchmarks.forEach((entry: unknown, index) => {
		if (checkEntry(`benchmarks[${index}]`, entry, listed.length > 0 ? types : null, problems)) entries.push(entry);
	});

	// Same-Region AZ probe targets: validated before Rule A so their vCPUs count toward us-east-2's quota.
	const listedAz: unknown[] = Array.isArray(value.az_targets) ? value.az_targets : [];
	const azTargets: AzTarget[] = [];
	let azTargetsOk = true;
	if (value.az_targets !== undefined) {
		if (!Array.isArray(value.az_targets)) {
			problems.push("az_targets must be a list of { instance_type, vcpus, zone, boots_utc, benchmarks }");
			azTargetsOk = false;
		} else {
			const primaryZone = zones.length === 1 ? (zones[0] as string) : null;
			const primaryRegion = primaryZone !== null ? primaryZone.slice(0, -1) : null;
			const seenAz = new Set<string>();
			value.az_targets.forEach((candidate: unknown, index: number) => {
				const where = `az_targets[${index}]`;
				const before = problems.length;
				if (!isObject(candidate)) {
					problems.push(`${where}: must be an object`);
					azTargetsOk = false;
					return;
				}
				unknownKeys(where, candidate, AZ_TARGET_KEYS, problems);
				if (typeof candidate.instance_type !== "string" || !INSTANCE_TYPE.test(candidate.instance_type)) {
					problems.push(`${where}: instance_type must be an EC2 instance type such as "c8i.2xlarge", got ${show(candidate.instance_type)}`);
				}
				if (!isCount(candidate.vcpus, 1)) {
					problems.push(`${where}: vcpus must be the type's vCPUs as AWS counts them, a whole number of at least 1, got ${show(candidate.vcpus)}`);
				}
				if (typeof candidate.zone !== "string" || !ZONE.test(candidate.zone)) {
					problems.push(`${where}: zone must be an availability zone such as "us-east-2b", got ${show(candidate.zone)}`);
				} else if (primaryZone !== null && primaryRegion !== null) {
					if (candidate.zone === primaryZone) {
						problems.push(`${where}: zone ${candidate.zone} is the primary targets' zone; az_targets are for other Availability Zones in ${primaryRegion}`);
					} else if (candidate.zone.slice(0, -1) !== primaryRegion) {
						problems.push(`${where}: zone ${candidate.zone} must be in the primary targets' Region ${primaryRegion}`);
					}
				}
				if (candidate.arch !== undefined && !(ARCHES as readonly unknown[]).includes(candidate.arch)) {
					problems.push(`${where}: arch must be one of ${ARCHES.join(", ")} (x86_64 when absent), got ${show(candidate.arch)}`);
				}
				const azDaysValid = candidate.days_of_week_utc === undefined || checkDaysOfWeek(where, candidate.days_of_week_utc, problems);
				const boots = candidate.boots_utc;
				if (!Array.isArray(boots) || boots.length === 0) {
					problems.push(`${where}: boots_utc must be a non-empty list of times such as "04:35"`);
				} else {
					const seenTimes = new Set<string>();
					const minutes: number[] = [];
					for (const time of boots) {
						if (typeof time !== "string" || !TIME.test(time)) {
							problems.push(`${where}: boots_utc holds ${show(time)}, which is not a time of day as HH:MM, 00:00 to 23:59`);
						} else if (seenTimes.has(time)) {
							problems.push(`${where}: boots_utc lists ${time} twice`);
						} else {
							seenTimes.add(time);
							minutes.push(minuteOfDay(time));
						}
					}
					minutes.sort((a, b) => a - b);
					if (candidate.days_of_week_utc === undefined) {
						if (minutes.length >= 2) {
							minutes.forEach((minute, idx) => {
								const next = idx + 1 < minutes.length ? (minutes[idx + 1] as number) : (minutes[0] as number) + MINUTES_PER_DAY;
								if (next - minute < MIN_BOOT_GAP_MINUTES) {
									overlapsItself = true;
									problems.push(`${where}: boots must be at least ${MIN_BOOT_GAP_MINUTES} minutes apart`);
								}
							});
						}
					} else if (azDaysValid) {
						const weekMinutes = weeklyBootMinutes(candidate.days_of_week_utc as DayOfWeek[], minutes);
						if (weekMinutes.length >= 2) {
							let reported = false;
							weekMinutes.forEach((minute, idx) => {
								const next = idx + 1 < weekMinutes.length ? (weekMinutes[idx + 1] as number) : (weekMinutes[0] as number) + MINUTES_PER_WEEK;
								if (next - minute < MIN_BOOT_GAP_MINUTES) {
									overlapsItself = true;
									if (!reported) {
										reported = true;
										problems.push(`${where}: boots must be at least ${MIN_BOOT_GAP_MINUTES} minutes apart`);
									}
								}
							});
						}
					}
				}
				if (!Array.isArray(candidate.benchmarks) || candidate.benchmarks.length === 0) {
					problems.push(`${where}: benchmarks must be a non-empty list of benchmark names`);
				} else {
					const seenBench = new Set<string>();
					for (const name of candidate.benchmarks) {
						if (typeof name !== "string" || !WORD.test(name)) {
							problems.push(`${where}: benchmarks holds ${show(name)}, which is not a benchmark name`);
							continue;
						}
						if (seenBench.has(name)) {
							problems.push(`${where}: benchmarks lists ${name} twice`);
							continue;
						}
						seenBench.add(name);
						const matching = entries.filter(
							(e) => e.name === name && e.az_probe === true && e.scope !== "remote" && typeof candidate.instance_type === "string" && appliesTo(e, candidate.instance_type),
						);
						if (matching.length === 0) {
							problems.push(`${where}: benchmark ${name} has no matching az_probe schedule entry for ${show(candidate.instance_type)}`);
						}
						if (matching.some((e) => e.service !== undefined && e.service in PEER_SERVICES)) {
							problems.push(`${where}: az_targets cannot run peer benchmark ${name}`);
						}
						for (const match of matching) {
							for (const params of match.params) {
								if (typeof params.disk === "string" && !(BUILT_IN_DISKS as readonly string[]).includes(params.disk)) {
									problems.push(`${where}: benchmark ${name} uses attached volume ${show(params.disk)}, which az_targets do not attach`);
								}
							}
						}
					}
				}
				if (typeof candidate.instance_type === "string" && typeof candidate.zone === "string") {
					const pair = `${candidate.instance_type}@${candidate.zone}`;
					if (seenAz.has(pair)) problems.push(`az_targets: ${pair} is listed twice`);
					seenAz.add(pair);
				}
				if (problems.length === before) azTargets.push(candidate as unknown as AzTarget);
				else azTargetsOk = false;
			});
		}
	}

	const valid = { benchmarks: entries, targets, az_targets: azTargets };

	// Rule A: the most vCPUs held at once, peers and az_targets included, fit beside what is
	// reserved. Only once every target counts (a target left out would hide its
	// vCPUs), and once no target overlaps itself (rule B says that, first).
	if (quotaValid && targets.length > 0 && targets.length === listed.length && azTargetsOk && azTargets.length === listedAz.length && !overlapsItself) {
		const { limit, reserved_outside_schedule: reserved } = quota as unknown as VcpuQuota;
		const peak = peakVcpus(valid);
		if (peak.vcpus + reserved > limit) {
			const maxWindow = Math.max(BOX_WINDOW_MINUTES, ...targets.map((target) => targetBoxWindowMinutes(target)));
			const windowDesc =
				maxWindow === BOX_WINDOW_MINUTES ? `${BOX_WINDOW_MINUTES} minutes` : `up to ${maxWindow} minutes`;
			const peakAt = peak.day !== undefined ? `${peak.day} ${clock(peak.minute)}` : clock(peak.minute);
			problems.push(
				`targets: at ${peakAt} UTC the boxes up (${peak.boots.join(", ")}, each with its peers, each counted for ${windowDesc} from its boot) hold ${peak.vcpus} vCPUs; with the ${reserved} reserved outside the schedule that makes ${peak.vcpus + reserved}, over the quota of ${limit}, so a launch would be refused`,
			);
		}
	}

	if (typeof expressZone !== "string" && entries.some((entry) => entry.service === "s3_express")) {
		problems.push("an entry names s3_express, so the schedule must name s3_express_zone, the zone of the directory bucket");
	}

	// A peer Service names a zone to put its peer in, and ports enough for its benchmarks.
	for (const target of targets) {
		const scopes = peerScopes(valid, target.instance_type);
		if (scopes.includes("cross_az") && typeof peerZone !== "string") {
			problems.push(`targets: ${target.instance_type} runs an entry of net_peer_cross_az, so the schedule must name peer_zone, the zone of its peer`);
		}
		const ports = peerPorts(valid, target.instance_type);
		if (ports.length > PEER_PORT_COUNT) {
			problems.push(
				`targets: ${target.instance_type}'s peers would serve ${ports.length} benchmarks (${ports.map((p) => p.benchmark).join(", ")}), and the security group opens ${PEER_PORT_COUNT} ports from ${PEER_PORT_FIRST}`,
			);
		}
	}

	// A target that runs an entry with utc_hours must boot during at least one of those hours.
	value.benchmarks.forEach((entry: unknown, index) => {
		if (!entries.includes(entry as BenchmarkEntry)) return;
		const checked = entry as BenchmarkEntry;
		if (checked.utc_hours === undefined || checked.scope === "remote") return;
		const allowed = new Set(checked.utc_hours);
		for (const target of targets) {
			if (!appliesTo(checked, target.instance_type)) continue;
			const bootHours = target.boots_utc.map((time) => Number(time.slice(0, 2)));
			if (!bootHours.some((hour) => allowed.has(hour))) {
				problems.push(
					`benchmarks[${index}]: utc_hours ${show(checked.utc_hours)} matches none of ${target.instance_type}'s boots_utc (${target.boots_utc.join(", ")})`,
				);
			}
		}
	});

	// A parameter set whose `disk` names a target's volume runs only on targets
	// that have it, in the directory provision.py mounts it at.
	const volumesOf = new Map(targets.map((target) => [target.instance_type, new Set((target.volumes ?? []).map((volume) => volume.name))]));
	const allVolumes = new Set(targets.flatMap((target) => (target.volumes ?? []).map((volume) => volume.name)));
	value.benchmarks.forEach((entry: unknown, index) => {
		if (!entries.includes(entry as BenchmarkEntry)) return;
		const checked = entry as BenchmarkEntry;
		checked.params.forEach((params, set) => {
			const disk = params.disk;
			if (typeof disk !== "string" || (BUILT_IN_DISKS as readonly string[]).includes(disk)) return;
			const at = `benchmarks[${index}].params[${set}]`;
			if (!allVolumes.has(disk)) {
				problems.push(`${at}: disk ${show(disk)} is neither ${BUILT_IN_DISKS.join(" nor ")} nor any target's volume`);
				return;
			}
			const lacking = targets.filter((target) => appliesTo(checked, target.instance_type) &&!volumesOf.get(target.instance_type)?.has(disk)).map((target) => target.instance_type);
			if (lacking.length > 0) problems.push(`${at}: disk ${disk} is a volume that ${lacking.join(", ")} ${lacking.length === 1 ? "does" : "do"} not have; name instance_types that have it`);
			if (params.dir !== volumeDirectory(disk)) problems.push(`${at}: disk ${disk} is mounted at ${volumeDirectory(disk)}, so dir must be that, got ${show(params.dir)}`);
		});
	});

	// A Series is one benchmark, parameter set, service and build on one instance type;
	// a boot that ran one twice would hold two Runs of it. Primary-scoped and
	// remote-scoped entries never run on the same box.
	const seen = new Map<string, number>();
	const duplicates = new Map<string, { message: string; types: string[] }>();
	for (const type of new Set(targets.map((target) => target.instance_type))) {
		value.benchmarks.forEach((entry: unknown, index) => {
			if (!entries.includes(entry as BenchmarkEntry)) return;
			const valid = entry as BenchmarkEntry;
			if (valid.scope === "remote") return;
			if (!appliesTo(valid, type)) return;
			for (const build of valid.builds) {
				for (const params of valid.params) {
					const key = canonical([valid.name, build, type, valid.service ?? null, params]);
					const first = seen.get(key);
					if (first === undefined) {
						seen.set(key, index);
						continue;
					}
					// Said once for every type it happens on.
					const message = `benchmarks[${index}]: ${valid.name} ${build} ${canonical(params)} is already run by benchmarks[${first}]`;
					const duplicate = duplicates.get(message) ?? { message, types: [] };
					duplicate.types.push(type);
					duplicates.set(message, duplicate);
				}
			}
		});
	}
	for (const { message, types } of duplicates.values()) problems.push(`${message}, on ${types.join(", ")}`);

	const seenAz = new Map<string, number>();
	const azDuplicates = new Map<string, { message: string; targets: string[] }>();
	for (const azTarget of azTargets) {
		const targetLabel = `${azTarget.instance_type}@${azTarget.zone}`;
		value.benchmarks.forEach((entry: unknown, index) => {
			if (!entries.includes(entry as BenchmarkEntry)) return;
			const valid = entry as BenchmarkEntry;
			if (!appliesToAzTarget(valid, azTarget)) return;
			for (const build of valid.builds) {
				for (const params of valid.params) {
					const key = canonical([valid.name, build, targetLabel, valid.service ?? null, params]);
					const first = seenAz.get(key);
					if (first === undefined) {
						seenAz.set(key, index);
						continue;
					}
					const message = `benchmarks[${index}]: ${valid.name} ${build} ${canonical(params)} is already run by benchmarks[${first}]`;
					const duplicate = azDuplicates.get(message) ?? { message, targets: [] };
					duplicate.targets.push(targetLabel);
					azDuplicates.set(message, duplicate);
				}
			}
		});
	}
	for (const { message, targets: dupTargets } of azDuplicates.values()) problems.push(`${message}, on ${dupTargets.join(", ")}`);

	// Remote targets: optional lightweight probe boxes in other AWS Regions.
	if (value.remote_targets !== undefined) {
		if (!Array.isArray(value.remote_targets)) {
			problems.push("remote_targets must be a list of { instance_type, zone, boots_utc, benchmarks }");
		} else {
			const primaryRegion = zones.length === 1 ? (zones[0] as string).slice(0, -1) : null;
			const seenRemote = new Set<string>();
			value.remote_targets.forEach((candidate: unknown, index: number) => {
				const where = `remote_targets[${index}]`;
				if (!isObject(candidate)) {
					problems.push(`${where}: must be an object`);
					return;
				}
				unknownKeys(where, candidate, REMOTE_TARGET_KEYS, problems);
				if (typeof candidate.instance_type !== "string" || !INSTANCE_TYPE.test(candidate.instance_type)) {
					problems.push(`${where}: instance_type must be an EC2 instance type such as "m5.large", got ${show(candidate.instance_type)}`);
				}
				if (typeof candidate.zone !== "string" || !ZONE.test(candidate.zone)) {
					problems.push(`${where}: zone must be an availability zone such as "eu-west-1a", got ${show(candidate.zone)}`);
				} else if (primaryRegion !== null && candidate.zone.slice(0, -1) === primaryRegion) {
					problems.push(`${where}: zone ${candidate.zone} is in the primary targets' Region ${primaryRegion}; remote_targets are for other Regions`);
				}
				if (candidate.arch !== undefined && !(ARCHES as readonly unknown[]).includes(candidate.arch)) {
					problems.push(`${where}: arch must be one of ${ARCHES.join(", ")} (x86_64 when absent), got ${show(candidate.arch)}`);
				}
				const remoteDaysValid = candidate.days_of_week_utc === undefined || checkDaysOfWeek(where, candidate.days_of_week_utc, problems);
				const boots = candidate.boots_utc;
				if (!Array.isArray(boots) || boots.length === 0) {
					problems.push(`${where}: boots_utc must be a non-empty list of times such as "01:40"`);
				} else {
					const seenTimes = new Set<string>();
					const minutes: number[] = [];
					for (const time of boots) {
						if (typeof time !== "string" || !TIME.test(time)) {
							problems.push(`${where}: boots_utc holds ${show(time)}, which is not a time of day as HH:MM, 00:00 to 23:59`);
						} else if (seenTimes.has(time)) {
							problems.push(`${where}: boots_utc lists ${time} twice`);
						} else {
							seenTimes.add(time);
							minutes.push(minuteOfDay(time));
						}
					}
					minutes.sort((a, b) => a - b);
					if (candidate.days_of_week_utc === undefined) {
						if (minutes.length >= 2) {
							minutes.forEach((minute, idx) => {
								const next = idx + 1 < minutes.length ? (minutes[idx + 1] as number) : (minutes[0] as number) + MINUTES_PER_DAY;
								if (next - minute < MIN_BOOT_GAP_MINUTES) {
									problems.push(`${where}: boots must be at least ${MIN_BOOT_GAP_MINUTES} minutes apart`);
								}
							});
						}
					} else if (remoteDaysValid) {
						const weekMinutes = weeklyBootMinutes(candidate.days_of_week_utc as DayOfWeek[], minutes);
						if (weekMinutes.length >= 2) {
							let reported = false;
							weekMinutes.forEach((minute, idx) => {
								const next = idx + 1 < weekMinutes.length ? (weekMinutes[idx + 1] as number) : (weekMinutes[0] as number) + MINUTES_PER_WEEK;
								if (next - minute < MIN_BOOT_GAP_MINUTES && !reported) {
									reported = true;
									problems.push(`${where}: boots must be at least ${MIN_BOOT_GAP_MINUTES} minutes apart`);
								}
							});
						}
					}
				}
				if (!Array.isArray(candidate.benchmarks) || candidate.benchmarks.length === 0) {
					problems.push(`${where}: benchmarks must be a non-empty list of benchmark names`);
				} else {
					const seenBench = new Set<string>();
					for (const name of candidate.benchmarks) {
						if (typeof name !== "string" || !WORD.test(name)) {
							problems.push(`${where}: benchmarks holds ${show(name)}, which is not a benchmark name`);
							continue;
						}
						if (seenBench.has(name)) {
							problems.push(`${where}: benchmarks lists ${name} twice`);
							continue;
						}
						seenBench.add(name);
						const matching = entries.filter(
							(e) => e.name === name && e.scope !== "primary" && typeof candidate.instance_type === "string" && appliesTo(e, candidate.instance_type),
						);
						if (matching.length === 0) {
							problems.push(`${where}: benchmark ${name} has no matching schedule entry for ${show(candidate.instance_type)}`);
						}
						if (matching.some((e) => e.service !== undefined && e.service in PEER_SERVICES)) {
							problems.push(`${where}: remote_targets cannot run peer benchmark ${name}`);
						}
					}
				}
				if (typeof candidate.instance_type === "string" && typeof candidate.zone === "string") {
					const pair = `${candidate.instance_type}@${candidate.zone}`;
					if (seenRemote.has(pair)) problems.push(`remote_targets: ${pair} is listed twice`);
					seenRemote.add(pair);
				}
			});
		}
	}
	return problems;
}

/** The schedule, checked; throws listing every problem when it is not valid. */
export function parseSchedule(value: unknown, where = "schedule.json"): Schedule {
	const problems = scheduleProblems(value);
	if (problems.length > 0) throw new Error(`${where} is not a valid schedule:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
	return value as Schedule;
}
