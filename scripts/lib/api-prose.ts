/**
 * Extract human-readable prose from LedgerMath's published Data API JSON tree
 * (`v1/*.json`) and JSON Schemas (`schemas/**\/*.schema.json`), and lint it
 * with the repository's Vale Plain Technical English configuration (`.vale.ini`
 * + `.vale/styles/`).
 *
 * Every extracted string keeps its exact provenance (`file` and RFC 6901 JSON
 * `pointer`) so Vale alerts map directly back to the JSON field that failed.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import * as findingsV2 from "../../methods/findings/v2";
import { makeMethodsFixture } from "../../tests/hand-made-methods";
import {
	buildApi,
	DEFAULT_BASE,
	DEFAULT_DOCS,
	FINDINGS,
	LEFT_OUT_WHY,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	writtenSchemaOf,
	type WrittenSchema,
} from "./api";
import { markdownText } from "./api-reference";

const ROOT = resolve(import.meta.dir, "..", "..");

export interface ProseEntry {
	/** Repo-relative path (e.g. "schemas/api/v1/index.schema.json") or API tree path (e.g. "v1/index.json"). */
	file: string;
	/** RFC 6901 JSON Pointer to the string value (e.g. "/about", "/properties/months/description"). */
	pointer: string;
	/** Raw string value from the JSON document. */
	text: string;
}

export interface ValeAlert {
	file: string;
	pointer: string;
	severity: "error" | "warning" | "suggestion";
	check: string;
	message: string;
	match: string;
	text: string;
}

export interface LintResult {
	entries: number;
	files: number;
	alerts: ValeAlert[];
	errors: number;
	warnings: number;
	suggestions: number;
}

type Kind = WrittenSchema | "prices";

const SCHEMA_PROSE_KEYS = new Set(["title", "description", "$comment"]);

/**
 * JSON Pointers in each API file kind that hold raw measured data, verbatim
 * third-party (AWS) records, or non-prose identifiers/codes. `*` matches one
 * object member or array index. Everything under a listed pointer is skipped.
 */
