import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const HARNESS_DIR = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 60_000;

/** Benchmarks intentionally left untouched by Wave 1D (owned by other waves). */
const UNTOUCHED_BENCHMARKS = new Set(["disk_read_io_uring", "http_get"]);

/**
 * Benchmarks with architecture-specific code paths, built for x86_64 here. The preserved ones are
 * verified byte-identical to the baseline's. hash (any size_bytes), memory_write (threads "all"),
 * and mutex (dual-socket (package_id, core) topology deduplication in place()) have changed since
 * the port, so they are built and run but not compared byte-for-byte with the baseline:
 * tests/hash.test.ts and tests/mutex.test.ts verify their behavior.
 */
const ARCH_BENCHMARKS: Array<{ name: string; extraSources: string[]; preserved: boolean }> = [
	{ name: "memory_read", extraSources: [], preserved: true },
	{ name: "memory_write", extraSources: [], preserved: false },
	{ name: "hash", extraSources: [], preserved: false },
	{ name: "mutex", extraSources: ["lm_event.c"], preserved: false },
];

const scratch = mkdtempSync(join(tmpdir(), "arm64-portability-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function listPortedBenchmarks(): string[] {
	const entries = readdirSync(join(ROOT, "benchmarks"), { withFileTypes: true });
	const names: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (entry.name === "c" || entry.name === "harness") continue;
		if (UNTOUCHED_BENCHMARKS.has(entry.name)) continue;
		const src = join(ROOT, "benchmarks", entry.name, `${entry.name}.c`);
		if (existsSync(src)) names.push(entry.name);
	}
	return names.sort();
}

/** The harness's sources a benchmark's Makefile builds it with, beside lm.c. */
function harnessSourcesOf(name: string): string[] {
	const makefile = readFileSync(join(ROOT, "benchmarks", name, "Makefile"), "utf8");
	return [...new Set([...makefile.matchAll(/\$\(HARNESS\)\/(lm_[a-z0-9_]+\.c)/g)].map((match) => match[1] as string))];
}

/** Whether a benchmark links AWS-LC (its Makefile builds it). */
function linksAwsLc(name: string): boolean {
	return readFileSync(join(ROOT, "benchmarks", name, "Makefile"), "utf8").includes("AWS_LC_LIBS");
}

/**
 * AWS-LC's headers, for the TLS benchmarks' syntax check: a build's
 * (AWS_LC_DIR, or http_get's build directory), else unpacked from
 * AWS_LC_ARCHIVE; null when neither is here.
 */
function awsLcInclude(): string | null {
	const built = [process.env.AWS_LC_DIR, join(ROOT, "benchmarks", "http_get", "build", "aws-lc")]
		.filter((dir): dir is string => typeof dir === "string" && dir !== "")
		.map((dir) => join(dir, "src", "include"))
		.find((dir) => existsSync(join(dir, "openssl", "crypto.h")));
	if (built) return built;
	const archive = process.env.AWS_LC_ARCHIVE ?? "";
	const root = /^AWS_LC_ARCHIVE_ROOT := (\S+)$/m.exec(readFileSync(join(HARNESS_DIR, "vendor", "aws-lc.lock"), "utf8"))?.[1];
	if (archive === "" || !existsSync(archive) || !root) return null;
	const into = join(scratch, "aws-lc-headers");
	mkdirSync(into, { recursive: true });
	const unpacked = runCmd("tar", ["-xzf", archive, "-C", into, `${root}/include`]);
	return unpacked.status === 0 ? join(into, root, "include") : null;
}

/**
 * The ref the preserved benchmarks are compared with: LM_BASE_REF when it is
 * set, else origin/main. Outside CI, a checkout without origin/main falls back
 * to HEAD (the comparison then shows only that the build is reproducible). In
 * CI (GITHUB_ACTIONS=true), or when LM_BASE_REF names a ref that is not there,
 * an unresolved baseline is a problem: comparing HEAD with itself would pass
 * whatever changed (.github/workflows/check.yml fetches every branch so it is there).
 */
function resolveBaseline(env: Record<string, string | undefined>, resolves: (ref: string) => boolean): { ref: string; problem: string | null } {
	const explicit = env.LM_BASE_REF;
	if (explicit !== undefined && explicit !== "") {
		return resolves(explicit) ? { ref: explicit, problem: null } : { ref: "HEAD", problem: `LM_BASE_REF is ${explicit}, which git cannot resolve to a commit` };
	}
	if (resolves("origin/main")) return { ref: "origin/main", problem: null };
	if (env.GITHUB_ACTIONS === "true") {
		return { ref: "HEAD", problem: "origin/main cannot be resolved in CI (fetch it: actions/checkout with fetch-depth: 0); comparing HEAD with itself would show nothing" };
	}
	return { ref: "HEAD", problem: null };
}

