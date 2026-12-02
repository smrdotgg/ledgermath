// Every C benchmark's op_histogram comes from one place,
// benchmarks/harness/c/lm_hist.c, so the disk, S3, network and EC2 streams
// hold the same event in the same bins (tests/op-histogram.ts says which).
// A second emitter, with other bins or other keys, fails here.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { SUB_BINS } from "../methods/requests/v1/numbers";
import { OVERFLOW_FROM_NS } from "./op-histogram";

const ROOT = join(import.meta.dir, "..");
const BENCHMARKS = join(ROOT, "benchmarks");

function sources(directory: string): string[] {
	const found: string[] = [];
	for (const name of readdirSync(directory)) {
		if (name === "build" || name === "vendor") continue;
		const path = join(directory, name);
		if (statSync(path).isDirectory()) found.push(...sources(path));
		else if (/\.(c|h)$/.test(name)) found.push(path);
	}
	return found;
}

describe("op_histogram", () => {
	test("only benchmarks/harness/c/lm_hist.c writes the event", () => {
		// The event's name as a string literal, in any C file (a header only describes it).
		const writers = sources(BENCHMARKS)
			.filter((path) => path.endsWith(".c") && readFileSync(path, "utf8").includes('"op_histogram"'))
			.map((path) => relative(ROOT, path));
		expect(writers).toEqual(["benchmarks/harness/c/lm_hist.c"]);
	});

	test("lm_hist.h's bins are methods/requests v1's", () => {
		const header = readFileSync(join(BENCHMARKS, "harness", "c", "lm_hist.h"), "utf8");
		const define = (name: string) => Number(new RegExp(`#define ${name} (\\d+)`).exec(header)?.[1]);
		expect(define("LM_HIST_SUB_BINS")).toBe(SUB_BINS);
		expect(2 ** define("LM_HIST_MAX_LOG2")).toBe(OVERFLOW_FROM_NS);
	});

	test("every benchmark that includes lm_hist.h links lm_hist.c", () => {
		const users = sources(BENCHMARKS).filter((path) => !path.includes(`${join("harness", "c")}`) && readFileSync(path, "utf8").includes('#include "lm_hist.h"'));
		expect(users.length).toBeGreaterThan(0);
		for (const user of users) {
			const makefile = readFileSync(join(user, "..", "Makefile"), "utf8");
			expect({ benchmark: relative(ROOT, user), links: makefile.includes("$(HARNESS)/lm_hist.c") }).toEqual({ benchmark: relative(ROOT, user), links: true });
		}
	});
});