const SKIP_POINTERS: Readonly<Record<Kind, readonly string[]>> = {
	index: [
		"/schema",
		"/schema_url",
		"/url",
		"/docs",
		"/newest_run_started_at",
		"/prices/schema_url",
		"/prices/newest",
		"/prices/files",
		"/recent_rounds/rounds",
		"/recent_rounds/left_out/summaries/*/path",
		"/recent_rounds/left_out/summaries/*/boot_summary",
		"/series/url",
		"/series/schema_url",
		"/series/series_file_schema_url",
		"/series/month_file_schema_url",
		"/series/series_file_url_template",
		"/series/definition/key/*/field",
		"/benchmarks/schema_url",
		"/benchmarks/benchmark_file_url_template",
		"/benchmarks/list",
		"/findings/url",
		"/findings/schema_url",
		"/findings/v1_url",
		"/findings/v1_schema_url",
		"/findings/list",
		"/windows/schema_url",
		"/windows/generated_at",
		"/windows/1d",
		"/windows/7d",
		"/windows/30d",
		"/windows/365d",
		"/evidence/blob_url_template",
		"/methods",
		"/schemas/*/name",
		"/schemas/*/url",
	],
	"series-list": [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/newest_run_started_at",
		"/definition/key/*/field",
		"/unreadable",
		"/series",
		"/methods/*/method",
		"/methods/*/split_on/*/fact",
		"/methods/*/split_on/*/section",
		"/methods/*/left_out/*/section",
		"/methods/*/not_split_on/*/fact",
		"/methods/*/phases/*/phase",
		"/methods/*/request_facts/*/fact",
		"/methods/*/percentiles",
		"/methods/*/sections",
		"/methods/*/constants",
		"/methods/*/volumes",
		"/methods/*/regions",
		"/methods/*/thresholds",
		"/methods/*/inputs",
	],
	benchmark: [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/benchmark",
		"/newest_run_started_at",
		"/series",
	],
	findings: [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/method",
		"/newest_run_started_at",
		"/thresholds",
		"/inputs",
		"/findings/*/id",
		"/findings/*/kind",
		"/findings/*/severity",
		"/findings/*/series_id",
		"/findings/*/url",
		"/findings/*/benchmark",
		"/findings/*/params",
		"/findings/*/build",
		"/findings/*/service",
		"/findings/*/target",
		"/findings/*/group",
		"/findings/*/cause",
		"/findings/*/direction",
		"/findings/*/window",
		"/findings/*/metric",
		"/findings/*/before",
		"/findings/*/after",
		"/findings/*/recent",
		"/findings/*/baseline",
		"/findings/*/levels",
		"/findings/*/leader",
		"/findings/*/runner_up",
	],
	"findings-v2": [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/method",
		"/newest_run_started_at",
		"/thresholds",
		"/inputs",
		"/findings/*/id",
		"/findings/*/kind",
		"/findings/*/severity",
		"/findings/*/started_at",
		"/findings/*/ended_at",
		"/findings/*/series_id",
		"/findings/*/url",
		"/findings/*/benchmark",
		"/findings/*/params",
		"/findings/*/build",
		"/findings/*/service",
		"/findings/*/target",
		"/findings/*/group",
		"/findings/*/cause",
		"/findings/*/direction",
		"/findings/*/window",
		"/findings/*/metric",
		"/findings/*/before",
		"/findings/*/after",
		"/findings/*/recent",
		"/findings/*/baseline",
		"/findings/*/spike",
		"/findings/*/levels",
		"/findings/*/leader",
		"/findings/*/runner_up",
	],
	window: [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/generated_at",
		"/window",
		"/start",
		"/end",
		"/series",
	],
	series: [
		"/schema",
		"/schema_url",
		"/index",
		"/url",
		"/id",
		"/benchmark",
		"/params",
		"/build",
		"/target",
		"/service",
		"/oldest_run_started_at",
		"/newest_run_started_at",
		"/months",
		"/derivations/*/method",
		"/derivations/*/split_on/*/fact",
		"/derivations/*/split_on/*/section",
		"/derivations/*/left_out/*/section",
		"/derivations/*/not_split_on/*/fact",
		"/derivations/*/phases/*/phase",
		"/derivations/*/request_facts/*/fact",
		"/derivations/*/percentiles",
		"/derivations/*/groups",
		"/derivations/*/sections",
		"/derivations/*/recorded",
		"/derivations/*/pool",
		"/derivations/*/windows",
		"/derivations/*/newest_points",
		"/derivations/*/region",
		"/derivations/*/group_id",
		"/derivations/*/derived_by",
		"/derivations/*/profile",
		"/derivations/*/volume",
		"/derivations/*/cpu",
		"/derivations/*/cpu_by_group",
		"/derivations/*/basis",
		"/derivations/*/reason",
		"/derivations/*/ratios",
		"/derivations/*/per_physical_core",
		"/derivations/*/per_vcpu",
		"/derivations/*/constants",
		"/derivations/*/thresholds",
		"/derivations/*/inputs",
		"/derivations/*/findings/*/id",
		"/derivations/*/findings/*/kind",
		"/derivations/*/findings/*/severity",
		"/derivations/*/findings/*/started_at",
		"/derivations/*/findings/*/ended_at",
		"/derivations/*/findings/*/series_id",
		"/derivations/*/findings/*/benchmark",
		"/derivations/*/findings/*/params",
		"/derivations/*/findings/*/build",
		"/derivations/*/findings/*/service",
		"/derivations/*/findings/*/target",
		"/derivations/*/findings/*/group",
		"/derivations/*/findings/*/cause",
		"/derivations/*/findings/*/direction",
		"/derivations/*/findings/*/window",
		"/derivations/*/findings/*/metric",
		"/derivations/*/findings/*/before",
		"/derivations/*/findings/*/after",
		"/derivations/*/findings/*/recent",
		"/derivations/*/findings/*/baseline",
		"/derivations/*/findings/*/spike",
		"/derivations/*/findings/*/levels",
		"/derivations/*/findings/*/leader",
		"/derivations/*/findings/*/runner_up",
	],
	"series-month": [
		"/schema",
		"/schema_url",
		"/index",
		"/series_url",
		"/url",
		"/id",
		"/month",
		"/benchmark",
		"/params",
		"/build",
		"/target",
		"/service",
		"/oldest_run_started_at",
		"/newest_run_started_at",
		"/derivations/*/method",
		"/derivations/*/points",
		"/derivations/*/differed",
	],
	prices: [
		"/schema",
		"/fetched_at",
		"/rules",
		"/measured",
		"/sources/*/offer_code",
		"/sources/*/url",
		"/sources/*/version",
		"/sources/*/publication_date",
		"/sources/*/sha256",
		"/sources/*/header",
		"/sources/*/products",
		"/sources/*/terms",
		"/sources/*/selections/*/rule",
		"/sources/*/selections/*/skus",
	],
};

