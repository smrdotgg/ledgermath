import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { histogramOf, histogramSummary, readOpHistograms } from "../methods/ops/v1/ops";
import { binLower, binOf, binWidth, SUB_BINS, tallyOf } from "../methods/requests/v1/numbers";
import { checkOpHistogram } from "./op-histogram";

// The disk latency benchmarks and the io_uring pair: each built static, run
// under --quick against a 64 MiB Fixture runner/fixture.c makes, its stream
// held to the event contract (scripts/check-events.py), and its op_histogram
// held to Method `requests` v1's bins. Where a sample is one operation, the
// histogram must be exactly the counted samples' times. The write benchmarks'
// scratch files are made only where nothing has their name. TMPDIR chooses
// where the Fixture goes; it must be a file system that takes O_DIRECT.

const ROOT = join(import.meta.dir, "..");
const BENCHMARKS = ["disk_read_latency", "disk_write_latency", "disk_read_io_uring", "disk_write_io_uring"] as const;
type Name = (typeof BENCHMARKS)[number];
const binary = (name: Name) => join(ROOT, "benchmarks", name, "build", "static", name);
/** Builds and --quick runs take seconds; longer on a loaded machine. */
const RUN_TIMEOUT_MS = 120_000;
const FIXTURE_BYTES = 64 * 1024 * 1024;
const REFUSED = "io_uring is not available here";

const scratch = mkdtempSync(join(tmpdir(), "disk-latency-test-"));
const fixtureDir = join(scratch, "fixture");
const ringTrace = join(scratch, "ring-trace.so");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeAll(() => {
	for (const name of BENCHMARKS) {
		const built = spawnSync("make", ["--no-print-directory", "-s", "-B", "-C", join(ROOT, "benchmarks", name), "BUILD=static"], { encoding: "utf8" });
		if (built.status !== 0) throw new Error(`${name} did not build:\n${built.stdout}${built.stderr}`);
	}
	// The io_uring pair's dynamic builds, for tests/ring-trace.c (LD_PRELOAD does not reach a static binary).
	for (const name of ["disk_read_io_uring", "disk_write_io_uring"]) {
		const built = spawnSync("make", ["--no-print-directory", "-s", "-B", "-C", join(ROOT, "benchmarks", name), "BUILD=dynamic"], { encoding: "utf8" });
		if (built.status !== 0) throw new Error(`${name} (dynamic) did not build:\n${built.stdout}${built.stderr}`);
	}
	const shim = spawnSync("cc", ["-shared", "-fPIC", "-O2", "-o", ringTrace, join(import.meta.dir, "ring-trace.c"), "-ldl"], { encoding: "utf8" });
	if (shim.status !== 0) throw new Error(`tests/ring-trace.c did not build:\n${shim.stderr}`);
	const tool = join(scratch, "fixture-tool");
	const cc = spawnSync("cc", ["-O2", "-I", join(ROOT, "benchmarks", "harness", "c"), "-o", tool, join(ROOT, "runner", "fixture.c")], { encoding: "utf8" });
	if (cc.status !== 0) throw new Error(`runner/fixture.c did not build:\n${cc.stderr}`);
	mkdirSync(fixtureDir);
	const made = spawnSync(tool, [join(fixtureDir, "ledgermath-fixture-v1"), String(FIXTURE_BYTES)], { encoding: "utf8" });
	if (made.status !== 0) throw new Error(`the Fixture was not made:\n${made.stderr}`);
}, 4 * RUN_TIMEOUT_MS);

type Event = Record<string, unknown> & { event: string; t: number };
type Histogram = Event & { metric: string; unit: string; count: number; min_ns: number; max_ns: number; sum_ns: number; overflow?: number; bins: Array<[number, number, number]> };

function run(name: Name, env: Record<string, string>) {
	return spawnSync(binary(name), ["--quick"], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
}

function checkEvents(stdout: string): string {
	const checked = spawnSync("python3", [join(ROOT, "scripts", "check-events.py"), "--quick"], { input: stdout, encoding: "utf8" });
	expect(checked.stderr).toBe("");
	expect(checked.status).toBe(0);
	return checked.stdout;
}

const events = (stdout: string): Event[] => stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as Event);

/** The counted samples' times and repetitions, in order. */
function countedSamples(stream: Event[]): Array<{ ns: number; repetitions: number }> {
	const out: Array<{ ns: number; repetitions: number }> = [];
	let open: Event | null = null;
	for (const e of stream) {
		if (e.event === "sample_started") open = e;
		else if (e.event === "sample_ended" && open !== null) {
			if (open.warmup === false) out.push({ ns: e.t - open.t, repetitions: open.repetitions as number });
			open = null;
		}
	}
	return out;
}

