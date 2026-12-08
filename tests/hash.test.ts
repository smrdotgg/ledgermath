import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

// hash hashes an input of size_bytes, byte i holding i mod 256, and its `verified`
// checksum is the last repetition's 64 bits: the CRC, SipHash's result, XXH3/XXH64's
// result, the SHA-256 digest's last 8 bytes (big-endian), or the BLAKE3 digest's first
// 8 bytes (big-endian). Here each is held to independent references and official golden
// test vectors at boundary lengths and at every size the schedule runs, on x86_64 and,
// when an aarch64 cross-compiler and qemu-user are here, on arm64.

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "hash");
const BIN = join(DIR, "build", "static", "hash");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
/** A --quick run of 100 MiB, under qemu included, takes seconds; longer on a loaded machine. */
const RUN_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;

const scratch = mkdtempSync(join(tmpdir(), "hash-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const LEGACY_ALGORITHMS = ["crc32", "siphash", "sha256"] as const;
type LegacyAlgorithm = (typeof LEGACY_ALGORITHMS)[number];
const MODERN_ALGORITHMS = ["blake3", "xxh3_64", "xxh64", "crc32c"] as const;
type ModernAlgorithm = (typeof MODERN_ALGORITHMS)[number];
type Algorithm = LegacyAlgorithm | ModernAlgorithm;

/** Around each 8-byte word and each 64-byte block, SHA-256's one- and two-block padding (55, 56), and longer inputs whose tails are not whole words. */
const LENGTHS = [1, 2, 7, 8, 9, 15, 16, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 1024, 4099, 1048576, 1048579];

type Schedule = { benchmarks: Array<{ name: string; instance_types?: string[]; params: Array<Record<string, string | number>> }> };
const SCHEDULE = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as Schedule;
const HASH_ENTRIES = SCHEDULE.benchmarks.filter((entry) => entry.name === "hash");
const SCHEDULED = HASH_ENTRIES
	.flatMap((entry) => entry.params)
	.map((params) => ({ algorithm: params.algorithm as Algorithm, size: Number(params.size_bytes) }));
const LEGACY_SCHEDULED = SCHEDULED.filter((s): s is { algorithm: LegacyAlgorithm; size: number } =>
	(LEGACY_ALGORITHMS as readonly string[]).includes(s.algorithm),
);
const MODERN_SCHEDULED = SCHEDULED.filter((s): s is { algorithm: ModernAlgorithm; size: number } =>
	(MODERN_ALGORITHMS as readonly string[]).includes(s.algorithm),
);

// ---- the references ----

function input(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i++) bytes[i] = i & 0xff;
	return bytes;
}

const CRC32C_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let crc = i;
		for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
		table[i] = crc >>> 0;
	}
	return table;
})();

/** Legacy CRC32C as the crc32 instruction computes it: from 0, no final inversion. */
function crc32c(data: Uint8Array): bigint {
	let crc = 0;
	for (const byte of data) crc = (crc >>> 8) ^ (CRC32C_TABLE[(crc ^ byte) & 0xff] as number);
	return BigInt(crc >>> 0);
}

/** Standard RFC 3720 / iSCSI Castagnoli CRC32C: init 0xffffffff, final XOR 0xffffffff. */
function crc32cIscsi(data: Uint8Array): bigint {
	let crc = 0xffffffff;
	for (const byte of data) crc = (crc >>> 8) ^ (CRC32C_TABLE[(crc ^ byte) & 0xff] as number);
	return BigInt((crc ^ 0xffffffff) >>> 0);
}

const MASK = (1n << 64n) - 1n;
const rotl = (x: bigint, b: bigint) => ((x << b) | (x >> (64n - b))) & MASK;

