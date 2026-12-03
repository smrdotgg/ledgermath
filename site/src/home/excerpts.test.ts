import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXCERPTS } from "./excerpts";

const ROOT = join(import.meta.dir, "..", "..", "..");

describe("code excerpts", () => {
	for (const [benchmark, excerpt] of Object.entries(EXCERPTS)) {
		test(`${benchmark}: every line is the file's, inside the range it links to`, () => {
			const file = readFileSync(join(ROOT, excerpt.path), "utf8").split("\n");
			expect(excerpt.to).toBeLessThanOrEqual(file.length);
			let last = excerpt.from - 1;
			for (const l of excerpt.lines) {
				if ("gap" in l) continue;
				expect(l.line).toBeGreaterThan(last);
				expect(l.line).toBeLessThanOrEqual(excerpt.to);
				expect(l.text).toBe(file[l.line - 1]!);
				last = l.line;
			}
		});
	}
});
