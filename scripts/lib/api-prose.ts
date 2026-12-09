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

import * as economicsV1 from "../../methods/economics/v1";
import * as findingsV1 from "../../methods/findings/v1";
import * as findingsV2 from "../../methods/findings/v2";
import type { ParamValue } from "../../methods/run";
import { percentile } from "../../methods/runs/v1/numbers";
import type { DerivationsFile as RunsFile, Group as RunsGroup, Point as RunsPoint, SeriesDerivation as RunsSeries, Stat as RunsStat } from "../../methods/runs/v1/output";
import { seriesIdentity } from "../../methods/series";
import { makeMethodsFixture } from "../../tests/hand-made-methods";
import { SAMPLE_FILE as SAMPLE_PRICE_FILE } from "../../tests/prices-fixtures";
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
		"/methods/*/regions/*/region",
		"/methods/*/regions/*/*/unit",
		"/methods/*/regions/*/*/formula",
		"/methods/*/regions/*/*/citations",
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
		"/findings/*/changed_facts",
		"/findings/*/direction",
		"/findings/*/window",
		"/findings/*/metric",
		"/findings/*/unit",
		"/findings/*/before",
		"/findings/*/after",
		"/findings/*/recent",
		"/findings/*/baseline",
		"/findings/*/levels",
		"/findings/*/leader",
		"/findings/*/runner_up",
		"/findings/*/instance_types",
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
		"/findings/*/changed_facts",
		"/findings/*/direction",
		"/findings/*/window",
		"/findings/*/metric",
		"/findings/*/unit",
		"/findings/*/before",
		"/findings/*/after",
		"/findings/*/recent",
		"/findings/*/baseline",
		"/findings/*/spike",
		"/findings/*/levels",
		"/findings/*/leader",
		"/findings/*/runner_up",
		"/findings/*/instance_types",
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
		"/derivations/*/windows/*/start",
		"/derivations/*/windows/*/end",
		"/derivations/*/windows/*/groups",
		"/derivations/*/windows/*/percentiles",
		"/derivations/*/windows/*/pool",
		"/derivations/*/windows/*/cpu",
		"/derivations/*/windows/*/figures",
		"/derivations/*/windows/*/ratios/*/unit",
		"/derivations/*/windows/*/ratios/*/formula",
		"/derivations/*/windows/*/ratios/*/citations",
		"/derivations/*/windows/*/per_physical_core/*/unit",
		"/derivations/*/windows/*/per_physical_core/*/formula",
		"/derivations/*/windows/*/per_physical_core/*/citations",
		"/derivations/*/windows/*/per_vcpu/*/unit",
		"/derivations/*/windows/*/per_vcpu/*/formula",
		"/derivations/*/windows/*/per_vcpu/*/citations",
		"/derivations/*/windows/*/by_group/*/first_run_started_at",
		"/derivations/*/windows/*/by_group/*/newest_run_started_at",
		"/derivations/*/windows/*/by_group/*/percentiles",
		"/derivations/*/windows/*/by_group/*/pool",
		"/derivations/*/windows/*/by_group/*/figures",
		"/derivations/*/newest_points",
		"/derivations/*/region",
		"/derivations/*/group_id",
		"/derivations/*/derived_by",
		"/derivations/*/profile",
		"/derivations/*/volume",
		"/derivations/*/volume_by_group",
		"/derivations/*/cpu",
		"/derivations/*/cpu_by_group",
		"/derivations/*/basis",
		"/derivations/*/ratios/*/unit",
		"/derivations/*/ratios/*/formula",
		"/derivations/*/ratios/*/citations",
		"/derivations/*/per_physical_core/*/unit",
		"/derivations/*/per_physical_core/*/formula",
		"/derivations/*/per_physical_core/*/citations",
		"/derivations/*/per_vcpu/*/unit",
		"/derivations/*/per_vcpu/*/formula",
		"/derivations/*/per_vcpu/*/citations",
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
		"/derivations/*/findings/*/changed_facts",
		"/derivations/*/findings/*/direction",
		"/derivations/*/findings/*/window",
		"/derivations/*/findings/*/metric",
		"/derivations/*/findings/*/unit",
		"/derivations/*/findings/*/before",
		"/derivations/*/findings/*/after",
		"/derivations/*/findings/*/recent",
		"/derivations/*/findings/*/baseline",
		"/derivations/*/findings/*/spike",
		"/derivations/*/findings/*/levels",
		"/derivations/*/findings/*/leader",
		"/derivations/*/findings/*/runner_up",
		"/derivations/*/findings/*/instance_types",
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