/** SipHash-1-3 under the key 00 01 .. 0f. */
function siphash13(data: Uint8Array): bigint {
	const k0 = 0x0706050403020100n;
	const k1 = 0x0f0e0d0c0b0a0908n;
	let v0 = 0x736f6d6570736575n ^ k0;
	let v1 = 0x646f72616e646f6dn ^ k1;
	let v2 = 0x6c7967656e657261n ^ k0;
	let v3 = 0x7465646279746573n ^ k1;
	const round = () => {
		v0 = (v0 + v1) & MASK; v1 = rotl(v1, 13n); v1 ^= v0; v0 = rotl(v0, 32n);
		v2 = (v2 + v3) & MASK; v3 = rotl(v3, 16n); v3 ^= v2;
		v0 = (v0 + v3) & MASK; v3 = rotl(v3, 21n); v3 ^= v0;
		v2 = (v2 + v1) & MASK; v1 = rotl(v1, 17n); v1 ^= v2; v2 = rotl(v2, 32n);
	};
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const whole = data.length - (data.length % 8);
	for (let i = 0; i < whole; i += 8) {
		const m = view.getBigUint64(i, true);
		v3 ^= m;
		round();
		v0 ^= m;
	}
	let b = BigInt(data.length & 0xff) << 56n;
	for (let i = whole; i < data.length; i++) b |= BigInt(data[i] as number) << BigInt(8 * (i - whole));
	v3 ^= b;
	round();
	v0 ^= b;
	v2 ^= 0xffn;
	round();
	round();
	round();
	return v0 ^ v1 ^ v2 ^ v3;
}

function sha256Low64(data: Uint8Array): bigint {
	return createHash("sha256").update(data).digest().readBigUInt64BE(24);
}

/** Pure TypeScript XXH64 (seed 0) reference for independent verification across arbitrary lengths. */
function xxh64Ref(data: Uint8Array): bigint {
	const P1 = 0x9e3779b185ebca87n;
	const P2 = 0xc2b2ae3d27d4eb4fn;
	const P3 = 0x165667b19e3779f9n;
	const P4 = 0x85ebca77c2b2ae63n;
	const P5 = 0x27d4eb2f165667c5n;
	const round = (acc: bigint, lane: bigint) => (rotl((acc + lane * P2) & MASK, 31n) * P1) & MASK;
	const merge = (acc: bigint, val: bigint) => (((acc ^ round(0n, val)) * P1) + P4) & MASK;
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const len = data.length;
	let h: bigint;
	let i = 0;
	if (len >= 32) {
		let v1 = (P1 + P2) & MASK;
		let v2 = P2;
		let v3 = 0n;
		let v4 = (-P1) & MASK;
		for (; i + 32 <= len; i += 32) {
			v1 = round(v1, view.getBigUint64(i, true));
			v2 = round(v2, view.getBigUint64(i + 8, true));
			v3 = round(v3, view.getBigUint64(i + 16, true));
			v4 = round(v4, view.getBigUint64(i + 24, true));
		}
		h = (rotl(v1, 1n) + rotl(v2, 7n) + rotl(v3, 12n) + rotl(v4, 18n)) & MASK;
		h = merge(h, v1);
		h = merge(h, v2);
		h = merge(h, v3);
		h = merge(h, v4);
	} else {
		h = P5;
	}
	h = (h + BigInt(len)) & MASK;
	for (; i + 8 <= len; i += 8) {
		h = ((rotl(h ^ round(0n, view.getBigUint64(i, true)), 27n) * P1) + P4) & MASK;
	}
	if (i + 4 <= len) {
		h = ((rotl(h ^ ((BigInt(view.getUint32(i, true)) * P1) & MASK), 23n) * P2) + P3) & MASK;
		i += 4;
	}
	for (; i < len; i++) {
		h = (rotl(h ^ ((BigInt(data[i] as number) * P5) & MASK), 11n) * P1) & MASK;
	}
	h ^= h >> 33n;
	h = (h * P2) & MASK;
	h ^= h >> 29n;
	h = (h * P3) & MASK;
	h ^= h >> 32n;
	return h;
}

const REFERENCE: Record<LegacyAlgorithm | "crc32c" | "xxh64", (data: Uint8Array) => bigint> = {
	crc32: crc32c,
	siphash: siphash13,
	sha256: sha256Low64,
	crc32c: crc32cIscsi,
	xxh64: xxh64Ref,
};

