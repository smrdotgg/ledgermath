import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	AGED_POOL_SIZE,
	AGED_PREFIX,
	HTTP_GET_FIXTURES,
	HTTP_GET_POOL_FIXTURES,
	REMOTE_S3_SERVICES,
	S3_EXPRESS_FIXTURES,
	S3_THROUGHPUT_LARGE_FIXTURES,
	S3_THROUGHPUT_POOLS,
	s3ThroughputPoolKey,
	s3ThroughputPoolKeys,
	SCRATCH_PREFIX,
} from "../infra/runs/fixtures";
import { LATEST_START_MS } from "../infra/runs/launch-event";
import { MAX_AGE_MS } from "../infra/runs/reap-boxes";
import {
	appliesTo,
	appliesToAzTarget,
	BOX_WINDOW_MINUTES,
	bootVcpus,
	DAYS_OF_WEEK,
	DEFAULT_RUN_MINUTES,
	MAX_BOX_AGE_MINUTES,
	MAX_EXTENDED_BOX_AGE_MINUTES,
	MAX_LATENESS_MINUTES,
	MAX_RUN_MINUTES,
	MIN_BOOT_GAP_MINUTES,
	parseSchedule,
	peakVcpus,
	peerPorts,
	peerScopes,
	REAPER_INTERVAL_MINUTES,
	type Schedule,
	scheduleProblems,
	SERVICES,
	TERMINATION_MARGIN_MINUTES,
	targetArch,
	targetBoxWindowMinutes,
	targetMaxBoxAgeMinutes,
	targetShutdownMinutes,
	type TargetVolume,
} from "../infra/runs/schedule";

const ROOT = join(import.meta.dir, "..");
const FILE = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as Schedule;

