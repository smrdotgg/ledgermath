import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

// benchmarks/harness/c/lm_progress.h, the progress points inside one large
// transfer, through tests/transfer-progress/progress_driver.c, built here
// with this machine's compiler and the harness's own writers (lm_lines.c,
// lm_event.c). What the benchmarks write with it is checked end to end in
// tests/http-get.test.ts, tests/http-put.test.ts, tests/s3-benchmarks.test.ts
// and tests/net-and-ec2-benchmarks.test.ts.

const ROOT = join(import.meta.dir, "..");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const scratch = mkdtempSync(join(tmpdir(), "transfer-progress-test-"));
const DRIVER = join(scratch, "progress_driver");
const MiB = 1024 * 1024;

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeAll(() => {
	const built = spawnSync(
		"cc",
		["-O2", "-std=c11", "-Wall", "-Wextra", "-Werror", "-D_GNU_SOURCE", "-I", HARNESS, "-o", DRIVER, join(import.meta.dir, "transfer-progress", "progress_driver.c"), ...["lm.c", "lm_lines.c", "lm_event.c"].map((file) => join(HARNESS, file)), "-lm"],
		{ encoding: "utf8" },
	);
	if (built.status !== 0) throw new Error(`the progress driver did not build:\n${built.stderr}`);
});

type Line = Record<string, unknown> & { event: string; t: number };
type Progress = { step_bytes: number; anchor: string; points: Array<[number, number]> };
type Result = { next: number; count: number; on: boolean; progress: Progress };

function drive(...args: Array<string | number>): Line[] {
	const done = spawnSync(DRIVER, args.map(String), { encoding: "utf8" });
	if (done.status !== 0) throw new Error(`progress_driver ${args.join(" ")} exited ${done.status}:\n${done.stderr}`);
	return done.stdout
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Line);
}

/** Both writers' output for one run: they must say the same. */
function progressOf(...args: Array<string | number>): Result {
	const [lines, event] = drive(...args);
	if (lines === undefined || event === undefined) throw new Error("two lines expected");
	const progress = lines.progress as Progress;
	expect({ step_bytes: event.step_bytes, anchor: event.anchor, points: event.points }).toEqual(progress);
	expect(progress.anchor).toBe("test_anchor");
	return { next: lines.next as number, count: lines.count as number, on: lines.on as boolean, progress };
}

const bytesOf = (r: Result): number[] => r.progress.points.map(([, bytes]) => bytes);

/** Points in order of time, none before the anchor. */
function expectOrdered(r: Result): void {
	let previous = 0;
	for (const [ns] of r.progress.points) {
		expect(ns).toBeGreaterThanOrEqual(previous);
		previous = ns;
	}
}

describe("lm_progress.h: the step", () => {
	test("0 under 1 MiB; 1 MiB to 64 MiB; then the least power-of-two MiB that keeps the points at 64 or fewer", () => {
		const totals = [0, 1, 4096, MiB - 1, MiB, 16 * MiB, 64 * MiB, 64 * MiB + 1, 65 * MiB, 128 * MiB, 128 * MiB + 1, 256 * MiB, 1024 * MiB];
		const [line] = drive("steps", ...totals);
		// 64 MiB + 1 still has 64 whole steps of 1 MiB (its last byte is past the last point); 65 MiB has 65.
		expect(line?.steps).toEqual([0, 0, 0, 0, MiB, MiB, MiB, MiB, 2 * MiB, 2 * MiB, 2 * MiB, 4 * MiB, 16 * MiB]);
		// Never more than 64 points, whatever the size.
		for (const total of [MiB, 63 * MiB + 5, 64 * MiB, 64 * MiB + 1, 100 * MiB, 2 ** 30, 2 ** 40]) {
			const [l] = drive("steps", total);
			const step = (l?.steps as number[])[0] as number;
			expect(Math.floor(total / step)).toBeLessThanOrEqual(64);
			// And the least such step: half of it (when it is over 1 MiB) would take more than 64.
			if (step > MiB) expect(Math.floor(total / (step / 2))).toBeGreaterThan(64);
		}
	});
});