const gitResolves = (ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: ROOT, encoding: "utf8" }).status === 0;
const BASELINE = resolveBaseline(process.env, gitResolves);

function baselineRef(): string {
	return BASELINE.ref;
}

function runCmd(cmd: string, args: string[], options?: { cwd?: string; env?: Record<string, string>; input?: string }) {
	return spawnSync(cmd, args, {
		cwd: options?.cwd ?? ROOT,
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		maxBuffer: 32 * 1024 * 1024,
		env: options?.env ? { ...process.env, ...options.env } : process.env,
		input: options?.input,
	});
}

function checkEventsQuick(stdout: string): void {
	const checked = runCmd("python3", [CHECK_EVENTS, "--quick"], { input: stdout });
	expect(checked.status, `check-events.py failed:\n${checked.stdout}${checked.stderr}`).toBe(0);
}

describe("ARM64 source guards", () => {
	const benchmarks = listPortedBenchmarks();

	test("discovers all ported benchmarks, and every benchmark wave 1 added, which the arm64 targets run too", () => {
		expect(benchmarks).toEqual([
			"compress",
			"compressed_memory_read",
			"context_switch",
			"disk_read_latency",
			"disk_read_random",
			"disk_read_sequential",
			"disk_write",
			"disk_write_io_uring",
			"disk_write_latency",
			"ec2_launch_probe",
			"hash",
			"http_head",
			"http_put",
			"memory_latency",
			"memory_read",
			"memory_read_random",
			"memory_stream",
			"memory_write",
			"mutex",
			"net_region_mesh",
			"net_rtt",
			"net_throughput",
			"s3_put_throughput",
			"s3_throughput",
			"sort",
			"syscall",
			"tcp_echo",
		]);
	});

	for (const name of benchmarks) {
		test(`${name}: allows __aarch64__ in its platform guard`, () => {
			const src = readFileSync(join(ROOT, "benchmarks", name, `${name}.c`), "utf8");
			expect(src).toContain("defined(__aarch64__)");
			expect(src).not.toMatch(/#if\s+!defined\(__linux__\)\s*\|\|\s*!defined\(__x86_64__\)\s*$/m);
		});
	}

	test("runner/cpuid.c has an __aarch64__ implementation and no unconditional #error", () => {
		const src = readFileSync(join(ROOT, "runner", "cpuid.c"), "utf8");
		expect(src).toContain("#elif defined(__aarch64__)");
		expect(src).toContain("midr_el1");
		expect(src).toContain("revidr_el1");
		expect(src).toContain("AT_HWCAP");
		expect(src).toContain("AT_HWCAP2");
	});
});

describe("the baseline the preserved benchmarks are compared with", () => {
	test(`resolves here (${BASELINE.ref}); in CI, origin/main or LM_BASE_REF must resolve, never a silent HEAD`, () => {
		if (BASELINE.problem !== null) throw new Error(BASELINE.problem);
		expect(gitResolves(BASELINE.ref)).toBe(true);
	});

	test("an unresolved baseline is a failure in CI and for an explicit LM_BASE_REF, and HEAD only outside CI", () => {
		const has = (...refs: string[]) => (ref: string) => refs.includes(ref);
		expect(resolveBaseline({ GITHUB_ACTIONS: "true" }, has("origin/main"))).toEqual({ ref: "origin/main", problem: null });
		expect(resolveBaseline({ GITHUB_ACTIONS: "true" }, has()).problem).toContain("origin/main cannot be resolved in CI");
		expect(resolveBaseline({}, has())).toEqual({ ref: "HEAD", problem: null });
		expect(resolveBaseline({ LM_BASE_REF: "abc123" }, has("abc123", "origin/main"))).toEqual({ ref: "abc123", problem: null });
		expect(resolveBaseline({ LM_BASE_REF: "nope" }, has("origin/main")).problem).toBe("LM_BASE_REF is nope, which git cannot resolve to a commit");
		expect(resolveBaseline({ LM_BASE_REF: "nope", GITHUB_ACTIONS: "true" }, has()).problem).toContain("LM_BASE_REF is nope");
	});

	test("check.yml's test job checks out every branch's history, so origin/main is there", () => {
		const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "check.yml"), "utf8")) as {
			jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown> }> }>;
		};
		const testJob = workflow.jobs["test-arm64"] ?? workflow.jobs["test-shard"] ?? workflow.jobs.test;
		const checkout = testJob?.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
	});
});

