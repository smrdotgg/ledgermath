import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// scripts/check-scratch.py reports a parameter set this machine cannot provide
// as skipped only when the binary refuses it in its own words.
// tests/check-scratch-cases.py runs a stub binary for each case and asks the
// script's skip_problem() about its exit, stream and stderr.

const scratch = mkdtempSync(join(tmpdir(), "check-scratch-cases-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const done = spawnSync("python3", [join(import.meta.dir, "check-scratch-cases.py"), join(scratch, "out")], { encoding: "utf8" });
if (done.status !== 0) throw new Error(`check-scratch-cases.py failed:\n${done.stdout}${done.stderr}`);
type CheckAll = { status: number; said: string[]; left: number };
type MemoryBounds = {
	max_effective: Record<string, number>;
	preserved_non_size: boolean;
	check_all: { status: number; runs: Array<{ image: string; env: Record<string, string> }> };
};
const cases = JSON.parse(done.stdout) as Record<string, string | null> & {
	"sets for another architecture": Record<string, string[]>;
	"tls without a stand-in": string[];
	memory_bounds: MemoryBounds;
	check_all: Record<string, CheckAll>;
	benchmark_problem: Record<string, string | null>;
};

const problem = (name: string): string | null => {
	if (!(name in cases)) throw new Error(`no case ${name}`);
	return cases[name] as string | null;
};

describe("a skip is accepted", () => {
	test("when mutex or context_switch exits 2 after `started` alone, refusing exactly that placement", () => {
		expect(problem("mutex refuses its placement")).toBeNull();
		expect(problem("context_switch refuses its placement")).toBeNull();
	});

	test("when disk_read_io_uring exits 2 after `started` alone, saying io_uring is not available", () => {
		expect(problem("io_uring refused")).toBeNull();
	});
});

describe("a skip is refused, so the check fails", () => {
	test("for a stub that exits 2 for an unrelated reason", () => {
		expect(problem("mutex exits 2 for another reason")).toBe(
			"its stderr has no line starting 'error: placement distinct_cores is impossible here: '",
		);
		expect(problem("io_uring exits 2 for another reason")).toBe("its stderr has no line starting 'error: io_uring is not available here: '");
		expect(problem("a stub that says nothing and exits 2")).toBe(
			"its stream is not `started` alone (0 lines); its stderr has no line starting 'error: placement distinct_cores is impossible here: '",
		);
	});

	test("for the right words in the wrong place: after other events, for another placement, with no stream, or a stream that is not JSON", () => {
		expect(problem("the refusal, but after more events")).toBe("its stream is not `started` alone (2 lines)");
		expect(problem("the refusal of another placement")).toBe("its stderr has no line starting 'error: placement smt_siblings is impossible here: '");
		expect(problem("the refusal, with no stream")).toBe("its stream is not `started` alone (0 lines)");
		expect(problem("a stream that is not JSON")).toBe("its stream is not `started` alone (1 line)");
	});

	test("for any exit but 2, and for a benchmark that never refuses a set", () => {
		expect(problem("the refusal, with exit 1")).toBe("it exited 1, not 2");
		expect(problem("a benchmark that never refuses")).toBe("syscall never refuses a parameter set");
	});
});

describe("a set the schedule runs only on another architecture", () => {
	test("is run all the same, and skipped only when the binary refuses it in its own words", () => {
		expect(problem("arch: memory_read refuses neon on x86_64")).toBeNull();
		expect(problem("arch: a crash, not a refusal")).toBe("it exited 132, not 2; its stderr has no line starting 'usage error: '");
		expect(problem("arch: a usage error after more events")).toBe("its stream is not `started` alone (2 lines)");
		expect(problem("arch: exit 2 with nothing said")).toBe("its stderr has no line starting 'usage error: '");
	});

	test("is memory_read's neon sets on x86_64 and its avx2 sets on arm64, the two a binary refuses, and others that run on either and pass", () => {
		expect(cases["sets for another architecture"]).toEqual({
			x86_64: ["disk_write_io_uring ", "http_get ", "memory_read neon", "net_rtt ", "net_throughput ", "s3_put_throughput ", "s3_throughput "],
			arm64: ["ec2_launch_probe ", "memory_read avx2", "memory_stream ", "mutex ", "s3_put_throughput ", "s3_throughput "],
		});
	});
});

describe("a benchmark none of whose sets can run here", () => {
	const all = (name: string): CheckAll => {
		const found = cases.check_all[name];
		if (found === undefined) throw new Error(`no check_all case ${name}`);
		return found;
	};

	test("an io_uring benchmark whose every set the kernel refused, each in the binary's own words, is skipped, not failed with nothing run", () => {
		expect(all("io_uring refused on every set, kernel.io_uring_disabled says so")).toEqual({
			status: 0,
			said: ["skip disk_read_io_uring {set}", "skip disk_read_io_uring {set}", "skip disk_read_io_uring"],
			left: 0,
		});
		// kernel.io_uring_disabled says nothing (an older kernel, a sandbox around the check), and io_uring_setup is refused all the same.
		expect(all("io_uring refused on every set, kernel.io_uring_disabled silent")).toEqual({ status: 0, said: ["skip disk_write_io_uring {set}", "skip disk_write_io_uring"], left: 0 });
	});

	test("but not when the binary's words are not the refusal, nor when it ran on and failed, nor for a placement this machine lacks", () => {
		expect(all("io_uring refused in other words")).toMatchObject({ status: 1, said: ["FAIL disk_read_io_uring {set}"] });
		expect(all("io_uring said refused, but the binary ran on and failed")).toMatchObject({ status: 1, said: ["FAIL disk_read_io_uring {set}", "FAIL disk_read_io_uring"] });
		expect(all("mutex with every set placed where it cannot be")).toMatchObject({ status: 1, said: ["skip mutex {set}", "skip mutex {set}", "FAIL mutex"] });
		expect(all("io_uring that runs")).toEqual({ status: 0, said: ["ok disk_read_io_uring {set}"], left: 0 });
	});

	test("benchmark_problem: only io_uring refusals and other architectures' sets may make up a benchmark with nothing run", () => {
		const nothing = "this machine can run none of its parameter sets, so nothing was shown";
		expect(cases.benchmark_problem).toEqual({
			"io_uring on every set": null,
			"io_uring and arch": null,
			"arch on every set": null,
			"a placement among them": nothing,
			"no set at all": nothing,
			"one ran": null,
		});
	});
});

describe("the TLS benchmarks", () => {
	test("each scheduled one talks to a local stand-in in the check, and has sets of its own there for when it is not scheduled", () => {
		expect(cases["tls without a stand-in"]).toEqual([]);
	});

	test("the check builds AWS-LC once for them all, and runs the io_uring writes as the reads, without Docker's seccomp filter", () => {
		const script = readFileSync(join(import.meta.dir, "..", "scripts", "check-scratch.py"), "utf8");
		expect(script).toContain('os.environ.setdefault("AWS_LC_DIR", os.path.join(ROOT, "benchmarks", "http_get", "build", "aws-lc"))');
		expect(script).toContain('IO_URING = ("disk_read_io_uring", "disk_write_io_uring")');
		expect(script).toContain('if name in IO_URING:\n                extra += ["--security-opt", "seccomp=unconfined"]');
	});
});

describe("bounded scratch working sets for memory and sort benchmarks", () => {
	test("caps large scheduled memory and sort allocations at <= 64 MiB while preserving kernels, thread modes, and NUMA modes", () => {
		const mib = 1024 * 1024;
		expect(cases.memory_bounds.preserved_non_size).toBe(true);
		expect(cases.memory_bounds.max_effective).toEqual({
			memory_read: 64 * mib,
			memory_write: 64 * mib,
			memory_read_random: 64 * mib,
			memory_latency: 64 * mib,
			memory_stream: 16 * mib,
			sort: 16 * mib,
		});
		expect(cases.memory_bounds.check_all.status).toBe(0);
		expect(cases.memory_bounds.check_all.runs).toEqual([
			{ image: "lm-scratch-memory-read", env: { LM_PARAM_SIZE_BYTES: String(64 * mib), LM_PARAM_THREADS: "all", LM_PARAM_PATH: "avx2" } },
			{ image: "lm-scratch-memory-write", env: { LM_PARAM_SIZE_BYTES: String(64 * mib), LM_PARAM_THREADS: "all", LM_PARAM_ORDER: "sequential" } },
			{ image: "lm-scratch-memory-read-random", env: { LM_PARAM_SIZE_BYTES: String(64 * mib), LM_PARAM_THREADS: "1" } },
			{ image: "lm-scratch-memory-latency", env: { LM_PARAM_SIZE_BYTES: String(64 * mib), LM_PARAM_HUGEPAGE: "always" } },
			{ image: "lm-scratch-memory-stream", env: { LM_PARAM_ARRAY_BYTES: String(16 * mib), LM_PARAM_KERNEL: "triad", LM_PARAM_THREADS: "all", LM_PARAM_NUMA: "local" } },
			{ image: "lm-scratch-memory-stream", env: { LM_PARAM_ARRAY_BYTES: String(16 * mib), LM_PARAM_KERNEL: "copy", LM_PARAM_THREADS: "1", LM_PARAM_NUMA: "remote" } },
			{ image: "lm-scratch-sort", env: { LM_PARAM_SIZE_BYTES: String(16 * mib), LM_PARAM_THREADS: "all" } },
			{ image: "lm-scratch-sort", env: { LM_PARAM_SIZE_BYTES: String(mib) } },
		]);
	});
});
