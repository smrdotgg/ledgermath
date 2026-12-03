import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// memory_write with threads "all": one pinned worker per allowed CPU, each writing a
// slice of its own, the last slice taking what the division leaves. Its repetition
// covers the whole buffer and returns the sum of every slice's indices, which the
// binary checks before measuring. Run on this machine, under taskset where it is here
// (so a CPU count the division does not divide is tried), and, when an aarch64
// cross-compiler and qemu-user are here, on arm64.

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "memory_write");
const BIN = join(DIR, "build", "static", "memory_write");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

const scratch = mkdtempSync(join(tmpdir(), "memory-write-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>> };

function run(command: string[], params: Record<string, string>): Ran {
	const [file, ...prefix] = command as [string, ...string[]];
	const done = spawnSync(file, [...prefix, "--quick"], {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		env: { ...process.env, LM_SAMPLES: "1", ...Object.fromEntries(Object.entries(params).map(([key, value]) => [`LM_PARAM_${key.toUpperCase()}`, value])) },
	});
	const events = done.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, any>);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events };
}

const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((event) => event.event === "observed").map((event) => event.values)) as Record<string, unknown>;
const checksumOf = (ran: Ran) => ran.events.find((event) => event.event === "verified")?.checksum as string | undefined;

/** sum(0..n-1), as the binary adds it, in 64 bits. */
const sumBelow = (n: bigint) => (n * (n - 1n)) / 2n;
/** What one repetition returns for `elements` split over `threads` slices: each slice's sum of its own indices. */
function expectedChecksum(elements: number, threads: number): string {
	const slice = Math.floor(elements / threads);
	let sum = 0n;
	for (let i = 0; i < threads; i++) sum += sumBelow(BigInt(i + 1 === threads ? elements - i * slice : slice));
	return `0x${(sum & ((1n << 64n) - 1n)).toString(16).padStart(16, "0")}`;
}

const allowedCpus = () => {
	const done = spawnSync("nproc", [], { encoding: "utf8" });
	return Number(done.stdout.trim());
};
const HAS_TASKSET = spawnSync("sh", ["-c", "command -v taskset"]).status === 0;

beforeAll(() => {
	const built = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (built.status !== 0) throw new Error(`memory_write did not build:\n${built.stdout}${built.stderr}`);
}, RUN_TIMEOUT_MS);

describe("memory_write, threads all", () => {
	for (const order of ["sequential", "random"]) {
		test(`${order}: one thread per allowed CPU, the whole buffer, every slice's sum, and a valid --quick stream`, () => {
			const cpus = allowedCpus();
			const elements = 4099; // divides by no CPU count above 1, so the last slice is longer
			const ran = run([BIN], { size_bytes: String(elements * 64), threads: "all", order });
			expect(ran.status, ran.stderr).toBe(0);
			expect(observedOf(ran)).toEqual({ bytes_per_repetition: elements * 64, threads_used: cpus, order_taken: order });
			expect(checksumOf(ran)).toBe(expectedChecksum(elements, cpus));
			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}, RUN_TIMEOUT_MS);
	}

	// taskset can narrow the CPUs this process may use, never widen them: three of those it may use.
	test.if(HAS_TASKSET && allowedCpus() >= 3)("on three allowed CPUs, three slices, the last one longer", () => {
		const elements = 1001;
		const allowed = spawnSync("python3", ["-c", "import os; print(','.join(map(str, sorted(os.sched_getaffinity(0))[:3])))"], { encoding: "utf8" }).stdout.trim();
		const ran = run(["taskset", "-c", allowed, BIN], { size_bytes: String(elements * 64), threads: "all", order: "random" });
		expect(ran.status, ran.stderr).toBe(0);
		expect(observedOf(ran).threads_used).toBe(3);
		expect(checksumOf(ran)).toBe(expectedChecksum(elements, 3));
	}, RUN_TIMEOUT_MS);

	// Two elements a slice, the least it may have: the seed shuffles a slice of two back to front-to-back, so its first two trade places.
	test.if(HAS_TASKSET && allowedCpus() >= 2)("random at the least size_bytes, 256, on two allowed CPUs: two elements a slice, written out of order", () => {
		const allowed = spawnSync("python3", ["-c", "import os; print(','.join(map(str, sorted(os.sched_getaffinity(0))[:2])))"], { encoding: "utf8" }).stdout.trim();
		const ran = run(["taskset", "-c", allowed, BIN], { size_bytes: "256", threads: "all", order: "random" });
		expect(ran.status, ran.stderr).toBe(0);
		expect(observedOf(ran)).toEqual({ bytes_per_repetition: 256, threads_used: 2, order_taken: "random" });
		expect(checksumOf(ran)).toBe(expectedChecksum(4, 2));
	}, RUN_TIMEOUT_MS);

	test("threads 1 still writes on one thread, as its Series always has", () => {
		const ran = run([BIN], { size_bytes: String(1000 * 64), threads: "1", order: "sequential" });
		expect(ran.status, ran.stderr).toBe(0);
		expect(observedOf(ran)).toEqual({ bytes_per_repetition: 64000, threads_used: 1, order_taken: "sequential" });
		expect(checksumOf(ran)).toBe(expectedChecksum(1000, 1));
	}, RUN_TIMEOUT_MS);

	test("refuses a buffer of fewer than two elements a thread, and a thread count other than 1 or all, with exit 2 after `started` alone", () => {
		for (const params of [
			{ size_bytes: String(64 * (2 * allowedCpus() - 1)), threads: "all", order: "random" },
			{ size_bytes: "65536", threads: "4", order: "sequential" },
		]) {
			const ran = run([BIN], params);
			expect(ran.status).toBe(2);
			expect(ran.events.map((event) => event.event)).toEqual(["started"]);
		}
	}, RUN_TIMEOUT_MS);
});

const onPath = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
const CROSS_CC = process.env.LM_AARCH64_CC ?? (onPath("aarch64-linux-gnu-gcc") ? "aarch64-linux-gnu-gcc" : null);
const QEMU = process.env.LM_AARCH64_QEMU ?? ["qemu-aarch64-static", "qemu-aarch64"].find(onPath) ?? null;

describe.if(CROSS_CC !== null && QEMU !== null)("memory_write on arm64, under qemu", () => {
	const armBin = join(scratch, "memory_write-aarch64");
	beforeAll(() => {
		const built = spawnSync(
			CROSS_CC as string,
			["-O3", "-std=c11", "-Wall", "-Wextra", "-Werror", "-D_GNU_SOURCE", "-static", "-I", HARNESS, "-o", armBin, join(DIR, "memory_write.c"), join(HARNESS, "lm.c"), "-pthread"],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`memory_write did not cross-compile for aarch64:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	for (const order of ["sequential", "random"]) {
		test(`${order}, threads all: the whole buffer and every slice's sum`, () => {
			const elements = 4099;
			const ran = run([QEMU as string, "-cpu", "max", armBin], { size_bytes: String(elements * 64), threads: "all", order });
			expect(ran.status, ran.stderr).toBe(0);
			const threads = observedOf(ran).threads_used as number;
			expect(observedOf(ran)).toEqual({ bytes_per_repetition: elements * 64, threads_used: threads, order_taken: order });
			expect(checksumOf(ran)).toBe(expectedChecksum(elements, threads));
		}, RUN_TIMEOUT_MS);
	}
});
