import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AWS_REGIONS, TIMETABLE_ROWS } from "../data/timetable";
import { MATRICES } from "../data/regions";
import { EXCERPTS, excerptId, isArm } from "./excerpts";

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
		expect(Object.keys(EXCERPTS).filter((id) => !used.has(id))).toEqual([]);
	});

	test("Graviton instance types are arm64, the rest x86_64", () => {
		for (const t of ["c8g.2xlarge", "i4g.2xlarge", "m6gd.large", "c7gn.xlarge"]) expect(isArm(t)).toBe(true);
		for (const t of ["c8i.2xlarge", "c8a.2xlarge", "c6i.8xlarge", "i4i.2xlarge", "m5.large", "m6id.2xlarge", "g5.xlarge"]) expect(isArm(t)).toBe(false);
	});
});