/** The op_histogram of a stream, held to the bins of Method requests v1. */
function histogram(stream: Event[], metric: string): Histogram {
	const found = stream.filter((e) => e.event === "op_histogram") as Histogram[];
	expect(found.length).toBe(1);
	const h = found[0] as Histogram;
	// The harness's one op_histogram (lm_hist.c), as the S3 and network benchmarks emit it.
	checkOpHistogram(h as unknown as Record<string, unknown>);
	expect(h.metric).toBe(metric);
	expect(h.unit).toBe("ns");
	expect(h.sub_bins).toBe(SUB_BINS);
	expect(h.interval).toBe("counted_samples");
	for (const key of ["count", "min_ns", "max_ns", "sum_ns"] as const) expect(Number.isInteger(h[key])).toBe(true);
	expect(h.count).toBeGreaterThan(0);
	expect(h.min_ns).toBeLessThanOrEqual(h.max_ns);
	expect(h.bins.length).toBeGreaterThan(0);
	let total = h.overflow ?? 0;
	let previous = -1;
	for (const [lower, upper, n] of h.bins) {
		const bin = binOf(lower);
		expect(binLower(bin)).toBe(lower);
		expect(upper).toBe(lower + binWidth(bin));
		expect(lower).toBeGreaterThan(previous);
		expect(Number.isInteger(n) && n > 0).toBe(true);
		previous = lower;
		total += n;
	}
	expect(total).toBe(h.count);
	if (!h.overflow) {
		expect(binOf(h.min_ns)).toBe(binOf((h.bins[0] as [number, number, number])[0]));
		expect(binOf(h.max_ns)).toBe(binOf((h.bins[h.bins.length - 1] as [number, number, number])[0]));
	}
	expect(h.sum_ns).toBeGreaterThanOrEqual(h.count * h.min_ns);
	expect(h.sum_ns).toBeLessThanOrEqual(h.count * h.max_ns);
	return h;
}

/** A sample of one operation each: the histogram is exactly the counted samples' times. */
function histogramIsTheSamples(stream: Event[], h: Histogram, samples: number): void {
	const counted = countedSamples(stream);
	expect(counted.length).toBe(samples);
	expect(counted.every((s) => s.repetitions === 1)).toBe(true);
	const times = counted.map((s) => s.ns);
	const tally = tallyOf(times);
	expect(h.count).toBe(samples);
	expect(h.min_ns).toBe(tally.min);
	expect(h.max_ns).toBe(tally.max);
	expect(h.sum_ns).toBe(times.reduce((a, b) => a + b, 0));
	expect(h.bins.map(([lower, , n]) => [binOf(lower), n])).toEqual(tally.bins);
}

function observed(stream: Event[]): Record<string, unknown> {
	return Object.assign({}, ...stream.filter((e) => e.event === "observed").map((e) => e.values as Record<string, unknown>));
}

const custom = (stream: Event[], name: string) => stream.find((e) => e.event === name) as Event;

/** Never an integer `request` on response_ended or request_failed: Method requests v1 would take the Series. */
function claimsNoRequests(stream: Event[]): void {
	expect(stream.filter((e) => (e.event === "response_ended" || e.event === "request_failed") && Number.isInteger(e.request))).toEqual([]);
}

let cases = 0;
function directory(): string {
	const dir = join(scratch, `case-${cases++}`);
	mkdirSync(dir);
	return dir;
}

describe("disk_read_latency", () => {
	test("times one read per counted sample, 32 under --quick, and its histogram is those times", () => {
		const done = run("disk_read_latency", { LM_PARAM_DIR: fixtureDir });
		expect(done.stderr).toBe("");
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const values = observed(stream);
		expect(values.queue_depth).toBe(1);
		expect(values.request_bytes).toBe(4096);
		expect(values.span_bytes).toBe(FIXTURE_BYTES);
		expect(values.span_blocks).toBe(FIXTURE_BYTES / 4096);
		expect(values.bytes_per_repetition).toBe(4096);
		histogramIsTheSamples(stream, histogram(stream, "read_latency"), 32);
		expect(custom(stream, "work").reads).toBe(64 + 32);
		expect(custom(stream, "device_counters")).toBeDefined();
		claimsNoRequests(stream);
	}, RUN_TIMEOUT_MS);

	test("takes LM_SAMPLES counted samples when it is set", () => {
		const done = run("disk_read_latency", { LM_PARAM_DIR: fixtureDir, LM_SAMPLES: "50", LM_PARAM_REQUEST_BYTES: "8192" });
		expect(done.status).toBe(0);
		const stream = events(done.stdout);
		histogramIsTheSamples(stream, histogram(stream, "read_latency"), 50);
	}, RUN_TIMEOUT_MS);

	test("refuses a request that is not a multiple of 512", () => {
		const done = run("disk_read_latency", { LM_PARAM_DIR: fixtureDir, LM_PARAM_REQUEST_BYTES: "1000" });
		expect(done.status).toBe(2);
		expect(done.stdout).not.toContain("sample_started");
	}, RUN_TIMEOUT_MS);

	test("exits 1 when there is no Fixture", () => {
		const done = run("disk_read_latency", { LM_PARAM_DIR: directory() });
		expect(done.status).toBe(1);
		expect(done.stdout).not.toContain("sample_started");
	}, RUN_TIMEOUT_MS);
});