describe("x86_64 build, quick runs, and byte-identical preservation", () => {
	if (arch() !== "x64") {
		test.skip("x86_64 host checks skipped on non-x86_64 host", () => {});
		return;
	}

	const ref = baselineRef();
	const oldDir = join(scratch, "old");
	const newDir = join(scratch, "new");
	mkdirSync(oldDir, { recursive: true });
	mkdirSync(newDir, { recursive: true });

	for (const { name, extraSources } of ARCH_BENCHMARKS.filter((benchmark) => !benchmark.preserved)) {
		test(`${name}: builds statically for x86_64 with -Wall -Wextra and no warning`, () => {
			if (name === "hash") {
				const built = runCmd("make", ["--no-print-directory", "-s", "-C", join(ROOT, "benchmarks", "hash"), "BUILD=static"]);
				expect(built.status, built.stderr).toBe(0);
				expect(built.stderr).toBe("");
				const copy = runCmd("cp", [join(ROOT, "benchmarks", "hash", "build", "static", "hash"), join(newDir, "hash")]);
				expect(copy.status, copy.stderr).toBe(0);
				return;
			}
			const harnessSources = [join(HARNESS_DIR, "lm.c"), ...extraSources.map((s) => join(HARNESS_DIR, s))];
			const compileFlags = ["-O3", "-march=native", "-std=c11", "-Wall", "-Wextra", "-D_GNU_SOURCE", "-static", "-I", HARNESS_DIR];
			const built = runCmd("gcc", [...compileFlags, "-o", join(newDir, name), join(ROOT, "benchmarks", name, `${name}.c`), ...harnessSources, "-pthread"]);
			expect(built.status, built.stderr).toBe(0);
			expect(built.stderr).toBe("");
		}, RUN_TIMEOUT_MS);
	}

	for (const { name, extraSources } of ARCH_BENCHMARKS.filter((benchmark) => benchmark.preserved)) {
		test(`${name}: preprocessed x86_64 output and static binary are 100% byte-identical to ${ref}`, () => {
			const relPath = `benchmarks/${name}/${name}.c`;
			const oldSrcPath = join(oldDir, `${name}.c`);
			const shown = runCmd("git", ["show", `${ref}:${relPath}`]);
			expect(shown.status, shown.stderr).toBe(0);
			writeFileSync(oldSrcPath, shown.stdout);

			const preFlags = ["-E", "-P", "-O3", "-march=native", "-std=c11", "-D_GNU_SOURCE", "-I", HARNESS_DIR];
			const preOld = runCmd("gcc", [...preFlags, oldSrcPath]);
			const preNew = runCmd("gcc", [...preFlags, join(ROOT, relPath)]);
			expect(preOld.status, preOld.stderr).toBe(0);
			expect(preNew.status, preNew.stderr).toBe(0);
			expect(preNew.stdout).toBe(preOld.stdout);

			const harnessSources = [join(HARNESS_DIR, "lm.c"), ...extraSources.map((s) => join(HARNESS_DIR, s))];
			const compileFlags = ["-O3", "-march=native", "-std=c11", "-Wall", "-Wextra", "-D_GNU_SOURCE", "-static", "-I", HARNESS_DIR];
			const oldBin = join(oldDir, name);
			const newBin = join(newDir, name);

			const buildOld = runCmd("gcc", [...compileFlags, "-o", oldBin, oldSrcPath, ...harnessSources, "-pthread"]);
			const buildNew = runCmd("gcc", [...compileFlags, "-o", newBin, join(ROOT, relPath), ...harnessSources, "-pthread"]);
			expect(buildOld.status, buildOld.stderr).toBe(0);
			expect(buildNew.status, buildNew.stderr).toBe(0);
			expect(sha256File(newBin)).toBe(sha256File(oldBin));
		}, RUN_TIMEOUT_MS);
	}

	test("runner/cpuid.c: compiles cleanly on x86_64, runs, and is byte-identical to baseline", () => {
		const oldSrcPath = join(oldDir, "cpuid.c");
		const shown = runCmd("git", ["show", `${ref}:runner/cpuid.c`]);
		expect(shown.status, shown.stderr).toBe(0);
		writeFileSync(oldSrcPath, shown.stdout);

		const preOld = runCmd("gcc", ["-E", "-P", "-O2", oldSrcPath]);
		const preNew = runCmd("gcc", ["-E", "-P", "-O2", join(ROOT, "runner", "cpuid.c")]);
		expect(preOld.status, preOld.stderr).toBe(0);
		expect(preNew.status, preNew.stderr).toBe(0);
		expect(preNew.stdout).toBe(preOld.stdout);

		const oldBin = join(oldDir, "cpuid");
		const newBin = join(newDir, "cpuid");
		const buildOld = runCmd("cc", ["-O2", "-static", "-o", oldBin, oldSrcPath]);
		const buildNew = runCmd("cc", ["-O2", "-static", "-o", newBin, join(ROOT, "runner", "cpuid.c")]);
		expect(buildOld.status, buildOld.stderr).toBe(0);
		expect(buildNew.status, buildNew.stderr).toBe(0);
		expect(sha256File(newBin)).toBe(sha256File(oldBin));

		const ran = runCmd(newBin, []);
		expect(ran.status, ran.stderr).toBe(0);
		expect(ran.stdout).toContain("CPU ");
		expect(ran.stdout).toContain("0x00000000 0x00:");
	}, RUN_TIMEOUT_MS);

	test("built x86_64 binaries pass --quick | check-events.py --quick", () => {
		const cases: Array<{ bin: string; env: Record<string, string> }> = [
			{ bin: "memory_read", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "1", LM_PARAM_PATH: "scalar" } },
			{ bin: "memory_read", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "1", LM_PARAM_PATH: "avx2" } },
			{ bin: "memory_write", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "1", LM_PARAM_ORDER: "sequential" } },
			{ bin: "memory_write", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "1", LM_PARAM_ORDER: "random" } },
			{ bin: "memory_write", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "all", LM_PARAM_ORDER: "sequential" } },
			{ bin: "memory_write", env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "all", LM_PARAM_ORDER: "random" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "crc32", LM_PARAM_SIZE_BYTES: "64" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "siphash", LM_PARAM_SIZE_BYTES: "64" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "sha256", LM_PARAM_SIZE_BYTES: "64" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "crc32", LM_PARAM_SIZE_BYTES: "1048576" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "siphash", LM_PARAM_SIZE_BYTES: "1048576" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "sha256", LM_PARAM_SIZE_BYTES: "1048576" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "blake3", LM_PARAM_SIZE_BYTES: "65536" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "xxh3_64", LM_PARAM_SIZE_BYTES: "65536" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "xxh64", LM_PARAM_SIZE_BYTES: "65536" } },
			{ bin: "hash", env: { LM_PARAM_ALGORITHM: "crc32c", LM_PARAM_SIZE_BYTES: "65536" } },
			{ bin: "mutex", env: { LM_PARAM_THREADS: "1", LM_PARAM_PLACEMENT: "one_cpu" } },
		];

		for (const c of cases) {
			const ran = runCmd(join(newDir, c.bin), ["--quick"], { env: c.env });
			expect(ran.status, `${c.bin} failed (${JSON.stringify(c.env)}):\n${ran.stderr}`).toBe(0);
			checkEventsQuick(ran.stdout);
		}

		// memory_read on x86_64 rejects "neon" with exit 2 after started alone.
		const rejected = runCmd(join(newDir, "memory_read"), ["--quick"], {
			env: { LM_PARAM_SIZE_BYTES: "65536", LM_PARAM_THREADS: "1", LM_PARAM_PATH: "neon" },
		});
		expect(rejected.status).toBe(2);
		const lines = rejected.stdout.trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(1);
		expect(JSON.parse(lines[0] as string).event).toBe("started");
	}, 2 * RUN_TIMEOUT_MS);
});