/** A small valid schedule: two targets, one entry for all and one for m5.large only. */
function valid(): Schedule {
	return {
		vcpu_quota: { limit: 64, reserved_outside_schedule: 4 },
		targets: [
			{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10", "22:10"] },
			{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["04:20"] },
		],
		benchmarks: [
			{ name: "syscall", builds: ["static"], samples: 10, timeout_seconds: 120, params: [{ call: "getpid" }] },
			{
				name: "syscall",
				builds: ["static"],
				samples: 10,
				timeout_seconds: 120,
				params: [{ call: "stat", path: "/tmp" }],
				instance_types: ["m5.large"],
			},
		],
	};
}

/** The problems with valid() after `change`. */
function problemsAfter(change: (schedule: Schedule & Record<string, unknown>) => void): string[] {
	const schedule = valid() as Schedule & Record<string, unknown>;
	change(schedule);
	return scheduleProblems(JSON.parse(JSON.stringify(schedule)));
}

const target = (schedule: Schedule, index: number) => schedule.targets[index] as Schedule["targets"][number] & Record<string, unknown>;
const entry = (schedule: Schedule, index: number) => schedule.benchmarks[index] as Schedule["benchmarks"][number] & Record<string, unknown>;

describe("schedule.json", () => {
	test("is valid", () => {
		expect(scheduleProblems(FILE)).toEqual([]);
	});

	test("launches the five v1 targets in us-east-2c on their assigned weekly days, with c6i.8xlarge staggered into wave 3 away from c8gn.24xlarge", () => {
		expect(FILE.targets.slice(0, 5)).toEqual([
			{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:30", "10:30", "16:30", "22:30"], days_of_week_utc: ["FRI"] },
			{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["00:35", "06:35", "12:35", "18:35"], days_of_week_utc: ["SUN"] },
			{ instance_type: "c8i.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:40", "06:40", "12:40", "18:40"], days_of_week_utc: ["SAT"] },
			{ instance_type: "c8a.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:45", "06:45", "12:45", "18:45"], days_of_week_utc: ["WED"] },
			{ instance_type: "i4i.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:50", "06:50", "12:50", "18:50"], days_of_week_utc: ["MON"] },
		]);
	});

	test("launches the remaining v1 wave-2 types and all six v2 flagship types spread evenly across SUN-SAT, with 85m budgets on c8gn.24xlarge and c8i.24xlarge", () => {
		const volumes: TargetVolume[] = [
			{ name: "gp3_16k", device: "/dev/sdf", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000 },
			{ name: "io2_16k", device: "/dev/sdg", type: "io2", size_gib: 32, iops: 16000 },
			{ name: "io2_32k", device: "/dev/sdh", type: "io2", size_gib: 64, iops: 32000 },
		];
		expect(FILE.targets.slice(5)).toEqual([
			{ instance_type: "c8g.2xlarge", vcpus: 8, zone: "us-east-2c", arch: "arm64", boots_utc: ["02:40", "08:40", "14:40", "20:40"], days_of_week_utc: ["FRI"] },
			{ instance_type: "i4g.2xlarge", vcpus: 8, zone: "us-east-2c", arch: "arm64", boots_utc: ["02:45", "08:45", "14:45", "20:45"], days_of_week_utc: ["TUE"] },
			{ instance_type: "m6id.2xlarge", vcpus: 8, zone: "us-east-2c", arch: "x86_64", boots_utc: ["02:50"], days_of_week_utc: ["THU"], volumes },
			{ instance_type: "c8gn.24xlarge", vcpus: 96, zone: "us-east-2c", arch: "arm64", boots_utc: ["00:15", "06:15", "12:15", "18:15"], days_of_week_utc: ["MON"], run_minutes: 85, volumes },
			{ instance_type: "i8g.4xlarge", vcpus: 16, zone: "us-east-2c", arch: "arm64", boots_utc: ["00:20", "06:20", "12:20", "18:20"], days_of_week_utc: ["FRI"] },
			{ instance_type: "i7i.4xlarge", vcpus: 16, zone: "us-east-2c", boots_utc: ["00:25", "06:25", "12:25", "18:25"], days_of_week_utc: ["SAT"] },
			{ instance_type: "c8i.24xlarge", vcpus: 96, zone: "us-east-2c", boots_utc: ["02:30", "08:30", "14:30", "20:30"], days_of_week_utc: ["TUE"], run_minutes: 85 },
			{ instance_type: "c8a.24xlarge", vcpus: 96, zone: "us-east-2c", boots_utc: ["02:35", "08:35", "14:35", "20:35"], days_of_week_utc: ["WED"] },
			{ instance_type: "c8gn.16xlarge", vcpus: 64, zone: "us-east-2c", arch: "arm64", boots_utc: ["04:30", "10:30", "16:30", "22:30"], days_of_week_utc: ["THU"] },
			{ instance_type: "c8gn.8xlarge", vcpus: 32, zone: "us-east-2c", arch: "arm64", boots_utc: ["00:55", "12:55"], days_of_week_utc: ["SUN"] },
		]);
		expect(FILE.peer_zone).toBe("us-east-2b");
		// S3 Express One Zone is in use2-az1 and use2-az2 of us-east-2; us-east-2c is use2-az3 in both of the project's accounts.
		expect(FILE.s3_express_zone).toBe("us-east-2b");
		expect(FILE.az_targets).toEqual([
			{
				instance_type: "c8i.2xlarge",
				vcpus: 8,
				zone: "us-east-2a",
				boots_utc: ["04:25", "10:25", "16:25", "22:25"],
				days_of_week_utc: ["SAT"],
				benchmarks: ["disk_read_latency", "disk_write_latency", "http_head", "http_put", "s3_throughput", "http_get"],
			},
			{
				instance_type: "c8i.2xlarge",
				vcpus: 8,
				zone: "us-east-2b",
				boots_utc: ["04:30", "10:30", "16:30", "22:30"],
				days_of_week_utc: ["SAT"],
				benchmarks: ["disk_read_latency", "disk_write_latency", "http_head", "http_put", "s3_throughput", "http_get"],
			},
		]);
		// Every target (primary, AZ, remote) runs on exactly 1 day per week, covering all 7 days SUN-SAT.
		for (const t of [...FILE.targets, ...(FILE.az_targets ?? []), ...(FILE.remote_targets ?? [])]) {
			expect(t.days_of_week_utc).toHaveLength(1);
		}
		expect(new Set(FILE.targets.flatMap((t) => t.days_of_week_utc ?? []))).toEqual(new Set(DAYS_OF_WEEK));
		for (const remote of FILE.remote_targets ?? []) {
			expect(remote.days_of_week_utc).toEqual(["SUN"]);
		}
		for (const azTarget of FILE.az_targets ?? []) {
			const matching = FILE.benchmarks.filter((b) => appliesToAzTarget(b, azTarget));
			expect(matching).toHaveLength(11);
			const executions = matching.reduce((sum, b) => sum + b.builds.length * b.params.length, 0);
			expect(executions).toBe(23);
			// Strictly us-east-2 S3 Express, S3 Standard (non-aged), and root EBS latency: never aged, cross-region, peers, or CPU/memory.
			for (const b of matching) {
				expect(b.az_probe).toBe(true);
				expect(b.scope).not.toBe("remote");
				expect(["disk_read_latency", "disk_write_latency", "http_head", "http_put", "s3_throughput", "http_get"]).toContain(b.name);
				if (b.service !== undefined) expect(["s3_fixtures", "s3_scratch", "s3_express"]).toContain(b.service);
				for (const p of b.params) {
					expect(p.aged_days).toBeUndefined();
					if (p.disk !== undefined) expect(p.disk).toBe("root_volume");
				}
			}
		}
	});

	test("declares the account's 256-vCPU quota with 0 reserved; at most 192 vCPUs are up at once (THU 04:30 UTC with c8gn.16xlarge and its two peers)", () => {
		expect(FILE.vcpu_quota).toEqual({ limit: 256, reserved_outside_schedule: 0 });
		const peak = peakVcpus(FILE);
		expect(peak.vcpus).toBe(192);
		expect(peak.day).toBe("THU");
		expect(peak.minute).toBe(4 * 60 + 30);
		expect(peak.boots).toEqual(["c8gn.16xlarge at THU 04:30"]);
		expect(peak.vcpus + FILE.vcpu_quota.reserved_outside_schedule).toBe(192);
		// Wave totals across the week (ignoring day-of-week spread) still hold every target cleanly partitioned.
		const inWave = (from: string, to: string) => FILE.targets.filter((target) => target.boots_utc.some((t) => t >= from && t < to));
		const [wave1, wave4, wave2, wave3] = [inWave("00:00", "00:30"), inWave("00:30", "01:00"), inWave("02:00", "03:00"), inWave("04:00", "05:00")];
		expect(wave1.reduce((sum, t) => sum + bootVcpus(FILE, t), 0)).toBe(128);
		expect(wave2.reduce((sum, t) => sum + bootVcpus(FILE, t), 0)).toBe(232);
		expect(wave3.reduce((sum, t) => sum + bootVcpus(FILE, t), 0)).toBe(224);
		expect(wave4.reduce((sum, t) => sum + bootVcpus(FILE, t), 0)).toBe(58);
		expect(new Set([...wave1, ...wave2, ...wave3, ...wave4]).size).toBe(FILE.targets.length);
		// c8gn.24xlarge (Wave 1, MON) and c6i.8xlarge (Wave 3, FRI) never share a wave or a day.
		expect(wave1.some((t) => t.instance_type === "c8gn.24xlarge")).toBe(true);
		expect(wave3.some((t) => t.instance_type === "c6i.8xlarge")).toBe(true);
		for (const peerHost of ["c8g.2xlarge", "c8gn.16xlarge"]) {
			expect(peerScopes(FILE, peerHost)).toEqual(["same_az", "cross_az"]);
			expect(peerPorts(FILE, peerHost)).toEqual([
				{ benchmark: "net_rtt", port: 19700 },
				{ benchmark: "net_throughput", port: 19701 },
			]);
		}
		for (const target of FILE.targets.filter((candidate) => candidate.instance_type !== "c8g.2xlarge" && candidate.instance_type !== "c8gn.16xlarge")) {
			expect(peerScopes(FILE, target.instance_type)).toEqual([]);
		}
	});

	test("runs memory_read's avx2 sets on the x86_64 targets only, neon on the arm64 ones only, and scalar on all", () => {
		const paths = (instanceType: string) =>
			FILE.benchmarks
				.filter((entry) => entry.name === "memory_read" && appliesTo(entry, instanceType))
				.flatMap((entry) => entry.params.map((params) => params.path))
				.filter((path, index, all) => all.indexOf(path) === index)
				.sort();
		for (const target of FILE.targets) {
			expect({ type: target.instance_type, paths: paths(target.instance_type) }).toEqual({
				type: target.instance_type,
				paths: targetArch(target) === "arm64" ? ["neon", "scalar"] : ["avx2", "scalar"],
			});
		}
	});

	test("runs mutex's smt_siblings placement only on types with SMT (Graviton has none)", () => {
		const smt = FILE.benchmarks.find((entry) => entry.name === "mutex" && entry.params.some((params) => params.placement === "smt_siblings"));
		for (const type of smt?.instance_types ?? []) expect(targetArch(FILE.targets.find((target) => target.instance_type === type) ?? {})).toBe("x86_64");
	});

	test("keeps net_throughput sustained, caps cross-AZ transfer and cadence, and runs the 6-minute soak once per day after cross-AZ throughput", () => {
		const entries = FILE.benchmarks.filter((candidate) => candidate.name === "net_throughput");
		expect(entries.length).toBeGreaterThan(0);
		const soakEntries = entries.filter((entry) => entry.params.some((params) => Number(params.duration_ms) >= 300_000));
		expect(soakEntries).toHaveLength(1);
		expect(soakEntries[0]?.instance_types).toEqual(["c8g.2xlarge"]);
		expect(soakEntries[0]?.samples).toBe(1);
		expect(soakEntries[0]?.utc_hours).toEqual([2, 3]);
		const c8g = FILE.targets.find((t) => t.instance_type === "c8g.2xlarge")!;
		const soakMatchingBoots = c8g.boots_utc.filter((time) => soakEntries[0]!.utc_hours!.includes(Number(time.slice(0, 2))));
		expect(soakMatchingBoots).toHaveLength(1);

		// The 6-minute same-AZ soak must run after cross-AZ throughput so the cross-AZ peer's idle timer never expires waiting for it.
		const soakIndex = FILE.benchmarks.indexOf(soakEntries[0]!);
		const lastCrossAzIndex = FILE.benchmarks.reduce(
			(last, entry, idx) => (entry.name === "net_throughput" && entry.service === "net_peer_cross_az" ? idx : last),
			-1,
		);
		expect(lastCrossAzIndex).toBeGreaterThan(-1);
		expect(soakIndex).toBeGreaterThan(lastCrossAzIndex);

		let dailyCrossAzCapBytes = 0;
		for (const entry of entries) {
			for (const params of entry.params) {
				expect(params.scope).toBe(entry.service === "net_peer_cross_az" ? "cross_az" : "same_az");
				const durationMs = Number(params.duration_ms ?? 0);
				if (durationMs === 0) {
					expect(Number(params.bytes_per_sample) * (entry.samples + 1)).toBeLessThanOrEqual(Number(params.max_total_bytes));
				} else {
					expect(durationMs).toBeGreaterThanOrEqual(1000);
					expect(Number(params.max_total_bytes)).toBeGreaterThan(0);
				}
				if (entry.service === "net_peer_cross_az") {
					expect(durationMs).toBe(3000);
					expect(entry.samples).toBe(3);
					expect(entry.utc_hours).toBeDefined();
					expect(Number(params.max_total_bytes)).toBeLessThanOrEqual(128 * 2 ** 30);
					if (entry.instance_types?.includes("c8gn.16xlarge")) {
						const c8gn = FILE.targets.find((t) => t.instance_type === "c8gn.16xlarge")!;
						const matching = c8gn.boots_utc.filter((time) => entry.utc_hours!.includes(Number(time.slice(0, 2))));
						expect(matching).toHaveLength(1);
					}
				}
			}
			if (entry.service === "net_peer_cross_az") {
				const entryCapBytes = entry.params.reduce((sum, params) => sum + Number(params.max_total_bytes), 0);
				for (const t of FILE.targets) {
					if (!appliesTo(entry, t.instance_type)) continue;
					const eligibleBoots = t.boots_utc.filter((time) => {
						if (entry.utc_hours === undefined) return true;
						const hour = Number(time.slice(0, 2));
						const minute = Number(time.slice(3, 5));
						return entry.utc_hours.includes(hour) || (minute + MAX_LATENESS_MINUTES >= 60 && entry.utc_hours.includes((hour + 1) % 24));
					});
					dailyCrossAzCapBytes += eligibleBoots.length * entry.builds.length * entryCapBytes;
				}
			}
		}
		// Aggregate worst-case daily cross-AZ payload cap across all eligible boots and builds stays <= 500 GiB/day (< ~$10/day ceiling).
		expect(dailyCrossAzCapBytes).toBe(488 * 2 ** 30);
		expect(dailyCrossAzCapBytes).toBeLessThanOrEqual(500 * 2 ** 30);
	});

	test("names only benchmarks that have a directory with a Makefile", () => {
		for (const benchmark of FILE.benchmarks) expect(existsSync(join(ROOT, "benchmarks", benchmark.name, "Makefile"))).toBe(true);
	});

	test("gives http_get every parameter benchmarks/http_get/README.md lists, and no other; optional parameters only where used", () => {
		const readme = readFileSync(join(ROOT, "benchmarks", "http_get", "README.md"), "utf8");
		const rows = [...readme.matchAll(/^\| `LM_PARAM_([A-Z_]+)` \| ([^|]*) \|/gm)].map((match) => ({ key: (match[1] as string).toLowerCase(), optional: (match[2] as string).includes("optional") }));
		const listed = rows.map((row) => row.key).sort();
		const optional = rows.filter((row) => row.optional).map((row) => row.key);
		expect(listed.length).toBeGreaterThan(0);
		expect(optional).toEqual(["key_pool_size", "aged_days"]);
		for (const entry of FILE.benchmarks.filter((candidate) => candidate.name === "http_get")) {
			for (const params of entry.params) {
				const keys = Object.keys(params).sort();
				expect(keys).toEqual(listed.filter((key) => !optional.includes(key) || key in params));
			}
		}
	});

	test("runs http_get last, static only: the core eight sets on every target, then same-region aged and 7x7 S3 mesh sets on c8gn.8xlarge", () => {
		const entries = FILE.benchmarks.filter((entry) => entry.name === "http_get");
		expect(FILE.benchmarks.slice(-entries.length)).toEqual(entries);
		const common = {
			gap_mean_ms: 200,
			timeout_ms: 10000,
			ca_file: "/etc/pki/tls/certs/ca-bundle.crt",
			resolv_conf: "/etc/resolv.conf",
		};
		const set = (size: number, connection: string, budget: number, auth = "sigv4", gap = 200) => ({ object_bytes: size, key: `http_get/v1/${size}`, connection, budget_seconds: budget, ...common, gap_mean_ms: gap, auth });
		const agedSet = (connection: string) => ({
			...set(4096, connection, 120, "sigv4", 100),
			key: AGED_PREFIX,
			key_pool_size: AGED_POOL_SIZE,
			aged_days: 2,
		});
		expect(entries.map(({ samples, timeout_seconds, service, scope, instance_types, params }) => ({ samples, timeout_seconds, service, scope, instance_types, params }))).toEqual([
			{ samples: 200, timeout_seconds: 300, service: "s3_fixtures", scope: "primary", instance_types: undefined, params: [set(4096, "new", 240), set(4096, "reused", 240), set(131072, "new", 240), set(131072, "reused", 240)] },
			{ samples: 40, timeout_seconds: 180, service: "s3_fixtures", scope: "primary", instance_types: undefined, params: [set(16777216, "new", 120)] },
			{ samples: 100, timeout_seconds: 180, service: "s3_fixtures", scope: "primary", instance_types: undefined, params: [{ ...set(4096, "reused", 120), key: "http_get/v1/pool/4096", key_pool_size: 64 }] },
			{ samples: 100, timeout_seconds: 180, service: "s3_express", scope: "primary", instance_types: undefined, params: [set(4096, "reused", 120, "s3express"), set(131072, "reused", 120, "s3express")] },
			{ samples: 50, timeout_seconds: 180, service: "s3_fixtures", scope: "remote", instance_types: ["c8gn.8xlarge"], params: [set(4096, "reused", 120, "sigv4", 100), set(4096, "new", 120, "sigv4", 100)] },
			{ samples: 50, timeout_seconds: 180, service: "s3_fixtures", scope: undefined, instance_types: ["c8gn.8xlarge"], params: [agedSet("reused"), agedSet("new")] },
			...REMOTE_S3_SERVICES.map((service) => ({
				samples: 50,
				timeout_seconds: 180,
				service,
				scope: undefined,
				instance_types: ["c8gn.8xlarge"],
				params: [set(4096, "reused", 120, "sigv4", 100), set(4096, "new", 120, "sigv4", 100), agedSet("reused"), agedSet("new")],
			})),
		]);
		for (const entry of entries) {
			expect(entry.builds).toEqual(["static"]);
			// The runner's timeout is the backstop behind the binary's own budget: a minute more at least.
			for (const params of entry.params) expect(entry.timeout_seconds).toBeGreaterThanOrEqual(Number(params.budget_seconds) + 60);
		}
	});

	test("asks the S3 benchmarks only for the Fixtures the stage makes, in the bucket their Service names", () => {
		const fixtureKeys = new Map(HTTP_GET_FIXTURES.map((fixture) => [fixture.key, fixture.bytes]));
		const throughputLargeKeys = new Map(S3_THROUGHPUT_LARGE_FIXTURES.map((fixture) => [fixture.key, fixture.bytes]));
		const throughputPoolKeys = new Map<string, number>();
		for (const pool of S3_THROUGHPUT_POOLS) {
			for (const k of s3ThroughputPoolKeys(pool)) throughputPoolKeys.set(k, pool.bytes);
		}
		const poolKeys = new Map(HTTP_GET_POOL_FIXTURES.map((fixture) => [fixture.key, fixture.bytes]));
		const expressKeys = new Map([
			...S3_EXPRESS_FIXTURES.map((fixture) => [fixture.key, fixture.bytes] as const),
			...throughputLargeKeys.entries(),
			...throughputPoolKeys.entries(),
		]);
		const primaryStandardKeys = new Map([...fixtureKeys.entries(), ...throughputLargeKeys.entries(), ...throughputPoolKeys.entries()]);
		for (const entry of FILE.benchmarks.filter((candidate) => ["http_get", "http_head", "s3_throughput"].includes(candidate.name))) {
			for (const params of entry.params) {
				const key = String(params.key);
				const pool = Number(params.key_pool_size ?? 0);
				const aged = Number(params.aged_days ?? 0);
				const keyMode = typeof params.key_mode === "string" ? params.key_mode : "single";
				if (aged > 0) {
					expect(key).toBe(AGED_PREFIX);
					expect(pool).toBe(AGED_POOL_SIZE);
					expect(entry.samples + 1).toBeLessThanOrEqual(pool);
					expect(params.object_bytes).toBe(4096);
					continue;
				}
				const isRemote = entry.service !== undefined && (REMOTE_S3_SERVICES as readonly string[]).includes(entry.service);
				const held =
					entry.service === "s3_express"
						? expressKeys
						: isRemote
							? fixtureKeys
							: entry.name === "s3_throughput"
								? primaryStandardKeys
								: pool > 0
									? poolKeys
									: fixtureKeys;
				const wanted =
					entry.name === "s3_throughput" && (keyMode === "single_prefix" || keyMode === "spread_prefix")
						? Array.from({ length: pool }, (_, index) => s3ThroughputPoolKey(keyMode, key, index))
						: pool > 0
							? Array.from({ length: pool }, (_, index) => `${key}/${String(index).padStart(4, "0")}`)
							: [key];
				for (const one of wanted) {
					expect({ entry: entry.name, service: entry.service, key: one, held: held.has(one) }).toEqual({ entry: entry.name, service: entry.service, key: one, held: true });
					if (params.object_bytes !== undefined) expect(held.get(one)).toBe(Number(params.object_bytes));
				}
			}
		}
		// The pool's 64 keys share one blob with http_get/v1/4096: nothing new is uploaded.
		expect([...new Set(HTTP_GET_POOL_FIXTURES.map((fixture) => fixture.sha256))]).toEqual([HTTP_GET_FIXTURES[0]?.sha256 as string]);
	});

	test("writes with http_put and s3_put_throughput only under scratch/, which the scratch role may write and a lifecycle rule empties", () => {
		for (const entry of FILE.benchmarks.filter((candidate) => candidate.name === "http_put" || candidate.name === "s3_put_throughput")) {
			expect(["s3_scratch", "s3_express"]).toContain(entry.service as string);
			for (const params of entry.params) expect(String(params.key_prefix)).toStartWith(`${SCRATCH_PREFIX}`);
			if (entry.name === "s3_put_throughput") {
				// Keep S3 Express runs strictly within 240s so credentials never expire mid-Run (5-minute session).
				if (entry.service === "s3_express") expect(entry.timeout_seconds).toBeLessThanOrEqual(240);
				for (const params of entry.params) {
					if (params.mode === "mpu") {
						const obj = Number(params.object_bytes);
						const part = Number(params.part_bytes);
						const numParts = Math.ceil(obj / part);
						if (numParts > 1) expect(part).toBeGreaterThanOrEqual(5 * 1024 * 1024);
						expect(Number(params.concurrency)).toBeLessThanOrEqual(numParts);
					}
				}
			}
		}
	});

	test("never schedules more Range GET workers than slices in the object", () => {
		for (const entry of FILE.benchmarks.filter((candidate) => candidate.name === "s3_throughput")) {
			for (const params of entry.params) {
				const range = Number(params.range_bytes ?? 0);
				if (range > 0) {
					const slices = Math.ceil(Number(params.object_bytes) / range);
					expect(Number(params.concurrency)).toBeLessThanOrEqual(slices);
				}
			}
		}
	});

	test("gives each benchmark only Services it can use: peers to net_rtt and net_throughput, ec2_api to ec2_launch_probe", () => {
		for (const entry of FILE.benchmarks) {
			if (entry.service === "net_peer_same_az" || entry.service === "net_peer_cross_az") expect(["net_rtt", "net_throughput"]).toContain(entry.name);
			if (entry.service === "ec2_api") expect(entry.name).toBe("ec2_launch_probe");
			if (["net_rtt", "net_throughput"].includes(entry.name)) expect(entry.service).toMatch(/^net_peer_/);
		}
	});
});

