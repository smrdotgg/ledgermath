import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { profileOf } from "../methods/economics/v1/ratios";
import { readStream } from "../methods/run";
import { summarizeStream } from "../methods/runs/v1/facts";
import { median } from "../methods/runs/v1/numbers";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "context_switch");
const BIN = join(DIR, "build", "static", "context_switch");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(join(tmpdir(), "context-switch-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>>; elapsedMs: number };

function run(command: string[], params: Record<string, string>, extraArgs: string[] = ["--quick"], samples = "2"): Ran {
	const [file, ...prefix] = command as [string, ...string[]];
	const env: Record<string, string | undefined> = { ...process.env, LM_SAMPLES: samples };
	for (const key of Object.keys(env)) {
		if (key.startsWith("LM_PARAM_")) delete env[key];
	}
	for (const [key, value] of Object.entries(params)) {
		env[`LM_PARAM_${key.toUpperCase()}`] = value;
	}
	const t0 = performance.now();
	const done = spawnSync(file, [...prefix, ...extraArgs], {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		env,
	});
	const elapsedMs = performance.now() - t0;
	const events = done.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, any>);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events, elapsedMs };
}

const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((e) => e.event === "observed").map((e) => e.values)) as Record<string, any>;
const checksumOf = (ran: Ran) => ran.events.find((e) => e.event === "verified")?.checksum as string | undefined;
const threadsEventOf = (ran: Ran) => ran.events.find((e) => e.event === "context_switch_threads")?.threads as Array<Record<string, any>> | undefined;

const HAS_TASKSET = spawnSync("sh", ["-c", "command -v taskset"]).status === 0;

/** Distinct physical cores among the currently allowed CPUs, deduplicated by (package_id, core_id). */
function allowedPhysicalCoreCount(): { cores: number; firstCpu: number; firstCoreSiblings: number[] } {
	const out = spawnSync(
		"python3",
		[
			"-c",
			`import json, os
cpus = sorted(os.sched_getaffinity(0))
by_core = {}
for c in cpus:
    pkg = int(open(f"/sys/devices/system/cpu/cpu{c}/topology/physical_package_id").read().strip())
    core = int(open(f"/sys/devices/system/cpu/cpu{c}/topology/core_id").read().strip())
    by_core.setdefault((pkg, core), []).append(c)
first_key = next(iter(by_core))
print(json.dumps({"cores": len(by_core), "firstCpu": cpus[0], "firstCoreSiblings": by_core[first_key]}))`,
		],
		{ encoding: "utf8" },
	);
	if (out.status !== 0) throw new Error(`topology probe failed: ${out.stderr}`);
	return JSON.parse(out.stdout) as { cores: number; firstCpu: number; firstCoreSiblings: number[] };
}

const TOPO = allowedPhysicalCoreCount();

beforeAll(() => {
	const builtStatic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (builtStatic.status !== 0) throw new Error(`context_switch static did not build:\n${builtStatic.stdout}${builtStatic.stderr}`);
	if (builtStatic.stderr.trim() !== "") throw new Error(`context_switch static emitted compiler warnings:\n${builtStatic.stderr}`);

	const builtDynamic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=dynamic"], { encoding: "utf8" });
	if (builtDynamic.status !== 0) throw new Error(`context_switch dynamic did not build:\n${builtDynamic.stdout}${builtDynamic.stderr}`);
	if (builtDynamic.stderr.trim() !== "") throw new Error(`context_switch dynamic emitted compiler warnings:\n${builtDynamic.stderr}`);
}, RUN_TIMEOUT_MS);