describe("disk_read_io_uring", () => {
	for (const depth of [1, 16]) {
		test(`at queue depth ${depth}: a valid stream whose histogram holds every counted completion`, () => {
			const done = run("disk_read_io_uring", { LM_PARAM_DIR: fixtureDir, LM_PARAM_ACCESS: "random", LM_PARAM_REQUEST_BYTES: "4096", LM_PARAM_QUEUE_DEPTH: String(depth) });
			if (done.status === 2 && done.stderr.includes(REFUSED)) {
				console.warn(`disk_read_io_uring: ${done.stderr.trim()}; not checked here`);
				return;
			}
			expect(done.status).toBe(0);
			checkEvents(done.stdout);
			const stream = events(done.stdout);
			expect(observed(stream).queue_depth).toBe(depth);
			const counted = countedSamples(stream);
			expect(counted.length).toBe(3);
			const h = histogram(stream, "io_uring_read_latency");
			expect(h.count).toBe(counted.reduce((sum, s) => sum + s.repetitions, 0));
			expect(custom(stream, "work").completed).toBe(custom(stream, "work").submitted);
			claimsNoRequests(stream);
		}, RUN_TIMEOUT_MS);
	}

	test("multi-worker (threads=4) random 4 KiB reads produce valid stream and merged histogram", () => {
		const done = run("disk_read_io_uring", {
			LM_PARAM_DIR: fixtureDir,
			LM_PARAM_ACCESS: "random",
			LM_PARAM_REQUEST_BYTES: "4096",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_THREADS: "4",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) {
			console.warn(`disk_read_io_uring: ${done.stderr.trim()}; not checked here`);
			return;
		}
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const values = observed(stream);
		expect(values.threads).toBe(4);
		expect(values.queue_depth).toBe(8);
		expect(values.total_queue_depth).toBe(32);
		expect(values.bytes_per_repetition).toBe(4096);
		const counted = countedSamples(stream);
		expect(counted.length).toBe(3);
		const allSamples = stream.filter((e) => e.event === "sample_started");
		const totalReps = allSamples.reduce((sum, e) => sum + (e.repetitions as number), 0);
		const h = histogram(stream, "io_uring_read_latency");
		expect(h.count).toBe(counted.reduce((sum, s) => sum + s.repetitions, 0));
		const work = custom(stream, "work");
		expect(work.completed).toBe(work.submitted);
		expect(work.completed_during_measuring).toBe(totalReps);
		expect(work.in_flight_after_measuring).toBe(32);
		expect(work.bytes_read).toBe((work.completed as number) * 4096);
		claimsNoRequests(stream);
	}, RUN_TIMEOUT_MS);

	test("multi-worker sequential 256 KiB reads with warmup_ms and workload=seq_read", () => {
		const done = run("disk_read_io_uring", {
			LM_PARAM_DIR: fixtureDir,
			LM_PARAM_ACCESS: "sequential",
			LM_PARAM_WORKLOAD: "seq_read",
			LM_PARAM_REQUEST_BYTES: "262144",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_THREADS: "4",
			LM_PARAM_WARMUP_MS: "50",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) return;
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const values = observed(stream);
		expect(values.access).toBe("sequential");
		expect(values.workload).toBe("seq_read");
		expect(values.threads).toBe(4);
		expect(values.request_bytes).toBe(262144);
		expect(values.bytes_per_repetition).toBe(262144);
		expect(values.warmup_ms).toBe(50);
		const work = custom(stream, "work");
		expect(work.completed).toBe(work.submitted);
		expect(work.warmup_completed as number).toBeGreaterThan(0);
		const h = histogram(stream, "io_uring_read_latency");
		expect(h.count).toBe(countedSamples(stream).reduce((sum, s) => sum + s.repetitions, 0));
	}, RUN_TIMEOUT_MS);

	test("fails cleanly when requested span_bytes exceeds the Fixture file size", () => {
		const smallDir = directory();
		const tool = join(scratch, "fixture-tool");
		const made = spawnSync(tool, [join(smallDir, "ledgermath-fixture-v1"), String(4 * 1024 * 1024)], { encoding: "utf8" });
		expect(made.status).toBe(0);
		const done = run("disk_read_io_uring", {
			LM_PARAM_DIR: smallDir,
			LM_PARAM_ACCESS: "random",
			LM_PARAM_REQUEST_BYTES: "4096",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_SPAN_BYTES: String(8 * 1024 * 1024),
		});
		expect(done.status).toBe(1);
		expect(done.stderr).toContain("exceeds Fixture size");
		expect(done.stdout).not.toContain("sample_started");
	}, RUN_TIMEOUT_MS);

	test("refuses invalid threads, mismatched workload, or span smaller than threads * queue_depth requests", () => {
		expect(run("disk_read_io_uring", { LM_PARAM_DIR: fixtureDir, LM_PARAM_THREADS: "0" }).status).toBe(2);
		expect(run("disk_read_io_uring", { LM_PARAM_DIR: fixtureDir, LM_PARAM_THREADS: "65" }).status).toBe(2);
		expect(run("disk_read_io_uring", { LM_PARAM_DIR: fixtureDir, LM_PARAM_ACCESS: "random", LM_PARAM_WORKLOAD: "seq_read" }).status).toBe(2);
		expect(
			run("disk_read_io_uring", {
				LM_PARAM_DIR: fixtureDir,
				LM_PARAM_REQUEST_BYTES: "65536",
				LM_PARAM_QUEUE_DEPTH: "16",
				LM_PARAM_THREADS: "4",
				LM_PARAM_SPAN_BYTES: String(65536 * 32),
			}).status,
		).toBe(2);
	}, RUN_TIMEOUT_MS);
});

const WRITERS = [
	{ name: "disk_write_latency", scratchName: "ledgermath-disk_write_latency.scratch", metric: "write_latency", env: {} },
	{ name: "disk_write_io_uring", scratchName: "ledgermath-disk_write_io_uring.scratch", metric: "io_uring_write_latency", env: { LM_PARAM_QUEUE_DEPTH: "4" } },
] as const;

describe("disk_write_latency", () => {
	test("times one durable write per counted sample, and its histogram is those times", () => {
		const dir = directory();
		const done = run("disk_write_latency", { LM_PARAM_DIR: dir });
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		expect(observed(stream).sync_call).toBe("fdatasync");
		histogramIsTheSamples(stream, histogram(stream, "write_latency"), 32);
		const work = custom(stream, "work");
		expect(work.writes).toBe(1 + 64 + 32);
		expect(work.fdatasyncs).toBe(work.writes);
		claimsNoRequests(stream);
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	test("with sync none, makes no fdatasync call", () => {
		const dir = directory();
		const done = run("disk_write_latency", { LM_PARAM_DIR: dir, LM_PARAM_SYNC: "none", LM_SAMPLES: "40" });
		expect(done.status).toBe(0);
		const stream = events(done.stdout);
		histogramIsTheSamples(stream, histogram(stream, "write_latency"), 40);
		expect(custom(stream, "work").fdatasyncs).toBe(0);
	}, RUN_TIMEOUT_MS);
});

describe("disk_write_io_uring", () => {
	for (const [depth, access, sync] of [
		[1, "sequential", "dsync"],
		[16, "random", "dsync"],
		[16, "sequential", "none"],
	] as const) {
		test(`at queue depth ${depth}, ${access}, sync ${sync}: a valid stream, every counted completion in its histogram, its scratch file removed`, () => {
			const dir = directory();
			const done = run("disk_write_io_uring", { LM_PARAM_DIR: dir, LM_PARAM_QUEUE_DEPTH: String(depth), LM_PARAM_ACCESS: access, LM_PARAM_SYNC: sync });
			if (done.status === 2 && done.stderr.includes(REFUSED)) {
				console.warn(`disk_write_io_uring: ${done.stderr.trim()}; not checked here`);
				expect(readdirSync(dir)).toEqual([]);
				return;
			}
			expect(done.status).toBe(0);
			checkEvents(done.stdout);
			const stream = events(done.stdout);
			const values = observed(stream);
			expect(values.queue_depth).toBe(depth);
			expect(values.access).toBe(access);
			expect(values.sync_flag).toBe(sync === "dsync" ? "RWF_DSYNC" : "none");
			expect(values.o_direct).toBe(true);
			const counted = countedSamples(stream);
			const h = histogram(stream, "io_uring_write_latency");
			expect(h.count).toBe(counted.reduce((sum, s) => sum + s.repetitions, 0));
			const work = custom(stream, "work");
			expect(work.completed).toBe(work.submitted);
			expect(work.in_flight_after_measuring).toBe(depth);
			claimsNoRequests(stream);
			expect(readdirSync(dir)).toEqual([]);
		}, RUN_TIMEOUT_MS);
	}

	test("refuses a file smaller than queue_depth requests", () => {
		const done = run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_QUEUE_DEPTH: "4096", LM_PARAM_REQUEST_BYTES: "65536" });
		expect(done.status).toBe(2);
		expect(done.stderr).toContain("file_bytes");
	}, RUN_TIMEOUT_MS);

	test("multi-worker sequential 256 KiB writes with preconditioning", () => {
		const dir = directory();
		const done = run("disk_write_io_uring", {
			LM_PARAM_DIR: dir,
			LM_PARAM_ACCESS: "sequential",
			LM_PARAM_REQUEST_BYTES: "262144",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_THREADS: "4",
			LM_PARAM_SYNC: "dsync",
			LM_PARAM_PRECONDITION_MIB: "4",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) {
			expect(readdirSync(dir)).toEqual([]);
			return;
		}
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const values = observed(stream);
		expect(values.access).toBe("sequential");
		expect(values.threads).toBe(4);
		expect(values.queue_depth).toBe(8);
		expect(values.total_queue_depth).toBe(32);
		expect(values.request_bytes).toBe(262144);
		expect(values.bytes_per_repetition).toBe(262144);
		expect(values.sync_flag).toBe("RWF_DSYNC");
		expect(values.precondition_mib).toBe(4);
		const counted = countedSamples(stream);
		expect(counted.length).toBe(3);
		const h = histogram(stream, "io_uring_write_latency");
		expect(h.count).toBe(counted.reduce((sum, s) => sum + s.repetitions, 0));
		const work = custom(stream, "work");
		expect(work.completed).toBe(work.submitted);
		expect(work.in_flight_after_measuring).toBe(32);
		expect(work.precondition_completed as number).toBeGreaterThan(0);
		expect(work.bytes_written).toBe((work.completed as number) * 262144);
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	test("multi-worker mixed_70_30 random 4 KiB read/write emits separate read_latency and write_latency histograms", () => {
		const dir = directory();
		const done = run("disk_write_io_uring", {
			LM_PARAM_DIR: dir,
			LM_PARAM_WORKLOAD: "mixed_70_30",
			LM_PARAM_ACCESS: "random",
			LM_PARAM_REQUEST_BYTES: "4096",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_THREADS: "4",
			LM_PARAM_SYNC: "dsync",
			LM_PARAM_PRECONDITION_MIB: "2",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) {
			expect(readdirSync(dir)).toEqual([]);
			return;
		}
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const values = observed(stream);
		expect(values.workload).toBe("mixed_70_30");
		expect(values.access).toBe("random");
		expect(values.threads).toBe(4);
		expect(values.total_queue_depth).toBe(32);
		expect(values.sync_flag).toBe("RWF_DSYNC");
		expect(values.bytes_per_repetition).toBe(4096);

		const counted = countedSamples(stream);
		expect(counted.length).toBe(3);
		const countedTotal = counted.reduce((sum, s) => sum + s.repetitions, 0);

		const parsed = readOpHistograms(stream as never);
		expect(parsed.problems).toEqual([]);
		expect(parsed.histograms.map((h) => h.metric)).toEqual(["read_latency", "write_latency"]);
		const [readHist, writeHist] = parsed.histograms;
		expect(readHist!.count).toBeGreaterThan(0);
		expect(writeHist!.count).toBeGreaterThan(0);
		expect(readHist!.count + writeHist!.count).toBe(countedTotal);
		const readRatio = readHist!.count / countedTotal;
		expect(readRatio).toBeGreaterThan(0.65);
		expect(readRatio).toBeLessThan(0.75);

		const readSummary = histogramSummary(histogramOf(readHist!));
		const writeSummary = histogramSummary(histogramOf(writeHist!));
		expect(readSummary.p50_ns).toBeGreaterThan(0);
		expect(writeSummary.p50_ns).toBeGreaterThan(0);
		if (readHist!.count >= 100) {
			expect(readSummary.p99_ns).not.toBeNull();
			expect(readSummary.p99_ns as number).toBeGreaterThanOrEqual(readSummary.p50_ns as number);
		}

		const work = custom(stream, "work");
		expect(work.completed).toBe(work.submitted);
		expect((work.reads_completed as number) + (work.writes_completed as number)).toBe(work.completed as number);
		expect((work.reads_completed_during_measuring as number) + (work.writes_completed_during_measuring as number)).toBe(work.completed_during_measuring as number);
		expect(work.bytes_read).toBe((work.reads_completed as number) * 4096);
		expect(work.bytes_written).toBe((work.writes_completed as number) * 4096);
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	test("single-worker mixed_70_30 with sync none emits separate read_latency and write_latency histograms", () => {
		const dir = directory();
		const done = run("disk_write_io_uring", {
			LM_PARAM_DIR: dir,
			LM_PARAM_WORKLOAD: "mixed_70_30",
			LM_PARAM_ACCESS: "random",
			LM_PARAM_REQUEST_BYTES: "4096",
			LM_PARAM_QUEUE_DEPTH: "8",
			LM_PARAM_SYNC: "none",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) {
			expect(readdirSync(dir)).toEqual([]);
			return;
		}
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const parsed = readOpHistograms(stream as never);
		expect(parsed.problems).toEqual([]);
		expect(parsed.histograms.map((h) => h.metric)).toEqual(["read_latency", "write_latency"]);
		const countedTotal = countedSamples(stream).reduce((sum, s) => sum + s.repetitions, 0);
		expect(parsed.histograms[0]!.count + parsed.histograms[1]!.count).toBe(countedTotal);
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	for (const threads of [1, 2, 4] as const) {
		test(`mixed_70_30 with exact 16 blocks per worker at queue_depth=16 (threads=${threads}) has 0 checksum mismatches`, () => {
			const dir = directory();
			const done = run("disk_write_io_uring", {
				LM_PARAM_DIR: dir,
				LM_PARAM_WORKLOAD: "mixed_70_30",
				LM_PARAM_ACCESS: "random",
				LM_PARAM_REQUEST_BYTES: "4096",
				LM_PARAM_QUEUE_DEPTH: "16",
				LM_PARAM_THREADS: String(threads),
				LM_PARAM_FILE_BYTES: String(threads * 16 * 4096),
				LM_PARAM_SYNC: "none",
			});
			if (done.status === 2 && done.stderr.includes(REFUSED)) {
				expect(readdirSync(dir)).toEqual([]);
				return;
			}
			expect(done.stderr).not.toContain("expected");
			expect(done.status).toBe(0);
			checkEvents(done.stdout);
			const stream = events(done.stdout);
			const countedTotal = countedSamples(stream).reduce((sum, s) => sum + s.repetitions, 0);
			const parsed = readOpHistograms(stream as never);
			expect(parsed.problems).toEqual([]);
			expect(parsed.histograms.map((h) => h.metric)).toEqual(["read_latency", "write_latency"]);
			expect(parsed.histograms[0]!.count + parsed.histograms[1]!.count).toBe(countedTotal);
			const work = custom(stream, "work");
			expect(work.completed).toBe(work.submitted);
			expect((work.reads_completed as number) + (work.writes_completed as number)).toBe(work.completed as number);
			expect(readdirSync(dir)).toEqual([]);
		}, RUN_TIMEOUT_MS);
	}

	test("mixed_70_30 with 5 blocks at queue_depth=1 keeps exact 30% write / 70% read split across wraps", () => {
		const dir = directory();
		const done = run("disk_write_io_uring", {
			LM_PARAM_DIR: dir,
			LM_PARAM_WORKLOAD: "mixed_70_30",
			LM_PARAM_ACCESS: "random",
			LM_PARAM_REQUEST_BYTES: "4096",
			LM_PARAM_QUEUE_DEPTH: "1",
			LM_PARAM_THREADS: "1",
			LM_PARAM_FILE_BYTES: String(5 * 4096),
			LM_PARAM_SYNC: "none",
		});
		if (done.status === 2 && done.stderr.includes(REFUSED)) {
			expect(readdirSync(dir)).toEqual([]);
			return;
		}
		expect(done.status).toBe(0);
		checkEvents(done.stdout);
		const stream = events(done.stdout);
		const countedTotal = countedSamples(stream).reduce((sum, s) => sum + s.repetitions, 0);
		const parsed = readOpHistograms(stream as never);
		expect(parsed.problems).toEqual([]);
		expect(parsed.histograms.map((h) => h.metric)).toEqual(["read_latency", "write_latency"]);
		const [readHist, writeHist] = parsed.histograms;
		expect(readHist!.count + writeHist!.count).toBe(countedTotal);
		const work = custom(stream, "work");
		const completed = work.completed as number;
		const writes = work.writes_completed as number;
		// Every 10 ops has exact 3 writes (within +-1 at any prefix length).
		expect(Math.abs(writes - 0.3 * completed)).toBeLessThanOrEqual(1);
		expect(Math.abs(writeHist!.count - 0.3 * countedTotal)).toBeLessThanOrEqual(1);
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	test("fails cleanly when requested file_bytes exceeds available filesystem space, leaving no scratch file", () => {
		const dir = directory();
		// 100 TiB at 1 MiB requests (< 2^32 blocks), without --quick so file_bytes is not capped at 64 MiB.
		const done = spawnSync(binary("disk_write_io_uring"), [], {
			encoding: "utf8",
			env: {
				LM_SAMPLES: "1",
				LM_PARAM_DIR: dir,
				LM_PARAM_ACCESS: "sequential",
				LM_PARAM_REQUEST_BYTES: String(1024 * 1024),
				LM_PARAM_QUEUE_DEPTH: "4",
				LM_PARAM_FILE_BYTES: String(100 * 1024 * 1024 * 1024 * 1024),
				LM_PARAM_SYNC: "none",
			},
		});
		expect(done.status).toBe(1);
		expect(done.stderr).toContain("exceeds available space");
		expect(done.stdout).not.toContain("sample_started");
		expect(readdirSync(dir)).toEqual([]);
	}, RUN_TIMEOUT_MS);

	test("refuses invalid workload, mismatched access, or bad thread counts", () => {
		expect(run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_WORKLOAD: "invalid" }).status).toBe(2);
		expect(run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_WORKLOAD: "mixed_70_30", LM_PARAM_ACCESS: "sequential" }).status).toBe(2);
		expect(run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_WORKLOAD: "seq_write", LM_PARAM_ACCESS: "random" }).status).toBe(2);
		expect(run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_THREADS: "0" }).status).toBe(2);
		expect(run("disk_write_io_uring", { LM_PARAM_DIR: directory(), LM_PARAM_THREADS: "65" }).status).toBe(2);
	}, RUN_TIMEOUT_MS);
});

describe("the io_uring pair writes nothing to stdout while requests are in flight", () => {
	// tests/ring-trace.c logs each io_uring_enter (E) and each write to stdout (W) in order.
	// From the first E to the last the ring holds requests: a W there would be inside
	// their times (lm_measure writes each sample's events between samples). The samples'
	// events come after the drain, and are the same lines lm_measure writes.
	for (const name of ["disk_read_io_uring", "disk_write_io_uring"] as const) {
		test(`${name}: every sample's events, and verified, are written after the last io_uring_enter; the stream and histogram are whole`, () => {
			const trace = join(scratch, `${name}.trace`);
			const env: Record<string, string> = { LD_PRELOAD: ringTrace, RING_TRACE: trace, LM_PARAM_QUEUE_DEPTH: "8" };
			if (name === "disk_read_io_uring") Object.assign(env, { LM_PARAM_DIR: fixtureDir, LM_PARAM_ACCESS: "random", LM_PARAM_REQUEST_BYTES: "4096" });
			else Object.assign(env, { LM_PARAM_DIR: directory() });
			const done = spawnSync(join(ROOT, "benchmarks", name, "build", "dynamic", name), ["--quick"], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
			if (done.status === 2 && done.stderr.includes(REFUSED)) {
				console.warn(`${name}: ${done.stderr.trim()}; not checked here`);
				return;
			}
			expect(done.status).toBe(0);
			checkEvents(done.stdout);
			const letters = readFileSync(trace, "utf8");
			const first = letters.indexOf("E");
			const last = letters.lastIndexOf("E");
			expect(first).toBeGreaterThan(0); // started and observed before the ring is filled
			expect(letters.slice(first, last + 1).replaceAll("E", "")).toBe("");
			expect(letters.slice(last + 1).length).toBeGreaterThan(0); // the samples, verified, and the rest, after
			const stream = events(done.stdout);
			const lastSampleEnd = stream.findLastIndex((e) => e.event === "sample_ended");
			expect(stream[lastSampleEnd + 1]?.event).toBe("verified");
			const counted = countedSamples(stream);
			expect(counted.length).toBe(3);
			const h = histogram(stream, name === "disk_read_io_uring" ? "io_uring_read_latency" : "io_uring_write_latency");
			expect(h.count).toBe(counted.reduce((sum, s) => sum + s.repetitions, 0));
			// lm_measure's samples: warmups of 1, 1, 2, 4, ... R, then the counted ones of R each.
			const reps = stream.filter((e) => e.event === "sample_started").map((e) => e.repetitions as number);
			const r = counted[0]?.repetitions as number;
			expect(reps).toEqual([1, ...Array.from({ length: Math.log2(r) + 1 }, (_, k) => 2 ** k), r, r, r]);
			expect(done.stderr).toContain(`repetitions per sample: ${r}\n`);
		}, RUN_TIMEOUT_MS);
	}

	for (const name of ["disk_read_io_uring", "disk_write_io_uring"] as const) {
		test(`${name} (threads=4): writes nothing to stdout while any worker's io_uring requests are in flight`, () => {
			const trace = join(scratch, `${name}-mt.trace`);
			const env: Record<string, string> = { LD_PRELOAD: ringTrace, RING_TRACE: trace, LM_PARAM_QUEUE_DEPTH: "8", LM_PARAM_THREADS: "4" };
			if (name === "disk_read_io_uring") {
				Object.assign(env, { LM_PARAM_DIR: fixtureDir, LM_PARAM_ACCESS: "random", LM_PARAM_REQUEST_BYTES: "4096" });
			} else {
				Object.assign(env, { LM_PARAM_DIR: directory(), LM_PARAM_WORKLOAD: "mixed_70_30", LM_PARAM_ACCESS: "random", LM_PARAM_PRECONDITION_MIB: "2" });
			}
			const done = spawnSync(join(ROOT, "benchmarks", name, "build", "dynamic", name), ["--quick"], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
			if (done.status === 2 && done.stderr.includes(REFUSED)) return;
			expect(done.status).toBe(0);
			checkEvents(done.stdout);
			const letters = readFileSync(trace, "utf8");
			const first = letters.indexOf("E");
			const last = letters.lastIndexOf("E");
			expect(first).toBeGreaterThan(0);
			expect(letters.slice(first, last + 1).replaceAll("E", "")).toBe("");
			expect(letters.slice(last + 1).length).toBeGreaterThan(0);
		}, RUN_TIMEOUT_MS);
	}
});

for (const writer of WRITERS) {
	const go = (dir: string) => run(writer.name, { LM_PARAM_DIR: dir, ...writer.env });
	/** Exit 2 for a refused io_uring comes after the scratch file is made and removed; these cases refuse before it. */
	describe(`${writer.name}'s scratch file`, () => {
		test("is made, written and removed when nothing has its name", () => {
			const dir = directory();
			const done = go(dir);
			if (done.status === 2 && done.stderr.includes(REFUSED)) return;
			expect(done.status).toBe(0);
			expect(readdirSync(dir)).toEqual([]);
		}, RUN_TIMEOUT_MS);

		test("is never made through a symbolic link: the file it points to is untouched, and so is the link", () => {
			const dir = directory();
			const sentinel = join(scratch, `sentinel-${cases}`);
			writeFileSync(sentinel, "sentinel: do not overwrite\n");
			symlinkSync(sentinel, join(dir, writer.scratchName));
			const done = go(dir);
			expect(done.status).toBe(1);
			expect(done.stderr).toContain("exists already");
			expect(done.stdout).not.toContain("sample_started");
			expect(readFileSync(sentinel, "utf8")).toBe("sentinel: do not overwrite\n");
			expect(lstatSync(join(dir, writer.scratchName)).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(dir, writer.scratchName))).toBe(sentinel);
		}, RUN_TIMEOUT_MS);

		test("is never made through a dangling symbolic link: nothing appears where it points", () => {
			const dir = directory();
			const target = join(scratch, `nowhere-${cases}`);
			symlinkSync(target, join(dir, writer.scratchName));
			expect(go(dir).status).toBe(1);
			expect(existsSync(target)).toBe(false);
		}, RUN_TIMEOUT_MS);

		test("refuses a file already there, a leftover included, and leaves it as it is", () => {
			const dir = directory();
			writeFileSync(join(dir, writer.scratchName), "leftover\n");
			expect(go(dir).status).toBe(1);
			expect(readFileSync(join(dir, writer.scratchName), "utf8")).toBe("leftover\n");
		}, RUN_TIMEOUT_MS);

		test("refuses a directory of that name, and leaves it", () => {
			const dir = directory();
			mkdirSync(join(dir, writer.scratchName));
			writeFileSync(join(dir, writer.scratchName, "inside"), "x");
			expect(go(dir).status).toBe(1);
			expect(readdirSync(join(dir, writer.scratchName))).toEqual(["inside"]);
		}, RUN_TIMEOUT_MS);
	});
}

// tests/benchmark-pages.test.ts holds the READMEs of the benchmarks schedule.json
// runs; these four are held to the same rules before they are scheduled.
const PAGE_HEADINGS = ["What a figure means", "What a figure does not show", "Parameters", "Observed values", "Findings", "How it works", "Building and testing"];

function prose(text: string): string[] {
	let fenced = false;
	return text.split("\n").filter((line) => {
		if (line.trimStart().startsWith("```")) {
			fenced = !fenced;
			return false;
		}
		return !fenced;
	});
}

describe("the four READMEs, as pages", () => {
	for (const name of BENCHMARKS) {
		const text = readFileSync(join(ROOT, "benchmarks", name, "README.md"), "utf8");
		test(`${name}: its title, one opening paragraph, the page's headings in order, the Series link, no local path, no HTML`, () => {
			const lines = text.split("\n");
			expect(lines[0]).toBe(`# ${name}`);
			expect(lines[1]).toBe("");
			const blank = lines.indexOf("", 2);
			expect(blank).toBeGreaterThan(2);
			expect(lines.slice(2, blank).every((line) => !/^ {0,3}([-+*>#<]|\d+[.)]|```)/.test(line))).toBe(true);
			expect(lines.slice(blank).find((line) => line !== "")).toBe(`## ${PAGE_HEADINGS[0]}`);
			const body = prose(text);
			expect(body.filter((line) => line.startsWith("## ")).map((line) => line.slice(3))).toEqual(PAGE_HEADINGS);
			expect(body.filter((line) => line.startsWith("# "))).toEqual([`# ${name}`]);
			const start = body.indexOf("## Parameters");
			const end = body.findIndex((line, i) => i > start && line.startsWith("## "));
			expect(body.slice(start, end).join("\n")).toContain(`](https://api.ledgermath.com/v1/benchmarks/${name}.json)`);
			expect(text).not.toContain("/mnt/local/");
			const outsideCode = body.map((line) => line.replace(/`[^`]*`/g, "")).join("\n");
			const tags = [...outsideCode.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)[^>]*>/g)].map((m) => (m[1] as string).toLowerCase());
			expect(tags.filter((tag) => tag !== "details" && tag !== "summary")).toEqual([]);
		});
	}
});
