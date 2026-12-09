import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AWS_REGIONS, TIMETABLE_ROWS } from "../data/timetable";
import { MATRICES } from "../data/regions";
import { EXCERPTS, excerptId, isArm, lacksShaNi, pathTaken } from "./excerpts";

const ROOT = join(import.meta.dir, "..", "..", "..");

describe("code excerpts", () => {
	for (const [id, excerpt] of Object.entries(EXCERPTS)) {
		test(`${id}: every line is the file's, inside the range it links to`, () => {
			const file = readFileSync(join(ROOT, excerpt.path), "utf8").split("\n");
			expect(excerpt.to).toBeLessThanOrEqual(file.length);
			expect(excerpt.lines[0]).toEqual(expect.objectContaining({ line: excerpt.from }));
			expect(excerpt.lines[excerpt.lines.length - 1]).toEqual(expect.objectContaining({ line: excerpt.to }));
			let last = excerpt.from - 1;
			let gap = false;
			for (const l of excerpt.lines) {
				if ("gap" in l) {
					gap = true;
					continue;
				}
				expect(l.line).toBeGreaterThan(last);
				expect(l.line).toBeLessThanOrEqual(excerpt.to);
				// Lines left out are marked: a jump without a gap would read as adjacent lines.
				if (!gap && last >= excerpt.from) expect(l.line).toBe(last + 1);
				expect(l.text).toBe(file[l.line - 1]!);
				last = l.line;
				gap = false;
			}
		});
	}

	const rows = [
		...TIMETABLE_ROWS.map((r) => ({ name: `timetable row ${r.key}`, benchmark: r.benchmark, params: r.params })),
		...MATRICES.flatMap((m) => AWS_REGIONS.map((to) => ({ name: `/regions ${m.key} to ${to}`, benchmark: m.def.benchmark, params: { ...m.def.params, ...(m.to(to).params ?? {}) } }))),
	];
	test("the rows include every /regions matrix: TLS 1.3 handshakes and 2-day-aged GETs among them", () => {
		for (const key of ["s3-throughput-16", "s3-get-reused", "s3-get-aged-reused", "s3-get-aged-new", "tcp-rtt", "tls-rtt"]) {
			expect(rows.filter((r) => r.name.startsWith(`/regions ${key} to `))).toHaveLength(AWS_REGIONS.length);
		}
		expect(excerptId("net_region_mesh", { target_region: "eu-west-1" }, false)).toBe("net-region-mesh");
		expect(excerptId("http_get", { connection: "new", aged_days: 2 }, false)).toBe("http-get-new");
	});

	for (const row of rows) {
		test(`${row.name} (${row.benchmark}) shows an excerpt on x86_64 and on arm64`, () => {
			for (const arm of [false, true]) {
				const id = excerptId(row.benchmark, row.params, arm);
				expect(id).toBeDefined();
				expect(EXCERPTS[id!]).toBeDefined();
			}
		});
	}

	test("each excerpt is some row's", () => {
		const used = new Set(rows.flatMap((r) => [false, true].map((arm) => excerptId(r.benchmark, r.params, arm))));
		// A row's list of params ("one of") resolves by architecture alone; a Series names one of them.
		for (const path of ["avx2", "neon"]) for (const threads of [1, "all"]) used.add(excerptId("memory_read", { threads, path }, false));
		// SHA-256 on an x86_64 CPU without SHA-NI (m5.large) takes the scalar path.
		for (const r of rows) used.add(excerptId(r.benchmark, r.params, false, pathTaken("m5.large", undefined)));
		// Scheduled benchmarks not yet in TIMETABLE_ROWS still resolve excerpts on Series provenance / op pages.
		used.add(excerptId("memory_stream", { array_bytes: 1073741824, kernel: "triad", threads: "all", numa: "local" }, false));
		used.add(excerptId("memory_stream", { array_bytes: 1073741824, kernel: "triad", threads: 1, numa: "local" }, false));
		used.add(excerptId("sort", { size_bytes: 536870912, threads: "all" }, false));
		// s3_put_throughput has no timetable row: its PUT and Multipart Upload Series show their own excerpts on /op and /compare.
		used.add(excerptId("s3_put_throughput", { mode: "put", object_bytes: 16777216 }, false));
		used.add(excerptId("s3_put_throughput", { mode: "mpu", object_bytes: 1073741824, part_bytes: 67108864 }, true));
		expect(Object.keys(EXCERPTS).filter((id) => !used.has(id))).toEqual([]);
	});

	test("memory_stream and all-thread sort resolve to their own excerpts", () => {
		expect(excerptId("memory_stream", { array_bytes: 1073741824, kernel: "triad", threads: "all", numa: "local" }, false)).toBe("memory-stream");
		expect(excerptId("memory_stream", { array_bytes: 1073741824, kernel: "triad", threads: 1, numa: "local" }, true)).toBe("memory-stream-1t");
		expect(EXCERPTS["memory-stream"]).toBeDefined();
		expect(EXCERPTS["memory-stream-1t"]!.lines.some((l) => "text" in l && l.text.includes("single_run"))).toBe(true);
		expect(excerptId("sort", { size_bytes: 1048576 }, false)).toBe("sort");
		expect(excerptId("sort", { size_bytes: 536870912, threads: 1 }, false)).toBe("sort");
		expect(excerptId("sort", { size_bytes: 536870912, threads: "all" }, false)).toBe("sort-all");
		expect(excerptId("sort", { size_bytes: 536870912, threads: "all" }, true)).toBe("sort-all");
		expect(EXCERPTS["sort-all"]!.lines.some((l) => "text" in l && l.text.includes("sort_pool_run"))).toBe(true);
	});

	test("s3_put_throughput's PUT and Multipart Upload Series resolve to their own excerpts on both architectures", () => {
		for (const arm of [false, true]) {
			expect(excerptId("s3_put_throughput", { mode: "put", object_bytes: 4096 }, arm)).toBe("s3-put-throughput");
			expect(excerptId("s3_put_throughput", { mode: "mpu", object_bytes: 10737418240, part_bytes: 67108864 }, arm)).toBe("s3-put-throughput-mpu");
		}
		expect(EXCERPTS["s3-put-throughput"]!.lines.some((l) => "text" in l && l.text.includes("lm_hist_add"))).toBe(true);
		// A 4 KiB PUT's single write of headers and body, and a larger PUT's streamed body: both branches, since one excerpt serves every size.
		const text = EXCERPTS["s3-put-throughput"]!.lines.flatMap((l) => ("text" in l ? [l.text] : []));
		expect(text.some((t) => t.includes("hdr_len + (size_t)body_bytes, deadline_ns"))).toBe(true);
		expect(text.some((t) => t.includes("while (sent < body_bytes)"))).toBe(true);
		expect(EXCERPTS["s3-put-throughput-mpu"]!.lines.some((l) => "text" in l && l.text.includes("ctrl_complete_mpu"))).toBe(true);
	});

	test("hash's SHA-256 on m5.large (Skylake, no SHA-NI) shows the scalar loop it runs, of 64 B and of more", () => {
		for (const t of ["m5.large", "m5d.xlarge", "c5.2xlarge", "r5n.large", "m5zn.large"]) expect(lacksShaNi(t)).toBe(true);
		for (const t of ["m5a.large", "c5a.xlarge", "c8i.2xlarge", "c8a.2xlarge", "c6i.8xlarge", "i4i.2xlarge", "m6id.2xlarge", "c8g.2xlarge"]) expect(lacksShaNi(t)).toBe(false);
		// The 2026-12 fleet: Granite Rapids, EPYC 9R45, Emerald Rapids and Graviton4 all have SHA extensions.
		for (const t of ["c8i.24xlarge", "c8a.24xlarge", "i7i.4xlarge", "c8gn.24xlarge", "c8gn.16xlarge", "c8gn.8xlarge", "i8g.4xlarge"]) expect(lacksShaNi(t)).toBe(false);
		for (const [size, id] of [[64, "hash-sha256-64-x86-scalar"], [4096, "hash-sha256-x86-scalar"]] as const) {
			expect(excerptId("hash", { algorithm: "sha256", size_bytes: size }, isArm("m5.large"), pathTaken("m5.large", undefined))).toBe(id);
			expect(EXCERPTS[id]!.lines.some((l) => "text" in l && l.text.includes("sha256_compress_scalar"))).toBe(true);
			expect(EXCERPTS[id]!.lines.some((l) => "text" in l && l.text.includes("sha256_compress_ni"))).toBe(false);
		}
		// A Run's own path_taken wins over the machine's.
		expect(excerptId("hash", { algorithm: "sha256", size_bytes: 64 }, false, pathTaken("c8i.2xlarge", "scalar"))).toBe("hash-sha256-64-x86-scalar");
		expect(excerptId("hash", { algorithm: "sha256", size_bytes: 64 }, false, pathTaken("m5.large", "sha-ni"))).toBe("hash-sha256-64-x86");
		expect(excerptId("hash", { algorithm: "sha256", size_bytes: 64 }, false, pathTaken("c8i.2xlarge", undefined))).toBe("hash-sha256-64-x86");
	});

	test("Graviton instance types are arm64, the rest x86_64", () => {
		for (const t of ["c8g.2xlarge", "i4g.2xlarge", "m6gd.large", "c7gn.xlarge", "c8gn.24xlarge", "c8gn.16xlarge", "c8gn.8xlarge", "i8g.4xlarge"]) expect(isArm(t)).toBe(true);
		for (const t of ["c8i.2xlarge", "c8a.2xlarge", "c6i.8xlarge", "i4i.2xlarge", "m5.large", "m6id.2xlarge", "g5.xlarge", "c8i.24xlarge", "c8a.24xlarge", "i7i.4xlarge"]) expect(isArm(t)).toBe(false);
	});

	test("every machine type of a timetable row's Reference stack shows an excerpt for each row it may headline", () => {
		for (const row of TIMETABLE_ROWS)
			for (const type of row.ref) {
				const id = excerptId(row.benchmark, row.params, isArm(type), pathTaken(type, undefined));
				expect(id).toBeDefined();
				expect(EXCERPTS[id!]).toBeDefined();
			}
	});
});