describe("the container test's instance-types schedule", () => {
	const file = JSON.parse(readFileSync(join(ROOT, "scripts", "box-in-container", "instance-types.json"), "utf8")) as Schedule;

	test("is valid, and on an m5.large leaves some entries out and runs others, one benchmark from two entries", () => {
		expect(scheduleProblems(file)).toEqual([]);
		const here = file.benchmarks.filter((entry) => appliesTo(entry, "m5.large"));
		expect(here.length).toBeGreaterThan(0);
		expect(here.length).toBeLessThan(file.benchmarks.length);
		expect(here.length).toBeGreaterThan(new Set(here.map((entry) => entry.name)).size);
		for (const benchmark of file.benchmarks) expect(existsSync(join(ROOT, "benchmarks", benchmark.name, "Makefile"))).toBe(true);
	});
});

describe("the container test's http-get schedule", () => {
	const file = JSON.parse(readFileSync(join(ROOT, "scripts", "box-in-container", "http-get.json"), "utf8")) as Schedule;

	// The stand-in (tests/http-get/standin.py) is s3_fixtures alone, and serves an object
	// whose key's last part is its size: not the pool's keys, and no S3 Express.
	test("is valid, and runs one other benchmark, then http_get's s3_fixtures entries of one key each as schedule.json has them but for the stand-in's CA and resolver", () => {
		expect(scheduleProblems(file)).toEqual([]);
		expect(file.benchmarks.filter((entry) => entry.name !== "http_get").map((entry) => entry.name)).toEqual(["syscall"]);
		const pointed = FILE.benchmarks
			.filter((entry) => entry.name === "http_get" && entry.service === "s3_fixtures" && entry.scope !== "remote" && entry.params.every((params) => params.key_pool_size === undefined))
			.map(({ scope: _scope, az_probe: _azProbe, ...entry }) => ({
				...entry,
				params: entry.params.map((params) => ({ ...params, ca_file: "/lm-standin/ca.pem", resolv_conf: "/lm-standin/resolv.conf" })),
			}));
		expect(file.benchmarks.filter((entry) => entry.name === "http_get")).toEqual(pointed);
	});
});

