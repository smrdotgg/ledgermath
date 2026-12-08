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
const DIR = join(ROOT, "benchmarks", "memory_latency");
const BIN = join(DIR, "build", "static", "memory_latency");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(join(tmpdir(), "memory-latency-test-"));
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

function medianNsPerRep(events: Array<Record<string, any>>): number {
	const starts = new Map<number, { t: number; repetitions: number }>();
	const values: number[] = [];
	for (const ev of events) {
		if (ev.event === "sample_started" && ev.warmup === false) {
			starts.set(ev.sample as number, { t: ev.t as number, repetitions: ev.repetitions as number });
		} else if (ev.event === "sample_ended") {
			const start = starts.get(ev.sample as number);
			if (start !== undefined) values.push(((ev.t as number) - start.t) / start.repetitions);
		}
	}
	expect(values.length).toBeGreaterThan(0);
	return median(values);
}

beforeAll(() => {
	const builtStatic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (builtStatic.status !== 0) throw new Error(`memory_latency static did not build:\n${builtStatic.stdout}${builtStatic.stderr}`);
	if (builtStatic.stderr.trim() !== "") throw new Error(`memory_latency static emitted compiler warnings:\n${builtStatic.stderr}`);

	const builtDynamic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=dynamic"], { encoding: "utf8" });
	if (builtDynamic.status !== 0) throw new Error(`memory_latency dynamic did not build:\n${builtDynamic.stdout}${builtDynamic.stderr}`);
	if (builtDynamic.stderr.trim() !== "") throw new Error(`memory_latency dynamic emitted compiler warnings:\n${builtDynamic.stderr}`);
}, RUN_TIMEOUT_MS);