/** What the binary's checksum must be for `algorithm` over `size` bytes of the pattern. */
const expected = (algorithm: keyof typeof REFERENCE, size: number) => `0x${REFERENCE[algorithm](input(size)).toString(16).padStart(16, "0")}`;

/** Official BLAKE3 golden answers on the byte-i = i mod 256 pattern (matches i mod 251 for len <= 251). */
const BLAKE3_PATTERN_GOLDEN: ReadonlyArray<{ size: number; checksum: string }> = [
	{ size: 1, checksum: "0x2d3adedff11b61f1" },
	{ size: 3, checksum: "0xe1be4d7a8ab5560a" },
	{ size: 64, checksum: "0x4eed7141ea4a5cd4" },
	{ size: 65, checksum: "0xde1e5fa0be70df6d" },
	{ size: 4096, checksum: "0x0b3dda6fbfe01c93" },
	{ size: 65536, checksum: "0xf16c9f867cc5384c" },
	{ size: 1048576, checksum: "0x64479cf729396021" },
];

/** Official XXH3_64bits golden answers on the byte-i = i mod 256 pattern. */
const XXH3_PATTERN_GOLDEN: ReadonlyArray<{ size: number; checksum: string }> = [
	{ size: 64, checksum: "0x6187eb9089b0ed55" },
	{ size: 4096, checksum: "0xeb4b7c3707879151" },
	{ size: 65536, checksum: "0x9a1db56d610a5516" },
	{ size: 1048576, checksum: "0xd36c0e13a3df139e" },
];

// ---- running the binary ----

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>> };

const PARALLEL = Math.max(1, Math.min(4, availableParallelism()));

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]!);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	return out;
}

async function runAsync(command: string[], params: Record<string, string>, samples = "1"): Promise<Ran> {
	const proc = Bun.spawn([...command, "--quick"], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, LM_SAMPLES: samples, ...Object.fromEntries(Object.entries(params).map(([key, value]) => [`LM_PARAM_${key.toUpperCase()}`, value])) },
	});
	const timer = setTimeout(() => proc.kill(), RUN_TIMEOUT_MS);
	try {
		const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		const events = stdout
			.split("\n")
			.filter((line) => line.startsWith("{"))
			.map((line) => JSON.parse(line) as Record<string, any>);
		return { status, stdout, stderr, events };
	} finally {
		clearTimeout(timer);
	}
}

function run(command: string[], params: Record<string, string>, samples = "1"): Ran {
	const [file, ...prefix] = command as [string, ...string[]];
	const done = spawnSync(file, [...prefix, "--quick"], {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
		env: { ...process.env, LM_SAMPLES: samples, ...Object.fromEntries(Object.entries(params).map(([key, value]) => [`LM_PARAM_${key.toUpperCase()}`, value])) },
	});
	const events = done.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, any>);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events };
}

const checksumOf = (ran: Ran) => ran.events.find((event) => event.event === "verified")?.checksum as string | undefined;
const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((event) => event.event === "observed").map((event) => event.values)) as Record<string, unknown>;

/** Expected path_taken for blake3 and xxh3_64 given architecture, CPU capabilities, and input length. */
type ModernPaths = {
	blake3Short: string;
	blake3Mid: string;
	blake3Long: string;
	xxh3Long: string;
};