/** Whether a string value is clearly a non-prose machine literal (empty, URL, schema ID, ISO timestamp, hash, or bare API/evidence path). */
export function isNonProseToken(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return true;
	if (/^https?:\/\/\S+$/.test(trimmed)) return true;
	if (/^ledgermath\.[a-z0-9._-]+\/\d+$/.test(trimmed)) return true;
	if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(trimmed)) return true;
	if (/^(?:sha256:)?[0-9a-f]{64}$/.test(trimmed)) return true;
	if (/^[0-9a-f]{12}$/.test(trimmed)) return true;
	if (/^(?:v1|runs|boots|blobs|prices)\/\S+$/.test(trimmed)) return true;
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
 * Build production-shaped synthetic `runs_v1` and `economics_v1` derivations
 * that trigger EVERY finding kind (and major template branch) in both
 * `findings_v1` and `findings_v2`, using worst-case production Series shapes
 * (long param sets, `auth=sigv4`, `reused`/`new`, `aged_days`, cross-Region
 * S3 services, cross-AZ/same-AZ network, disk `io_uring`, and all three
 * `best_value` metrics), plus uncovered economics `reason` branches.
 */
export function buildProductionFindingsFixture(): {
	findingsV1: findingsV1.FindingsFile;
	findingsV2: findingsV2.FindingsFile;
	economics: economicsV1.EconomicsFile;
} {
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

	const stat = (points: readonly RunsPoint[], value: (p: RunsPoint) => number | null): RunsStat | null => {
		const used = points.filter((p) => p.counted && value(p) !== null);
		if (used.length === 0) return null;
		const values = used.map((p) => value(p) as number);
		return { count: used.length, runs: used.map((p) => p.run), p5: percentile(values, 5), p50: percentile(values, 50), p95: percentile(values, 95) };
	};

	let seriesIdx = 0;
	const makeSeries = (spec: {
		benchmark: string;
		params?: Record<string, ParamValue>;
		build?: string;
		service?: string | null;
		provider?: string;
		instanceType?: string;
		zone?: string | null;
		runs: Array<{ group?: string; ns: number | null; bytes?: number }>;
		facts?: Record<string, Record<string, string | number | null>>;
		startDay?: number;
	}): RunsSeries => {
		const target: { provider: string; [key: string]: string | null } =
			spec.provider && spec.provider !== "aws"
				? { provider: spec.provider }
				: { provider: "aws", instance_type: spec.instanceType ?? "c8gn.24xlarge", availability_zone_id: spec.zone === undefined ? "apne1-az4" : spec.zone };
		const identity = seriesIdentity({
			benchmark: spec.benchmark,
			params: spec.params ?? {},
			build: spec.build ?? "static",
			target,
			service: spec.service ?? null,
		});
		const s = seriesIdx++;
		const baseMs = Date.UTC(2026, 10, spec.startDay ?? 1, 0, 0, 0);
		const points: RunsPoint[] = spec.runs.map((r, i) => ({
			run: `p${s}r${String(i).padStart(3, "0")}`,
			path: `runs/2026/11/20/p${s}r${i}.json`,
			started_at: new Date(baseMs + i * 6 * 3_600_000).toISOString(),
			boot: `boot-${s}-${i}`,
			group: r.group ?? "A",
			counted: r.ns !== null,
			failure: r.ns === null ? "exit code 4" : null,
			samples: [],
			time_per_repetition_ns: r.ns,
			bytes_per_repetition: null,
			bytes_per_second: r.ns === null ? null : (r.bytes ?? null),
		}));
		const letters = [...new Set(points.map((p) => p.group))];
		const groups: RunsGroup[] = letters.map((id) => {
			const members = points.filter((p) => p.group === id);
			return {
				id,
				facts: spec.facts?.[id] ?? baseFacts,
				runs: members.map((p) => p.run),
				percentiles: {
					time_per_repetition_ns: stat(members, (p) => p.time_per_repetition_ns),
					bytes_per_second: stat(members, (p) => p.bytes_per_second),
				},
			};
		});
		return {
			method: { name: "runs", version: 1 },
			series: identity,
			runs: points.map((p) => ({ id: p.run, path: p.path, sha256: "0".repeat(64) })),
			points,
			percentiles: {
				time_per_repetition_ns: stat(points, (p) => p.time_per_repetition_ns),
				bytes_per_second: stat(points, (p) => p.bytes_per_second),
			},
			groups,
			differed: [],
			sections: [],
		};
	};

	const steady = (base: number, n: number, group = "A") =>
		Array.from({ length: n }, (_, i) => ({ group, ns: base + ((i % 3) - 1) * (base * 0.01) }));

	const derivations: RunsSeries[] = [
		// 1. code_or_kernel_shift (binary_and_kernel) with worst-case s3_put_throughput + auth=sigv4 params
		makeSeries({
			benchmark: "s3_put_throughput",
			params: { auth: "sigv4", concurrency: 256, key_mode: "spread_prefix", mode: "put", object_bytes: 16777216, payload_hash: "unsigned", scheme: "https" },
			service: "s3_scratch",
			instanceType: "c8gn.24xlarge",
			zone: "apne1-az4",
			runs: [...steady(20_000_000, 6, "A"), ...steady(32_000_000, 6, "B")],
			facts: { A: baseFacts, B: { ...baseFacts, binary: "sha256:b2", kernel: "k2" } },
		}),
		// 2. code_or_kernel_shift (binary) on cross-Region http_get with aged_days + auth=sigv4 + reused
		makeSeries({
			benchmark: "http_get",
			params: { aged_days: 2, auth: "sigv4", connection: "reused", key_pool_size: 51, object_bytes: 4096 },
			service: "s3_fixtures_ap_northeast_1",
			instanceType: "c8gn.8xlarge",
			zone: "euw1-az1",
			runs: [...steady(140_000_000, 6, "A"), ...steady(105_000_000, 6, "B")],
			facts: { A: baseFacts, B: { ...baseFacts, binary: "sha256:b2" } },
		}),
		// 3. code_or_kernel_shift (kernel) on 9-param disk_write_io_uring
		makeSeries({
			benchmark: "disk_write_io_uring",
			params: {
				access: "random",
				disk: "instance_store",
				file_bytes: 8589934592,
				precondition_mib: 2048,
				queue_depth: 16,
				request_bytes: 4096,
				sync: "dsync",
				threads: 8,
				workload: "mixed_70_30",
			},
			instanceType: "i8g.4xlarge",
			zone: "use2-az3",
			runs: [...steady(450_000, 6, "A"), ...steady(540_000, 6, "B")],
			facts: { A: baseFacts, B: { ...baseFacts, kernel: "k2" } },
		}),
		// 4. cloud_step (v2) / sequential multimodal_levels (v1) on net_throughput cross_az
		makeSeries({
			benchmark: "net_throughput",
			params: { chunk_bytes: 131072, direction: "send", max_total_bytes: 549755813888, scope: "cross_az", streams: 32, tls: "off" },
			service: "net_peer_cross_az",
			instanceType: "c8gn.16xlarge",
			zone: "use2-az3",
			runs: [...steady(50_000_000, 8), ...steady(90_000_000, 8)],
		}),
		// 5. cloud_drift (tail, 7% slower — fires in both v1 and v2!) on http_head auth=sigv4 new connection
		makeSeries({
			benchmark: "http_head",
			params: { auth: "sigv4", connection: "new", key_pool_size: 16 },
			service: "s3_fixtures",
			instanceType: "c8i.2xlarge",
			zone: "use2-az1",
			runs: [...steady(25_000_000, 10), ...steady(26_750_000, 6)],
		}),
		// 6. cloud_drift (newest_run) on ec2_launch_probe with auth=sigv4
		makeSeries({
			benchmark: "ec2_launch_probe",
			params: { auth: "sigv4", mode: "spot_price", target_type: "c8gn.24xlarge", target_zone: "us-east-2c" },
			service: "ec2_api",
			instanceType: "m5.large",
			zone: "use2-az3",
			runs: [...steady(40_000_000, 16), { ns: 75_000_000 }],
		}),
		// 7. transient_spike (multi-Run recovered burst in v2) on s3_throughput with auth=sigv4
		makeSeries({
			benchmark: "s3_throughput",
			params: { auth: "sigv4", checksum: "crc32c", concurrency: 128, key_mode: "spread_prefix", key_pool_size: 256, object_bytes: 67108864 },
			service: "s3_fixtures",
			instanceType: "c8gn.24xlarge",
			zone: "use2-az3",
			runs: [...steady(10_000_000, 6), ...[21_000_000, 22_500_000, 21_500_000, 20_500_000].map((ns) => ({ ns })), ...steady(10_000_000, 6)],
		}),
		// 8. transient_spike (single-Run recovered burst in v2) on net_rtt same_az
		makeSeries({
			benchmark: "net_rtt",
			params: { scope: "same_az" },
			service: "net_peer_same_az",
			instanceType: "c8a.24xlarge",
			zone: "use2-az3",
			runs: [...steady(45_000, 6), { ns: 95_000 }, ...steady(45_000, 6)],
		}),
		// 9. multimodal_levels (k = 3 interleaved, worst-case 3 levels — fires in both v1 and v2!)
		makeSeries({
			benchmark: "s3_throughput",
			params: { auth: "sigv4", checksum: "crc32c", concurrency: 64, object_bytes: 1073741824, range_bytes: 8388608 },
			service: "s3_fixtures_eu_central_1",
			instanceType: "c8gn.8xlarge",
			zone: "euc1-az1",
			runs: Array.from({ length: 24 }, (_, i) => ({ ns: [100_000_000, 130_000_000, 170_000_000][i % 3] as number + (i % 2) * 100_000 })),
		}),
		// 10. multimodal_levels (k = 2 interleaved) on mutex
		makeSeries({
			benchmark: "mutex",
			params: { critical_section_lines: 1, idle_threads: 1, lock: "pthread_mutex_default", placement: "one_cpu", threads: 1 },
			instanceType: "c6i.8xlarge",
			zone: "use2-az3",
			runs: Array.from({ length: 16 }, (_, i) => ({ ns: (i % 2 === 0 ? 141_000 : 184_000) + (i % 3) * 100 })),
		}),
		// 11. best_value: usd_per_gb_s (memory_read across 2 priced instance types)
		makeSeries({
			benchmark: "memory_read",
			params: { path: "avx2", size_bytes: 1073741824, threads: 1 },
			instanceType: "m5.large",
			zone: "use2-az3",
			runs: [
				{ ns: 100_000_000, bytes: 10_000_000_000 },
				{ ns: 100_000_000, bytes: 10_000_000_000 },
				{ ns: 100_000_000, bytes: 10_000_000_000 },
			],
		}),
		makeSeries({
			benchmark: "memory_read",
			params: { path: "avx2", size_bytes: 1073741824, threads: 1 },
			instanceType: "c6i.8xlarge",
			zone: "use2-az3",
			startDay: 3,
			runs: [
				{ ns: 50_000_000, bytes: 20_000_000_000 },
				{ ns: 50_000_000, bytes: 20_000_000_000 },
				{ ns: 50_000_000, bytes: 20_000_000_000 },
			],
		}),
		// 12. best_value: usd_per_10k_iops (disk_read_random across 2 priced instance types with root volume evidence)
		makeSeries({
			benchmark: "disk_read_random",
			params: { disk: "root_volume", request_bytes: 8192, span_bytes: 1073741824 },
			instanceType: "m5.large",
			zone: "use2-az3",
			runs: [{ ns: 250_000 }, { ns: 250_000 }, { ns: 250_000 }],
		}),
		makeSeries({
			benchmark: "disk_read_random",
			params: { disk: "root_volume", request_bytes: 8192, span_bytes: 1073741824 },
			instanceType: "c6i.8xlarge",
			zone: "use2-az3",
			runs: [{ ns: 125_000 }, { ns: 125_000 }, { ns: 125_000 }],
		}),
		// 13. best_value: compute_usd_per_1m_ops (hash across 2 priced instance types)
		makeSeries({
			benchmark: "hash",
			params: { algorithm: "crc32", size_bytes: 64 },
			instanceType: "m5.large",
			zone: "use2-az3",
			runs: [{ ns: 20 }, { ns: 20 }, { ns: 20 }],
		}),
		makeSeries({
			benchmark: "hash",
			params: { algorithm: "crc32", size_bytes: 64 },
			instanceType: "c6i.8xlarge",
			zone: "use2-az3",
			runs: [{ ns: 10 }, { ns: 10 }, { ns: 10 }],
		}),
		// 14. Uncovered economics branches (non-AWS provider, unreadable zone, unpriced instance, missing/disagreeing volume & CPU)
		makeSeries({
			benchmark: "syscall",
			params: { call: "getpid" },
			provider: "baremetal",
			runs: [{ ns: 50 }],
		}),
		makeSeries({
			benchmark: "syscall",
			params: { call: "gettimeofday" },
			instanceType: "m5.large",
			zone: null,
			runs: [{ ns: 50 }],
		}),
		makeSeries({
			benchmark: "disk_read_random",
			params: { disk: "gp3_16k", request_bytes: 8192 },
			instanceType: "m5.large",
			zone: "use2-az3",
			runs: [{ ns: 100_000 }, { ns: 100_000 }],
		}),
	];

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

	const priceBytes = readFileSync(SAMPLE_PRICE_FILE);
	const priceFile = economicsV1.loadPriceFile("prices/2026/11/11/aws.json", new Uint8Array(priceBytes));
	const rootVolume = { volume: { type: "gp3", size_gib: 8, iops: 3000, throughput_mib_s: 125, source: "ec2_volumes" as const }, reason: null };
	const evidenceRuns: Record<string, economicsV1.RunVolume> = {};
	const evidenceCpu: Record<string, economicsV1.RunCpu> = {};
	for (const d of derivations) {
		if (d.series.params.disk === "root_volume") {
			for (const p of d.points) evidenceRuns[p.run] = rootVolume;
		} else if (d.series.params.disk === "gp3_16k") {
			// Disagreeing volumes across Runs to exercise mismatch reason string
			evidenceRuns[d.points[0]!.run] = { volume: { type: "gp3", size_gib: 32, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" }, reason: null };
			evidenceRuns[d.points[1]!.run] = { volume: { type: "gp3", size_gib: 64, iops: 16000, throughput_mib_s: 1000, source: "ec2_volumes" }, reason: null };
		}
		if (d.series.benchmark === "hash" && d.series.target.provider === "aws" && d.series.target.instance_type === "m5.large") {
			// Disagreeing CPU topology across Runs to exercise CPU mismatch reason string
			evidenceCpu[d.points[0]!.run] = { cpu: { vcpus: 2, physical_cores: 1, threads_per_core: 2, source: "lscpu" }, reason: null };
			evidenceCpu[d.points[1]!.run] = { cpu: { vcpus: 2, physical_cores: 2, threads_per_core: 1, source: "lscpu" }, reason: null };
		}
	}

	const economics = economicsV1.derive({ runs: runsFile, prices: [priceFile], evidence: { runs: evidenceRuns, cpu: evidenceCpu } });
	const f1 = findingsV1.derive({ runs: runsFile, economics });
	const f2 = findingsV2.derive({ runs: runsFile, economics });
	return { findingsV1: f1, findingsV2: f2, economics };
}

/**
 * Build a full Data API tree exercising every Method (runs v1, requests v1,
 * ops v1, requests v2, probes v1, economics v1, findings v1, findings v2) and
 * sliding windows, plus production-shaped findings exercising every finding
 * kind in `findings_v1` and `findings_v2` and uncovered economics `reason`
 * branches, plus conditional API strings (`LEFT_OUT_WHY` and `FINDINGS` v1).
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

		// Also cover every finding kind in findings v1 & v2 with production-shaped Series inputs
		// (including auth=sigv4, cross-Region S3, multi-level k=3, cloud_step, transient_spike,
		// all 3 best_value metrics) and uncovered economics reason branches.
		const prod = buildProductionFindingsFixture();
		out.push(
			...extractApiFileProse("v1/findings.json", {
				schema: "ledgermath.api.findings/1",
				findings: prod.findingsV1.findings,
			}).map((entry) => ({ ...entry, pointer: `${entry.pointer} (production-fixture)` })),
		);
		out.push(
			...extractApiFileProse("v1/findings-v2.json", {
				schema: "ledgermath.api.findings/2",
				findings: prod.findingsV2.findings,
			}).map((entry) => ({ ...entry, pointer: `${entry.pointer} (production-fixture)` })),
		);
		for (const { series: _series, runs: _runs, ...publishedEcon } of prod.economics.derivations) {
			out.push(
				...extractApiFileProse(`v1/series/${_series.id}.json`, {
					schema: "ledgermath.api.series/1",
					derivations: { economics_v1: publishedEcon },
				}).map((entry) => ({ ...entry, pointer: `${entry.pointer} (production-fixture)` })),
			);
		}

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
 * Machine-generated identifier tokens that appear verbatim inside plain-text
 * API prose (such as findings summaries and economics reasons) and should be
 * formatted as Markdown inline code spans ONLY when feeding Vale — never in
 * the published JSON strings themselves.
 *
 * Intentionally surgical: never wraps plain English words or bare `aws` / `s3`
 * / `http` / `tcp` / `sigv4`, so real casing or prose errors still fail Vale.
 */
const MACHINE_TOKEN_PATTERN = new RegExp(
	[
		// Exact lscpu topology field labels (avoid Google.OptionalPlurals on `(s)`)
		String.raw`(?<![A-Za-z0-9_])(?:Thread\(s\) per core|Core\(s\) per socket|Core\(s\) per cluster|CPU\(s\)|Socket\(s\)|Cluster\(s\))(?![A-Za-z0-9_])`,
		// Exact AWS EC2 CLI commands emitted by evidence.ts command failures
		String.raw`(?<![A-Za-z0-9_])aws ec2 describe-[a-z-]+(?![A-Za-z0-9_-])`,
		// key=value parameter pairs (e.g. auth=sigv4, reused=true, aged_days=2, target_type=c8gn.24xlarge)
		String.raw`(?<![A-Za-z0-9_./-])[a-z][a-z0-9_]*=[A-Za-z0-9_+:/-]+(?:\.[A-Za-z0-9_+-]+)*`,
		// UUIDs (v7 Run IDs and similar 8-4-4-4-12 lowercase hex UUIDs)
		String.raw`(?<![A-Za-z0-9_-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_-])`,
		// ISO-8601 UTC timestamps
		String.raw`(?<![A-Za-z0-9_-])\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z(?![A-Za-z0-9_-])`,
		// Hash literals and 12-64 char hex IDs containing at least one digit
		String.raw`(?<![A-Za-z0-9_./-])(?:(?:canonical-json-)?sha256:[0-9a-f]{4,64}|(?=[0-9a-f]*\d)[0-9a-f]{12,64})(?![A-Za-z0-9_/-])`,
		// AWS resource IDs (vol-..., ami-..., i-...) and compact alphanumeric Run IDs (e.g. p12r000, s0r001)
		String.raw`(?<![A-Za-z0-9_./-])(?:(?:vol|ami|snap|eni|sg|vpc|subnet|i)-[0-9a-f]{8,17}|[a-z]+\d+[a-z]+\d+)(?![A-Za-z0-9_/-])`,
		// Dotted EC2 instance types (e.g. c8gn.8xlarge, m5.large, c7i.metal-24xl)
		String.raw`(?<![A-Za-z0-9_./-])[a-z][a-z0-9]{1,8}\.(?:nano|micro|small|medium|large|\d*xlarge|metal(?:-[a-z0-9]+)?)(?![A-Za-z0-9_-])`,
		// AWS Region / Availability Zone slugs (e.g. us-east-2c, ap-southeast-1) and Zone IDs (e.g. use2-az3, apne1-az4)
		String.raw`(?<![A-Za-z0-9_./-])(?:(?:us|eu|ap|ca|sa|me|af|il|cn|mx)(?:-gov)?-(?:north|south|east|west|central|northeast|northwest|southeast|southwest)-\d+[a-z]?|[a-z]{3,4}\d+-az\d+)(?![A-Za-z0-9_-])`,
		// snake_case benchmark, service, and field identifiers (e.g. s3_throughput, net_region_mesh, io_uring)
		String.raw`(?<![A-Za-z0-9_./-])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_])`,
	].join("|"),
	"g",
);

const POSSESSIVE_BEFORE = /[A-Za-z0-9](?:'s|’s|s'|s’|'|\u2019)[ \t]+$/;
const SNAKE_CASE_ONLY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

/** Find the closing offset (exclusive) of a Markdown code span starting at `start`, or -1 if unclosed. */
function findCodeSpanEnd(text: string, start: number): number {
	const opening = (/^`+/.exec(text.slice(start)) as RegExpExecArray)[0].length;
	let at = start + opening;
	for (;;) {
		const next = text.indexOf("`", at);
		if (next === -1) return -1;
		const run = (/^`+/.exec(text.slice(next)) as RegExpExecArray)[0].length;
		if (run === opening) return next + run;
		at = next + run;
	}
}

const INLINE_LETTER_OR_DIGIT = /[A-Za-z0-9]/;

/** Escape literal Markdown markup in a plain segment that contains no backticks. */
function escapePlainMarkdown(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if ("\\*<>[]~|".includes(c)) out += `\\${c}`;
		else if (c === "_" && !(INLINE_LETTER_OR_DIGIT.test(text[i - 1] ?? "") && INLINE_LETTER_OR_DIGIT.test(text[i + 1] ?? ""))) out += "\\_";
		else if (c === "&" && /^&#?[A-Za-z0-9]+;/.test(text.slice(i))) out += "\\&";
		else out += c;
	}
	return out;
}

/**
 * Format one backtick-free plain segment: wrap unmistakable machine tokens in
 * inline code for Vale and escape other Markdown syntax. Leaves bare
 * `snake_case` tokens immediately after a possessive (`Method's split_on`)
 * unwrapped so `LedgerMath.StackedPossessiveCode` does not false-positive.
 */
function formatPlainSegment(segment: string): string {
	let out = "";
	let last = 0;
	MACHINE_TOKEN_PATTERN.lastIndex = 0;
	for (let m = MACHINE_TOKEN_PATTERN.exec(segment); m !== null; m = MACHINE_TOKEN_PATTERN.exec(segment)) {
		const match = m[0];
		const offset = m.index;
		if (SNAKE_CASE_ONLY.test(match) && POSSESSIVE_BEFORE.test(segment.slice(0, offset))) {
			continue;
		}
		out += escapePlainMarkdown(segment.slice(last, offset));
		out += `\`${match}\``;
		last = offset + match.length;
	}
	out += escapePlainMarkdown(segment.slice(last));
	return out;
}

/**
 * Format one line for Vale in a single pass: preserve matched code spans,
 * escape unmatched lone backticks as `\`` (so they can never pair with
 * backticks added around machine tokens), wrap unmistakable machine tokens,
 * and escape leading list/heading markers.
 */
function formatLineForVale(line: string): string {
	let out = "";
	let plainStart = 0;
	for (let i = 0; i < line.length; i++) {
		if (line[i] !== "`") continue;
		const end = findCodeSpanEnd(line, i);
		if (end === -1) {
			const run = (/^`+/.exec(line.slice(i)) as RegExpExecArray)[0].length;
			out += formatPlainSegment(line.slice(plainStart, i));
			out += "\\`".repeat(run);
			plainStart = i + run;
			i += run - 1;
			continue;
		}
		out += formatPlainSegment(line.slice(plainStart, i));
		out += line.slice(i, end);
		plainStart = end;
		i = end - 1;
	}
	out += formatPlainSegment(line.slice(plainStart));
	return out.replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2").replace(/^([#+=-])(?=\s|$)/, "\\$1");
}

/**
 * Format a plain-text JSON prose string as Markdown for Vale so that literal
 * characters like `<id>`, `foo_bar_baz`, or `[bin, count]` are not parsed as
 * HTML tags, emphasis, or links, and unmistakable machine tokens (`auth=sigv4`,
 * `c8gn.8xlarge`, `us-east-2c`, `s3_throughput`, Run IDs, `CPU(s)`) are
 * formatted as inline code spans for Vale without mutating published JSON.
 * Leading indentation is stripped per line so indented prose is never misparsed
 * as a Markdown indented code block. Existing backtick code spans are preserved
 * and unmatched lone backticks are escaped so they cannot swallow prose.
 */
export function proseToMarkdown(text: string): string {
	return text
		.split("\n")
		.map((line) => formatLineForVale(line.trimStart()))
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