describe("memory_latency", () => {
	test("Makefile exposes compiler and resolved targets", () => {
		for (const target of ["compiler", "resolved"]) {
			const res = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, target], { encoding: "utf8" });
			expect(res.status, res.stderr).toBe(0);
			expect(res.stdout.trim().length).toBeGreaterThan(0);
		}
	});

	test("schedule.json schedules all 5 hierarchy levels across the 6 targets", () => {
		const schedule = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as {
			benchmarks: Array<{ name: string; samples: number; instance_types?: string[]; params: Array<Record<string, unknown>> }>;
		};
		const entries = schedule.benchmarks.filter((e) => e.name === "memory_latency");
		expect(entries).toHaveLength(1);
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
			{ size_bytes: 16384, hugepage: "default" },
			{ size_bytes: 524288, hugepage: "default" },
			{ size_bytes: 16777216, hugepage: "default" },
			{ size_bytes: 1073741824, hugepage: "always" },
			{ size_bytes: 1073741824, hugepage: "never" },
		]);
	});

	test("default --quick finishes fast, verifies full Sattolo cycle, and passes check-events.py --quick", () => {
		const ran = run([BIN], {}, ["--quick"], "3");
		expect(ran.status, ran.stderr).toBe(0);
		expect(ran.elapsedMs).toBeLessThan(5_000);

		const obs = observedOf(ran);
		expect(obs.working_set_bytes).toBe(65536);
		expect(obs.stride_bytes).toBe(64);
		expect(obs.nodes).toBe(1024);
		expect(obs.cycle_verified).toBe(true);
		expect(obs.hugepage_mode).toBe("default");
		expect(obs.madvise_status).toBe("skipped");
		expect(typeof obs.smaps_readable).toBe("boolean");
		expect(typeof obs.cpu).toBe("number");
		expect(obs.repetitions_per_sample).toBeGreaterThanOrEqual(4096);
		expect(obs.bytes_per_repetition).toBeUndefined();
		expect(checksumOf(ran)).toMatch(/^0x[0-9a-f]{16}$/);

		const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "3"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	}, RUN_TIMEOUT_MS);

	test("all three hugepage modes (default, always, never) apply advisory, inspect smaps, and produce monotonic L1 < L2 < large-working-set latency", () => {
		const l1 = run([BIN], { size_bytes: "16384", hugepage: "default" }, ["--quick"], "3");
		const l2 = run([BIN], { size_bytes: "524288", hugepage: "default" }, ["--quick"], "3");
		const bigAlways = run([BIN], { size_bytes: String(64 * 1024 * 1024), hugepage: "always" }, ["--quick"], "3");
		const bigNever = run([BIN], { size_bytes: String(64 * 1024 * 1024), hugepage: "never" }, ["--quick"], "3");

		for (const ran of [l1, l2, bigAlways, bigNever]) {
			expect(ran.status, ran.stderr).toBe(0);
			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "3"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}

		expect(observedOf(l1).madvise_status).toBe("skipped");
		expect(observedOf(bigAlways).hugepage_mode).toBe("always");
		expect(observedOf(bigAlways).madvise_status).toBe("applied");
		expect(observedOf(bigNever).hugepage_mode).toBe("never");
		expect(observedOf(bigNever).madvise_status).toBe("applied");
		if (observedOf(bigAlways).smaps_readable) {
			expect(observedOf(bigAlways).smaps_vm_flag).toBe("hg");
			expect(typeof observedOf(bigAlways).anon_huge_pages_bytes).toBe("number");
			expect(observedOf(bigAlways).anon_huge_pages_bytes as number).toBeLessThanOrEqual(observedOf(bigAlways).working_set_bytes as number);
		}
		if (observedOf(bigNever).smaps_readable) {
			expect(observedOf(bigNever).smaps_vm_flag).toBe("nh");
			expect(observedOf(bigNever).anon_huge_pages_bytes).toBe(0);
		}

		// Check positive finite latency and expected hierarchy ordering (L1 < L2 < 64 MiB).
		const nsL1 = medianNsPerRep(l1.events);
		const nsL2 = medianNsPerRep(l2.events);
		const nsBig = medianNsPerRep(bigAlways.events);
		expect(nsL1).toBeGreaterThan(0.2);
		expect(nsL1).toBeLessThan(10);
		expect(nsL2).toBeGreaterThan(nsL1);
		expect(nsBig).toBeGreaterThan(nsL2);
	}, RUN_TIMEOUT_MS);

	test("non-quick stream summarizes cleanly under runs_v1 and classifies as single-threaded per-operation in economics_v1", () => {
		const ran = run([BIN], { size_bytes: "16384", hugepage: "default" }, [], "2");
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
		expect(ns).toBeGreaterThan(0);

		const profile = profileOf("memory_latency", { size_bytes: 16384, hugepage: "default" }, null);
		expect(profile.single_threaded_cpu).toBe(true);
		expect(profile.per_operation).toBe(true);
		expect(profile.bandwidth).toBe(false);
		expect(profile.operations_per_repetition).toBe(1);
	}, RUN_TIMEOUT_MS);

	test("refuses invalid parameters with exit 2 after started alone", () => {
		const badCases: Array<Record<string, string>> = [
			{ size_bytes: "0", hugepage: "default" },
			{ size_bytes: "2048", hugepage: "default" },
			{ size_bytes: "4100", hugepage: "default" },
			{ size_bytes: "16384", hugepage: "madvise" },
			{ size_bytes: "16384", hugepage: "" },
		];
		for (const params of badCases) {
			const ran = run([BIN], params);
			expect(ran.status, `expected exit 2 for ${JSON.stringify(params)}`).toBe(2);
			expect(ran.events.map((e) => e.event)).toEqual(["started"]);
			expect(ran.stderr).toContain("usage error:");
		}
	});
});

const onPath = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
const CROSS_CC = process.env.LM_AARCH64_CC ?? (onPath("aarch64-linux-gnu-gcc") ? "aarch64-linux-gnu-gcc" : null);
const QEMU = process.env.LM_AARCH64_QEMU ?? ["qemu-aarch64-static", "qemu-aarch64"].find(onPath) ?? null;

describe.if(CROSS_CC !== null && QEMU !== null)("memory_latency on arm64, under qemu", () => {
	const armBin = join(scratch, "memory_latency-aarch64");
	beforeAll(() => {
		const built = spawnSync(
			CROSS_CC as string,
			[
				"-O3",
				"-std=c11",
				"-Wall",
				"-Wextra",
				"-Werror",
				"-D_GNU_SOURCE",
				"-static",
				"-I",
				HARNESS,
				"-o",
				armBin,
				join(DIR, "memory_latency.c"),
				join(HARNESS, "lm.c"),
				join(HARNESS, "lm_event.c"),
				join(HARNESS, "lm_fixed.c"),
				"-pthread",
			],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`memory_latency did not cross-compile for aarch64:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	test("runs cleanly under qemu-aarch64 and passes check-events.py", () => {
		const ran = run([QEMU as string, "-cpu", "max", armBin], { size_bytes: "16384", hugepage: "default" }, ["--quick"], "2");
		expect(ran.status, ran.stderr).toBe(0);
		expect(observedOf(ran).cycle_verified).toBe(true);
		const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "2"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	}, RUN_TIMEOUT_MS);
});
