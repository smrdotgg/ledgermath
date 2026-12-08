import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { profileOf } from "../methods/economics/v1/ratios";
import { readStream } from "../methods/run";
import { summarizeStream } from "../methods/runs/v1/facts";
import { median } from "../methods/runs/v1/numbers";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "memory_stream");
const BIN = join(DIR, "build", "static", "memory_stream");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(join(tmpdir(), "memory-stream-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>>; elapsedMs: number };

function run(command: string[], params: Record<string, string>, extraArgs: string[] = ["--quick"], samples = "1"): Ran {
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

const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((event) => event.event === "observed").map((event) => event.values)) as Record<string, unknown>;
const checksumOf = (ran: Ran) => ran.events.find((event) => event.event === "verified")?.checksum as string | undefined;

const allowedCpus = () => Number(spawnSync("nproc", [], { encoding: "utf8" }).stdout.trim());
const HAS_TASKSET = spawnSync("sh", ["-c", "command -v taskset"]).status === 0;

beforeAll(() => {
	const builtStatic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (builtStatic.status !== 0) throw new Error(`memory_stream static did not build:\n${builtStatic.stdout}${builtStatic.stderr}`);
	if (builtStatic.stderr.trim() !== "") throw new Error(`memory_stream static emitted compiler warnings:\n${builtStatic.stderr}`);

	const builtDynamic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=dynamic"], { encoding: "utf8" });
	if (builtDynamic.status !== 0) throw new Error(`memory_stream dynamic did not build:\n${builtDynamic.stdout}${builtDynamic.stderr}`);
	if (builtDynamic.stderr.trim() !== "") throw new Error(`memory_stream dynamic emitted compiler warnings:\n${builtDynamic.stderr}`);
}, RUN_TIMEOUT_MS);

describe("memory_stream", () => {
	test("default --quick finishes quickly and passes check-events.py --quick", () => {
		const ran = run([BIN], {}, ["--quick"], "3");
		expect(ran.status, ran.stderr).toBe(0);
		expect(ran.elapsedMs).toBeLessThan(5_000);
		const obs = observedOf(ran);
		expect(obs.array_bytes).toBe(8_388_608);
		expect(obs.bytes_per_repetition).toBe(3 * 8_388_608);
		expect(obs.kernel_taken).toBe("triad");
		expect(obs.numa_mode).toBe("local");
		expect(obs.threads_used).toBe(allowedCpus());
		expect(obs.numa_nodes).toBeGreaterThanOrEqual(1);
		expect(checksumOf(ran)).toMatch(/^0x[0-9a-f]{16}$/);
		const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	}, RUN_TIMEOUT_MS);

	for (const kernel of ["triad", "copy"] as const) {
		for (const threads of ["1", "all"] as const) {
			test(`${kernel}, threads=${threads}, numa=local: exact McCalpin STREAM byte accounting and valid event stream`, () => {
				const arrayBytes = 64 * 4099; // prime line count so thread slicing exercises remainder distribution
				const factor = kernel === "triad" ? 3 : 2;
				const ran = run([BIN], { array_bytes: String(arrayBytes), kernel, threads, numa: "local" }, ["--quick"], "2");
				expect(ran.status, ran.stderr).toBe(0);

				const obs = observedOf(ran);
				expect(obs.array_bytes).toBe(arrayBytes);
				expect(obs.bytes_per_repetition).toBe(factor * arrayBytes);
				expect(obs.kernel_taken).toBe(kernel);
				expect(obs.threads_used).toBe(threads === "1" ? 1 : allowedCpus());
				expect(obs.numa_mode).toBe("local");
				expect(typeof obs.requested_mem_numa_node).toBe("string");
				expect(typeof obs.numa_bound).toBe("boolean");
				if (obs.numa_bound) {
					expect(obs.mem_numa_node).toBe(obs.requested_mem_numa_node);
				} else {
					expect(obs.mem_numa_node).toBeUndefined();
				}
				expect(checksumOf(ran)).toMatch(/^0x[0-9a-f]{16}$/);

				const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
				expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
			}, RUN_TIMEOUT_MS);
		}
	}

	test("non-quick stream summarizes cleanly under runs_v1 with finite bandwidth and economics_v1 bandwidth profile", () => {
		const arrayBytes = 1_048_576; // 1 MiB per array (3 MiB total)
		const ran = run([BIN], { array_bytes: String(arrayBytes), kernel: "triad", threads: "all", numa: "local" }, [], "1");
		expect(ran.status, ran.stderr).toBe(0);

		const checked = spawnSync("python3", [CHECK_EVENTS, "--samples", "1"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);

		const summary = summarizeStream(readStream(Buffer.from(ran.stdout, "utf8")));
		expect(summary.problems).toEqual([]);
		expect(summary.counted).toBe(1);
		expect(summary.bytesPerRepetition).toBe(3 * arrayBytes);
		expect(summary.samples).not.toBeInstanceOf(Error);
		if (summary.samples instanceof Error) throw summary.samples;
		const nsPerRep = median(summary.samples.map((s) => s.ns_per_repetition));
		const bytesPerSec = ((summary.bytesPerRepetition as number) * 1e9) / nsPerRep;
		expect(Number.isFinite(bytesPerSec)).toBe(true);
		expect(bytesPerSec).toBeGreaterThan(0);

		const profile = profileOf("memory_stream", { array_bytes: arrayBytes, kernel: "triad", threads: "all", numa: "local" }, null);
		expect(profile.bandwidth).toBe(true);
	}, RUN_TIMEOUT_MS);

	test.if(HAS_TASKSET && allowedCpus() >= 3)("on three allowed CPUs via taskset, threads=all uses 3 threads across uneven line slices", () => {
		const allowed = spawnSync("python3", ["-c", "import os; print(','.join(map(str, sorted(os.sched_getaffinity(0))[:3])))"], { encoding: "utf8" }).stdout.trim();
		const arrayBytes = 64 * 1001;
		const ran = run(["taskset", "-c", allowed, BIN], { array_bytes: String(arrayBytes), kernel: "triad", threads: "all", numa: "local" });
		expect(ran.status, ran.stderr).toBe(0);
		expect(observedOf(ran).threads_used).toBe(3);
		expect(observedOf(ran).bytes_per_repetition).toBe(3 * arrayBytes);
	}, RUN_TIMEOUT_MS);

	test("numa=remote cleanly reports single-NUMA refusal (exit 2) or runs cross-node on multi-NUMA hosts", () => {
		const local = run([BIN], { array_bytes: "65536", kernel: "triad", threads: "1", numa: "local" });
		expect(local.status, local.stderr).toBe(0);
		const numaNodes = Number(observedOf(local).numa_nodes);

		const remote = run([BIN], { array_bytes: "65536", kernel: "triad", threads: "1", numa: "remote" });
		if (numaNodes < 2) {
			expect(remote.status).toBe(2);
			expect(observedOf(remote)).toEqual({ numa_nodes: numaNodes, numa_mode: "remote", numa_remote_supported: 0 });
			expect(remote.stderr).toContain("requires at least 2 NUMA nodes");
		} else {
			expect(remote.status, remote.stderr).toBe(0);
			const obs = observedOf(remote);
			expect(obs.numa_mode).toBe("remote");
			expect(typeof obs.numa_bound).toBe("boolean");
			expect(obs.exec_numa_node).not.toBe(obs.requested_mem_numa_node);
			if (obs.numa_bound) {
				expect(obs.mem_numa_node).toBe(obs.requested_mem_numa_node);
			} else {
				expect(obs.mem_numa_node).toBeUndefined();
			}
		}
	}, RUN_TIMEOUT_MS);

	test("refuses invalid parameters with exit 2 after started alone", () => {
		const cpus = allowedCpus();
		const badCases: Array<Record<string, string>> = [
			{ array_bytes: "0", kernel: "triad", threads: "1", numa: "local" },
			{ array_bytes: "100", kernel: "triad", threads: "1", numa: "local" },
			{ array_bytes: "65536", kernel: "scale", threads: "1", numa: "local" },
			{ array_bytes: "65536", kernel: "triad", threads: "2", numa: "local" },
			{ array_bytes: "65536", kernel: "triad", threads: "1", numa: "interleave" },
		];
		if (cpus > 1) {
			badCases.push({ array_bytes: String(64 * (cpus - 1)), kernel: "triad", threads: "all", numa: "local" });
		}
		for (const params of badCases) {
			const ran = run([BIN], params);
			expect(ran.status, `expected exit 2 for ${JSON.stringify(params)}`).toBe(2);
			expect(ran.events.map((event) => event.event)).toEqual(["started"]);
		}
	}, RUN_TIMEOUT_MS);
});

const onPath = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
const CROSS_CC = process.env.LM_AARCH64_CC ?? (onPath("aarch64-linux-gnu-gcc") ? "aarch64-linux-gnu-gcc" : null);
const QEMU = process.env.LM_AARCH64_QEMU ?? ["qemu-aarch64-static", "qemu-aarch64"].find(onPath) ?? null;

describe.if(CROSS_CC !== null && QEMU !== null)("memory_stream on arm64, under qemu", () => {
	const armBin = join(scratch, "memory_stream-aarch64");
	beforeAll(() => {
		const built = spawnSync(
			CROSS_CC as string,
			["-O3", "-std=c11", "-Wall", "-Wextra", "-Werror", "-D_GNU_SOURCE", "-static", "-I", HARNESS, "-o", armBin, join(DIR, "memory_stream.c"), join(HARNESS, "lm.c"), join(HARNESS, "lm_event.c"), "-pthread"],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`memory_stream did not cross-compile for aarch64:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	for (const kernel of ["triad", "copy"] as const) {
		test(`${kernel}, threads=all under qemu-aarch64`, () => {
			const arrayBytes = 64 * 1024;
			const ran = run([QEMU as string, "-cpu", "max", armBin], { array_bytes: String(arrayBytes), kernel, threads: "all", numa: "local" });
			expect(ran.status, ran.stderr).toBe(0);
			expect(observedOf(ran).bytes_per_repetition).toBe((kernel === "triad" ? 3 : 2) * arrayBytes);
		}, RUN_TIMEOUT_MS);
	}
});
