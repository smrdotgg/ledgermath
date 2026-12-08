/**
 * Tests for the Data API JSON & JSON Schema Vale prose linter
 * (`scripts/lib/api-prose.ts` and `scripts/lint-api-prose.ts`).
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";

import {
	extractAllSchemaProse,
	extractApiFileProse,
	extractBuiltApiProse,
	extractSchemaProse,
	isNonProseToken,
	listSchemaFiles,
	proseToMarkdown,
	runValeOnEntries,
} from "../scripts/lib/api-prose";

setDefaultTimeout(60_000);

const ROOT = resolve(import.meta.dir, "..");

function findValeBin(): string | null {
	const candidate = process.env.VALE_BIN ?? "vale";
	try {
		const proc = Bun.spawnSync([candidate, "--version"], { stdout: "pipe", stderr: "pipe" });
		return proc.exitCode === 0 ? candidate : null;
	} catch {
		return null;
	}
}

const VALE_BIN = findValeBin();

describe("API prose extraction", () => {
	test("discovers every JSON Schema under schemas/ and extracts title, description, and $comment", () => {
		const files = listSchemaFiles(ROOT);
		expect(files).toEqual(
			expect.arrayContaining([
				"schemas/api/v1/benchmark.schema.json",
				"schemas/api/v1/findings-v2.schema.json",
				"schemas/api/v1/findings.schema.json",
				"schemas/api/v1/index.schema.json",
				"schemas/api/v1/series-list.schema.json",
				"schemas/api/v1/series-month.schema.json",
				"schemas/api/v1/series.schema.json",
				"schemas/api/v1/window.schema.json",
				"schemas/events.schema.json",
				"schemas/prices.schema.json",
				"schemas/run.schema.json",
			]),
		);

		const entries = extractAllSchemaProse(ROOT);
		expect(entries.length).toBeGreaterThan(200);
		for (const file of files) {
			expect(entries.some((entry) => entry.file === file && entry.pointer === "/description")).toBe(true);
		}
	});

	test("extractSchemaProse extracts only prose keywords and skips non-prose schema fields", () => {
		const syntheticSchema = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$id: "https://api.ledgermath.com/v1/schemas/example.schema.json",
			title: "Example file",
			description: "Top-level description of the example file.",
			$comment: "Internal schema comment written in prose.",
			type: "object",
			required: ["title", "status"],
			properties: {
				title: { type: "string", description: "Field literally named title.", pattern: "^[a-z]+$" },
				status: { type: "string", enum: ["ok", "error"], description: "Outcome of the request." },
				url: { type: "string", description: "https://api.ledgermath.com/v1/index.json" },
			},
		};
		const extracted = extractSchemaProse("schemas/example.schema.json", syntheticSchema);
		expect(extracted.map((e) => e.pointer)).toEqual([
			"/title",
			"/description",
			"/$comment",
			"/properties/title/description",
			"/properties/status/description",
		]);
	});

	test("isNonProseToken skips URLs, hashes, ISO timestamps, bare paths, and single-token identifiers", () => {
		for (const token of [
			"",
			"   ",
			"https://api.ledgermath.com/v1/index.json",
			"ledgermath.api.index/1",
			"2026-12-08T12:00:00.000000000Z",
			"2026-12-08",
			"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			"0123456789ab",
			"v1/series/<id>.json",
			"runs_v1",
			"p99.9",
		]) {
			expect([token, isNonProseToken(token)]).toEqual([token, true]);
		}
		for (const prose of [
			"Version 1 only ever gains fields.",
			"One row per Series.",
			"The 50th percentile in nanoseconds.",
		]) {
			expect([prose, isNonProseToken(prose)]).toEqual([prose, false]);
		}
	});

	test("extractBuiltApiProse covers v1/index.json, v1/series.json, v1/findings*.json, and v1/series/<id>.json while skipping data and non-prose identifiers", async () => {
		const entries = await extractBuiltApiProse();
		const byFile = new Map<string, Set<string>>();
		for (const entry of entries) {
			let set = byFile.get(entry.file);
			if (set === undefined) {
				set = new Set();
				byFile.set(entry.file, set);
			}
			set.add(entry.pointer);
		}

		// Index prose + conditional LEFT_OUT_WHY + v1 findings.about
		const indexPointers = byFile.get("v1/index.json") ?? new Set();
		for (const pointer of [
			"/about",
			"/versioning",
			"/figures",
			"/months",
			"/recent_rounds/about",
			"/series/about",
			"/series/definition/about",
			"/benchmarks/about",
			"/findings/about",
			"/findings/about (v1)",
			"/windows/about",
			"/evidence/about",
			"/recent_rounds/left_out/summaries/address/why",
		]) {
			expect([pointer, indexPointers.has(pointer)]).toEqual([pointer, true]);
		}
		// Non-prose index fields are excluded
		for (const skipped of ["/schema", "/url", "/docs", "/newest_run_started_at", "/benchmarks/list", "/methods"]) {
			expect([...indexPointers].some((p) => p === skipped || p.startsWith(`${skipped}/`))).toBe(false);
		}

		// Series list prose across all 8 Methods
		const listPointers = byFile.get("v1/series.json") ?? new Set();
		for (const pointer of [
			"/definition/about",
			"/methods/runs_v1/definitions/counted",
			"/methods/requests_v1/definitions/counted",
			"/methods/ops_v1/definitions/counted",
			"/methods/requests_v2/definitions/counted",
			"/methods/probes_v1/definitions/counted",
			"/methods/economics_v1/definitions/prices",
			"/methods/findings_v1/definitions/order",
			"/methods/findings_v2/definitions/cloud_step",
		]) {
			expect([pointer, listPointers.has(pointer)]).toEqual([pointer, true]);
		}
		expect([...listPointers].some((p) => p.startsWith("/series/") || p.startsWith("/unreadable/"))).toBe(false);

		// Findings v1 & v2 definitions + rendered summaries
		const f1 = byFile.get("v1/findings.json") ?? new Set();
		expect(f1.has("/definitions/applies_to")).toBe(true);
		expect([...f1].some((p) => /^\/findings\/\d+\/summary$/.test(p))).toBe(true);
		expect([...f1].some((p) => /^\/findings\/\d+\/(?:id|kind|url|benchmark|params)/.test(p))).toBe(false);

		const f2 = byFile.get("v1/findings-v2.json") ?? new Set();
		expect(f2.has("/definitions/cloud_step")).toBe(true);
		expect([...f2].some((p) => /^\/findings\/\d+\/summary$/.test(p))).toBe(true);

		// Schemas and historical prices are not duplicated from the built tree
		expect([...byFile.keys()].some((file) => file.startsWith("v1/schemas/"))).toBe(false);
		expect([...byFile.keys()].some((file) => file.startsWith("v1/prices/"))).toBe(false);
	});

	test("extractApiFileProse picks up prose added to any API file while ignoring skipped data pointers", () => {
		const sample = {
			schema: "ledgermath.api.window/1",
			url: "https://api.ledgermath.com/v1/windows/7d.json",
			note: "Human-readable prose note added to a window file.",
			series: [{ id: "0123456789ab", benchmark: "memory_read", params: { note: "raw data value" } }],
		};
		const extracted = extractApiFileProse("v1/windows/7d.json", sample);
		expect(extracted).toEqual([
			{ file: "v1/windows/7d.json", pointer: "/note", text: "Human-readable prose note added to a window file." },
		]);
	});

	test("proseToMarkdown escapes literal markup while preserving backtick code spans", () => {
		expect(proseToMarkdown("See `v1/windows/1d.json` and v1/series/<id>.json for [bin, count].")).toBe(
			"See `v1/windows/1d.json` and v1/series/\\<id\\>.json for \\[bin, count\\].",
		);
	});
});

describe("Vale lint execution", () => {
	const valeTest = VALE_BIN !== null ? test : test.skip;

	valeTest("catches intentional Vale errors in schema descriptions and API JSON strings with exact provenance", () => {
		const badEntries = [
			{
				file: "schemas/api/v1/synthetic.schema.json",
				pointer: "/properties/example/description",
				text: "Everything works on aws but for one detail; this sentence intentionally keeps going on and on and on well past the thirty word limit so that Vale flags every single error cleanly.",
			},
			{
				file: "v1/index.json",
				pointer: "/about",
				text: "A clean sentence. Another clause joined by a semicolon; which Vale must reject.",
			},
		];
		const result = runValeOnEntries(badEntries, { valeBin: VALE_BIN as string });
		expect(result.errors).toBeGreaterThanOrEqual(5);

		const schemaAlerts = result.alerts.filter(
			(a) => a.file === "schemas/api/v1/synthetic.schema.json" && a.pointer === "/properties/example/description" && a.severity === "error",
		);
		const schemaChecks = new Set(schemaAlerts.map((a) => a.check));
		expect(schemaChecks.has("LedgerMath.Casing")).toBe(true);
		expect(schemaChecks.has("LedgerMath.ArchaicPhrasing")).toBe(true);
		expect(schemaChecks.has("LedgerMath.NoSemicolons")).toBe(true);
		expect(schemaChecks.has("LedgerMath.SentenceLengthError")).toBe(true);

		const indexAlerts = result.alerts.filter((a) => a.file === "v1/index.json" && a.pointer === "/about" && a.severity === "error");
		expect(indexAlerts.some((a) => a.check === "LedgerMath.NoSemicolons")).toBe(true);
	});

	valeTest("passes cleanly with zero Vale errors across all published schemas and built Data API JSON prose", async () => {
		const entries = [...extractAllSchemaProse(ROOT), ...(await extractBuiltApiProse())];
		const result = runValeOnEntries(entries, { valeBin: VALE_BIN as string });
		const errors = result.alerts.filter((a) => a.severity === "error");
		expect(errors).toEqual([]);
		expect(result.errors).toBe(0);
	});

	valeTest("CLI script scripts/lint-api-prose.ts exits 0 with the pinned Vale binary", () => {
		const proc = Bun.spawnSync([process.execPath, "scripts/lint-api-prose.ts", "--vale", VALE_BIN as string], {
			cwd: ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(proc.exitCode).toBe(0);
		expect(new TextDecoder().decode(proc.stdout)).toContain("✔ 0 errors");
	});
});
