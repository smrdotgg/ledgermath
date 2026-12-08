import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "sort");
const BIN = join(DIR, "build", "static", "sort");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>> };

function run(command: string[], params: Record<string, string>): Ran {
	const [file, ...prefix] = command as [string, ...string[]];
	const env: Record<string, string | undefined> = { ...process.env, LM_SAMPLES: "1" };
	for (const key of Object.keys(env)) {
		if (key.startsWith("LM_PARAM_")) delete env[key];
	}
	for (const [key, value] of Object.entries(params)) {
		env[`LM_PARAM_${key.toUpperCase()}`] = value;
	}
	const done = spawnSync(file, [...prefix, "--quick"], {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		env,
	});
	const events = done.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, any>);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events };
}

const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((event) => event.event === "observed").map((event) => event.values)) as Record<string, unknown>;
const checksumOf = (ran: Ran) => ran.events.find((event) => event.event === "verified")?.checksum as string | undefined;

const allowedCpus = () => Number(spawnSync("nproc", [], { encoding: "utf8" }).stdout.trim());
const HAS_TASKSET = spawnSync("sh", ["-c", "command -v taskset"]).status === 0;

beforeAll(() => {
	const builtStatic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
	if (builtStatic.status !== 0) throw new Error(`sort static did not build:\n${builtStatic.stdout}${builtStatic.stderr}`);
	if (builtStatic.stderr.trim() !== "") throw new Error(`sort static emitted compiler warnings:\n${builtStatic.stderr}`);

	const builtDynamic = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=dynamic"], { encoding: "utf8" });
	if (builtDynamic.status !== 0) throw new Error(`sort dynamic did not build:\n${builtDynamic.stdout}${builtDynamic.stderr}`);
	if (builtDynamic.stderr.trim() !== "") throw new Error(`sort dynamic emitted compiler warnings:\n${builtDynamic.stderr}`);
}, RUN_TIMEOUT_MS);

describe("sort single-threaded and parallel modes", () => {
	test("unset LM_PARAM_THREADS, threads=1, and threads=all produce identical checksums and valid event streams", () => {
		const sizeBytes = String(8 * 32_771); // prime key count
		const omitted = run([BIN], { size_bytes: sizeBytes });
		const one = run([BIN], { size_bytes: sizeBytes, threads: "1" });
		const all = run([BIN], { size_bytes: sizeBytes, threads: "all" });

		for (const ran of [omitted, one, all]) {
			expect(ran.status, ran.stderr).toBe(0);
			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}

		const firstCpu = Number(spawnSync("python3", ["-c", "import os; print(sorted(os.sched_getaffinity(0))[0])"], { encoding: "utf8" }).stdout.trim());
		expect(observedOf(omitted)).toEqual({ bytes_per_repetition: Number(sizeBytes), threads_used: 1, pinned_cpu: firstCpu });
		expect(observedOf(one)).toEqual({ bytes_per_repetition: Number(sizeBytes), threads_used: 1, pinned_cpu: firstCpu });
		expect(observedOf(all)).toEqual({ bytes_per_repetition: Number(sizeBytes), threads_used: allowedCpus() });

		expect(checksumOf(omitted)).toMatch(/^0x[0-9a-f]{16}$/);
		expect(checksumOf(one)).toBe(checksumOf(omitted));
		expect(checksumOf(all)).toBe(checksumOf(omitted));
	}, RUN_TIMEOUT_MS);

	test.if(HAS_TASKSET && allowedCpus() >= 3)("on three allowed CPUs, parallel sort matches single-threaded checksum on uneven slices", () => {
		const allowed = spawnSync("python3", ["-c", "import os; print(','.join(map(str, sorted(os.sched_getaffinity(0))[:3])))"], { encoding: "utf8" }).stdout.trim();
		const sizeBytes = String(8 * 10_007);
		const one = run([BIN], { size_bytes: sizeBytes, threads: "1" });
		const three = run(["taskset", "-c", allowed, BIN], { size_bytes: sizeBytes, threads: "all" });
		expect(one.status, one.stderr).toBe(0);
		expect(three.status, three.stderr).toBe(0);
		expect(observedOf(three)).toEqual({ bytes_per_repetition: Number(sizeBytes), threads_used: 3 });
		expect(checksumOf(three)).toBe(checksumOf(one));
	}, RUN_TIMEOUT_MS);

	test.if(HAS_TASKSET)("on one allowed CPU with threads=all, parallel sort still matches threads=1", () => {
		const allowed = spawnSync("python3", ["-c", "import os; print(sorted(os.sched_getaffinity(0))[0])"], { encoding: "utf8" }).stdout.trim();
		const sizeBytes = String(8 * 4_099);
		const one = run([BIN], { size_bytes: sizeBytes, threads: "1" });
		const allOne = run(["taskset", "-c", allowed, BIN], { size_bytes: sizeBytes, threads: "all" });
		expect(one.status, one.stderr).toBe(0);
		expect(allOne.status, allOne.stderr).toBe(0);
		expect(observedOf(allOne)).toEqual({ bytes_per_repetition: Number(sizeBytes), threads_used: 1 });
		expect(checksumOf(allOne)).toBe(checksumOf(one));
	}, RUN_TIMEOUT_MS);

	test("refuses invalid size_bytes and threads with exit 2 after started alone", () => {
		const cpus = allowedCpus();
		const badCases: Array<Record<string, string>> = [
			{ size_bytes: "0" },
			{ size_bytes: "12" },
			{ size_bytes: "65536", threads: "2" },
			{ size_bytes: "65536", threads: "" },
		];
		if (cpus > 1) {
			badCases.push({ size_bytes: String(8 * (cpus - 1)), threads: "all" });
		}
		for (const params of badCases) {
			const ran = run([BIN], params);
			expect(ran.status, `expected exit 2 for ${JSON.stringify(params)}`).toBe(2);
			expect(ran.events.map((event) => event.event)).toEqual(["started"]);
		}
	}, RUN_TIMEOUT_MS);
});