describe("the schedule's check", () => {
	test("passes a valid schedule, and parseSchedule returns it", () => {
		expect(scheduleProblems(valid())).toEqual([]);
		expect(parseSchedule(valid())).toEqual(valid());
	});

	test("parseSchedule throws, listing every problem", () => {
		const bad = { ...valid(), targets: [] };
		expect(() => parseSchedule(bad, "the test's schedule")).toThrow(
			"the test's schedule is not a valid schedule:\n  - targets must be a non-empty list",
		);
	});

	test("refuses a schedule without targets, or that is not an object", () => {
		expect(scheduleProblems([])).toEqual(["the schedule must be a JSON object with targets and benchmarks"]);
		expect(problemsAfter((s) => delete (s as Partial<Schedule>).targets)).toEqual([
			"targets must be a non-empty list of { instance_type, vcpus, zone, boots_utc }",
		]);
	});

	test("refuses a key it does not know, so a misspelt instance_types does not silently mean every type", () => {
		expect(problemsAfter((s) => (entry(s, 1).instance_type = ["m5.large"]))).toContain('benchmarks[1]: unknown key "instance_type"');
		expect(problemsAfter((s) => (target(s, 0).boots = ["05:00"]))).toEqual(['targets[0]: unknown key "boots"']);
		expect(problemsAfter((s) => (s.notes = "hi"))).toEqual(['the schedule: unknown key "notes"']);
	});

	describe("a target", () => {
		test("names an instance type and a zone", () => {
			expect(problemsAfter((s) => (target(s, 0).instance_type = "c6i 8xlarge"))[0]).toStartWith("targets[0]: instance_type must be an EC2 instance type");
			expect(problemsAfter((s) => (target(s, 0).zone = "us-east-2"))).toEqual([
				'targets[0]: zone must be an availability zone such as "us-east-2c", got "us-east-2"',
			]);
		});

		test("boots at least once a day, at valid times of day", () => {
			expect(problemsAfter((s) => (target(s, 1).boots_utc = []))).toEqual([
				'targets[1]: boots_utc must be a non-empty list of times such as "22:10"',
			]);
			for (const time of ["24:00", "4:20", "04:60", "04:20Z", 420]) {
				expect(problemsAfter((s) => (target(s, 1).boots_utc = [time as string]))).toEqual([
					`targets[1]: boots_utc holds ${JSON.stringify(time)}, which is not a time of day as HH:MM, 00:00 to 23:59`,
				]);
			}
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["00:00", "22:30"]))).toEqual([]);
		});

		test("lists each of its times once", () => {
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["04:20", "10:20", "04:20"]))).toEqual(["targets[1]: boots_utc lists 04:20 twice"]);
		});

		test("is the only target of its instance type", () => {
			expect(problemsAfter((s) => s.targets.push({ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["16:20"] }))).toEqual([
				"targets: m5.large is listed twice; give one target all of its boot times",
			]);
		});

		test("is in the same zone as every other, since the stage launches into one subnet", () => {
			expect(problemsAfter((s) => (target(s, 1).zone = "us-east-2a"))).toEqual([
				"targets: every target must be in one zone, because the stage launches into one subnet; found us-east-2c, us-east-2a",
			]);
		});

		test("may boot at the same minute as another target", () => {
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["04:10"]))).toEqual([]);
		});

		test("may name its architecture, x86_64 or arm64, and is x86_64 without one", () => {
			expect(problemsAfter((s) => (target(s, 1).arch = "arm64"))).toEqual([]);
			expect(problemsAfter((s) => (target(s, 1).arch = "x86_64"))).toEqual([]);
			expect(problemsAfter((s) => (target(s, 1).arch = "aarch64" as never))).toEqual(['targets[1]: arch must be one of x86_64, arm64 (x86_64 when absent), got "aarch64"']);
			expect(targetArch({})).toBe("x86_64");
		});
	});

	describe("a target's volumes", () => {
		const volume = (extra: Record<string, unknown> = {}) => ({ name: "gp3_16k", device: "/dev/sdf", type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, ...extra });
		const withVolumes = (...volumes: Array<Record<string, unknown>>) => problemsAfter((s) => (target(s, 1).volumes = volumes as never));

		test("are EBS volumes EC2 takes: gp3 or io2, within their limits", () => {
			expect(withVolumes(volume(), volume({ name: "io2_32k", device: "/dev/sdh", type: "io2", size_gib: 64, iops: 32000, throughput_mib_s: undefined }))).toEqual([]);
			expect(withVolumes(volume({ type: "st1" }))).toEqual(['targets[1].volumes[0]: type must be gp3 or io2, got "st1"']);
			expect(withVolumes(volume({ iops: 2999, throughput_mib_s: 125 }))).toEqual(["targets[1].volumes[0]: a gp3 volume has 3000 to 16000 IOPS, got 2999"]);
			expect(withVolumes(volume({ iops: 16001 }))[0]).toBe("targets[1].volumes[0]: a gp3 volume has 3000 to 16000 IOPS, got 16001");
			expect(withVolumes(volume({ throughput_mib_s: 1001 }))).toEqual(["targets[1].volumes[0]: a gp3 volume's throughput_mib_s is 125 to 1000, got 1001"]);
			expect(withVolumes(volume({ throughput_mib_s: 124 }))).toEqual(["targets[1].volumes[0]: a gp3 volume's throughput_mib_s is 125 to 1000, got 124"]);
			expect(withVolumes(volume({ iops: 3000, size_gib: 6, throughput_mib_s: 1000 }))).toEqual([
				"targets[1].volumes[0]: a gp3 volume has at most 0.25 MiB/s per IOPS: 1000 MiB/s needs at least 4000 IOPS, got 3000",
			]);
			expect(withVolumes(volume({ size_gib: 31 }))).toEqual(["targets[1].volumes[0]: a gp3 volume has at most 500 IOPS per GiB: 16000 IOPS needs at least 32 GiB, got 31"]);
			const io2 = (extra: Record<string, unknown>) => volume({ type: "io2", throughput_mib_s: undefined, ...extra });
			expect(withVolumes(io2({ iops: 64001, size_gib: 100 }))).toEqual(["targets[1].volumes[0]: an io2 volume has 100 to 64000 IOPS, got 64001"]);
			expect(withVolumes(io2({ iops: 99 }))).toEqual(["targets[1].volumes[0]: an io2 volume has 100 to 64000 IOPS, got 99"]);
			expect(withVolumes(io2({ iops: 32000, size_gib: 31 }))).toEqual(["targets[1].volumes[0]: an io2 volume has at most 1000 IOPS per GiB: 32000 IOPS needs at least 32 GiB, got 31"]);
			expect(withVolumes(io2({ throughput_mib_s: 500 }))).toEqual(["targets[1].volumes[0]: an io2 volume has no throughput_mib_s of its own"]);
		});

		test("are named as a disk, never as a disk every box has, each once, on a device of their own from /dev/sdf to /dev/sdp", () => {
			expect(withVolumes(volume({ name: "root_volume" }))[0]).toStartWith("targets[1].volumes[0]: name must be a disk's name");
			expect(withVolumes(volume({ name: "instance_store" }))[0]).toStartWith("targets[1].volumes[0]: name must be a disk's name");
			expect(withVolumes(volume({ name: "GP3" }))[0]).toStartWith("targets[1].volumes[0]: name must be a disk's name");
			expect(withVolumes(volume(), volume({ device: "/dev/sdg" }))).toEqual(["targets[1].volumes[1]: name gp3_16k is given twice"]);
			expect(withVolumes(volume(), volume({ name: "other" }))).toEqual(["targets[1].volumes[1]: device /dev/sdf is given twice"]);
			for (const device of ["/dev/sda", "/dev/sdq", "/dev/xvdf", "/dev/nvme1n1"]) expect(withVolumes(volume({ device }))).toEqual([`targets[1].volumes[0]: device must be /dev/sdf to /dev/sdp, got ${JSON.stringify(device)}`]);
			expect(withVolumes()).toEqual(["targets[1]: volumes, when given, must be a non-empty list of { name, device, type, size_gib, iops }"]);
			expect(withVolumes(volume({ size: 32 }))).toEqual(['targets[1].volumes[0]: unknown key "size"']);
		});

		test("are what a parameter set's disk names, only on targets that have them, in the directory provision.py mounts them at", () => {
			const using = (params: Record<string, unknown>, instanceTypes?: string[]) =>
				problemsAfter((s) => {
					target(s, 1).volumes = [volume()] as never;
					s.benchmarks.push({ name: "disk_read_latency", builds: ["static"], samples: 10, timeout_seconds: 60, params: [params as never], ...(instanceTypes ? { instance_types: instanceTypes } : {}) });
				});
			expect(using({ disk: "gp3_16k", dir: "/mnt/lm/gp3_16k" }, ["m5.large"])).toEqual([]);
			expect(using({ disk: "gp3_16k", dir: "/mnt/lm/gp3_16k" })).toEqual(["benchmarks[2].params[0]: disk gp3_16k is a volume that c6i.8xlarge does not have; name instance_types that have it"]);
			expect(using({ disk: "gp3_16k", dir: "/mnt/lm/instance-store" }, ["m5.large"])).toEqual([
				'benchmarks[2].params[0]: disk gp3_16k is mounted at /mnt/lm/gp3_16k, so dir must be that, got "/mnt/lm/instance-store"',
			]);
			expect(using({ disk: "io2_16k", dir: "/mnt/lm/io2_16k" }, ["m5.large"])).toEqual(['benchmarks[2].params[0]: disk "io2_16k" is neither root_volume nor instance_store nor any target\'s volume']);
			expect(using({ disk: "root_volume", dir: "/var/tmp/ledgermath/disk" })).toEqual([]);
		});
	});

	describe("the peers' zone, the S3 Express zone and the peer Services", () => {
		const net = (service: string, instanceTypes = ["m5.large"]) => ({ name: "net_rtt", builds: ["static"], samples: 10, timeout_seconds: 60, params: [{ scope: service }], instance_types: instanceTypes, service: service as never });

		test("peer_zone is another zone of the targets' Region, and a net_peer_cross_az entry needs one", () => {
			expect(problemsAfter((s) => (s.peer_zone = "us-east-2b"))).toEqual([]);
			expect(problemsAfter((s) => (s.peer_zone = "us-east-2c"))).toEqual(["peer_zone must be another zone than the targets' us-east-2c, or a cross-AZ peer would not cross a zone"]);
			expect(problemsAfter((s) => (s.peer_zone = "us-west-2a"))).toEqual(["peer_zone us-west-2a must be in the targets' Region, us-east-2"]);
			expect(problemsAfter((s) => (s.peer_zone = "use2-az2"))).toEqual(['peer_zone must be an availability zone such as "us-east-2b", got "use2-az2"']);
			expect(problemsAfter((s) => s.benchmarks.push(net("net_peer_cross_az")))).toEqual([
				"targets: m5.large runs an entry of net_peer_cross_az, so the schedule must name peer_zone, the zone of its peer",
			]);
			expect(problemsAfter((s) => s.benchmarks.push(net("net_peer_same_az")))).toEqual([]);
		});

		test("s3_express_zone is a zone of the targets' Region, and an s3_express entry needs one", () => {
			expect(problemsAfter((s) => (s.s3_express_zone = "us-east-2b"))).toEqual([]);
			expect(problemsAfter((s) => (s.s3_express_zone = "us-east-2c"))).toEqual([]);
			expect(problemsAfter((s) => (s.s3_express_zone = "eu-west-1a"))).toEqual(["s3_express_zone eu-west-1a must be in the targets' Region, us-east-2"]);
			expect(problemsAfter((s) => (entry(s, 0).service = "s3_express"))).toEqual(["an entry names s3_express, so the schedule must name s3_express_zone, the zone of the directory bucket"]);
		});

		test("a target's peers serve at most as many benchmarks as the security group opens ports", () => {
			const three = (s: Schedule) => {
				s.benchmarks.push(net("net_peer_same_az"), { ...net("net_peer_same_az"), name: "net_throughput" }, { ...net("net_peer_same_az"), name: "tcp_echo" });
			};
			expect(problemsAfter(three)).toEqual(["targets: m5.large's peers would serve 3 benchmarks (net_rtt, net_throughput, tcp_echo), and the security group opens 2 ports from 19700"]);
		});
	});

	describe("the vCPU quota", () => {
		test("is declared once, as a limit and what is reserved outside the schedule", () => {
			expect(problemsAfter((s) => delete (s as Partial<Schedule>).vcpu_quota)).toEqual([
				'vcpu_quota must be an object such as { "limit": 64, "reserved_outside_schedule": 4 }',
			]);
			expect(problemsAfter((s) => (s.vcpu_quota.limit = 0))).toEqual(["vcpu_quota: limit must be the account's vCPU quota, a whole number of at least 1, got 0"]);
			expect(problemsAfter((s) => (s.vcpu_quota.reserved_outside_schedule = -1))).toEqual([
				"vcpu_quota: reserved_outside_schedule must be a whole number of vCPUs, 0 or more, got -1",
			]);
			expect(problemsAfter((s) => (s.vcpu_quota.reserved_outside_schedule = 0))).toEqual([]);
			expect(problemsAfter((s) => ((s.vcpu_quota as unknown as Record<string, unknown>).dev_machine = 4))).toEqual(['vcpu_quota: unknown key "dev_machine"']);
		});

		test("needs every target's vcpus", () => {
			expect(problemsAfter((s) => delete (target(s, 1) as Partial<Schedule["targets"][number]>).vcpus)).toEqual([
				"targets[1]: vcpus must be the type's vCPUs as AWS counts them, a whole number of at least 1, got undefined",
			]);
			expect(problemsAfter((s) => (target(s, 1).vcpus = 1.5))[0]).toStartWith("targets[1]: vcpus must be");
		});

		/** Five targets in one hour (58 vCPUs total), for rule A quota tests. */
		const five = (s: Schedule) => {
			s.targets = [
				{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["00:30", "06:30", "12:30", "18:30"] },
				{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["00:35", "06:35", "12:35", "18:35"] },
				{ instance_type: "c8i.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:40", "06:40", "12:40", "18:40"] },
				{ instance_type: "c8a.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:45", "06:45", "12:45", "18:45"] },
				{ instance_type: "i4i.2xlarge", vcpus: 8, zone: "us-east-2c", boots_utc: ["00:50", "06:50", "12:50", "18:50"] },
			];
		};

		test("rule A: refuses boxes that, up at once, hold more vCPUs than the quota leaves beside what is reserved", () => {
			// Wave 4: 58 + 4 = 62 of 64 fits; a sixth target of 4 vCPUs in the same hour makes 66.
			expect(problemsAfter(five)).toEqual([]);
			expect(
				problemsAfter((s) => {
					five(s);
					s.targets.push({ instance_type: "c6i.xlarge", vcpus: 4, zone: "us-east-2c", boots_utc: ["01:00"] });
				}),
			).toEqual([
				`targets: at 01:00 UTC the boxes up (c6i.8xlarge at 00:30, m5.large at 00:35, c8i.2xlarge at 00:40, c8a.2xlarge at 00:45, i4i.2xlarge at 00:50, c6i.xlarge at 01:00, each with its peers, each counted for ${BOX_WINDOW_MINUTES} minutes from its boot) hold 62 vCPUs; with the 4 reserved outside the schedule that makes 66, over the quota of 64, so a launch would be refused`,
			]);
			// Exactly the quota fits: c6i.8xlarge and m5.large overlap from 04:20 to 05:40.
			expect(problemsAfter((s) => (s.vcpu_quota.limit = 38))).toEqual([]);
			expect(problemsAfter((s) => (s.vcpu_quota.limit = 37))[0]).toStartWith("targets: at 04:20 UTC the boxes up (c6i.8xlarge at 04:10, m5.large at 04:20,");
		});

		test("rule A: passes waves that never overlap, however many vCPUs each holds, and refuses them once they do", () => {
			// Two 32-vCPU targets, three hours apart: never up at once, so 32 + 4 of 64 at most.
			const apart = (s: Schedule) => {
				s.targets = [
					{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10", "16:10"] },
					{ instance_type: "c7i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["01:10", "13:10"] },
				];
				s.benchmarks = [s.benchmarks[0] as Schedule["benchmarks"][number]];
			};
			expect(problemsAfter(apart)).toEqual([]);
			// Eighty-nine minutes apart is still inside one box's window: 64 + 4 = 68.
			expect(
				problemsAfter((s) => {
					apart(s);
					target(s, 1).boots_utc = ["05:39", "13:10"];
				}),
			).toEqual([
				"targets: at 05:39 UTC the boxes up (c6i.8xlarge at 04:10, c7i.8xlarge at 05:39, each with its peers, each counted for 90 minutes from its boot) hold 64 vCPUs; with the 4 reserved outside the schedule that makes 68, over the quota of 64, so a launch would be refused",
			]);
			// Ninety minutes apart: the first box's window has closed.
			expect(
				problemsAfter((s) => {
					apart(s);
					target(s, 1).boots_utc = ["05:40", "13:10"];
				}),
			).toEqual([]);
		});

		test("rule A's window is the latest a box can still hold its vCPUs: 10 minutes late + 70 to the reaper + 5 between its runs + 5 to stop counting", () => {
			expect([MAX_LATENESS_MINUTES, MAX_BOX_AGE_MINUTES, REAPER_INTERVAL_MINUTES, TERMINATION_MARGIN_MINUTES]).toEqual([10, 70, 5, 5]);
			expect(BOX_WINDOW_MINUTES).toBe(90);
			expect(MIN_BOOT_GAP_MINUTES).toBe(BOX_WINDOW_MINUTES);
			// Each constant is the one the code it names acts on.
			expect(LATEST_START_MS).toBe(MAX_LATENESS_MINUTES * 60_000);
			expect(MAX_AGE_MS).toBe(MAX_BOX_AGE_MINUTES * 60_000);
			const stack = readFileSync(join(ROOT, "infra", "runs", "stack.ts"), "utf8");
			expect(stack).toContain(`const REAP_SCHEDULE = "rate(${REAPER_INTERVAL_MINUTES} minutes)";`);
		});

		test("rule A: starts 80 minutes apart (01:10 and 02:30) overlap: a box launched 10 minutes late may hold its vCPUs until 02:40", () => {
			const eightyApart = (s: Schedule) => {
				s.targets = [
					{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["01:10"] },
					{ instance_type: "c7i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["02:30"] },
				];
				s.benchmarks = [s.benchmarks[0] as Schedule["benchmarks"][number]];
			};
			const peak = peakVcpus({ benchmarks: [], targets: [
				{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["01:10"] },
				{ instance_type: "c7i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["02:30"] },
			] });
			expect(peak).toEqual({ vcpus: 64, minute: 2 * 60 + 30, boots: ["c6i.8xlarge at 01:10", "c7i.8xlarge at 02:30"] });
			expect(problemsAfter(eightyApart)).toEqual([
				"targets: at 02:30 UTC the boxes up (c6i.8xlarge at 01:10, c7i.8xlarge at 02:30, each with its peers, each counted for 90 minutes from its boot) hold 64 vCPUs; with the 4 reserved outside the schedule that makes 68, over the quota of 64, so a launch would be refused",
			]);
		});

		test("schedule.json's waves keep their per-target windows (90m default, 120m for 85m targets) apart across every six-hour cycle, but for waves 1 and 4, which fit the quota together", () => {
			const slots = FILE.targets.flatMap((t) =>
				t.boots_utc.map((time) => ({
					start: (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) % 360,
					end: ((Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) % 360) + targetBoxWindowMinutes(t),
				})),
			);
			const wave = (from: number, to: number) => slots.filter((s) => s.start >= from && s.start < to);
			// Waves 1 and 4 (00:15 to 00:55, window closes 02:25), wave 2 (02:30 to 02:50, c8i.24xlarge 120m window closes 04:30), wave 3 (04:30, closes 06:00).
			const waves = [wave(0, 60), wave(120, 180), wave(240, 300)].map((entries) => ({
				first: Math.min(...entries.map((e) => e.start)),
				lastStart: Math.max(...entries.map((e) => e.start)),
				lastClose: Math.max(...entries.map((e) => e.end)),
			}));
			expect(waves).toEqual([
				{ first: 15, lastStart: 55, lastClose: 145 },
				{ first: 150, lastStart: 170, lastClose: 270 },
				{ first: 270, lastStart: 270, lastClose: 360 },
			]);
			expect(slots.every((s) => [0, 2, 4].includes(Math.floor(s.start / 60)))).toBe(true);
			// Each wave's latest window closes at or before the next wave's first boot: 5, 0 and 15 minutes to spare (zero overlap).
			const spare = waves.map((w, i) => (i + 1 < waves.length ? (waves[i + 1] as { first: number }).first : (waves[0] as { first: number }).first + 360) - w.lastClose);
			expect(spare).toEqual([5, 0, 15]);
			expect(scheduleProblems(FILE)).toEqual([]);
		});

		test("per-target run_minutes: validates bounds (55..90) and uses the extended 120m window in rule A and rule B", () => {
			expect(DEFAULT_RUN_MINUTES).toBe(55);
			expect(MAX_RUN_MINUTES).toBe(90);
			expect(MAX_EXTENDED_BOX_AGE_MINUTES).toBe(105);
			expect(targetShutdownMinutes({ run_minutes: 85 })).toBe(95);
			expect(targetMaxBoxAgeMinutes({ run_minutes: 85 })).toBe(100);
			expect(targetBoxWindowMinutes({ run_minutes: 85 })).toBe(120);

			expect(problemsAfter((s) => (target(s, 0).run_minutes = 54))).toEqual([
				"targets[0]: run_minutes must be a whole number from 55 to 90, got 54",
			]);
			expect(problemsAfter((s) => (target(s, 0).run_minutes = 91))).toEqual([
				"targets[0]: run_minutes must be a whole number from 55 to 90, got 91",
			]);
			expect(problemsAfter((s) => (target(s, 0).run_minutes = 70.5))).toEqual([
				"targets[0]: run_minutes must be a whole number from 55 to 90, got 70.5",
			]);
			// Rule A: 85m target holds its vCPUs for 120m (04:10..06:10), so a 32-vCPU boot at 06:09 overlaps (64 + 4 > 64), while 06:10 fits.
			const extQuota = (secondBoot: string) =>
				problemsAfter((s) => {
					s.targets = [
						{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10"], run_minutes: 85 },
						{ instance_type: "c7i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: [secondBoot] },
					];
					s.benchmarks = [s.benchmarks[0] as Schedule["benchmarks"][number]];
				});
			expect(extQuota("06:09")[0]).toContain("up to 120 minutes");
			expect(extQuota("06:10")).toEqual([]);
			// Rule B: two boots of an 85m target must be at least 120 minutes apart.
			expect(
				problemsAfter((s) => {
					target(s, 0).run_minutes = 85;
					target(s, 0).boots_utc = ["04:10", "06:09"];
				}),
			).toEqual([
				"targets: c6i.8xlarge boots at 04:10 and 06:09, 119 minutes apart; a target's boots must be at least 120 minutes apart, across midnight too, so one box has ended before the next starts",
			]);
			expect(
				problemsAfter((s) => {
					target(s, 0).run_minutes = 85;
					target(s, 0).boots_utc = ["04:10", "06:10"];
				}),
			).toEqual([]);
		});

		test("rule A: counts a window across midnight", () => {
			expect(
				problemsAfter((s) => {
					s.targets = [
						{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["23:30"] },
						{ instance_type: "c7i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["00:20"] },
					];
					s.benchmarks = [s.benchmarks[0] as Schedule["benchmarks"][number]];
				})[0],
			).toStartWith("targets: at 00:20 UTC the boxes up (c6i.8xlarge at 23:30, c7i.8xlarge at 00:20,");
		});

		test("rule A: counts each peer as a box of its target's type, for as long as the target's box", () => {
			const peers = (s: Schedule) => {
				five(s);
				s.peer_zone = "us-east-2b";
				s.benchmarks.push(
					{ name: "net_rtt", builds: ["static"], samples: 10, timeout_seconds: 60, params: [{ scope: "same_az" }], instance_types: ["m5.large"], service: "net_peer_same_az" },
					{ name: "net_rtt", builds: ["static"], samples: 10, timeout_seconds: 60, params: [{ scope: "cross_az" }], instance_types: ["m5.large"], service: "net_peer_cross_az" },
				);
			};
			// m5.large's two peers add 2 x 2 vCPUs: 62 + 4 = 66.
			expect(problemsAfter(peers)[0]).toContain("hold 62 vCPUs; with the 4 reserved outside the schedule that makes 66");
			expect(bootVcpus(FILE, { instance_type: "c8g.2xlarge", vcpus: 8 })).toBe(24);
		});

		test(`rule B: refuses two boots of one target less than ${MIN_BOOT_GAP_MINUTES} minutes apart`, () => {
			expect(MIN_BOOT_GAP_MINUTES).toBe(90);
			expect(problemsAfter((s) => (target(s, 0).boots_utc = ["04:10", "04:11"]))).toEqual([
				"targets: c6i.8xlarge boots at 04:10 and 04:11, 1 minute apart; a target's boots must be at least 90 minutes apart, across midnight too, so one box has ended before the next starts",
			]);
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["10:20", "04:20", "10:50"]))).toEqual([
				"targets: m5.large boots at 10:20 and 10:50, 30 minutes apart; a target's boots must be at least 90 minutes apart, across midnight too, so one box has ended before the next starts",
			]);
			// Sixty minutes apart: a box launched ten minutes late could still be up when the next starts.
			expect(problemsAfter((s) => (target(s, 0).boots_utc = ["04:10", "05:10"]))).toEqual([
				"targets: c6i.8xlarge boots at 04:10 and 05:10, 60 minutes apart; a target's boots must be at least 90 minutes apart, across midnight too, so one box has ended before the next starts",
			]);
			expect(problemsAfter((s) => (target(s, 0).boots_utc = ["04:10", "05:40"]))).toEqual([]); // exactly 90
		});

		test("rule B: across midnight too", () => {
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["23:30", "00:10"]))).toEqual([
				"targets: m5.large boots at 23:30 and 00:10, 40 minutes apart; a target's boots must be at least 90 minutes apart, across midnight too, so one box has ended before the next starts",
			]);
			expect(problemsAfter((s) => (target(s, 1).boots_utc = ["23:30", "01:00"]))).toEqual([]);
		});
	});

	describe("a benchmark entry", () => {
		test("has a name, builds, samples, a timeout and parameter sets", () => {
			expect(problemsAfter((s) => (entry(s, 0).name = "../syscall"))[0]).toStartWith("benchmarks[0]: name must be a benchmark's directory");
			expect(problemsAfter((s) => (entry(s, 0).builds = []))).toEqual(['benchmarks[0]: builds must be a non-empty list, such as ["static"]']);
			expect(problemsAfter((s) => (entry(s, 0).builds = ["static", "static"]))).toEqual(["benchmarks[0]: builds lists a build twice"]);
			expect(problemsAfter((s) => (entry(s, 0).samples = 0))).toEqual(["benchmarks[0]: samples must be a whole number of at least 1, got 0"]);
			expect(problemsAfter((s) => (entry(s, 0).timeout_seconds = 1.5))).toEqual([
				"benchmarks[0]: timeout_seconds must be a whole number of at least 1, got 1.5",
			]);
			expect(problemsAfter((s) => (entry(s, 0).params = []))).toEqual(["benchmarks[0]: params must be a non-empty list of parameter sets"]);
		});

		test("gives each parameter as an LM_PARAM_ variable can carry it", () => {
			expect(problemsAfter((s) => (entry(s, 0).params = [{ "Call-Kind": "getpid" }]))[0]).toStartWith(
				'benchmarks[0].params[0]: key "Call-Kind" cannot be an LM_PARAM_ variable',
			);
			expect(problemsAfter((s) => (entry(s, 0).params = [{ call: ["getpid"] } as never]))).toEqual([
				'benchmarks[0].params[0]: call must be a string, a number or a boolean, got ["getpid"]',
			]);
		});

		test("names only target instance types in instance_types, each once, and at least one", () => {
			expect(problemsAfter((s) => (entry(s, 1).instance_types = ["c8i.2xlarge"]))).toEqual([
				'benchmarks[1]: instance_types names "c8i.2xlarge", which is not the instance_type of any target',
			]);
			expect(problemsAfter((s) => (entry(s, 1).instance_types = ["m5.large", "m5.large"]))).toEqual(["benchmarks[1]: instance_types lists a type twice"]);
			expect(problemsAfter((s) => (entry(s, 1).instance_types = []))[0]).toStartWith("benchmarks[1]: instance_types, when given, must be a non-empty list");
			expect(problemsAfter((s) => (entry(s, 1).instance_types = "m5.large" as never))[0]).toStartWith("benchmarks[1]: instance_types, when given");
		});

		test("may name a Service its benchmark measures, one runner/run.py can give", () => {
			expect(problemsAfter((s) => (entry(s, 0).service = "s3_fixtures"))).toEqual([]);
			expect(problemsAfter((s) => (entry(s, 0).service = "s3_fixtures_eu_west_1"))).toEqual([]);
			expect(problemsAfter((s) => (entry(s, 0).service = "s3" as never))).toEqual([
				`benchmarks[0]: service must be one of ${SERVICES.join(", ")}, the Services runner/run.py can give, got "s3"`,
			]);
			expect(problemsAfter((s) => (entry(s, 0).service = ["s3_fixtures"] as never))[0]).toStartWith("benchmarks[0]: service must be one of");
			expect(problemsAfter((s) => (entry(s, 0).services = "s3_fixtures"))).toEqual(['benchmarks[0]: unknown key "services"']);
		});

		test("may name utc_hours (0 to 23), each once, matching at least one boot of every target it applies to", () => {
			expect(problemsAfter((s) => (entry(s, 0).utc_hours = [4]))).toEqual([]);
			expect(problemsAfter((s) => (entry(s, 0).utc_hours = [4, 5]))).toEqual([]);
			expect(problemsAfter((s) => (entry(s, 0).utc_hours = []))).toEqual([
				"benchmarks[0]: utc_hours, when given, must be a non-empty list of UTC hours (0 to 23)",
			]);
			expect(problemsAfter((s) => (entry(s, 0).utc_hours = [24]))).toEqual([
				"benchmarks[0]: utc_hours holds 24, which is not a whole UTC hour from 0 to 23",
			]);
			expect(problemsAfter((s) => (entry(s, 0).utc_hours = [4, 4]))).toEqual(["benchmarks[0]: utc_hours lists 4 twice"]);
			expect(problemsAfter((s) => (entry(s, 1).utc_hours = [12]))).toEqual([
				"benchmarks[1]: utc_hours [12] matches none of m5.large's boots_utc (04:20)",
			]);
		});
	});

	describe("a parameter set", () => {
		test("may appear in two entries of one benchmark when they run on different types", () => {
			expect(
				problemsAfter((s) => {
					entry(s, 0).instance_types = ["c6i.8xlarge"];
					entry(s, 1).params = [{ call: "getpid" }];
				}),
			).toEqual([]);
		});

		test("is not run twice for the same benchmark, build and type, whatever the order of its keys", () => {
			expect(problemsAfter((s) => (entry(s, 1).params = [{ path: "/tmp", call: "stat" }, { call: "stat", path: "/tmp" }]))).toEqual([
				'benchmarks[1]: syscall static {"call":"stat","path":"/tmp"} is already run by benchmarks[1], on m5.large',
			]);
			// The entry for every type and the m5.large one both run getpid on m5.large.
			expect(problemsAfter((s) => (entry(s, 1).params = [{ call: "getpid" }]))).toEqual([
				'benchmarks[1]: syscall static {"call":"getpid"} is already run by benchmarks[0], on m5.large',
			]);
			expect(problemsAfter((s) => s.benchmarks.push({ ...entry(s, 0), samples: 5 }))).toEqual([
				'benchmarks[2]: syscall static {"call":"getpid"} is already run by benchmarks[0], on c6i.8xlarge, m5.large',
			]);
		});

		test("may repeat under another build, or in another benchmark", () => {
			expect(problemsAfter((s) => s.benchmarks.push({ ...entry(s, 0), builds: ["dynamic"] }))).toEqual([]);
			expect(problemsAfter((s) => s.benchmarks.push({ ...entry(s, 0), name: "hash" }))).toEqual([]);
		});
	});

	describe("additional primary-Region AZ probe targets (az_targets)", () => {
		const withAz = (s: Schedule) => {
			entry(s, 0).az_probe = true;
			s.az_targets = [{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["08:00", "20:00"], benchmarks: ["syscall"] }];
		};

		test("passes a valid az_targets entry and counts its vCPUs toward the primary Region's peak", () => {
			expect(problemsAfter(withAz)).toEqual([]);
			// Overlap c6i.8xlarge (32) + m5.large (2) at 04:20 with a 30-vCPU AZ probe at 04:30 -> 64 + 4 reserved = 68 > 64.
			expect(
				problemsAfter((s) => {
					withAz(s);
					s.az_targets = [{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2a", boots_utc: ["04:30"], benchmarks: ["syscall"] }];
				})[0],
			).toContain("c6i.8xlarge@us-east-2a at 04:30");
			const peak = peakVcpus({
				benchmarks: [],
				targets: [{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10"] }],
				az_targets: [{ instance_type: "c8i.2xlarge", vcpus: 8, zone: "us-east-2a", boots_utc: ["04:20"], benchmarks: ["http_get"] }],
			});
			expect(peak).toEqual({ vcpus: 40, minute: 4 * 60 + 20, boots: ["c6i.8xlarge at 04:10", "c8i.2xlarge@us-east-2a at 04:20"] });
		});

		test("refuses az_probe: false, remote-scoped az_probe, peer services, or extra attached volumes on az_probe entries", () => {
			expect(problemsAfter((s) => (entry(s, 0).az_probe = false))).toEqual([
				"benchmarks[0]: az_probe, when given, must be true (omit it when the entry does not run on az_targets), got false",
			]);
			expect(
				problemsAfter((s) => {
					entry(s, 0).az_probe = true;
					entry(s, 0).scope = "remote";
				}),
			).toEqual(['benchmarks[0]: an az_probe entry cannot have scope "remote"']);
			expect(
				problemsAfter((s) => {
					entry(s, 0).az_probe = true;
					entry(s, 0).service = "net_peer_same_az";
				}),
			).toEqual(["benchmarks[0]: an az_probe entry cannot use peer service net_peer_same_az"]);
			expect(
				problemsAfter((s) => {
					target(s, 0).volumes = [{ name: "gp3_16k", device: "/dev/sdf", type: "gp3", size_gib: 32, iops: 16000 }];
					s.benchmarks.push({
						name: "disk_read_latency",
						builds: ["static"],
						samples: 10,
						timeout_seconds: 60,
						instance_types: ["c6i.8xlarge"],
						az_probe: true,
						params: [{ disk: "gp3_16k", dir: "/mnt/lm/gp3_16k" }],
					});
					s.az_targets = [{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2a", boots_utc: ["08:00"], benchmarks: ["disk_read_latency"] }];
				}),
			).toEqual(['az_targets[0]: benchmark disk_read_latency uses attached volume "gp3_16k", which az_targets do not attach']);
		});

		test("refuses az_targets in the primary zone, in another Region, with overlapping boots, duplicates, or no matching az_probe entry", () => {
			expect(
				problemsAfter((s) => {
					withAz(s);
					(s.az_targets as NonNullable<Schedule["az_targets"]>)[0]!.zone = "us-east-2c";
				}),
			).toEqual(["az_targets[0]: zone us-east-2c is the primary targets' zone; az_targets are for other Availability Zones in us-east-2"]);
			expect(
				problemsAfter((s) => {
					withAz(s);
					(s.az_targets as NonNullable<Schedule["az_targets"]>)[0]!.zone = "eu-west-1a";
				}),
			).toEqual(["az_targets[0]: zone eu-west-1a must be in the primary targets' Region us-east-2"]);
			expect(
				problemsAfter((s) => {
					withAz(s);
					(s.az_targets as NonNullable<Schedule["az_targets"]>)[0]!.boots_utc = ["08:00", "08:30"];
				}),
			).toEqual(["az_targets[0]: boots must be at least 90 minutes apart"]);
			expect(
				problemsAfter((s) => {
					withAz(s);
					s.az_targets?.push({ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["12:00"], benchmarks: ["syscall"] });
				}),
			).toEqual(["az_targets: m5.large@us-east-2a is listed twice"]);
			expect(
				problemsAfter((s) => {
					s.az_targets = [{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["08:00"], benchmarks: ["syscall"] }];
				}),
			).toEqual(['az_targets[0]: benchmark syscall has no matching az_probe schedule entry for "m5.large"']);
		});
	});
	test("probes Spot prices for every unique (instance_type, zone) launched anywhere in schedule.json", () => {
		const primaryRegion = FILE.targets[0]!.zone.replace(/[a-z]$/, "");
		const measured = new Set<string>();
		for (const t of FILE.targets) measured.add(`${t.instance_type}@${t.zone}`);
		for (const t of FILE.az_targets ?? []) measured.add(`${t.instance_type}@${t.zone}`);
		for (const t of FILE.remote_targets ?? []) measured.add(`${t.instance_type}@${t.zone}`);
		if (FILE.peer_zone) {
			for (const b of FILE.benchmarks) {
				if (b.service === "net_peer_cross_az") {
					const types = b.instance_types ?? FILE.targets.map((t) => t.instance_type);
					for (const type of types) measured.add(`${type}@${FILE.peer_zone}`);
				}
			}
		}
		const probed = new Map<string, string>();
		for (const b of FILE.benchmarks) {
			if (b.name !== "ec2_launch_probe") continue;
			for (const p of b.params) {
				if (p.mode !== "spot_price") continue;
				const key = `${p.target_instance_type}@${p.target_zone}`;
				probed.set(key, b.service ?? "");
			}
		}
		expect(measured.size).toBe(25);
		for (const key of measured) {
			const [, zone] = key.split("@") as [string, string];
			const region = zone.replace(/[a-z]$/, "");
			const wantService = region === primaryRegion ? "ec2_api" : `ec2_api_${region.replace(/-/g, "_")}`;
			expect({ key, service: probed.get(key) }).toEqual({ key, service: wantService });
		}
	});
});

describe("days_of_week_utc validation and week-aware quota rules", () => {
	test("accepts valid days_of_week_utc on targets, az_targets, and remote_targets", () => {
		expect(
			problemsAfter((s) => {
				target(s, 0).days_of_week_utc = ["MON", "THU"];
				target(s, 1).days_of_week_utc = ["SUN"];
				entry(s, 0).az_probe = true;
				s.az_targets = [{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["08:00"], days_of_week_utc: ["SAT"], benchmarks: ["syscall"] }];
				s.remote_targets = [{ instance_type: "m5.large", zone: "eu-west-1a", boots_utc: ["08:00"], days_of_week_utc: ["SUN"], benchmarks: ["syscall"] }];
			}),
		).toEqual([]);
	});

	test("refuses empty, non-array, unknown, or duplicate days_of_week_utc on targets, az_targets, and remote_targets", () => {
		expect(
			problemsAfter((s) => {
				target(s, 0).days_of_week_utc = [];
			}),
		).toEqual(["targets[0]: days_of_week_utc, when given, must be a non-empty list of days (SUN, MON, TUE, WED, THU, FRI, SAT)"]);
		expect(
			problemsAfter((s) => {
				target(s, 0).days_of_week_utc = "MON";
			}),
		).toEqual(["targets[0]: days_of_week_utc, when given, must be a non-empty list of days (SUN, MON, TUE, WED, THU, FRI, SAT)"]);
		expect(
			problemsAfter((s) => {
				target(s, 0).days_of_week_utc = ["Monday"];
			}),
		).toEqual(['targets[0]: days_of_week_utc holds "Monday", which is not a day of the week (SUN, MON, TUE, WED, THU, FRI, SAT)']);
		expect(
			problemsAfter((s) => {
				target(s, 0).days_of_week_utc = ["MON", "MON"];
			}),
		).toEqual(["targets[0]: days_of_week_utc lists MON twice"]);
		expect(
			problemsAfter((s) => {
				entry(s, 0).az_probe = true;
				s.az_targets = [{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["08:00"], days_of_week_utc: ["BAD" as never], benchmarks: ["syscall"] }];
			}),
		).toEqual(['az_targets[0]: days_of_week_utc holds "BAD", which is not a day of the week (SUN, MON, TUE, WED, THU, FRI, SAT)']);
		expect(
			problemsAfter((s) => {
				s.remote_targets = [{ instance_type: "m5.large", zone: "eu-west-1a", boots_utc: ["08:00"], days_of_week_utc: ["SUN", "SUN"], benchmarks: ["syscall"] }];
			}),
		).toEqual(["remote_targets[0]: days_of_week_utc lists SUN twice"]);
	});

	test("Rule A is week-aware: targets on different days do not stack, while Saturday night wraps into Sunday morning", () => {
		// Different days at the same clock time do not stack.
		const spread = valid();
		spread.vcpu_quota = { limit: 32, reserved_outside_schedule: 0 };
		spread.targets = [
			{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["04:10"], days_of_week_utc: ["MON"] },
			{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["04:10"], days_of_week_utc: ["TUE"] },
		];
		expect(scheduleProblems(spread)).toEqual([]);
		expect(peakVcpus(spread)).toEqual({ vcpus: 32, day: "MON", minute: 4 * 60 + 10, boots: ["c6i.8xlarge at MON 04:10"] });

		// Saturday 23:30 wraps 90m window into Sunday 00:00..00:59 and stacks with Sunday 00:30.
		const wrap = valid();
		wrap.vcpu_quota = { limit: 32, reserved_outside_schedule: 0 };
		wrap.targets = [
			{ instance_type: "c6i.8xlarge", vcpus: 32, zone: "us-east-2c", boots_utc: ["23:30"], days_of_week_utc: ["SAT"] },
			{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2c", boots_utc: ["00:30"], days_of_week_utc: ["SUN"] },
		];
		expect(peakVcpus(wrap)).toEqual({
			vcpus: 34,
			day: "SUN",
			minute: 30,
			boots: ["c6i.8xlarge at SAT 23:30", "m5.large at SUN 00:30"],
		});
		const problems = scheduleProblems(wrap);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("targets: at SUN 00:30 UTC the boxes up (c6i.8xlarge at SAT 23:30, m5.large at SUN 00:30");
		expect(problems[0]).toContain("hold 34 vCPUs");
	});

	test("Rule B is week-aware: catches Saturday->Sunday self-overlap and allows 00:15 + 23:30 on a single day per week", () => {
		// Once a week on SUN at 00:15 and 23:30 is 23h15m apart and wraps 6 days later — valid!
		expect(
			problemsAfter((s) => {
				target(s, 0).boots_utc = ["00:15", "23:30"];
				target(s, 0).days_of_week_utc = ["SUN"];
			}),
		).toEqual([]);

		// On SAT and SUN at 00:15 and 23:30: SAT 23:30 -> SUN 00:15 is only 45 minutes apart — refused!
		const problems = problemsAfter((s) => {
			target(s, 0).boots_utc = ["00:15", "23:30"];
			target(s, 0).days_of_week_utc = ["SAT", "SUN"];
		});
		expect(problems).toEqual([
			"targets: c6i.8xlarge boots at SAT 23:30 and SUN 00:15, 45 minutes apart; a target's boots must be at least 90 minutes apart, across midnight too, so one box has ended before the next starts",
		]);

		// Weekly az_targets and remote_targets also catch Sat->Sun wraparound self-overlap.
		expect(
			problemsAfter((s) => {
				entry(s, 0).az_probe = true;
				s.az_targets = [{ instance_type: "m5.large", vcpus: 2, zone: "us-east-2a", boots_utc: ["00:15", "23:30"], days_of_week_utc: ["SAT", "SUN"], benchmarks: ["syscall"] }];
			}),
		).toEqual(["az_targets[0]: boots must be at least 90 minutes apart"]);
		expect(
			problemsAfter((s) => {
				s.remote_targets = [{ instance_type: "m5.large", zone: "eu-west-1a", boots_utc: ["00:15", "23:30"], days_of_week_utc: ["SAT", "SUN"], benchmarks: ["syscall"] }];
			}),
		).toEqual(["remote_targets[0]: boots must be at least 90 minutes apart"]);
	});
});

describe("an entry's instance types", () => {
	test("absent, it runs on every type, and on a box whose type is unknown", () => {
		expect(appliesTo({}, "c6i.8xlarge")).toBe(true);
		expect(appliesTo({}, null)).toBe(true);
	});

	test("given, it runs only on those, never on a box whose type is unknown", () => {
		expect(appliesTo({ instance_types: ["m5.large"] }, "m5.large")).toBe(true);
		expect(appliesTo({ instance_types: ["m5.large"] }, "c6i.8xlarge")).toBe(false);
		expect(appliesTo({ instance_types: ["m5.large"] }, null)).toBe(false);
		expect(appliesTo({ instance_types: ["m5.large"] }, undefined)).toBe(false);
	});
});