/** The checks of one architecture's build, run by `command`, which takes paths `paths`. */
function answers(label: string, command: () => string[], paths: Record<LegacyAlgorithm, string>, crc32cPath: string, modernPaths: ModernPaths) {
	describe(`${label}: every length gives the reference's hash`, () => {
		for (const algorithm of LEGACY_ALGORITHMS) {
			test(`${algorithm} at ${LENGTHS.length} lengths from 1 to ${LENGTHS[LENGTHS.length - 1]} bytes`, async () => {
				const cmd = command();
				const wrong = (
					await mapLimit(LENGTHS, PARALLEL, async (size) => {
						const ran = await runAsync(cmd, { algorithm, size_bytes: String(size) });
						const observed = observedOf(ran);
						const want = { status: 0, checksum: expected(algorithm, size), bytes: size, handling: size === 64 ? "fixed_64" : "streaming", path: paths[algorithm] };
						const got = { status: ran.status, checksum: checksumOf(ran), bytes: observed.bytes_per_repetition, handling: observed.input_handling, path: observed.path_taken };
						return JSON.stringify(got) !== JSON.stringify(want) ? `${size} bytes: ${JSON.stringify(got)}, not ${JSON.stringify(want)}\n${ran.stderr}` : null;
					})
				).filter((x): x is string => x !== null);
				expect(wrong).toEqual([]);
			}, LENGTHS.length * RUN_TIMEOUT_MS);
		}

		for (const algorithm of ["crc32c", "xxh64"] as const) {
			test(`${algorithm} at ${LENGTHS.length} boundary lengths matches pure-TS reference`, async () => {
				const cmd = command();
				const wrong = (
					await mapLimit(LENGTHS, PARALLEL, async (size) => {
						const ran = await runAsync(cmd, { algorithm, size_bytes: String(size) });
						const observed = observedOf(ran);
						const want = {
							status: 0,
							checksum: expected(algorithm, size),
							bytes: size,
							handling: "streaming",
							algorithm_run: algorithm === "crc32c" ? "crc32c-iscsi" : "xxh64",
							path: algorithm === "crc32c" ? crc32cPath : "scalar",
						};
						const got = {
							status: ran.status,
							checksum: checksumOf(ran),
							bytes: observed.bytes_per_repetition,
							handling: observed.input_handling,
							algorithm_run: observed.algorithm_run,
							path: observed.path_taken,
						};
						return JSON.stringify(got) !== JSON.stringify(want) ? `${size} bytes: ${JSON.stringify(got)}, not ${JSON.stringify(want)}\n${ran.stderr}` : null;
					})
				).filter((x): x is string => x !== null);
				expect(wrong).toEqual([]);
			}, LENGTHS.length * RUN_TIMEOUT_MS);
		}

		test("blake3 matches official golden vectors across small, chunk-boundary, and streaming sizes", async () => {
			const cmd = command();
			const runs = await mapLimit(BLAKE3_PATTERN_GOLDEN, PARALLEL, async ({ size, checksum }) => ({
				size,
				checksum,
				ran: await runAsync(cmd, { algorithm: "blake3", size_bytes: String(size) }),
			}));
			for (const { size, checksum, ran } of runs) {
				expect(ran.status, ran.stderr).toBe(0);
				expect(checksumOf(ran)).toBe(checksum);
				const obs = observedOf(ran);
				expect(obs.bytes_per_repetition).toBe(size);
				expect(obs.algorithm_run).toBe("blake3");
				expect(obs.input_handling).toBe("streaming");
				const wantPath = size < 4096 ? modernPaths.blake3Short : size < 8192 ? modernPaths.blake3Mid : modernPaths.blake3Long;
				expect(obs.path_taken).toBe(wantPath);
			}
		}, RUN_TIMEOUT_MS);

		test("xxh3_64 matches golden vectors across small, page, and streaming sizes", async () => {
			const cmd = command();
			const runs = await mapLimit(XXH3_PATTERN_GOLDEN, PARALLEL, async ({ size, checksum }) => ({
				size,
				checksum,
				ran: await runAsync(cmd, { algorithm: "xxh3_64", size_bytes: String(size) }),
			}));
			for (const { size, checksum, ran } of runs) {
				expect(ran.status, ran.stderr).toBe(0);
				expect(checksumOf(ran)).toBe(checksum);
				const obs = observedOf(ran);
				expect(obs.bytes_per_repetition).toBe(size);
				expect(obs.algorithm_run).toBe("xxh3-64");
				expect(obs.input_handling).toBe("streaming");
				expect(obs.path_taken).toBe(size <= 240 ? "scalar" : modernPaths.xxh3Long);
			}
		}, RUN_TIMEOUT_MS);

		test("path_taken distinguishes short vs long inputs for xxh3_64 (<= 240 B scalar vs > 240 B SIMD) and blake3", async () => {
			const cmd = command();
			const cases = [
				...([[64, "scalar"], [240, "scalar"], [241, modernPaths.xxh3Long], [4096, modernPaths.xxh3Long]] as const).map(([size, want]) => ({ algorithm: "xxh3_64", size, want })),
				...([[64, modernPaths.blake3Short], [1024, modernPaths.blake3Short], [4096, modernPaths.blake3Mid], [8192, modernPaths.blake3Long]] as const).map(([size, want]) => ({ algorithm: "blake3", size, want })),
			];
			const runs = await mapLimit(cases, PARALLEL, async (c) => ({ ...c, ran: await runAsync(cmd, { algorithm: c.algorithm, size_bytes: String(c.size) }) }));
			for (const { want, ran } of runs) {
				expect(ran.status, ran.stderr).toBe(0);
				expect(observedOf(ran).path_taken).toBe(want);
			}
		}, RUN_TIMEOUT_MS);

		for (const { algorithm, size } of LEGACY_SCHEDULED) {
			test(`the legacy scheduled set ${algorithm} of ${size} bytes`, () => {
				const ran = run(command(), { algorithm, size_bytes: String(size) });
				expect(ran.status, ran.stderr).toBe(0);
				expect(checksumOf(ran)).toBe(expected(algorithm, size));
				expect(observedOf(ran)).toEqual({
					bytes_per_repetition: size,
					algorithm_run: { crc32: "crc32c", siphash: "siphash-1-3", sha256: "sha256" }[algorithm],
					path_taken: paths[algorithm],
					input_handling: size === 64 ? "fixed_64" : "streaming",
					pinned_cpu: expect.any(Number),
				});
			}, RUN_TIMEOUT_MS);
		}

		for (const { algorithm, size } of MODERN_SCHEDULED) {
			test(`the modern scheduled set ${algorithm} of ${size} bytes`, () => {
				const ran = run(command(), { algorithm, size_bytes: String(size) });
				expect(ran.status, ran.stderr).toBe(0);
				const obs = observedOf(ran);
				expect(obs.bytes_per_repetition).toBe(size);
				expect(obs.input_handling).toBe("streaming");
				expect(typeof obs.pinned_cpu).toBe("number");
				expect(obs.pinned_cpu).toBeGreaterThanOrEqual(0);
				if (algorithm === "crc32c") expect(checksumOf(ran)).toBe(expected("crc32c", size));
				else if (algorithm === "blake3") expect(checksumOf(ran)).toBe(BLAKE3_PATTERN_GOLDEN.find((v) => v.size === size)?.checksum);
				else if (algorithm === "xxh3_64") expect(checksumOf(ran)).toBe(XXH3_PATTERN_GOLDEN.find((v) => v.size === size)?.checksum);
			}, RUN_TIMEOUT_MS);
		}
	});
}

