/**
 * Tests for the Data API JSON & JSON Schema Vale prose linter
 * (`scripts/lib/api-prose.ts` and `scripts/lint-api-prose.ts`).
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { cpuOfGroup, cpuOfRun, volumeOfGroup, volumeOfRun } from "../methods/economics/v1/evidence";
import * as findingsV1 from "../methods/findings/v1";
import * as findingsV2 from "../methods/findings/v2";
import { OPS_RECORD_KEY } from "../methods/ops/v1/record";
import { PROBES_RECORD_KEY } from "../methods/probes/v1/record";
import { REQUESTS_RECORD_KEY } from "../methods/requests/v1/record";
import { REQUESTS_V2_RECORD_KEY } from "../methods/requests/v2/record";
import { percentile } from "../methods/runs/v1/numbers";
import type { DerivationsFile as RunsFile, Group as RunsGroup, Point as RunsPoint, SeriesDerivation as RunsSeries, Stat as RunsStat } from "../methods/runs/v1/output";
import { RUNS_RECORD_KEY } from "../methods/runs/v1/record";
import { seriesIdentity } from "../methods/series";
import {
	buildProductionFindingsFixture,
	extractAllSchemaProse,
	extractApiFileProse,
	extractBuiltApiProse,
	extractSchemaProse,
	isNonProseToken,
	listSchemaFiles,
	type ProseEntry,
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

	test("isNonProseToken skips URLs, hashes, ISO timestamps, and bare paths without dropping single-word prose", () => {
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
		]) {
			expect([token, isNonProseToken(token)]).toEqual([token, true]);
		}
		for (const prose of [
			"aws",
			"Event",
			"Run",
			"Version 1 only ever gains fields.",
			"One row per Series.",
			"The 50th percentile in nanoseconds.",
		]) {
			expect([prose, isNonProseToken(prose)]).toEqual([prose, false]);
		}
	});

	test("regression: extracts single-word schema title 'aws', economics reason fields, and strips leading indentation in proseToMarkdown", () => {
		// 1. Single-word schema prose annotations (e.g. title: "aws") must not be dropped.
		const singleWordSchema = {
			title: "aws",
			description: "Top-level description.",
		};
		expect(extractSchemaProse("schemas/single.schema.json", singleWordSchema)).toEqual([
			{ file: "schemas/single.schema.json", pointer: "/title", text: "aws" },
			{ file: "schemas/single.schema.json", pointer: "/description", text: "Top-level description." },
		]);

		// 2. Authored `reason` strings inside economics_v1 branches must never be skipped.
		const seriesWithEconomicsReasons = {
			schema: "ledgermath.api.series/1",
			id: "0123456789ab",
			derivations: {
				economics_v1: {
					method: { name: "economics", version: 1 },
					covered: false,
					reason: "Runs on aws had no price.",
					ratios: {
						usd_per_hour: { covered: false, reason: "Missing aws price; retry later." },
						total_usd_per_hour: { covered: true, value: 0.1, unit: "USD per hour", formula: "0.1 per hour", citations: [] },
					},
					per_physical_core: {
						usd_per_hour: { covered: false, reason: "Missing CPU topology on aws." },
					},
					per_vcpu: {
						usd_per_hour: { covered: false, reason: "Missing vCPU count on aws." },
					},
					windows: {
						"7d": {
							start: "2026-12-01T00:00:00Z",
							end: "2026-12-08T00:00:00Z",
							covered: false,
							reason: "No counted Run in 7d window on aws.",
							by_group: {
								A: { covered: false, reason: "Group A lacked aws price." },
							},
						},
					},
				},
			},
		};
		const econExtracted = extractApiFileProse("v1/series/0123456789ab.json", seriesWithEconomicsReasons);
		expect(econExtracted.map((e) => e.pointer)).toEqual([
			"/derivations/economics_v1/reason",
			"/derivations/economics_v1/ratios/usd_per_hour/reason",
			"/derivations/economics_v1/per_physical_core/usd_per_hour/reason",
			"/derivations/economics_v1/per_vcpu/usd_per_hour/reason",
			"/derivations/economics_v1/windows/7d/reason",
			"/derivations/economics_v1/windows/7d/by_group/A/reason",
		]);

		// 3. Leading 4+ spaces must be stripped so Vale does not treat prose as an indented code block.
		expect(proseToMarkdown("    Use aws; then continue.")).toBe("Use aws; then continue.");
		expect(proseToMarkdown("    Line one.\n\t\tLine two.")).toBe("Line one.\nLine two.");
	});

	test("production lint fixture covers EVERY finding kind defined by findings_v1 and findings_v2 with production-shaped inputs", () => {
		const prod = buildProductionFindingsFixture();
		const v1Kinds = new Set(prod.findingsV1.findings.map((f) => f.kind));
		const v2Kinds = new Set(prod.findingsV2.findings.map((f) => f.kind));
		expect([...v1Kinds].sort()).toEqual([...findingsV1.KINDS].sort());
		expect([...v2Kinds].sort()).toEqual([...findingsV2.KINDS].sort());
		// Confirm worst-case production tokens (auth=sigv4, 3-level multimodal, all 3 best_value metrics) are present as clean plain text (no literal backticks).
		expect(prod.findingsV1.findings.some((f) => f.summary.includes("auth=sigv4"))).toBe(true);
		expect(prod.findingsV2.findings.some((f) => f.summary.includes("auth=sigv4"))).toBe(true);
		for (const f of [...prod.findingsV1.findings, ...prod.findingsV2.findings]) {
			expect(f.summary).not.toContain("`");
		}
		expect(prod.findingsV1.findings.some((f) => f.kind === "multimodal_levels" && f.k === 3)).toBe(true);
		expect(prod.findingsV2.findings.some((f) => f.kind === "multimodal_levels" && f.k === 3)).toBe(true);
		const v1Metrics = new Set(prod.findingsV1.findings.filter((f) => f.kind === "best_value").map((f) => f.metric));
		expect([...v1Metrics].sort()).toEqual(["compute_usd_per_1m_ops", "usd_per_10k_iops", "usd_per_gb_s"]);
	});

	test("regression: published findings summaries and economics reason strings contain no literal backticks, and economics reasons omit trailing periods", async () => {
		const entries = await extractBuiltApiProse();
		const findingSummaries = entries.filter(
			(e) =>
				(e.file === "v1/findings.json" || e.file === "v1/findings-v2.json" || e.file.startsWith("v1/series/")) &&
				/\/findings\/\d+\/summary/.test(e.pointer),
		);
		expect(findingSummaries.length).toBeGreaterThan(20);
		for (const entry of findingSummaries) {
			expect([entry.file, entry.pointer, entry.text.includes("`")]).toEqual([entry.file, entry.pointer, false]);
		}

		const econReasons = entries.filter((e) => e.file.startsWith("v1/series/") && e.pointer.startsWith("/derivations/economics_v1/") && /\/reason\b/.test(e.pointer));
		expect(econReasons.length).toBeGreaterThan(20);
		for (const entry of econReasons) {
			expect([entry.file, entry.pointer, entry.text.includes("`")]).toEqual([entry.file, entry.pointer, false]);
			expect([entry.file, entry.pointer, entry.text.endsWith(".")]).toEqual([entry.file, entry.pointer, false]);
		}

		// Also check direct evidence.ts builders (lscpu contradictions, Run ID lists, volume/CPU disagreements).
		const uuids = ["019a1b2c-3d4e-7f5a-8b6c-000000000001", "019a1b2c-3d4e-7f5a-8b6c-000000000002"];
		const directReasons = [
			volumeOfRun("root_volume", {}).reason,
			volumeOfGroup("gp3_16k", uuids, { runs: {} }).reason,
			volumeOfGroup("gp3_16k", uuids, {
				runs: {
					[uuids[0]!]: { volume: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" }, reason: null },
					[uuids[1]!]: { volume: { type: "gp3", size_gib: 64, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" }, reason: null },
				},
			}).reason,
			cpuOfRun({}).reason,
			cpuOfRun({ lscpu: { "$ lscpu -J": { exit: 0, stdout: JSON.stringify({ lscpu: [{ field: "CPU(s):", data: "8" }, { field: "Thread(s) per core:", data: "3" }] }) } } }).reason,
			cpuOfRun({ lscpu: { "$ lscpu -J": { exit: 0, stdout: JSON.stringify({ lscpu: [{ field: "CPU(s):", data: "8" }, { field: "Core(s) per socket:", data: "3" }, { field: "Socket(s):", data: "2" }] }) } } }).reason,
			cpuOfGroup(uuids, { runs: {}, cpu: {} }).reason,
			cpuOfGroup(uuids, {
				runs: {},
				cpu: {
					[uuids[0]!]: { cpu: { vcpus: 2, physical_cores: 1, threads_per_core: 2, source: "lscpu" }, reason: null },
					[uuids[1]!]: { cpu: { vcpus: 2, physical_cores: 2, threads_per_core: 1, source: "lscpu" }, reason: null },
				},
			}).reason,
		];
		for (const reason of directReasons) {
			expect(typeof reason).toBe("string");
			expect(reason).not.toContain("`");
			expect(reason!.endsWith(".")).toBe(false);
		}
	});

	test("all 5 production reducer keys remain byte-for-byte identical to base commit 7b76a4e", () => {
		expect(RUNS_RECORD_KEY).toBe("runs-v1-3bfb35e17cecc82c");
		expect(REQUESTS_RECORD_KEY).toBe("requests-v1-abbff53a02dbfaf3");
		expect(OPS_RECORD_KEY).toBe("ops-v1-842c9d974e3c7f3b");
		expect(REQUESTS_V2_RECORD_KEY).toBe("requests-v2-15307ba8e41d6313");
		expect(PROBES_RECORD_KEY).toBe("probes-v1-168c7c703eccc01c");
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

	test("proseToMarkdown escapes literal markup, wraps unmistakable machine tokens for Vale, and leaves plain prose words unwrapped", () => {
		expect(proseToMarkdown("See `v1/windows/1d.json` and v1/series/<id>.json for [bin, count].")).toBe(
			"See `v1/windows/1d.json` and v1/series/\\<id\\>.json for \\[bin, count\\].",
		);
		expect(proseToMarkdown("s3_throughput (auth=sigv4, aged_days=2) on c8gn.8xlarge in zone us-east-2c.")).toBe(
			"`s3_throughput` (`auth=sigv4`, `aged_days=2`) on `c8gn.8xlarge` in zone `us-east-2c`.",
		);
		expect(proseToMarkdown("Affected Runs: 019a1b2c-3d4e-7f5a-8b6c-7d8e9f0a1b2c, p12r000. Missing CPU(s) and Thread(s) per core")).toBe(
			"Affected Runs: `019a1b2c-3d4e-7f5a-8b6c-7d8e9f0a1b2c`, `p12r000`. Missing `CPU(s)` and `Thread(s) per core`",
		);
		// Bare prose casing mistakes must NEVER be wrapped in code spans.
		expect(proseToMarkdown("Runs on aws over http to s3 using sigv4 and tcp.")).toBe(
			"Runs on aws over http to s3 using sigv4 and tcp.",
		);
		// Possessive before a bare snake_case field stays unwrapped so StackedPossessiveCode never false-positives.
		expect(proseToMarkdown("The Method's split_on list and point's boot_summary.")).toBe(
			"The Method's split_on list and point's boot_summary.",
		);
		// A lone unmatched backtick beside a machine token is escaped so it cannot pair with the generated code span.
		expect(proseToMarkdown("` foo_bar aws, s3, sigv4; then continue.")).toBe(
			"\\` `foo_bar` aws, s3, sigv4; then continue.",
		);
		expect(proseToMarkdown("foo_bar ` bar_baz aws; then continue.")).toBe(
			"`foo_bar` \\` `bar_baz` aws; then continue.",
		);
	});

	test("regression: conflicting lscpu values with backticks and trailing periods emit clean plain-text economics reasons", () => {
		const conflict = cpuOfRun({
			lscpu: {
				"$ lscpu -J": {
					exit: 0,
					stdout: JSON.stringify({
						lscpu: [
							{ field: "CPU(s):", data: "8" },
							{ field: "CPU(s):", data: "`unknown`." },
						],
					}),
				},
			},
		});
		expect(conflict.cpu).toBeNull();
		expect(conflict.reason).toContain("conflicting values for CPU(s): 8 and unknown");
		expect(conflict.reason).not.toContain("`");
		expect(conflict.reason).not.toMatch(/\.$/);
		expect(conflict.reason).not.toContain("..");

		const grouped = cpuOfGroup(["run-1"], { runs: {}, cpu: { "run-1": conflict } });
		expect(grouped.cpu).toBeNull();
		expect(grouped.reason).toContain("conflicting values for CPU(s): 8 and unknown");
		expect(grouped.reason).not.toContain("`");
		expect(grouped.reason).not.toMatch(/\.$/);
		expect(grouped.reason).not.toContain("..");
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

	valeTest("regression: Vale catches errors in single-word 'aws' title, 4-space-indented prose, plain-text findings, and economics reason text", () => {
		const singleWord = extractSchemaProse("schemas/single.schema.json", { title: "aws" });
		const indented = extractSchemaProse("schemas/indented.schema.json", { description: "    Use aws; then continue." });
		const econReasons = extractApiFileProse("v1/series/0123456789ab.json", {
			schema: "ledgermath.api.series/1",
			derivations: {
				economics_v1: {
					covered: false,
					reason:
						"No aws price for s3; this synthetic economics reason intentionally keeps rambling on and on and on with extra plain English words well past the thirty word sentence limit without ever splitting into shorter sentences",
				},
			},
		});
		const findingSummary = extractApiFileProse("v1/findings-v2.json", {
			schema: "ledgermath.api.findings/2",
			findings: [
				{
					id: "0123456789ab",
					kind: "cloud_drift",
					summary:
						"s3_throughput (auth=sigv4), static build, on c8gn.8xlarge in zone us-east-2c. Runs on aws against s3 with sigv4 ran slower; this synthetic finding summary sentence also intentionally keeps going on and on with extra plain English words well past the thirty word sentence limit",
				},
			],
		});

		const result = runValeOnEntries([...singleWord, ...indented, ...econReasons, ...findingSummary], { valeBin: VALE_BIN as string });
		const errorsFor = (file: string, pointer: string) =>
			new Set(result.alerts.filter((a) => a.file === file && a.pointer === pointer && a.severity === "error").map((a) => a.check));

		expect(errorsFor("schemas/single.schema.json", "/title").has("LedgerMath.Casing")).toBe(true);
		expect(errorsFor("schemas/indented.schema.json", "/description").has("LedgerMath.Casing")).toBe(true);
		expect(errorsFor("schemas/indented.schema.json", "/description").has("LedgerMath.NoSemicolons")).toBe(true);
		const econErrors = errorsFor("v1/series/0123456789ab.json", "/derivations/economics_v1/reason");
		expect(econErrors.has("LedgerMath.Casing")).toBe(true);
		expect(econErrors.has("LedgerMath.NoSemicolons")).toBe(true);
		expect(econErrors.has("LedgerMath.SentenceLengthError")).toBe(true);
		const findingErrors = errorsFor("v1/findings-v2.json", "/findings/0/summary");
		expect(findingErrors.has("LedgerMath.Casing")).toBe(true);
		expect(findingErrors.has("LedgerMath.NoSemicolons")).toBe(true);
		expect(findingErrors.has("LedgerMath.SentenceLengthError")).toBe(true);

		// A lone backtick beside foo_bar must NOT hide subsequent aws, s3, sigv4, semicolon, or sentence-length errors.
		const loneBacktick = runValeOnEntries(
			[
				{
					file: "v1/findings-v2.json",
					pointer: "/findings/1/summary",
					text: "` foo_bar on aws against s3 with sigv4; this synthetic sentence intentionally keeps going on and on and on with plenty of extra plain English words well past the thirty word sentence limit without ever splitting.",
				},
			],
			{ valeBin: VALE_BIN as string },
		);
		const loneErrors = loneBacktick.alerts.filter((a) => a.severity === "error");
		const loneChecks = new Set(loneErrors.map((a) => a.check));
		const loneCasingMatches = new Set(loneErrors.filter((a) => a.check === "LedgerMath.Casing").map((a) => a.match));
		expect(loneCasingMatches.has("aws")).toBe(true);
		expect(loneCasingMatches.has("s3")).toBe(true);
		expect(loneCasingMatches.has("sigv4")).toBe(true);
		expect(loneChecks.has("LedgerMath.NoSemicolons")).toBe(true);
		expect(loneChecks.has("LedgerMath.SentenceLengthError")).toBe(true);
	});

	valeTest("every schedule.json benchmark and param set produces clean plain-text findings (v1 & v2) with zero Vale errors", () => {
		const schedule = JSON.parse(readFileSync(join(ROOT, "schedule.json"), "utf8")) as {
			benchmarks: Array<{ name: string; service?: string; build?: string; builds?: string[]; params?: Array<Record<string, string | number | boolean>> }>;
		};
		const baseFacts: Record<string, string | number | null> = {
			binary: "sha256:b1",
			runner: "sha256:r1",
			samples: 10,
			image: "ami-1",
			cpuid: "c1",
			lscpu: "l1",
			sys_cpu: "s1",
			kernel: "k1",
			process: "p1",
			packages: "pk1",
		};
		const stat = (points: readonly RunsPoint[], fn: (p: RunsPoint) => number | null): RunsStat | null => {
			const used = points.filter((p) => p.counted && fn(p) !== null);
			if (used.length === 0) return null;
			const values = used.map((p) => fn(p) as number);
			return { count: used.length, runs: used.map((p) => p.run), p5: percentile(values, 5), p50: percentile(values, 50), p95: percentile(values, 95) };
		};
		const steady = (base: number, n: number, group = "A") => Array.from({ length: n }, (_, i) => ({ group, ns: base + ((i % 3) - 1) * (base * 0.01) }));
		let sIdx = 0;
		const makeSeries = (
			benchmark: string,
			params: Record<string, string | number | boolean>,
			build: string,
			service: string | null,
			runs: Array<{ group?: string; ns: number }>,
			facts?: Record<string, Record<string, string | number | null>>,
		): RunsSeries => {
			const identity = seriesIdentity({
				benchmark,
				params,
				build,
				target: { provider: "aws", instance_type: "c8gn.24xlarge", availability_zone_id: "apne1-az4" },
				service,
			});
			const s = sIdx++;
			const baseMs = Date.UTC(2026, 10, 1);
			const points: RunsPoint[] = runs.map((r, i) => ({
				run: `019a1b2c-3d4e-7f5a-8b6c-${String(s * 100 + i).padStart(12, "0")}`,
				path: `runs/2026/11/20/s${s}r${i}.json`,
				started_at: new Date(baseMs + i * 6 * 3_600_000).toISOString(),
				boot: `boot-${s}-${i}`,
				group: r.group ?? "A",
				counted: true,
				failure: null,
				samples: [],
				time_per_repetition_ns: r.ns,
				bytes_per_repetition: null,
				bytes_per_second: null,
			}));
			const letters = [...new Set(points.map((p) => p.group))];
			const groups: RunsGroup[] = letters.map((id) => {
				const members = points.filter((p) => p.group === id);
				return {
					id,
					facts: facts?.[id] ?? baseFacts,
					runs: members.map((p) => p.run),
					percentiles: { time_per_repetition_ns: stat(members, (p) => p.time_per_repetition_ns), bytes_per_second: null },
				};
			});
			return {
				method: { name: "runs", version: 1 },
				series: identity,
				runs: points.map((p) => ({ id: p.run, path: p.path, sha256: "0".repeat(64) })),
				points,
				percentiles: { time_per_repetition_ns: stat(points, (p) => p.time_per_repetition_ns), bytes_per_second: null },
				groups,
				differed: [],
				sections: [],
			};
		};

		const derivations: RunsSeries[] = [];
		for (const entry of schedule.benchmarks) {
			const service = entry.service ?? null;
			const build = entry.builds?.[0] ?? entry.build ?? "static";
			for (const params of entry.params ?? [{}]) {
				derivations.push(
					makeSeries(entry.name, params, build, service, [...steady(20_000_000, 6, "A"), ...steady(32_000_000, 6, "B")], {
						A: baseFacts,
						B: { ...baseFacts, binary: "sha256:b2", kernel: "k2" },
					}),
				);
			}
		}

		const runsFile: RunsFile = {
			schema: "ledgermath.derivations/1",
			method: { name: "runs", version: 1 },
			definitions: {},
			split_on: [],
			left_out: [],
			not_split_on: [],
			runs_read: derivations.reduce((sum, d) => sum + d.runs.length, 0),
			unreadable: [],
			sections: [],
			derivations,
		};
		const f1 = findingsV1.derive({ runs: runsFile });
		const f2 = findingsV2.derive({ runs: runsFile });
		expect(f1.findings.length).toBe(derivations.length);
		expect(f2.findings.length).toBe(derivations.length);

		const entries: ProseEntry[] = [
			...f1.findings.map((f, i) => ({ file: "v1/findings.json", pointer: `/findings/${i}/summary (schedule)`, text: f.summary })),
			...f2.findings.map((f, i) => ({ file: "v1/findings-v2.json", pointer: `/findings/${i}/summary (schedule)`, text: f.summary })),
		];
		for (const entry of entries) expect(entry.text).not.toContain("`");

		const result = runValeOnEntries(entries, { valeBin: VALE_BIN as string });
		expect(result.alerts.filter((a) => a.severity === "error")).toEqual([]);
		expect(result.errors).toBe(0);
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