describe("context_switch", () => {
	test("Makefile exposes compiler and resolved targets", () => {
		for (const target of ["compiler", "resolved"]) {
			const res = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, target], { encoding: "utf8" });
			expect(res.status, res.stderr).toBe(0);
			expect(res.stdout.trim().length).toBeGreaterThan(0);
		}
	});

	test("schedule.json runs same_cpu on all 6 targets and distinct_cores on the 5 multi-core targets (excluding 1-core m5.large)", () => {
		const schedule = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as {
			benchmarks: Array<{ name: string; samples: number; instance_types?: string[]; params: Array<Record<string, unknown>> }>;
		};
		const entries = schedule.benchmarks.filter((e) => e.name === "context_switch");
		expect(entries).toHaveLength(2);
		expect(entries[0]?.samples).toBe(5);
		expect(entries[0]?.instance_types).toEqual([
			"c8i.24xlarge",
			"c8a.24xlarge",
			"c8gn.24xlarge",
			"c8i.2xlarge",
			"c8g.2xlarge",
			"m5.large",
		]);
		expect(entries[0]?.params).toEqual([
			{ mechanism: "pipe", placement: "same_cpu" },
			{ mechanism: "futex", placement: "same_cpu" },
		]);
		expect(entries[1]?.samples).toBe(5);
		expect(entries[1]?.instance_types).toEqual([
			"c8i.24xlarge",
			"c8a.24xlarge",
			"c8gn.24xlarge",
			"c8i.2xlarge",
			"c8g.2xlarge",
		]);
		expect(entries[1]?.params).toEqual([
			{ mechanism: "pipe", placement: "distinct_cores" },
			{ mechanism: "futex", placement: "distinct_cores" },
		]);
	});

	for (const mechanism of ["pipe", "futex"] as const) {
		test(`${mechanism} + same_cpu: pins both threads to one CPU, records voluntary switches, and passes check-events.py`, () => {
			const ran = run([BIN], { mechanism, placement: "same_cpu" }, ["--quick"], "3");
			expect(ran.status, ran.stderr).toBe(0);
			expect(ran.elapsedMs).toBeLessThan(5_000);

			const obs = observedOf(ran);
			expect(obs.mechanism).toBe(mechanism);
			expect(obs.placement).toBe("same_cpu");
			expect(obs.threads_used).toBe(2);
			expect(obs.switches_per_round_trip).toBe(2);
			expect(obs.repetitions_per_sample).toBe(2 * obs.round_trips_per_sample);
			expect(obs.same_package).toBe(true);
			const [c0, c1] = String(obs.cpus).split(",");
			expect(c0).toBe(c1);
			expect(checksumOf(ran)).toMatch(/^0x[0-9a-f]{16}$/);

			const threads = threadsEventOf(ran);
			expect(threads).toHaveLength(2);
			expect(threads?.[0]?.round_trips).toBe(threads?.[1]?.round_trips);
			expect(threads?.[0]?.round_trips).toBe(4 * obs.round_trips_per_sample); // 1 warmup + 3 counted
			expect(threads?.[0]?.voluntary_switches).toBeGreaterThan(0);
			expect(threads?.[1]?.voluntary_switches).toBeGreaterThan(0);

			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "3"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}, RUN_TIMEOUT_MS);

		test.if(TOPO.cores >= 2)(`${mechanism} + distinct_cores: pins threads to 2 distinct (package, core) physical cores`, () => {
			const ran = run([BIN], { mechanism, placement: "distinct_cores" }, ["--quick"], "3");
			expect(ran.status, ran.stderr).toBe(0);

			const obs = observedOf(ran);
			expect(obs.mechanism).toBe(mechanism);
			expect(obs.placement).toBe("distinct_cores");
			const [cpu0, cpu1] = String(obs.cpus).split(",");
			const [core0, core1] = String(obs.core_ids).split(",");
			const [pkg0, pkg1] = String(obs.package_ids).split(",");
			expect(cpu0).not.toBe(cpu1);
			expect(`${pkg0}:${core0}`).not.toBe(`${pkg1}:${core1}`);

			const threads = threadsEventOf(ran);
			expect(threads).toHaveLength(2);
			expect(threads?.[0]?.round_trips).toBe(threads?.[1]?.round_trips);
			expect(threads?.[0]?.voluntary_switches).toBeGreaterThan(0);

			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "3"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}, RUN_TIMEOUT_MS);
	}

	test("non-quick stream summarizes cleanly under runs_v1 with one-way switch latency and economics_v1 profile", () => {
		const ran = run([BIN], { mechanism: "futex", placement: "same_cpu" }, [], "2");
		expect(ran.status, ran.stderr).toBe(0);

		const checked = spawnSync("python3", [CHECK_EVENTS, "--samples", "2"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);

		const summary = summarizeStream(readStream(Buffer.from(ran.stdout, "utf8")));
		expect(summary.problems).toEqual([]);
		expect(summary.counted).toBe(2);
		expect(summary.bytesPerRepetition).toBeNull();
		if (summary.samples instanceof Error) throw summary.samples;
		const ns = median(summary.samples.map((s) => s.ns_per_repetition));
		expect(Number.isFinite(ns)).toBe(true);
		// Real OS context switch is > 100 ns and < 10 ms.
		expect(ns).toBeGreaterThan(100);
		expect(ns).toBeLessThan(10_000_000);

		const profile = profileOf("context_switch", { mechanism: "futex", placement: "same_cpu" }, null);
		expect(profile.single_threaded_cpu).toBe(false);
		expect(profile.per_operation).toBe(true);
		expect(profile.bandwidth).toBe(false);
		expect(profile.operations_per_repetition).toBe(1);
	}, RUN_TIMEOUT_MS);

	test.if(HAS_TASKSET)("distinct_cores refuses a 1-core cpuset (and SMT siblings on 1 core) with exit 2 after started alone", () => {
		const singleCpu = String(TOPO.firstCpu);
		const refusedSingle = run(["taskset", "-c", singleCpu, BIN], { mechanism: "pipe", placement: "distinct_cores" });
		expect(refusedSingle.status).toBe(2);
		expect(refusedSingle.events.map((e) => e.event)).toEqual(["started"]);
		expect(refusedSingle.stderr).toContain("error: placement distinct_cores is impossible here: ");

		if (TOPO.firstCoreSiblings.length >= 2) {
			const smtPair = TOPO.firstCoreSiblings.slice(0, 2).join(",");
			const refusedSmt = run(["taskset", "-c", smtPair, BIN], { mechanism: "futex", placement: "distinct_cores" });
			expect(refusedSmt.status).toBe(2);
			expect(refusedSmt.events.map((e) => e.event)).toEqual(["started"]);
			expect(refusedSmt.stderr).toContain("error: placement distinct_cores is impossible here: ");
		}
	});

	test("refuses invalid parameters with exit 2 after started alone", () => {
		const badCases: Array<Record<string, string>> = [
			{ mechanism: "eventfd", placement: "same_cpu" },
			{ mechanism: "pipe", placement: "smt_siblings" },
			{ mechanism: "", placement: "same_cpu" },
			{ mechanism: "futex", placement: "one_cpu" },
		];
		for (const params of badCases) {
			const ran = run([BIN], params);
			expect(ran.status, `expected exit 2 for ${JSON.stringify(params)}`).toBe(2);
			expect(ran.events.map((e) => e.event)).toEqual(["started"]);
			expect(ran.stderr).toContain("usage error:");
		}
	});
});
