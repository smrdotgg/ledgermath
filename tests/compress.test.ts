import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIR = join(ROOT, "benchmarks", "compress");
const BIN = join(DIR, "build", "static", "compress");
const CHECK_EVENTS = join(ROOT, "scripts", "check-events.py");
const RUN_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 32 * 1024 * 1024;

type ScheduleEntry = {
	name: string;
	samples: number;
	instance_types?: string[];
	params: Array<{ algorithm: string; direction: string; level: number; size_bytes: number }>;
};
const SCHEDULE = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as { benchmarks: ScheduleEntry[] };
const COMPRESS_ENTRIES = SCHEDULE.benchmarks.filter((entry) => entry.name === "compress");
const SCHEDULED = COMPRESS_ENTRIES.flatMap((entry) => entry.params);

type Ran = { status: number | null; stdout: string; stderr: string; events: Array<Record<string, any>> };

function run(params: Record<string, string>, opts: { quick?: boolean; samples?: string } = {}): Ran {
	const args = opts.quick === false ? [] : ["--quick"];
	const env: Record<string, string | undefined> = {
		...process.env,
		...Object.fromEntries(Object.entries(params).map(([k, v]) => [`LM_PARAM_${k.toUpperCase()}`, v])),
	};
	if (opts.samples !== undefined) env.LM_SAMPLES = opts.samples;
	const done = spawnSync(BIN, args, {
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
		env,
	});
	const events = done.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, any>);
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, events };
}

const observedOf = (ran: Ran) => Object.assign({}, ...ran.events.filter((e) => e.event === "observed").map((e) => e.values)) as Record<string, any>;
const checksumOf = (ran: Ran) => ran.events.find((e) => e.event === "verified")?.checksum as string | undefined;