// ---- x86_64 ----

describe("hash on this machine", () => {
	beforeAll(() => {
		const built = spawnSync("make", ["--no-print-directory", `-j${PARALLEL}`, "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
		if (built.status !== 0) throw new Error(`hash did not build:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	test("the references give the known answers the program checks itself against", () => {
		const pattern = input(64);
		expect(crc32c(pattern)).toBe(0xf8a5dd8cn);
		expect(crc32cIscsi(new Uint8Array(0))).toBe(0x00000000n);
		expect(crc32cIscsi(new TextEncoder().encode("123456789"))).toBe(0xe3069283n);
		expect(siphash13(pattern)).toBe(0xf17997ec4b4a6065n);
		expect(sha256Low64(pattern)).toBe(0x8c447cd1d9151108n);
		expect(sha256Low64(new TextEncoder().encode("abc"))).toBe(0xb410ff61f20015adn);
		expect(sha256Low64(new Uint8Array(0))).toBe(0xa495991b7852b855n);
		expect(sha256Low64(new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(0xf6ecedd419db06c1n);
		expect(xxh64Ref(new Uint8Array(0))).toBe(0xef46db3751d8e999n);
	});

	test("official BLAKE3, XXH3, XXH64, and CRC32C golden test vectors pass in a standalone verification driver", () => {
		// Compiles a tiny test driver against vendored BLAKE3 + xxHash headers to verify official spec vectors
		// on exact upstream test buffers (i % 251 for BLAKE3, PRIME32/PRIME64 sanity buffer for XXH3/XXH64).
		const driverSrc = join(scratch, "vectors.c");
		const driverBin = join(scratch, "vectors");
		writeFileSync(
			driverSrc,
			`
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "blake3.h"
#define XXH_INLINE_ALL
#include "xxhash.h"

static uint64_t be64(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v = (v << 8) | p[i];
    return v;
}

int main(void) {
    uint8_t b3buf[4096];
    for (size_t i = 0; i < sizeof(b3buf); i++) b3buf[i] = (uint8_t)(i % 251U);
    struct { size_t len; uint64_t want; } b3v[] = {
        {    0, 0xaf1349b9f5f9a1a6ULL },
        {    1, 0x2d3adedff11b61f1ULL },
        {    3, 0xe1be4d7a8ab5560aULL },
        {   64, 0x4eed7141ea4a5cd4ULL },
        {   65, 0xde1e5fa0be70df6dULL },
        { 1024, 0x42214739f095a406ULL },
        { 1025, 0xd00278ae47eb27b3ULL },
        { 2048, 0xe776b6028c7cd22aULL },
        { 4096, 0x015094013f57a527ULL },
    };
    for (size_t k = 0; k < sizeof(b3v)/sizeof(b3v[0]); k++) {
        blake3_hasher h; uint8_t out[BLAKE3_OUT_LEN];
        blake3_hasher_init(&h); blake3_hasher_update(&h, b3buf, b3v[k].len); blake3_hasher_finalize(&h, out, BLAKE3_OUT_LEN);
        if (be64(out) != b3v[k].want) { fprintf(stderr, "blake3 fail len=%zu\\n", b3v[k].len); return 1; }
    }
    uint8_t xbuf[1024];
    uint64_t bg = 2654435761ULL;
    for (size_t i = 0; i < sizeof(xbuf); i++) { xbuf[i] = (uint8_t)(bg >> 56); bg *= 11400714785074694797ULL; }
    if (XXH3_64bits(xbuf, 0) != 0x2d06800538d394c2ULL) return 2;
    if (XXH3_64bits(xbuf, 64) != 0x9cb48487720ec49dULL) return 3;
    if (XXH3_64bits(xbuf, 240) != 0x81c3c2b67f568ccfULL) return 4;
    if (XXH3_64bits(xbuf, 241) != 0xc5a639ecd2030e5eULL) return 5;
    if (XXH3_64bits(xbuf, 1024) != 0xdd85c9b5c1109c5cULL) return 6;
    if (XXH64(xbuf, 0, 0) != 0xef46db3751d8e999ULL) return 7;
    if (XXH64(xbuf, 64, 0) != 0xef558f8acac2b5cdULL) return 8;
    if (XXH64(xbuf, 1024, 0) != 0x4775bf7cace4d177ULL) return 9;
    return 0;
}
`,
		);
		const objDir = join(DIR, "build", "static", "obj");
		const b3Objs = ["blake3.o", "blake3_dispatch.o", "blake3_portable.o", "blake3_sse2.o", "blake3_sse41.o", "blake3_avx2.o", "blake3_avx512.o"].map((f) => join(objDir, f));
		const cc = spawnSync("gcc", ["-O2", "-std=c11", "-I", join(DIR, "vendor", "blake3"), "-I", join(DIR, "vendor", "xxhash"), "-o", driverBin, driverSrc, ...b3Objs], { encoding: "utf8" });
		expect(cc.status, cc.stderr).toBe(0);
		const res = spawnSync(driverBin, [], { encoding: "utf8" });
		expect(res.status, res.stderr).toBe(0);
	});

	test("the schedule preserves all 8 legacy hash sets and adds 12 modern flagship sets (blake3, xxh3_64, crc32c)", () => {
		expect(LEGACY_SCHEDULED).toEqual([
			{ algorithm: "crc32", size: 64 },
			{ algorithm: "siphash", size: 64 },
			{ algorithm: "sha256", size: 64 },
			{ algorithm: "crc32", size: 1048576 },
			{ algorithm: "siphash", size: 1048576 },
			{ algorithm: "sha256", size: 1048576 },
			{ algorithm: "crc32", size: 104857600 },
			{ algorithm: "sha256", size: 104857600 },
		]);
		expect(MODERN_SCHEDULED).toEqual([
			{ algorithm: "blake3", size: 64 },
			{ algorithm: "blake3", size: 4096 },
			{ algorithm: "blake3", size: 65536 },
			{ algorithm: "blake3", size: 1048576 },
			{ algorithm: "xxh3_64", size: 64 },
			{ algorithm: "xxh3_64", size: 4096 },
			{ algorithm: "xxh3_64", size: 65536 },
			{ algorithm: "xxh3_64", size: 1048576 },
			{ algorithm: "crc32c", size: 64 },
			{ algorithm: "crc32c", size: 4096 },
			{ algorithm: "crc32c", size: 65536 },
			{ algorithm: "crc32c", size: 1048576 },
		]);
	});

	test("a --quick stream at scheduled sizes passes check-events.py --quick for both legacy and modern algorithms", () => {
		for (const params of [
			{ algorithm: "sha256", size_bytes: "1048576" },
			{ algorithm: "blake3", size_bytes: "65536" },
			{ algorithm: "xxh3_64", size_bytes: "65536" },
			{ algorithm: "crc32c", size_bytes: "65536" },
		]) {
			const ran = run([BIN], params, "5");
			expect(ran.status, ran.stderr).toBe(0);
			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
		}
	}, RUN_TIMEOUT_MS);

	test("refuses a size of 0 or over 1 GiB, and an algorithm it does not have, with exit 2 after `started` alone", () => {
		for (const params of [
			{ algorithm: "sha256", size_bytes: "0" },
			{ algorithm: "crc32", size_bytes: "1073741825" },
			{ algorithm: "blake3", size_bytes: "0" },
			{ algorithm: "md5", size_bytes: "64" },
		]) {
			const ran = run([BIN], params);
			expect(ran.status).toBe(2);
			expect(ran.events.map((event) => event.event)).toEqual(["started"]);
		}
	});

	if (arch() === "x64") {
		const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
		const hasFlag = (flag: string) => new RegExp(`^flags\\s*:.*\\b${flag}\\b`, "m").test(cpuinfo);
		const sha = hasFlag("sha_ni") ? "sha-ni" : "scalar";
		const crc32cPath = hasFlag("sse4_2") ? "sse4.2" : "software";
		const hasAvx512 = hasFlag("avx512f") && hasFlag("avx512vl");
		const hasAvx2 = hasFlag("avx2");
		const hasSse41 = hasFlag("sse4_1");
		const blake3Short = hasAvx512 ? "avx512" : hasSse41 ? "sse4.1" : "sse2";
		const blake3Mid = hasAvx512 ? "avx512" : hasSse41 ? "sse4.1" : "sse2";
		const blake3Long = hasAvx512 ? "avx512" : hasAvx2 ? "avx2" : hasSse41 ? "sse4.1" : "sse2";
		const xxh3Long = hasAvx512 ? "avx512" : hasAvx2 ? "avx2" : "sse2";
		answers("x86_64", () => [BIN], { crc32: "sse4.2", siphash: "scalar", sha256: sha }, crc32cPath, { blake3Short, blake3Mid, blake3Long, xxh3Long });

		if (hasAvx2) {
			test("blake3 without AVX-512 reports sse4.1 for short inputs (< 8192 B) and avx2 for >= 8192 B", () => {
				const avx2Bin = join(scratch, "hash-no-avx512");
				const b3 = join(DIR, "vendor", "blake3");
				const objDir = join(DIR, "build", "static", "obj");
				const cc = spawnSync(
					"gcc",
					[
						"-O3", "-march=native", "-std=c11", "-Wall", "-Wextra", "-Werror", "-D_GNU_SOURCE",
						"-DBLAKE3_NO_AVX512",
						"-I", join(ROOT, "benchmarks", "harness", "c"),
						"-I", b3,
						"-I", join(DIR, "vendor", "xxhash"),
						"-o", avx2Bin,
						join(DIR, "hash.c"),
						join(ROOT, "benchmarks", "harness", "c", "lm.c"),
						join(ROOT, "benchmarks", "harness", "c", "lm_fixed.c"),
						join(b3, "blake3.c"),
						join(b3, "blake3_dispatch.c"),
						join(b3, "blake3_portable.c"),
						join(objDir, "blake3_sse2.o"),
						join(objDir, "blake3_sse41.o"),
						join(objDir, "blake3_avx2.o"),
						"-pthread",
					],
					{ encoding: "utf8" },
				);
				expect(cc.status, cc.stderr).toBe(0);
				for (const [size, want] of [[64, "sse4.1"], [1024, "sse4.1"], [4096, "sse4.1"], [8192, "avx2"], [65536, "avx2"]] as const) {
					const ran = run([avx2Bin], { algorithm: "blake3", size_bytes: String(size) });
					expect(ran.status, ran.stderr).toBe(0);
					expect(observedOf(ran).path_taken).toBe(want);
				}
			}, RUN_TIMEOUT_MS);
		}
	}
});

// ---- arm64, when it can be built and run here ----

const onPath = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0;
const CROSS_CC = process.env.LM_AARCH64_CC ?? (onPath("aarch64-linux-gnu-gcc") ? "aarch64-linux-gnu-gcc" : null);
const QEMU = process.env.LM_AARCH64_QEMU ?? ["qemu-aarch64-static", "qemu-aarch64"].find(onPath) ?? null;
const ARM_REQUIRED = process.env.LM_AARCH64_REQUIRED === "1";
if ((CROSS_CC === null || QEMU === null) && ARM_REQUIRED) throw new Error("LM_AARCH64_REQUIRED=1, but aarch64-linux-gnu-gcc or qemu-aarch64 is not here");

describe.if(CROSS_CC !== null && QEMU !== null)("hash on arm64, under qemu", () => {
	const armBin = join(scratch, "hash-aarch64");
	beforeAll(() => {
		const b3 = join(DIR, "vendor", "blake3");
		const built = spawnSync(
			CROSS_CC as string,
			[
				"-O3", "-std=c11", "-Wall", "-Wextra", "-D_GNU_SOURCE", "-DBLAKE3_USE_NEON=1", "-static",
				"-I", join(ROOT, "benchmarks", "harness", "c"),
				"-I", b3,
				"-I", join(DIR, "vendor", "xxhash"),
				"-o", armBin,
				join(DIR, "hash.c"),
				join(ROOT, "benchmarks", "harness", "c", "lm.c"),
				join(ROOT, "benchmarks", "harness", "c", "lm_fixed.c"),
				join(b3, "blake3.c"),
				join(b3, "blake3_dispatch.c"),
				join(b3, "blake3_portable.c"),
				join(b3, "blake3_neon.c"),
				"-pthread",
			],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`hash did not cross-compile for aarch64:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	answers(
		"arm64",
		() => [QEMU as string, "-cpu", "max", armBin],
		{ crc32: "armv8-crc", siphash: "scalar", sha256: "sha2-ce" },
		"armv8-crc",
		{ blake3Short: "portable", blake3Mid: "neon", blake3Long: "neon", xxh3Long: "neon" },
	);
});