describe("lm_progress.h: the points", () => {
	test("a transfer under 1 MiB is off: no point, whatever its byte counts", () => {
		const r = progressOf("run", MiB - 1, 4096, MiB - 1, MiB, 2 * MiB);
		expect(r).toMatchObject({ on: false, next: 0, count: 0, progress: { step_bytes: 0, points: [] } });
	});

	test("a struct of zero bytes, never initialised, is off too", () => {
		const r = progressOf("zero", MiB, 2 * MiB, 64 * MiB);
		expect(r).toMatchObject({ on: false, next: 0, count: 0, progress: { step_bytes: 0, points: [] } });
	});

	test("exactly 1 MiB in one read: one point, at 1 MiB", () => {
		const r = progressOf("run", MiB, MiB);
		expect(r.on).toBe(true);
		expect(bytesOf(r)).toEqual([MiB]);
		expect(r.next).toBe(2 * MiB);
	});

	test("16 MiB read 64 KiB at a time: 16 points, at each MiB", () => {
		const counts = Array.from({ length: 256 }, (_, i) => (i + 1) * 65536);
		const r = progressOf("run", 16 * MiB, ...counts);
		expect(r.progress.step_bytes).toBe(MiB);
		expect(bytesOf(r)).toEqual(Array.from({ length: 16 }, (_, i) => (i + 1) * MiB));
		expectOrdered(r);
	});

	test("reads that do not align: each point holds the count it was taken at, and one read across two steps takes one point", () => {
		// 1000000 is short of 1 MiB; 2500000 crosses 1 MiB and 2 MiB; 3200000 crosses 3 MiB; 3300000 crosses nothing.
		const r = progressOf("run", 16 * MiB, 1000000, 2500000, 3200000, 3300000, 5 * MiB - 1, 5 * MiB + 7);
		expect(bytesOf(r)).toEqual([2500000, 3200000, 5 * MiB - 1, 5 * MiB + 7]);
		expect(r.next).toBe(6 * MiB);
		expectOrdered(r);
	});

	test("reads of zero bytes (the same count again) take no second point", () => {
		const r = progressOf("run", 4 * MiB, MiB, MiB, MiB, 2 * MiB - 1, 2 * MiB - 1, 2 * MiB, 2 * MiB);
		expect(bytesOf(r)).toEqual([MiB, 2 * MiB]);
	});

	test("a transfer cut off part way keeps the points it reached", () => {
		const counts = Array.from({ length: 152 }, (_, i) => (i + 1) * 65536); // 9.5 MiB of 16
		const r = progressOf("run", 16 * MiB, ...counts);
		expect(bytesOf(r)).toEqual(Array.from({ length: 9 }, (_, i) => (i + 1) * MiB));
		expect(r.next).toBe(10 * MiB);
	});

	test("over 64 MiB the step doubles: 100 MiB in 1 MiB writes gives 50 points, every 2 MiB", () => {
		const counts = Array.from({ length: 100 }, (_, i) => (i + 1) * MiB);
		const r = progressOf("run", 100 * MiB, ...counts);
		expect(r.progress.step_bytes).toBe(2 * MiB);
		expect(bytesOf(r)).toEqual(Array.from({ length: 50 }, (_, i) => (i + 1) * 2 * MiB));
	});

	test("the array never overflows: past its 64th point nothing more is taken", () => {
		const counts = Array.from({ length: 80 }, (_, i) => (i + 1) * MiB); // more bytes than announced
		const r = progressOf("run", 64 * MiB, ...counts);
		expect(r.count).toBe(64);
		expect(bytesOf(r)).toEqual(Array.from({ length: 64 }, (_, i) => (i + 1) * MiB));
		expect(r.next).toBe(0);
	});

	test("take_at: exact times, ns from the anchor, the next point at the step's next multiple above the count", () => {
		const r = progressOf("take", 8 * MiB, `${MiB}@1000`, `${3 * MiB + 5}@2500`, `${4 * MiB}@2600`);
		expect(r.progress.points).toEqual([
			[1000, MiB],
			[2500, 3 * MiB + 5],
			[2600, 4 * MiB],
		]);
		expect(r.next).toBe(5 * MiB);
	});
});

describe("lm_progress.h: who uses it", () => {
	const sources = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return entry.name === "build" || entry.name === "vendor" ? [] : sources(path);
			return entry.name.endsWith(".c") ? [path] : [];
		});

	test("every benchmark that includes lm_progress.h lists it among its Makefile's headers", () => {
		const users = sources(join(ROOT, "benchmarks")).filter((path) => readFileSync(path, "utf8").includes('#include "lm_progress.h"'));
		expect(users.map((path) => relative(ROOT, path)).sort()).toEqual([
			"benchmarks/http_get/http_get.c",
			"benchmarks/http_put/http_put.c",
			"benchmarks/net_throughput/net_throughput.c",
			"benchmarks/s3_throughput/s3_throughput.c",
		]);
		for (const user of users) {
			const makefile = readFileSync(join(user, "..", "Makefile"), "utf8");
			expect({ benchmark: relative(ROOT, user), lists: makefile.includes("$(HARNESS)/lm_progress.h") }).toEqual({ benchmark: relative(ROOT, user), lists: true });
		}
	});
});