describe("compress benchmark", () => {
	beforeAll(() => {
		const built = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, "BUILD=static"], { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
		if (built.status !== 0) throw new Error(`compress did not build:\n${built.stdout}${built.stderr}`);
	}, RUN_TIMEOUT_MS);

	test("Makefile exposes compiler and resolved targets", () => {
		for (const target of ["compiler", "resolved"]) {
			const res = spawnSync("make", ["--no-print-directory", "-s", "-C", DIR, target], { encoding: "utf8" });
			expect(res.status, res.stderr).toBe(0);
			expect(res.stdout.trim().length).toBeGreaterThan(0);
		}
	});

	test("schedule.json runs all 12 modern compression Series on the 5 flagship instance types", () => {
		expect(COMPRESS_ENTRIES).toHaveLength(1);
		expect(COMPRESS_ENTRIES[0]?.instance_types).toEqual([
			"c8gn.24xlarge",
			"c8i.24xlarge",
			"c8a.24xlarge",
			"c8i.2xlarge",
			"c8g.2xlarge",
		]);
		expect(COMPRESS_ENTRIES[0]?.samples).toBe(5);
		expect(SCHEDULED).toEqual([
			{ algorithm: "zstd", direction: "compress", level: 1, size_bytes: 65536 },
			{ algorithm: "zstd", direction: "decompress", level: 1, size_bytes: 65536 },
			{ algorithm: "zstd", direction: "compress", level: 3, size_bytes: 65536 },
			{ algorithm: "zstd", direction: "decompress", level: 3, size_bytes: 65536 },
			{ algorithm: "lz4", direction: "compress", level: 1, size_bytes: 65536 },
			{ algorithm: "lz4", direction: "decompress", level: 1, size_bytes: 65536 },
			{ algorithm: "zstd", direction: "compress", level: 1, size_bytes: 1048576 },
			{ algorithm: "zstd", direction: "decompress", level: 1, size_bytes: 1048576 },
			{ algorithm: "zstd", direction: "compress", level: 3, size_bytes: 1048576 },
			{ algorithm: "zstd", direction: "decompress", level: 3, size_bytes: 1048576 },
			{ algorithm: "lz4", direction: "compress", level: 1, size_bytes: 1048576 },
			{ algorithm: "lz4", direction: "decompress", level: 1, size_bytes: 1048576 },
		]);
	});

	test("every scheduled parameter set passes round-trip verification, realistic ratio bounds (2.0x-8.0x), and check-events.py", () => {
		const byPair = new Map<string, { compress?: Record<string, any>; decompress?: Record<string, any>; decompressChecksum?: string }>();
		for (const p of SCHEDULED) {
			const ran = run({
				algorithm: p.algorithm,
				direction: p.direction,
				level: String(p.level),
				size_bytes: String(p.size_bytes),
			}, { quick: true, samples: "2" });
			expect(ran.status, `${JSON.stringify(p)} failed:\n${ran.stderr}`).toBe(0);

			const checked = spawnSync("python3", [CHECK_EVENTS, "--quick", "--samples", "2"], { input: ran.stdout, encoding: "utf8" });
			expect(checked.status, `${JSON.stringify(p)} check-events failed:\n${checked.stdout}${checked.stderr}`).toBe(0);

			const obs = observedOf(ran);
			expect(obs.bytes_per_repetition).toBe(p.size_bytes);
			expect(obs.uncompressed_bytes).toBe(p.size_bytes);
			expect(obs.algorithm_run).toBe(p.algorithm);
			expect(obs.direction).toBe(p.direction);
			expect(obs.level).toBe(p.level);
			expect(obs.corpus).toBe("structured_json_v1");
			expect(typeof obs.library_version).toBe("string");
			expect(obs.library_version).toStartWith(`${p.algorithm}-`);
			expect(Number.isInteger(obs.pinned_cpu)).toBe(true);
			expect(obs.pinned_cpu).toBeGreaterThanOrEqual(0);
			expect(obs.compressed_bytes).toBeGreaterThan(0);
			expect(obs.compressed_bytes).toBeLessThan(p.size_bytes);
			expect(obs.compression_ratio).toBeGreaterThanOrEqual(2.0);
			expect(obs.compression_ratio).toBeLessThanOrEqual(8.0);
			expect(Math.abs(obs.compression_ratio - p.size_bytes / obs.compressed_bytes)).toBeLessThan(0.001);
			expect(checksumOf(ran)).toMatch(/^0x[0-9a-f]{16}$/);

			const key = `${p.algorithm}:${p.level}:${p.size_bytes}`;
			const entry = byPair.get(key) ?? {};
			if (p.direction === "compress") entry.compress = obs;
			else {
				entry.decompress = obs;
				entry.decompressChecksum = checksumOf(ran);
			}
			byPair.set(key, entry);
		}

		// Compress and decompress of the same (algorithm, level, size_bytes) must report identical compressed_bytes & ratio,
		// and all decompress directions for the same size_bytes must reconstruct byte-identical uncompressed output (identical checksum).
		const decChecksumsBySize = new Map<number, Set<string>>();
		for (const [key, pair] of byPair) {
			expect(pair.compress, `missing compress for ${key}`).toBeDefined();
			expect(pair.decompress, `missing decompress for ${key}`).toBeDefined();
			expect(pair.compress!.compressed_bytes).toBe(pair.decompress!.compressed_bytes);
			expect(pair.compress!.compression_ratio).toBe(pair.decompress!.compression_ratio);
			const sz = pair.decompress!.uncompressed_bytes as number;
			const set = decChecksumsBySize.get(sz) ?? new Set<string>();
			set.add(pair.decompressChecksum!);
			decChecksumsBySize.set(sz, set);
		}
		for (const [sz, checksums] of decChecksumsBySize) {
			expect(checksums.size, `zstd and lz4 decompress at size ${sz} must reconstruct identical corpus bytes`).toBe(1);
		}

		// zstd must compress the structured JSON corpus strictly better than lz4 at both sizes.
		for (const sz of [65536, 1048576]) {
			const lz4 = byPair.get(`lz4:1:${sz}`)!.compress!.compression_ratio as number;
			const zstd1 = byPair.get(`zstd:1:${sz}`)!.compress!.compression_ratio as number;
			const zstd3 = byPair.get(`zstd:3:${sz}`)!.compress!.compression_ratio as number;
			expect(zstd1).toBeGreaterThan(lz4);
			expect(zstd3).toBeGreaterThan(lz4);
		}
	}, RUN_TIMEOUT_MS);

	test("handles odd and boundary payload sizes cleanly with lossless round-trip verification", () => {
		for (const size of [1024, 4099, 65537]) {
			for (const [algorithm, level] of [["zstd", "1"], ["zstd", "3"], ["lz4", "1"]] as const) {
				for (const direction of ["compress", "decompress"] as const) {
					const ran = run({ algorithm, direction, level, size_bytes: String(size) }, { quick: true, samples: "1" });
					expect(ran.status, `${algorithm} ${direction} ${size} failed:\n${ran.stderr}`).toBe(0);
					const obs = observedOf(ran);
					expect(obs.bytes_per_repetition).toBe(size);
					expect(obs.compression_ratio).toBeGreaterThan(1.2);
				}
			}
		}
	}, RUN_TIMEOUT_MS);

	test("a non-quick stream passes check-events.py without --quick", () => {
		const ran = run(
			{ algorithm: "lz4", direction: "compress", level: "1", size_bytes: "65536" },
			{ quick: false, samples: "2" },
		);
		expect(ran.status, ran.stderr).toBe(0);
		const checked = spawnSync("python3", [CHECK_EVENTS, "--samples", "2"], { input: ran.stdout, encoding: "utf8" });
		expect(checked.status, `${checked.stdout}${checked.stderr}`).toBe(0);
	}, RUN_TIMEOUT_MS);

	test("refuses invalid parameters with exit 2 after `started` alone", () => {
		for (const params of [
			{ algorithm: "gzip", direction: "compress", level: "1", size_bytes: "65536" },
			{ algorithm: "zstd", direction: "both", level: "1", size_bytes: "65536" },
			{ algorithm: "zstd", direction: "compress", level: "0", size_bytes: "65536" },
			{ algorithm: "zstd", direction: "compress", level: "20", size_bytes: "65536" },
			{ algorithm: "lz4", direction: "compress", level: "2", size_bytes: "65536" },
			{ algorithm: "zstd", direction: "compress", level: "1", size_bytes: "512" },
			{ algorithm: "lz4", direction: "compress", level: "1", size_bytes: "67108865" },
		]) {
			const ran = run(params, { quick: true, samples: "1" });
			expect(ran.status, `expected exit 2 for ${JSON.stringify(params)}`).toBe(2);
			expect(ran.events.map((e) => e.event)).toEqual(["started"]);
		}
	});
});