const pointerOf = (segments: readonly string[]): string =>
	segments.map((segment) => `/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");

function kindOf(path: string): Kind | undefined {
	return writtenSchemaOf(path) ?? (path.startsWith("v1/prices/") ? "prices" : undefined);
}

function matchesPointer(pattern: string, segments: readonly string[]): boolean {
	const parts = pattern.split("/").slice(1);
	return parts.length <= segments.length && parts.every((part, i) => part === "*" || part === segments[i]);
}

function isSkipped(kind: Kind, segments: readonly string[]): boolean {
	return SKIP_POINTERS[kind].some((pattern) => matchesPointer(pattern, segments));
}

/** Whether a string value is clearly a non-prose machine token (URL, hash, timestamp, bare path, or single identifier). */
export function isNonProseToken(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return true;
	if (/^https?:\/\/\S+$/.test(trimmed)) return true;
	if (/^ledgermath\.[a-z0-9._-]+\/\d+$/.test(trimmed)) return true;
	if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(trimmed)) return true;
	if (/^(?:sha256:)?[0-9a-f]{64}$/.test(trimmed)) return true;
	if (/^[0-9a-f]{12}$/.test(trimmed)) return true;
	if (/^(?:v1|runs|boots|blobs|prices)\/\S+$/.test(trimmed)) return true;
	// Single token without spaces: enum code, field name, metric name, unit token, etc.
	if (!/\s/.test(trimmed)) return true;
	return false;
}

/** Extract every prose string (`title`, `description`, `$comment`) from a JSON Schema document. */
export function extractSchemaProse(file: string, schema: unknown): ProseEntry[] {
	const out: ProseEntry[] = [];
	const walk = (node: unknown, segments: string[]): void => {
		if (typeof node === "string") {
			const key = segments[segments.length - 1];
			const parent = segments[segments.length - 2];
			if (key !== undefined && SCHEMA_PROSE_KEYS.has(key) && parent !== "properties" && !isNonProseToken(node)) {
				out.push({ file, pointer: pointerOf(segments), text: node });
			}
			return;
		}
		if (Array.isArray(node)) {
			node.forEach((item, i) => walk(item, [...segments, String(i)]));
		} else if (typeof node === "object" && node !== null) {
			for (const [key, item] of Object.entries(node)) walk(item, [...segments, key]);
		}
	};
	walk(schema, []);
	return out;
}

/** Extract every human-readable prose string from one Data API JSON file. */
export function extractApiFileProse(path: string, value: unknown): ProseEntry[] {
	if (path.endsWith(".schema.json")) return extractSchemaProse(path, value);
	const kind = kindOf(path);
	const out: ProseEntry[] = [];
	const walk = (node: unknown, segments: string[]): void => {
		if (kind !== undefined && isSkipped(kind, segments)) return;
		if (typeof node === "string") {
			if (!isNonProseToken(node)) out.push({ file: path, pointer: pointerOf(segments), text: node });
			return;
		}
		if (Array.isArray(node)) {
			node.forEach((item, i) => walk(item, [...segments, String(i)]));
		} else if (typeof node === "object" && node !== null) {
			for (const [key, item] of Object.entries(node)) walk(item, [...segments, key]);
		}
	};
	walk(value, []);
	return out;
}

/** Discover every `*.schema.json` under `schemas/` in sorted repo-relative path order. */
export function listSchemaFiles(root = ROOT): string[] {
	const dir = join(root, "schemas");
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".schema.json"))
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort();
}

/** Extract prose from every schema file under `schemas/`. */
export function extractAllSchemaProse(root = ROOT): ProseEntry[] {
	const out: ProseEntry[] = [];
	for (const file of listSchemaFiles(root)) {
		const parsed = JSON.parse(readFileSync(join(root, file), "utf8"));
		out.push(...extractSchemaProse(file, parsed));
	}
	return out;
}

/**
 * Extract prose from a built Data API tree (`Map<path, Uint8Array>`).
 * Skips `v1/schemas/*.schema.json` by default when schemas are already linted
 * directly from `schemas/` to avoid duplicate reports.
 * Skips historical `v1/prices/*.json` files by default because immutable older
 * price rule sets are preserved verbatim; use `extractCurrentPriceRuleProse()`
 * for active price rules.
 */
export function extractTreeProse(
	tree: ReadonlyMap<string, Uint8Array>,
	options: { includeSchemas?: boolean; includePrices?: boolean } = {},
): ProseEntry[] {
	const includeSchemas = options.includeSchemas ?? false;
	const includePrices = options.includePrices ?? false;
	const decoder = new TextDecoder();
	const out: ProseEntry[] = [];
	const paths = [...tree.keys()].sort();
	for (const path of paths) {
		if (!includeSchemas && path.startsWith("v1/schemas/")) continue;
		if (!includePrices && path.startsWith("v1/prices/")) continue;
		const bytes = tree.get(path);
		if (bytes === undefined) continue;
		const parsed = JSON.parse(decoder.decode(bytes));
		out.push(...extractApiFileProse(path, parsed));
	}
	return out;
}

/**
 * Build a full Data API tree exercising every Method (runs v1, requests v1,
 * ops v1, requests v2, probes v1, economics v1, findings v1, findings v2) and
 * sliding windows, and extract all human-readable prose from it plus all
 * conditional API strings (`LEFT_OUT_WHY` and `FINDINGS` v1 `about`).
 *
 * Historical `v1/prices/<date>.json` files and frozen versioned price rule sets
 * (`scripts/lib/price-rules.ts`) are not modified or linted here because
 * `scripts/check-prices.ts` recomputes stored price files byte-for-byte against
 * their recorded rule version; `schemas/prices.schema.json` is still linted.
 */
export async function extractBuiltApiProse(): Promise<ProseEntry[]> {
	const methods = await makeMethodsFixture();
	try {
		const others = [methods.requests, methods.ops, methods.requestsV2, methods.probes];
		const findingsV2File = JSON.parse(
			findingsV2.serialize(findingsV2.derive({ runs: methods.runsV1, economics: methods.economics, others })),
		) as findingsV2.FindingsFile;
		const tree = buildApi({
			base: DEFAULT_BASE,
			docs: DEFAULT_DOCS,
			runsV1: methods.runsV1,
			requests: methods.requests,
			ops: methods.ops,
			requestsV2: methods.requestsV2,
			probes: methods.probes,
			economics: methods.economics,
			findings: methods.findings,
			findingsV2: findingsV2File,
			prices: readPriceFiles(methods.runs),
			boots: readBootSummaries(methods.runs),
			bootFiles: readBootFiles(methods.runs),
			schemas: readApiSchemas(),
		});

		const out = extractTreeProse(tree, { includeSchemas: false, includePrices: false });

		// Also cover conditional index prose that depends on runtime inputs:
		// 1. v1-only findings.about (when findingsV2 is absent).
		out.push({ file: "v1/index.json", pointer: "/findings/about (v1)", text: FINDINGS });
		// 2. Every LEFT_OUT_WHY explanation for boot summaries left out of recent_rounds.
		for (const [key, why] of Object.entries(LEFT_OUT_WHY)) {
			out.push({ file: "v1/index.json", pointer: `/recent_rounds/left_out/summaries/${key}/why`, text: why });
		}
		return out;
	} finally {
		rmSync(methods.runs, { recursive: true, force: true });
	}
}

/**
 * Format a plain-text JSON prose string as Markdown for Vale so that literal
 * characters like `<id>`, `foo_bar_baz`, or `[bin, count]` are not parsed as
 * HTML tags, emphasis, or links. Existing backtick code spans are preserved.
 */
export function proseToMarkdown(text: string): string {
	return text
		.split("\n")
		.map((line) => markdownText(line))
		.join("\n");
}

interface ValeRawAlert {
	Check: string;
	Description: string;
	Line: number;
	Link: string;
	Message: string;
	Severity: "error" | "warning" | "suggestion";
	Span: [number, number];
	Match: string;
}

/**
 * Run Vale on `entries` using the repository's `.vale.ini` and map every alert
 * back to its exact `{ file, pointer }`.
 */
export function runValeOnEntries(
	entries: readonly ProseEntry[],
	options: { valeBin?: string; configPath?: string; cwd?: string } = {},
): LintResult {
	const valeBin = options.valeBin ?? process.env.VALE_BIN ?? "vale";
	const configPath = options.configPath ?? join(ROOT, ".vale.ini");
	const cwd = options.cwd ?? ROOT;

	// Group entries by source file so each temp .md file corresponds to one JSON file.
	const byFile = new Map<string, ProseEntry[]>();
	for (const entry of entries) {
		const list = byFile.get(entry.file);
		if (list === undefined) byFile.set(entry.file, [entry]);
		else list.push(entry);
	}

	const tempDir = mkdtempSync(join(tmpdir(), "ledgermath-api-prose-"));
	try {
		const lineMap = new Map<string, Map<number, ProseEntry>>();
		const tempFiles: string[] = [];
		let index = 0;

		for (const [, fileEntries] of byFile) {
			const fileName = `${String(index++).padStart(4, "0")}.md`;
			const tempPath = join(tempDir, fileName);
			const lines: string[] = [];
			const entryByLine = new Map<number, ProseEntry>();

			for (const entry of fileEntries) {
				const rendered = proseToMarkdown(entry.text);
				const entryLines = rendered.split("\n");
				for (const line of entryLines) {
					lines.push(line);
					entryByLine.set(lines.length, entry);
				}
				// Blank separator line so Vale treats every JSON string as an independent paragraph.
				lines.push("");
			}

			writeFileSync(tempPath, `${lines.join("\n")}\n`, "utf8");
			lineMap.set(resolve(tempPath), entryByLine);
			tempFiles.push(tempPath);
		}

		if (tempFiles.length === 0) {
			return { entries: 0, files: 0, alerts: [], errors: 0, warnings: 0, suggestions: 0 };
		}

		const proc = Bun.spawnSync([valeBin, "--config", configPath, "--output", "JSON", "--no-exit", ...tempFiles], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		});

		if (proc.exitCode !== 0) {
			const stderr = new TextDecoder().decode(proc.stderr).trim();
			const stdout = new TextDecoder().decode(proc.stdout).trim();
			throw new Error(`Vale failed (exit ${proc.exitCode}): ${stderr || stdout || "unknown error"}`);
		}

		const rawOutput = new TextDecoder().decode(proc.stdout).trim();
		const parsed = rawOutput === "" ? {} : (JSON.parse(rawOutput) as Record<string, ValeRawAlert[]>);
		const alerts: ValeAlert[] = [];

		for (const [reportedPath, rawAlerts] of Object.entries(parsed)) {
			const resolvedPath = resolve(cwd, reportedPath);
			const entryByLine = lineMap.get(resolvedPath);
			for (const alert of rawAlerts) {
				const entry = entryByLine?.get(alert.Line);
				alerts.push({
					file: entry?.file ?? reportedPath,
					pointer: entry?.pointer ?? `(line ${alert.Line})`,
					severity: alert.Severity,
					check: alert.Check,
					message: alert.Message,
					match: alert.Match,
					text: entry?.text ?? "",
				});
			}
		}

		alerts.sort((a, b) =>
			a.file !== b.file
				? a.file.localeCompare(b.file)
				: a.pointer !== b.pointer
					? a.pointer.localeCompare(b.pointer)
					: a.check.localeCompare(b.check),
		);

		let errors = 0;
		let warnings = 0;
		let suggestions = 0;
		for (const alert of alerts) {
			if (alert.severity === "error") errors++;
			else if (alert.severity === "warning") warnings++;
			else suggestions++;
		}

		return {
			entries: entries.length,
			files: byFile.size,
			alerts,
			errors,
			warnings,
			suggestions,
		};
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}
