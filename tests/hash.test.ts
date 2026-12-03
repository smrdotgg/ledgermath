import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";

// hash hashes an input of size_bytes, byte i holding i mod 256, and its `verified`
// checksum is the last repetition's 64 bits: the CRC, SipHash's result, or the
// SHA-256 digest's last 8 bytes, big-endian. Here each is held to a reference written
// in TypeScript (SHA-256 from node:crypto), at the lengths where padding and tails
// change shape and at every size the schedule runs, on x86_64 and, when an aarch64
// cross-compiler and qemu-user are here, on arm64 (qemu's "max" CPU, which has the
// CRC32 and SHA2 instructions).

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "hash");
const BIN = join(DIR, "build", "static", "hash");
const HARNESS = join(ROOT, "benchmarks", "harness", "c");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
/** A --quick run of 100 MiB, under qemu included, takes seconds; longer on a loaded machine. */
const RUN_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;

const scratch = mkdtempSync(join(tmpdir(), "hash-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ALGORITHMS = ["crc32", "siphash", "sha256"] as const;
type Algorithm = (typeof ALGORITHMS)[number];

/** Around each 8-byte word and each 64-byte block, SHA-256's one- and two-block padding (55, 56), and longer inputs whose tails are not whole words. */
const LENGTHS = [1, 2, 7, 8, 9, 15, 16, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 1024, 4099, 1048576, 1048579];

type Schedule = { benchmarks: Array<{ name: string; params: Array<Record<string, string | number>> }> };
const SCHEDULE = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as Schedule;
const SCHEDULED = SCHEDULE.benchmarks
	.filter((entry) => entry.name === "hash")
	.flatMap((entry) => entry.params)
	.map((params) => ({ algorithm: params.algorithm as Algorithm, size: Number(params.size_bytes) }));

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

/** CRC32C as the crc32 instruction computes it: from 0, no final inversion. */
function crc32c(data: Uint8Array): bigint {
	let crc = 0;
	for (const byte of data) crc = (crc >>> 8) ^ (CRC32C_TABLE[(crc ^ byte) & 0xff] as number);
	return BigInt(crc >>> 0);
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

const REFERENCE: Record<Algorithm, (data: Uint8Array) => bigint> = { crc32: crc32c, siphash: siphash13, sha256: sha256Low64 };

/** What the binary's checksum must be for `algorithm` over `size` bytes of the pattern. */
const expected = (algorithm: Algorithm, size: number) => `0x${REFERENCE[algorithm](input(size)).toString(16).padStart(16, "0")}`;

// ---- running the binary ----

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>> };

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

/** The checks of one architecture's build, run by `command`, which takes paths `paths`. */
function answers(label: string, command: () => string[], paths: Record<Algorithm, string>) {
	describe(`${label}: every length gives the reference's hash`, () => {
		for (const algorithm of ALGORITHMS) {
			test(`${algorithm} at ${LENGTHS.length} lengths from 1 to ${LENGTHS[LENGTHS.length - 1]} bytes`, () => {
				const wrong: string[] = [];
				for (const size of LENGTHS) {
					const ran = run(command(), { algorithm, size_bytes: String(size) });
					const observed = observedOf(ran);
					const want = { status: 0, checksum: expected(algorithm, size), bytes: size, handling: size === 64 ? "fixed_64" : "streaming", path: paths[algorithm] };
					const got = { status: ran.status, checksum: checksumOf(ran), bytes: observed.bytes_per_repetition, handling: observed.input_handling, path: observed.path_taken };
					if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${size} bytes: ${JSON.stringify(got)}, not ${JSON.stringify(want)}\n${ran.stderr}`);
				}
				expect(wrong).toEqual([]);
			}, LENGTHS.length * RUN_TIMEOUT_MS);
		}

		for (const { algorithm, size } of SCHEDULED) {
			test(`the scheduled set ${algorithm} of ${size} bytes`, () => {
				const ran = run(command(), { algorithm, size_bytes: String(size) });
				expect(ran.status, ran.stderr).toBe(0);
				expect(checksumOf(ran)).toBe(expected(algorithm, size));
				expect(observedOf(ran)).toEqual({
					bytes_per_repetition: size,
					algorithm_run: { crc32: "crc32c", siphash: "siphash-1-3", sha256: "sha256" }[algorithm],
					path_taken: paths[algorithm],
					input_handling: size === 64 ? "fixed_64" : "streaming",
				});
			}, RUN_TIMEOUT_MS);
		}
	});
}

// ---- x86_64 ----

describe("hash on this machine", () => {
	beforeAll(() => {
		const built = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "-B", "BUILD=static"], { encoding: "utf8" });
		if (built.status !== 0) throw new Error(`hash did not build:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	test("the references give the known answers the program checks itself against", () => {
		const pattern = input(64);
		expect(crc32c(pattern)).toBe(0xf8a5dd8cn);
		expect(siphash13(pattern)).toBe(0xf17997ec4b4a6065n);
		expect(sha256Low64(pattern)).toBe(0x8c447cd1d9151108n);
		expect(sha256Low64(new TextEncoder().encode("abc"))).toBe(0xb410ff61f20015adn);
		expect(sha256Low64(new Uint8Array(0))).toBe(0xa495991b7852b855n);
		expect(sha256Low64(new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(0xf6ecedd419db06c1n);
	});

	test("the schedule runs each algorithm at 64 bytes and 1 MiB, and crc32 and sha256 at 100 MiB", () => {
		expect(SCHEDULED).toEqual([
			{ algorithm: "crc32", size: 64 },
			{ algorithm: "siphash", size: 64 },
			{ algorithm: "sha256", size: 64 },
			{ algorithm: "crc32", size: 1048576 },
			{ algorithm: "siphash", size: 1048576 },
			{ algorithm: "sha256", size: 1048576 },
			{ algorithm: "crc32", size: 104857600 },
			{ algorithm: "sha256", size: 104857600 },
		]);
	});

	test("a --quick stream at a scheduled size passes check-events.py --quick", () => {
		const ran = run([BIN], { algorithm: "sha256", size_bytes: "1048576" }, "5");
		expect(ran.status, ran.stderr).toBe(0);
		const checked = spawnSync("python3", [CHECK_EVENTS, "--quick"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	}, RUN_TIMEOUT_MS);

	test("refuses a size of 0 or over 1 GiB, and an algorithm it does not have, with exit 2 after `started` alone", () => {
		for (const params of [
			{ algorithm: "sha256", size_bytes: "0" },
			{ algorithm: "crc32", size_bytes: "1073741825" },
			{ algorithm: "md5", size_bytes: "64" },
		]) {
			const ran = run([BIN], params);
			expect(ran.status).toBe(2);
			expect(ran.events.map((event) => event.event)).toEqual(["started"]);
		}
	});

	if (arch() === "x64") {
		const cpuinfo = readFileSync("/proc/cpuinfo", "utf8");
		const sha = /^flags\s*:.*\bsha_ni\b/m.test(cpuinfo) ? "sha-ni" : "scalar";
		answers("x86_64", () => [BIN], { crc32: "sse4.2", siphash: "scalar", sha256: sha });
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
		const built = spawnSync(
			CROSS_CC as string,
			["-O3", "-std=c11", "-Wall", "-Wextra", "-Werror", "-D_GNU_SOURCE", "-static", "-I", HARNESS, "-o", armBin, join(DIR, "hash.c"), join(HARNESS, "lm.c"), "-pthread"],
			{ encoding: "utf8" },
		);
		if (built.status !== 0) throw new Error(`hash did not cross-compile for aarch64:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	answers("arm64", () => [QEMU as string, "-cpu", "max", armBin], { crc32: "armv8-crc", siphash: "scalar", sha256: "sha2-ce" });
});