describe("ARM64 compilation / syntax sanity", () => {
	const benchmarks = listPortedBenchmarks();
	const hasCrossGcc = runCmd("which", ["aarch64-linux-gnu-gcc"]).status === 0;

	if (hasCrossGcc) {
		test("cross-compiles all ported benchmarks and runner/cpuid.c with aarch64-linux-gnu-gcc", () => {
			const outDir = join(scratch, "aarch64");
			mkdirSync(outDir, { recursive: true });
			// The TLS benchmarks link AWS-LC, which is not cross-built here; the syntax check below covers them.
			for (const name of benchmarks.filter((candidate) => !linksAwsLc(candidate))) {
				if (name === "compress" || name === "hash") {
					const built = runCmd("make", ["--no-print-directory", "-C", join(ROOT, "benchmarks", name), "CC=aarch64-linux-gnu-gcc", "CFLAGS=-O3 -std=c11 -Wall -Wextra -Werror -D_GNU_SOURCE", "BUILD=dynamic"]);
					expect(built.status, `aarch64 cross-compile failed for ${name}:\n${built.stderr}`).toBe(0);
					continue;
				}
				const extra = harnessSourcesOf(name);
				const sources = [join(ROOT, "benchmarks", name, `${name}.c`), join(HARNESS_DIR, "lm.c"), ...extra.map((s) => join(HARNESS_DIR, s))];
				const built = runCmd("aarch64-linux-gnu-gcc", [
					"-O3",
					"-std=c11",
					"-Wall",
					"-Wextra",
					"-D_GNU_SOURCE",
					"-I",
					HARNESS_DIR,
					"-o",
					join(outDir, name),
					...sources,
					"-pthread",
				]);
				expect(built.status, `aarch64 cross-compile failed for ${name}:\n${built.stderr}`).toBe(0);
			}
			const cpuidBuilt = runCmd("aarch64-linux-gnu-gcc", ["-O2", "-Wall", "-Wextra", "-o", join(outDir, "cpuid"), join(ROOT, "runner", "cpuid.c")]);
			expect(cpuidBuilt.status, `aarch64 cross-compile failed for cpuid.c:\n${cpuidBuilt.stderr}`).toBe(0);
		}, 2 * RUN_TIMEOUT_MS);
	} else {
		test("parses all ported benchmarks and runner/cpuid.c cleanly under -D__aarch64__ (no cross-compiler installed)", () => {
			const stubDir = join(scratch, "arm64-stubs");
			mkdirSync(join(stubDir, "asm"), { recursive: true });
			mkdirSync(join(stubDir, "gnu"), { recursive: true });
			mkdirSync(join(stubDir, "bits"), { recursive: true });

			writeFileSync(join(stubDir, "gnu", "stubs.h"), "#include <gnu/stubs-64.h>\n");
			writeFileSync(
				join(stubDir, "bits", "wordsize.h"),
				"#define __WORDSIZE 64\n#define __WORDSIZE_TIME64_COMPAT32 1\n#define __SYSCALL_WORDSIZE 64\n",
			);
			writeFileSync(join(stubDir, "asm", "hwcap.h"), "#define HWCAP_SHA2 (1UL << 6)\n#define HWCAP_CRC32 (1UL << 7)\n");
			writeFileSync(
				join(stubDir, "arm_acle.h"),
				"#include <stdint.h>\nstatic inline uint32_t __crc32cd(uint32_t a, uint64_t b) { return a ^ (uint32_t)b; }\nstatic inline uint32_t __crc32cb(uint32_t a, uint8_t b) { return a ^ b; }\n",
			);
			writeFileSync(
				join(stubDir, "arm_neon.h"),
				[
					"#include <stdint.h>",
					"typedef struct { uint64_t v[2]; } uint64x2_t;",
					"typedef struct { uint32_t v[4]; } uint32x4_t;",
					"typedef struct { uint8_t v[16]; } uint8x16_t;",
					"static inline uint64x2_t vdupq_n_u64(uint64_t x) { uint64x2_t r = {{x, x}}; return r; }",
					"static inline uint64x2_t vld1q_u64(const uint64_t *p) { uint64x2_t r = {{p[0], p[1]}}; return r; }",
					"static inline void vst1q_u64(uint64_t *p, uint64x2_t a) { p[0] = a.v[0]; p[1] = a.v[1]; }",
					"static inline uint64x2_t vaddq_u64(uint64x2_t a, uint64x2_t b) { uint64x2_t r = {{a.v[0]+b.v[0], a.v[1]+b.v[1]}}; return r; }",
					"static inline uint64_t vgetq_lane_u64(uint64x2_t a, int l) { return a.v[l]; }",
					"static inline uint32x4_t vld1q_u32(const uint32_t *p) { uint32x4_t r = {{p[0],p[1],p[2],p[3]}}; return r; }",
					"static inline void vst1q_u32(uint32_t *p, uint32x4_t a) { for(int i=0;i<4;i++) p[i]=a.v[i]; }",
					"static inline uint32x4_t vaddq_u32(uint32x4_t a, uint32x4_t b) { uint32x4_t r = {{a.v[0]+b.v[0],a.v[1]+b.v[1],a.v[2]+b.v[2],a.v[3]+b.v[3]}}; return r; }",
					"static inline uint8x16_t vld1q_u8(const uint8_t *p) { uint8x16_t r; for(int i=0;i<16;i++) r.v[i]=p[i]; return r; }",
					"static inline uint8x16_t vrev32q_u8(uint8x16_t a) { return a; }",
					"static inline uint32x4_t vreinterpretq_u32_u8(uint8x16_t a) { uint32x4_t r = {{a.v[0],a.v[4],a.v[8],a.v[12]}}; return r; }",
					"static inline uint32x4_t vsha256hq_u32(uint32x4_t a, uint32x4_t b, uint32x4_t c) { (void)b; (void)c; return a; }",
					"static inline uint32x4_t vsha256h2q_u32(uint32x4_t a, uint32x4_t b, uint32x4_t c) { (void)b; (void)c; return a; }",
					"static inline uint32x4_t vsha256su0q_u32(uint32x4_t a, uint32x4_t b) { (void)b; return a; }",
					"static inline uint32x4_t vsha256su1q_u32(uint32x4_t a, uint32x4_t b, uint32x4_t c) { (void)b; (void)c; return a; }",
					"",
				].join("\n"),
			);

			// The TLS benchmarks need AWS-LC's headers and the pin's two strings; without the headers here, they are left
			// out, unless the TLS tests are required (LM_HTTP_GET_REQUIRED=1, as in CI), when that fails.
			const include = awsLcInclude();
			if (include === null && process.env.LM_HTTP_GET_REQUIRED === "1") throw new Error("AWS-LC's headers are not here (no AWS_LC_DIR build, no AWS_LC_ARCHIVE)");
			for (const name of benchmarks.filter((candidate) => include !== null || !linksAwsLc(candidate))) {
				const tls = linksAwsLc(name) ? ["-I", include as string, '-DLM_AWS_LC_VERSION="5.14.0"', '-DLM_AWS_LC_SHA256="0"'] : [];
				const vendorIncludes =
					name === "hash"
						? ["-I", join(ROOT, "benchmarks", "hash", "vendor", "blake3"), "-I", join(ROOT, "benchmarks", "hash", "vendor", "xxhash")]
						: name === "compress"
							? ["-I", join(ROOT, "benchmarks", "compress", "vendor", "zstd"), "-I", join(ROOT, "benchmarks", "compress", "vendor", "lz4")]
							: [];
				let srcPath = join(ROOT, "benchmarks", name, `${name}.c`);
				if (name === "hash") {
					// Host x86 gcc does not recognize ARM64 target("+crc") / target("+sha2") attributes.
					const sanitizeArm = (code: string) =>
						code
							.replace(/,\s*target\("\+crc"\)/g, "")
							.replace(/,\s*target\("\+sha2"\)/g, "")
							.replace(/target\("\+sha2"\)/g, "unused");
					writeFileSync(join(stubDir, "hash_modern.h"), sanitizeArm(readFileSync(join(ROOT, "benchmarks", "hash", "hash_modern.h"), "utf8")));
					srcPath = join(stubDir, "hash_sanitized.c");
					writeFileSync(srcPath, sanitizeArm(readFileSync(join(ROOT, "benchmarks", name, `${name}.c`), "utf8")));
				}
				const checked = runCmd("gcc", [
					"-fsyntax-only",
					"-O3",
					"-std=c11",
					"-Wall",
					"-Wextra",
					"-Werror",
					"-D_GNU_SOURCE",
					"-U__x86_64__",
					"-D__aarch64__",
					"-I",
					stubDir,
					"-I",
					HARNESS_DIR,
					...vendorIncludes,
					...tls,
					srcPath,
				]);
				expect(checked.status, `aarch64 syntax check failed for ${name}:\n${checked.stderr}`).toBe(0);
			}

			const cpuidChecked = runCmd("gcc", [
				"-fsyntax-only",
				"-O2",
				"-Wall",
				"-Wextra",
				"-Werror",
				"-U__x86_64__",
				"-U__i386__",
				"-D__aarch64__",
				"-I",
				stubDir,
				join(ROOT, "runner", "cpuid.c"),
			]);
			expect(cpuidChecked.status, `aarch64 syntax check failed for runner/cpuid.c:\n${cpuidChecked.stderr}`).toBe(0);
		}, RUN_TIMEOUT_MS);
	}
});
