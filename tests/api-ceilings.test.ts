/**
 * Layout 2 refuses for its size no tree layout 1 accepted. It added fields to
 * three kinds of file that existed at layout 1 (the table of contents, the
 * list of Series, a Series file), so each of their ceilings rose by the most
 * those fields can add, derived here from the writer: what each addition takes
 * at most as the build writes it, against the least the file's own parts took
 * at layout 1. Then the two inputs the verification of the change found,
 * which layout 1 published and layout 2 as first built refused for size, are
 * built and pass; and a tree past each new ceiling is refused.
 *
 * What one Run can add to these files is unbounded still (a string of any
 * length in its params, build, instance type or zone ID): #81's to bound.
 *
 * Layout 3 (ADR-0038) did the same for what it added: what a Series is
 * (definition) in the table of contents and once in the list, longer words
 * there, and in every row, Series file and month file a target and a service
 * in place of an instance type and a zone ID. The table of contents' and the
 * list's ceilings rose by the most that can add; a Series file's ceiling
 * already held it.
 *
 * Method ops v1, Method requests v2, Method economics v1 and Method findings
 * v1 (2026-12-02) add, inside the kinds of file that existed: to every row of
 * the list a summary of economics v1's and of findings v1's Derivation, to a
 * row of operations ops v1's (at most ROW_METRICS metrics) and to a row of
 * requests v2 its pool's phases; to the list each Method's words, once; to the
 * table of contents the Methods and the first findings (at most
 * FINDINGS_LISTED_BYTES), and longer words. Each summary's most is derived
 * from the writer, every count at 16 digits and every figure at 24
 * characters, the longest a double is written; the table of contents' ceiling
 * rose by the most its additions can add, whatever the Runs hold. A Series
 * file and a month file stay under their ceilings.
 *
 * For the current published catalog (PUBLISHED: 2,166 active scheduled + 464
 * retained historical = 2,630 Series, 522 of requests v1), the ceilings for
 * v1/series.json (the list of Series) and v1/windows/*.json (a sliding-window
 * catalog) are derived directly from the writer (`apiJson` with
 * `shapes["series-list"]` and `shapes.window`): full base rows (`runs_v1` +
 * identity/url/params/target/service/boots using `schedule.json`'s worst-case
 * field and param lengths), full `requests_v1` summaries for all 522
 * `requests_v1` Series, all other Method summaries, full headers, and up to
 * 32 distinct group IDs per window row, rather than reusing layout 3's fixed
 * 1,155,000-byte allowance.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as economics from "../methods/economics/v1";
import { DEFINITIONS as FINDINGS_V2_DEFINITIONS, KINDS as FINDINGS_V2_KINDS, METHOD as FINDINGS_V2_METHOD, THRESHOLDS as FINDINGS_V2_THRESHOLDS } from "../methods/findings/v2";
import { groupLetter } from "../methods/runs/v1";
import { SERIES_DEFINITION } from "../methods/series";
import { readPriceDirectory } from "../scripts/derive";
import {
	ABOUT,
	apiJson,
	apiShapes,
	BENCHMARKS,
	BENCHMARKS_LISTED_BYTES,
	buildApi,
	DEFAULT_BASE,
	FIGURES,
	FINDINGS,
	FINDINGS_LISTED,
	FINDINGS_LISTED_BYTES,
	FINDINGS_V2,
	LAYOUT,
	LIST_PATH,
	METRIC_NAME_CHARACTERS,
	MONTHS,
	monthPath,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	ROUNDS,
	ROW_ECONOMICS,
	ROW_METRICS,
	ROW_UNIT_ECONOMICS,
	SCHEMA_IDS,
	SERIES_FILES,
	seriesPath,
	VERSIONING,
	WINDOWS_ABOUT,
	writerForm,
} from "../scripts/lib/api";
import { CEILINGS, checkApi } from "../scripts/lib/api-check";
import { makeManyFixture } from "./api-fixtures";
import { makeMethodsFixture } from "./hand-made-methods";

setDefaultTimeout(300_000);

type Json = Record<string, any>;

const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
const ceiling = (kind: string): number => (CEILINGS.find((one) => one.kind === kind) as (typeof CEILINGS)[number]).bytes;
/** The greatest count a file can hold: 2^53 - 1, sixteen digits. */
const MAX = Number.MAX_SAFE_INTEGER;
const TIME = "2026-11-01T01:02:03.000000000Z";
const HASH = `sha256:${"0".repeat(64)}`;

/** The layout-1 ceilings: what the check refused at layout 1. */
const LAYOUT_1 = { index: 100_000, list: 1_000_000, series: 1_000_000 };
/**
 * The table of contents' words at layout 1, in bytes as written: `versioning` and `figures` of main's tests/api-golden/v1/index.json before
 * layout 2 (647 and 619). Layout 2 made both longer.
 */
const LAYOUT_1_WORDS = 647 + 619;

/** The words layout 2 added to the table of contents' series (series.about), as layout 2 wrote them; layout 3 rewrote them. */
const LAYOUT_2_SERIES_FILES =
	"The list of every Series (url) gives one row per Series, and each benchmark's list (benchmarks) that benchmark's rows; a row gives the Series' identity, " +
	"a summary of each Method's Derivation of it and the address of its file (url). A Series' id is 12 lower-case hex digits, " +
	"the first of the sha256 of its key (benchmark, params, build, instance type, zone ID) as canonical JSON: a row gives it (id), as do the Series' file and a citation of the Series. " +
	"A reader who holds an id and nothing else gets the Series' file at series_file_url_template, {id} replaced by the id. " +
	"A Series' file gives the address of each of its month files, so no other address need be built.";
/** The table of contents' about as layout 2 wrote it; layout 3 rewrote it. */
const LAYOUT_2_ABOUT =
	"LedgerMath runs small benchmarks on real AWS machines several times a day and keeps every execution as a Run. A Series is the Runs of one benchmark, " +
	"parameter set, build, instance type and Availability Zone ID; a versioned Method turns its Runs into a Derivation. This is version 1 of the data API: " +
	"static JSON files cut from the Derivations and the daily price files, each kind with a JSON schema. A Series' file holds each Method's summary and its newest Runs; " +
	"every Run's point is in the file of the month it started in, and months says when such a file changes.";
/** The layout-2 ceilings: what the check refused at layout 2. */
const LAYOUT_2 = { index: 120_000, list: 1_050_000, series: 1_470_000 };
/** The table of contents' benchmarks.about as layout 2 wrote it before LIST_BYTES rose from 250,000 to 1,000,000. */
const BENCHMARKS_BEFORE_1MB = BENCHMARKS.replace("1000000 bytes", "250000 bytes");
/** The table of contents' versioning at layout 3 (before layout 4 added findings-v2 and window). */
const VERSIONING_BEFORE_LAYOUT_4 = VERSIONING.replace("benchmark, findings, findings-v2, window, series", "benchmark, findings, series");
/** The table of contents' versioning as layouts 2 and 3 wrote it before v1/findings.json was published. */
const VERSIONING_BEFORE_FINDINGS = VERSIONING_BEFORE_LAYOUT_4.replace("benchmark, findings, series", "benchmark, series");
/** The table of contents' figures as layouts 2 and 3 wrote them: the four Methods of 2026-12-02 made them longer. */
const FIGURES_BEFORE_METHODS = FIGURES.replace(
	"Rows in a list and the table of contents repeat selected Method figures unchanged (a few metrics, prices, and top findings) and count each Series' findings. ",
	"",
);
/** The layout-3 ceilings: what the check refused before the four Methods of 2026-12-02. */
const LAYOUT_3 = { index: 123_000, list: 1_155_000, series: 1_470_000 };
/** The layout-3 table-of-contents ceiling after the four Methods + probes v1 + core-aware economics, before layout 4 (sliding windows + findings v2). */
const LAYOUT_3_METHODS = { index: 150_000, series: 1_470_000 };
/** All 20 environment dump sections recorded across boots and listed in v1/series.json's runs_v1.sections header. */
const ALL_DUMP_SECTIONS = [
	"block_stat",
	"cpuid",
	"cpuinfo",
	"devices",
	"ec2_instance",
	"ec2_instance_type",
	"ec2_route_tables",
	"ec2_volumes",
	"ec2_vpc_endpoints",
	"kernel",
	"lscpu",
	"memory",
	"net_counters",
	"network",
	"nvme_stats",
	"packages",
	"process",
	"provider",
	"provision",
	"sys_cpu",
] as const;
/** Generous budget of distinct split-fact group IDs per sliding-window row (e.g. a 365d window across a year of AMI/kernel/package/binary changes). */
const WINDOW_GROUPS_MAX = 32;

describe("each ceiling layout 2 raised rose by the most layout 2 can add, derived from the writer", () => {
	test("the list of Series: a row gains at most its boots, against the least a layout-1 row takes", () => {
		// The least a row takes at layout 1, as the list writes it (as JSON with no white space, 6 bytes more for its indentation, comma and line break):
		// an id, its file's address, a benchmark of one letter, no params, an empty build, no instance type or zone, one Run, and no percentile.
		const least = {
			id: "000000000000",
			url: `${DEFAULT_BASE}/v1/series/000000000000.json`,
			benchmark: "a",
			params: {},
			build: "",
			instance_type: null,
			availability_zone_id: null,
			runs: 1,
			oldest_run_started_at: TIME,
			newest_run_started_at: TIME,
			derivations: { series_v1: { method: { name: "series", version: 1 }, counted_runs: 0, failed_runs: 1, groups: 1, percentiles: { time_per_repetition_ns: null, bytes_per_second: null } } },
		};
		const line = bytes(least) + 6;
		expect(line).toBe(484);
		// boots is at most runs, so a row with d digits of boots has d digits of runs, and its counted and failed Runs take d - 1 more between them.
		let ratio = 0;
		for (let digits = 1; digits <= 16; digits++) ratio = Math.max(ratio, (`,"boots":`.length + digits) / (line + 2 * (digits - 1)));
		expect(bytes({ boots: MAX }) - bytes({})).toBe(`"boots":`.length + 16);
		const bound = Math.ceil(LAYOUT_1.list * (1 + ratio));
		expect(bound).toBe(1_048_639);
		expect([LAYOUT_2.list >= bound, LAYOUT_2.list - bound < 2_000]).toEqual([true, true]);
	});

	test("a Series file: a group gains at most its counts and starts, against the least a layout-1 group takes, and the file its boots", () => {
		// Method series v1 (now runs v1) gave every group the same ten facts (methods/runs/v1/facts.ts, splitFacts): the binary and the runner always as hashes, the
		// samples as a count, and the rest null at least. A group of requests v1 holds more than one of series v1, and comes with one.
		const least = { id: "A", facts: { binary: HASH, cpuid: null, image: null, kernel: null, lscpu: null, packages: null, process: null, runner: HASH, samples: 1, sys_cpu: null }, percentiles: { time_per_repetition_ns: null, bytes_per_second: null } };
		const line = bytes(least) + 10;
		expect(line).toBe(377);
		const added = bytes({ ...least, counted_runs: MAX, failed_runs: MAX, oldest_run_started_at: TIME, newest_run_started_at: TIME }) - bytes(least);
		expect(added).toBe(177);
		const boots = `  "boots": ${MAX},\n`.length;
		const bound = Math.ceil(LAYOUT_1.series * (1 + added / line) + boots);
		expect(bound).toBe(1_469_526);
		expect([ceiling("a Series file") >= bound, ceiling("a Series file") - bound < 2_000]).toEqual([true, true]);
	});

	test("the table of contents: at most the benchmarks at their budget, the templates and words, the new schema's entry and the longer words", () => {
		const shapes = apiShapes(readApiSchemas());
		const name = "n".repeat(64);
		const entry = { name, url: `${DEFAULT_BASE}/v1/benchmarks/${name}.json`, series: MAX, runs: MAX, newest_run_started_at: TIME };
		const list: Json[] = [];
		while ((list.length + 1) * (bytes(entry) + 6) <= BENCHMARKS_LISTED_BYTES) list.push(entry);
		const before = { schema: "s", series: { url: "u", schema_url: "u", count: MAX, series_file_schema_url: "u", month_file_schema_url: "u" } };
		const after = {
			...before,
			series: { ...before.series, series_file_url_template: `${DEFAULT_BASE}/v1/series/{id}.json`, about: LAYOUT_2_SERIES_FILES },
			benchmarks: { about: BENCHMARKS_BEFORE_1MB, schema_url: `${DEFAULT_BASE}/v1/schemas/benchmark.schema.json`, benchmark_file_url_template: `${DEFAULT_BASE}/v1/benchmarks/{benchmark}.json`, count: MAX, unlisted: MAX, left_out: MAX, list },
		};
		const schema = `    {"name":"benchmark","describes":"v1/benchmarks/<benchmark>.json","url":"${DEFAULT_BASE}/v1/schemas/benchmark.schema.json"},\n`.length;
		const words = bytes(VERSIONING_BEFORE_FINDINGS) + bytes(FIGURES_BEFORE_METHODS) - LAYOUT_1_WORDS;
		const added = apiJson(after, shapes.index).length - apiJson(before, shapes.index).length + schema + words;
		expect(added).toBe(19_484);
		const bound = LAYOUT_1.index + added;
		expect([LAYOUT_2.index >= bound, LAYOUT_2.index - bound < 2_000]).toEqual([true, true]);
	});
});

describe("each ceiling layout 3 raised rose by the most layout 3 can add, derived from the writer", () => {
	const shapes = apiShapes(readApiSchemas());
	const written = (value: unknown, shape: unknown): number => new TextEncoder().encode(apiJson(value, shape)).length;
	/** The least row layout 2 wrote, as the list writes it: layout 1's least, and its boots. */
	const least2 = {
		id: "000000000000",
		url: `${DEFAULT_BASE}/v1/series/000000000000.json`,
		benchmark: "a",
		params: {},
		build: "",
		instance_type: null,
		availability_zone_id: null,
		runs: 1,
		boots: 1,
		oldest_run_started_at: TIME,
		newest_run_started_at: TIME,
		derivations: { series_v1: { method: { name: "series", version: 1 }, counted_runs: 0, failed_runs: 1, groups: 1, percentiles: { time_per_repetition_ns: null, bytes_per_second: null } } },
	};
	/**
	 * The same row as layout 3 writes it: a target of aws (whose fields it names, null or not) and no Service. With s3_fixtures, the one
	 * Service today, in place of null, it takes 9 bytes more. The bound is of these: a longer provider's or Service's name adds its extra
	 * length to its every row, the Runs' own strings, which #81 is to bound.
	 */
	const { instance_type: _instance, availability_zone_id: _zone, derivations: _derivations, ...shared } = least2;
	const least3 = {
		...shared,
		target: { provider: "aws", instance_type: null, availability_zone_id: null },
		service: null,
		derivations: { runs_v1: { method: { name: "runs", version: 1 }, counted_runs: 0, failed_runs: 1, groups: 1, percentiles: { time_per_repetition_ns: null, bytes_per_second: null } } },
	};

	test("the table of contents: what a Series is, and the longer words", () => {
		const before = { about: LAYOUT_2_ABOUT, series: { about: LAYOUT_2_SERIES_FILES } };
		const after = { about: ABOUT, series: { about: SERIES_FILES, definition: SERIES_DEFINITION } };
		const added = written(after, shapes.index) - written(before, shapes.index);
		expect(added).toBe(1_875);
		const bound = LAYOUT_2.index + added;
		expect([LAYOUT_3.index >= bound, LAYOUT_3.index - bound < 2_000]).toEqual([true, true]);
	});

	test("the list of Series: a row gains a target of aws and a service, of none or s3_fixtures, against the least a layout-2 row takes, and the list what a Series is, once", () => {
		const line = bytes(least2) + 6;
		expect(line).toBe(494);
		// A row of no Service gains 39 bytes; one of s3_fixtures, 48. The least row is the worst case: a real row of s3_fixtures (http_get's, with its params) takes far more than 494 bytes.
		expect(bytes(least3) - bytes(least2)).toBe(39);
		const growth = bytes({ ...least3, service: "s3_fixtures" }) - bytes(least2);
		expect(growth).toBe(48);
		// Another provider's target is the provider alone, shorter than aws's: `"target":{"provider":"unknown"}` against two nulls.
		expect(bytes({ ...least3, target: { provider: "unknown" } })).toBeLessThan(bytes(least3));
		// A provider's or a Service's name longer than these adds its extra length to each row: the bound is of aws and s3_fixtures (#81 is to bound the Runs' strings).
		expect(bytes({ ...least3, service: "s3_fixtures_longer" }) - bytes({ ...least3, service: "s3_fixtures" })).toBe("_longer".length);
		const definition = written({ definition: SERIES_DEFINITION }, shapes["series-list"]) - written({}, shapes["series-list"]);
		expect(definition).toBe(1_754);
		// The Run files no Method could read are listed once now, and how many were read once: the list loses one copy of each, which only shrinks it.
		const bound = Math.ceil(LAYOUT_2.list * (1 + growth / line) + definition);
		expect(bound).toBe(1_153_779);
		expect([LAYOUT_3.list >= bound, LAYOUT_3.list - bound < 2_000]).toEqual([true, true]);
	});

	test("a Series file: its target and service, once, which its ceiling already held", () => {
		const before = { instance_type: null, availability_zone_id: null };
		const after = { target: { provider: "aws", instance_type: null, availability_zone_id: null }, service: null };
		const added = written(after, shapes.series) - written(before, shapes.series);
		expect(added).toBe(64);
		// Layout 2's bound for a Series file, derived above, and what layout 3 adds to it.
		expect(ceiling("a Series file")).toBe(LAYOUT_2.series);
		expect(1_469_526 + added).toBeLessThanOrEqual(ceiling("a Series file"));
	});
});

/**
 * The Series schedule.json makes today (held to schedule.json by the test below), plus RETAINED_HISTORICAL:
 * retired Series identities still retained in published v1/series.json and v1/windows/*.json alongside active
 * schedule.json entries. Upgrading the 7x7 AWS Regions matrix from c8i.2xlarge to c8gn.8xlarge retired 438
 * c8i.2xlarge matrix Series identities (196 s3_throughput, 42 net_region_mesh, 6 remote ec2_launch_probe,
 * 194 http_get; 0 requests_v2, 0 EBS volume specs) while adding 497 c8gn.8xlarge identities, and fixing the
 * S3 HTTP payload hash and S3 Express 16 MiB spread pool replaced 4 more S3 ops Series identities. Removing 16
 * over-sliced Range GET Series and 4 over-sliced 1 GiB MPU Series and replacing 2 confounded c8gn.24xlarge 16 MiB
 * c=512 Series retired 22 more S3 ops identities while adding 20 valid S3 ops Series (6 Range GET, 4 MPU, 10
 * matched c8gn.24xlarge 16 MiB spread-prefix CRC32C scaling), 5 large-LLC compressed_memory_read Series, and 2
 * i7i.4xlarge 512 MiB sort Series (2,166 active scheduled + 464 retained historical = 2,630 published Series total).
 */
const SCHEDULED = {
	series: 2166,
	requestsV1: { benchmarks: ["http_get"], series: 328 },
	ops: { benchmarks: ["disk_read_io_uring", "disk_read_latency", "disk_write_io_uring", "disk_write_latency", "ec2_launch_probe", "net_region_mesh", "net_rtt", "s3_put_throughput", "s3_throughput"], series: 889 },
	requestsV2: { benchmarks: ["http_head", "http_put"], series: 95 },
	probes: { benchmarks: ["ec2_launch_probe"], series: 25 },
};
const RETAINED_HISTORICAL = {
	series: 464,
	requestsV1: 194,
	ops: 270,
	requestsV2: 0,
	probes: 6,
	volumes: 0,
};
const PUBLISHED = {
	series: SCHEDULED.series + RETAINED_HISTORICAL.series,
	requestsV1: SCHEDULED.requestsV1.series + RETAINED_HISTORICAL.requestsV1,
	ops: SCHEDULED.ops.series + RETAINED_HISTORICAL.ops,
	requestsV2: SCHEDULED.requestsV2.series + RETAINED_HISTORICAL.requestsV2,
	probes: SCHEDULED.probes.series + RETAINED_HISTORICAL.probes,
};

describe("each ceiling the four Methods raised rose by the most they can add, derived from the writer", () => {
	const shapes = apiShapes(readApiSchemas());
	const written = (value: unknown, shape: unknown): number => new TextEncoder().encode(apiJson(value, shape)).length;
	/** The longest a figure is written: a double of 17 significant digits and a three-digit exponent, negative. */
	const FIGURE = -1.7976931348623157e308;
	expect(JSON.stringify(FIGURE).length).toBe(24);
	/** What a summary adds to a row, as the list writes it (one line, no white space). */
	const base = { id: "000000000000", derivations: { runs_v1: {} } };
	const adds = (extra: Json): number => bytes({ ...base, derivations: { ...base.derivations, ...extra } }) - bytes(base);
	const metric = { runs: MAX, count: MAX, overflow: MAX, min_ns: FIGURE, max_ns: FIGURE, mean_ns: FIGURE, p50_ns: FIGURE, p90_ns: FIGURE, p95_ns: FIGURE, p99_ns: FIGURE, p99_9_ns: FIGURE };
	const stats = { count: MAX, min: FIGURE, max: FIGURE, p50: FIGURE, p90: FIGURE, p95: FIGURE, p99: FIGURE, "p99.9": FIGURE, at_or_above: { p50: MAX, p90: MAX, p95: MAX, p99: MAX, "p99.9": MAX } };
	const statSummary = { count: MAX, p5: FIGURE, p50: FIGURE, p95: FIGURE };
	const requestPhases = Object.fromEntries(["dns", "connect", "tls", "send", "first_byte", "headers", "body", "total"].map((phase) => [phase, stats]));
	const summaries = {
		// Every phase a request has (Method requests v1).
		requests_v1: {
			method: { name: "requests", version: 1 },
			counted_runs: MAX,
			failed_runs: MAX,
			groups: MAX,
			pool: { runs: MAX, requests: MAX, failed: MAX, phases: requestPhases },
		},
		// At most ROW_METRICS metrics, each of a name of METRIC_NAME_CHARACTERS: the rest are counted.
		ops_v1: {
			method: { name: "ops", version: 1 },
			counted_runs: MAX,
			failed_runs: MAX,
			groups: MAX,
			pool: {
				runs: MAX,
				metrics: Object.fromEntries(Array.from({ length: ROW_METRICS }, (_, i) => [`m${String(i).padStart(METRIC_NAME_CHARACTERS - 1, "0")}`, metric])),
				metrics_left_out: MAX,
				bytes_per_second: { runs: MAX, min: FIGURE, p50: FIGURE, max: FIGURE },
			},
		},
		// Every phase a request has (Method requests v2).
		requests_v2: {
			method: { name: "requests", version: 2 },
			counted_runs: MAX,
			failed_runs: MAX,
			groups: MAX,
			pool: { runs: MAX, requests: MAX, failed: MAX, phases: requestPhases },
		},
		probes_v1: {
			method: { name: "probes", version: 1 },
			counted_runs: MAX,
			failed_runs: MAX,
			groups: MAX,
			pool: {
				runs: MAX,
				counts: { total: MAX, ok: MAX, capacity_error: MAX, timeout: MAX, error: MAX, offering_available_true: MAX, offering_available_false: MAX },
				spot_price: { runs: MAX, count: MAX, latest_usd: FIGURE, latest_at: TIME, min_usd: FIGURE, p50_usd: FIGURE, max_usd: FIGURE },
				launch_latency: { runs: MAX, count: MAX, min_ns: FIGURE, p50_ns: FIGURE, p95_ns: FIGURE, max_ns: FIGURE },
			},
		},
		economics_v1: {
			method: { name: "economics", version: 1 },
			covered: false,
			figures: Object.fromEntries(ROW_ECONOMICS.map((name) => [name, FIGURE])),
			cpu: { vcpus: MAX, physical_cores: MAX, threads_per_core: MAX },
			per_physical_core: Object.fromEntries(ROW_UNIT_ECONOMICS.map((name) => [name, FIGURE])),
			per_vcpu: Object.fromEntries(ROW_UNIT_ECONOMICS.map((name) => [name, FIGURE])),
		},
		findings_v1: {
			method: { name: "findings", version: 1 },
			count: MAX,
			by_severity: { high: MAX, medium: MAX, info: MAX },
			by_kind: { code_or_kernel_shift: MAX, cloud_drift: MAX, multimodal_levels: MAX, best_value: MAX },
		},
		findings_v2: {
			method: FINDINGS_V2_METHOD,
			count: MAX,
			by_severity: { high: MAX, medium: MAX, info: MAX },
			by_kind: Object.fromEntries(FINDINGS_V2_KINDS.map((k) => [k, MAX])),
		},
	};
	/** Worst-case Series identity fields read directly from schedule.json (and held >= every published Series, including retained historical). */
	const worstScheduleIdentity = () => {
		const schedule = JSON.parse(readFileSync(join(import.meta.dir, "..", "schedule.json"), "utf8")) as {
			targets: Array<{ instance_type: string; zone: string }>;
			az_targets?: Array<{ instance_type: string; zone: string; benchmarks: string[] }>;
			remote_targets?: Array<{ instance_type: string; zone: string; benchmarks: string[] }>;
			benchmarks: Array<{ name: string; builds?: string[]; params?: Array<Record<string, unknown>>; instance_types?: string[]; scope?: string; az_probe?: boolean; service?: string }>;
		};
		let maxBenchmark = "";
		let maxBuild = "";
		let maxInstance = "";
		let maxZone = "";
		let maxService = "";
		let maxParams: Record<string, unknown> = {};
		for (const target of [...schedule.targets, ...(schedule.az_targets ?? []), ...(schedule.remote_targets ?? [])]) {
			if (target.instance_type.length > maxInstance.length) maxInstance = target.instance_type;
			if (target.zone.length > maxZone.length) maxZone = target.zone;
		}
		for (const entry of schedule.benchmarks) {
			if (entry.name.length > maxBenchmark.length) maxBenchmark = entry.name;
			if (entry.service !== undefined && entry.service.length > maxService.length) maxService = entry.service;
			for (const build of entry.builds ?? ["static"]) if (build.length > maxBuild.length) maxBuild = build;
			for (const params of entry.params ?? [{}]) if (bytes(params) > bytes(maxParams)) maxParams = params;
		}
		expect({
			benchmark: maxBenchmark.length,
			build: maxBuild.length,
			instance: maxInstance.length,
			zone: maxZone.length,
			service: maxService.length,
			params: bytes(maxParams),
		}).toEqual({
			benchmark: 22,
			build: 7,
			instance: 13,
			zone: 15,
			service: 26,
			params: 311,
		});
		return {
			schedule,
			identity: {
				id: "000000000000",
				url: `${DEFAULT_BASE}/v1/series/000000000000.json`,
				benchmark: maxBenchmark,
				params: maxParams,
				build: maxBuild,
				target: { provider: "aws", instance_type: maxInstance, availability_zone_id: maxZone },
				service: maxService,
			},
		};
	};

	test("a row gains at most what each Method's summary takes at its longest", () => {
		expect(adds({ requests_v1: summaries.requests_v1 })).toBe(3_343);
		expect(adds({ economics_v1: summaries.economics_v1 })).toBe(878);
		expect(adds({ findings_v1: summaries.findings_v1 })).toBe(322);
		expect(adds({ findings_v2: summaries.findings_v2 })).toBe(387);
		expect(adds({ ops_v1: summaries.ops_v1 })).toBe(3_723);
		expect(adds({ requests_v2: summaries.requests_v2 })).toBe(3_343);
		expect(adds({ probes_v1: summaries.probes_v1 })).toBe(862);
	});

	test("schedule.json makes no more Series than the list's ceiling was derived for, of each kind", () => {
		const schedule = JSON.parse(readFileSync(join(import.meta.dir, "..", "schedule.json"), "utf8")) as {
			targets: Array<{ instance_type: string }>;
			az_targets?: Array<{ instance_type: string; benchmarks: string[] }>;
			remote_targets?: Array<{ instance_type: string; benchmarks: string[] }>;
			benchmarks: Array<{ name: string; builds?: string[]; params?: unknown[]; instance_types?: string[]; scope?: string; az_probe?: boolean }>;
		};
		const count = (which: (name: string) => boolean): number => {
			const primary = schedule.benchmarks
				.filter((entry) => entry.scope !== "remote" && which(entry.name))
				.reduce((total, entry) => total + (entry.builds?.length ?? 1) * Math.max(entry.params?.length ?? 1, 1) * (entry.instance_types?.length ?? schedule.targets.length), 0);
			const az = (schedule.az_targets ?? []).reduce(
				(total, at) =>
					total +
					schedule.benchmarks
						.filter(
							(entry) =>
								entry.az_probe === true &&
								entry.scope !== "remote" &&
								which(entry.name) &&
								at.benchmarks.includes(entry.name) &&
								(entry.instance_types === undefined || entry.instance_types.includes(at.instance_type)),
						)
						.reduce((sub, entry) => sub + (entry.builds?.length ?? 1) * Math.max(entry.params?.length ?? 1, 1), 0),
				0,
			);
			const remote = (schedule.remote_targets ?? []).reduce(
				(total, rt) =>
					total +
					schedule.benchmarks
						.filter(
							(entry) =>
								entry.scope !== "primary" &&
								which(entry.name) &&
								rt.benchmarks.includes(entry.name) &&
								(entry.instance_types === undefined || entry.instance_types.includes(rt.instance_type)),
						)
						.reduce((sub, entry) => sub + (entry.builds?.length ?? 1) * Math.max(entry.params?.length ?? 1, 1), 0),
				0,
			);
			return primary + az + remote;
		};
		expect({
			series: count(() => true) <= SCHEDULED.series,
			requestsV1: count((name) => SCHEDULED.requestsV1.benchmarks.includes(name)) <= SCHEDULED.requestsV1.series,
			ops: count((name) => SCHEDULED.ops.benchmarks.includes(name)) <= SCHEDULED.ops.series,
			requestsV2: count((name) => SCHEDULED.requestsV2.benchmarks.includes(name)) <= SCHEDULED.requestsV2.series,
			probes: count((name) => SCHEDULED.probes.benchmarks.includes(name)) <= SCHEDULED.probes.series,
		}).toEqual({
			series: true,
			requestsV1: true,
			ops: true,
			requestsV2: true,
			probes: true,
		});
	});

	test("the list of Series: derived directly from the writer for every published Series (base rows, full requests v1 and every other Method summary, and full headers)", async () => {
		const fixture = await makeMethodsFixture();
		const { schedule, identity } = worstScheduleIdentity();
		// Each Method's words, as the list writes them: fixed by its version, but for runs v1's dump sections (all 20
		// recorded sections at MAX counts) and economics v1's volumes and Regions (one for each Region the schedule's
		// targets and remote targets are in, written as the fixture's us-east-2 is, with the Region's own name).
		// The volumes are those the Runs recorded, each distinct spec once across every Series: each Series' spec is its newest group's, and the newest groups
		// of two Series on one target can come from different boots, each with a volume of its own. So at most one distinct spec for each Series of the
		// schedule on an EBS disk (its disk param any but instance_store), each written at its widest (the longest EBS type's name, and EBS's largest size,
		// IOPS and throughput).
		const scheduledRegions = [...new Set([...schedule.targets, ...(schedule.az_targets ?? []), ...(schedule.remote_targets ?? [])].map((target) => target.zone.replace(/[a-z]$/, "")))].sort();
		expect(scheduledRegions).toEqual(["ap-northeast-1", "ap-southeast-1", "eu-central-1", "eu-west-1", "us-east-1", "us-east-2", "us-west-2"]);
		const widest = (name: string) => ({ name, type: "standard", size_gib: 65536, iops: 256000, throughput_mib_s: 4000 });
		const primaryVolumes = schedule.benchmarks.flatMap((entry) =>
			(entry.params ?? []).flatMap((params) =>
				typeof params.disk === "string" && params.disk !== "instance_store"
					? Array.from({ length: (entry.builds?.length ?? 1) * (entry.instance_types?.length ?? schedule.targets.length) }, () => widest(params.disk as string))
					: [],
			),
		);
		const azVolumes = (schedule.az_targets ?? []).flatMap((at) =>
			schedule.benchmarks
				.filter(
					(entry) =>
						entry.az_probe === true &&
						entry.scope !== "remote" &&
						at.benchmarks.includes(entry.name) &&
						(entry.instance_types === undefined || entry.instance_types.includes(at.instance_type)),
				)
				.flatMap((entry) =>
					(entry.params ?? []).flatMap((params) =>
						typeof params.disk === "string" && params.disk !== "instance_store"
							? Array.from({ length: entry.builds?.length ?? 1 }, () => widest(params.disk as string))
							: [],
					),
				),
		);
		const volumes = [...primaryVolumes, ...azVolumes];
		expect(volumes.length + RETAINED_HISTORICAL.volumes).toBe(263);
		expect(fixture.economics.regions.map((region) => region.region)).toEqual(["us-east-2"]);
		const regions = scheduledRegions.map((region) => JSON.parse(JSON.stringify(fixture.economics.regions[0]).replaceAll("us-east-2", region)));
		const fullSections = ALL_DUMP_SECTIONS.map((section) => ({
			section,
			runs: MAX,
			changed_within_run: MAX,
			boot_pairs: MAX,
			changed_within_boot: MAX,
			series_pairs: MAX,
			changed_between_runs: MAX,
			split_on: "packages",
		}));
		const methodInputs = [
			{ name: "economics", version: 1 },
			{ name: "ops", version: 1 },
			{ name: "probes", version: 1 },
			{ name: "requests", version: 1 },
			{ name: "requests", version: 2 },
			{ name: "runs", version: 1 },
		];
		const listHeaderDoc = {
			schema: SCHEMA_IDS["series-list"],
			schema_url: `${DEFAULT_BASE}/v1/schemas/series-list.schema.json`,
			index: `${DEFAULT_BASE}/v1/index.json`,
			url: `${DEFAULT_BASE}/v1/series.json`,
			count: MAX,
			newest_run_started_at: TIME,
			definition: SERIES_DEFINITION,
			runs_read: MAX,
			unreadable: [],
			methods: {
				runs_v1: {
					method: fixture.runsV1.method,
					definitions: fixture.runsV1.definitions,
					split_on: fixture.runsV1.split_on,
					left_out: fixture.runsV1.left_out,
					not_split_on: fixture.runsV1.not_split_on,
					sections: fullSections,
				},
				requests_v1: {
					method: fixture.requests.method,
					definitions: fixture.requests.definitions,
					phases: fixture.requests.phases,
					percentiles: fixture.requests.percentiles,
					histogram: fixture.requests.histogram,
					request_facts: fixture.requests.request_facts,
					split_on: fixture.requests.split_on,
					left_out: fixture.requests.left_out,
				},
				ops_v1: {
					method: fixture.ops.method,
					definitions: fixture.ops.definitions,
					percentiles: fixture.ops.percentiles,
					histogram: fixture.ops.histogram,
					split_on: fixture.ops.split_on,
					left_out: fixture.ops.left_out,
				},
				requests_v2: {
					method: fixture.requestsV2.method,
					definitions: fixture.requestsV2.definitions,
					phases: fixture.requestsV2.phases,
					percentiles: fixture.requestsV2.percentiles,
					histogram: fixture.requestsV2.histogram,
					request_facts: fixture.requestsV2.request_facts,
					split_on: fixture.requestsV2.split_on,
					left_out: fixture.requestsV2.left_out,
				},
				probes_v1: {
					method: fixture.probes.method,
					definitions: fixture.probes.definitions,
					split_on: fixture.probes.split_on,
					left_out: fixture.probes.left_out,
				},
				economics_v1: {
					method: fixture.economics.method,
					definitions: fixture.economics.definitions,
					constants: fixture.economics.constants,
					volumes,
					regions,
				},
				findings_v1: {
					method: fixture.findings.method,
					definitions: fixture.findings.definitions,
					thresholds: fixture.findings.thresholds,
					inputs: methodInputs,
				},
				findings_v2: {
					method: FINDINGS_V2_METHOD,
					definitions: FINDINGS_V2_DEFINITIONS,
					thresholds: FINDINGS_V2_THRESHOLDS,
					inputs: methodInputs,
				},
			},
			series: [] as Json[],
		};
		const seriesBaseRow = {
			...identity,
			runs: MAX,
			boots: MAX,
			oldest_run_started_at: TIME,
			newest_run_started_at: TIME,
			derivations: {
				runs_v1: {
					method: { name: "runs", version: 1 },
					counted_runs: MAX,
					failed_runs: MAX,
					groups: MAX,
					percentiles: { time_per_repetition_ns: statSummary, bytes_per_second: statSummary },
				},
			},
		};
		const headerBytes = written(listHeaderDoc, shapes["series-list"]);
		const oneRowDocBytes = written({ ...listHeaderDoc, series: [seriesBaseRow] }, shapes["series-list"]);
		const firstRowDelta = oneRowDocBytes - headerBytes;
		const eachRowDelta = written({ ...listHeaderDoc, series: [seriesBaseRow, seriesBaseRow] }, shapes["series-list"]) - oneRowDocBytes;
		const rowAdd = (extra: Json): number =>
			written({ ...listHeaderDoc, series: [{ ...seriesBaseRow, derivations: { ...seriesBaseRow.derivations, ...extra } }] }, shapes["series-list"]) - oneRowDocBytes;
		const baseRowsBound = firstRowDelta + (PUBLISHED.series - 1) * eachRowDelta;
		expect({ headerBytes, firstRowDelta, eachRowDelta, baseRowsBound }).toEqual({
			headerBytes: 102_850,
			firstRowDelta: 1_223,
			eachRowDelta: 1_221,
			baseRowsBound: 3_211_232,
		});
		const listBound =
			headerBytes +
			baseRowsBound +
			PUBLISHED.requestsV1 * rowAdd({ requests_v1: summaries.requests_v1 }) +
			PUBLISHED.ops * rowAdd({ ops_v1: summaries.ops_v1 }) +
			PUBLISHED.requestsV2 * rowAdd({ requests_v2: summaries.requests_v2 }) +
			PUBLISHED.probes * rowAdd({ probes_v1: summaries.probes_v1 }) +
			PUBLISHED.series * (rowAdd({ economics_v1: summaries.economics_v1 }) + rowAdd({ findings_v1: summaries.findings_v1 }) + rowAdd({ findings_v2: summaries.findings_v2 }));
		expect(listBound).toBe(13_892_202);
		expect([ceiling("the list of Series") >= listBound, ceiling("the list of Series") - listBound < 2_000]).toEqual([true, true]);
	});

	test("the table of contents: the Methods, the first findings at their budget, v1/findings.json links and schema, and the longer words", () => {
		// The words as they were before: the rounds' failed Runs by requests v1 alone, the months' late Runs by requests v1's through alone, the figures without the summaries.
		const before = {
			versioning: VERSIONING_BEFORE_FINDINGS,
			figures: FIGURES_BEFORE_METHODS,
			benchmarks: { about: BENCHMARKS_BEFORE_1MB },
			months: MONTHS.replace("the through and group_through_as_of_run summaries of requests v1 and requests v2", "requests v1's through and group_through_as_of_run"),
			recent_rounds: {
				about: ROUNDS.replace(
					"its requests Method (requests v1 or requests v2, which never overlap)",
					"Method requests v1",
				).replace("only if its requests Method rejects it", "only if requests v1 rejects it"),
			},
		};
		expect([before.versioning !== VERSIONING_BEFORE_LAYOUT_4, before.figures !== FIGURES, before.benchmarks.about !== BENCHMARKS, before.months !== MONTHS, before.recent_rounds.about !== ROUNDS]).toEqual([true, true, true, true, true]);
		// Seven Methods at most, each with a count of 16 digits.
		const methods = ["runs_v1", "requests_v1", "ops_v1", "requests_v2", "probes_v1", "economics_v1", "findings_v1"].map((key) => ({ key, method: { name: key.replace(/_v[0-9]+$/, ""), version: 1 }, series: MAX }));
		// The most entries the budget lets the list give, each written on a line of its own with 8 bytes more than its JSON (6 of indentation, a comma and a line break),
		// where the budget counts 6: so FINDINGS_LISTED entries that fill FINDINGS_LISTED_BYTES write the most.
		const entry = (i: number) => ({ id: String(i).padStart(12, "0"), kind: "code_or_kernel_shift", severity: "medium", series_id: "000000000000", url: `${DEFAULT_BASE}/v1/series/000000000000.json`, summary: "" });
		const room = FINDINGS_LISTED_BYTES / FINDINGS_LISTED - 6 - bytes(entry(0));
		const list = Array.from({ length: FINDINGS_LISTED }, (_, i) => ({ ...entry(i), summary: "s".repeat(room) }));
		expect(list.reduce((total, one) => total + bytes(one) + 6, 0)).toBe(FINDINGS_LISTED_BYTES);
		const findingsSchema = `    {"name":"findings","describes":"v1/findings.json","url":"${DEFAULT_BASE}/v1/schemas/findings.schema.json"},\n`.length;
		const after = {
			...before,
			versioning: VERSIONING_BEFORE_LAYOUT_4,
			figures: FIGURES,
			benchmarks: { about: BENCHMARKS },
			months: MONTHS,
			recent_rounds: { about: ROUNDS },
			methods,
			findings: { about: FINDINGS, url: `${DEFAULT_BASE}/v1/findings.json`, schema_url: `${DEFAULT_BASE}/v1/schemas/findings.schema.json`, count: MAX, unlisted: MAX, list },
		};
		const added = written(after, shapes.index) - written(before, shapes.index) + findingsSchema;
		const bound = LAYOUT_3.index + added;
		expect([LAYOUT_3_METHODS.index >= bound, LAYOUT_3_METHODS.index - bound < 2_000]).toEqual([true, true]);
	});

	test("layout 4: sliding windows and findings v2 raise the table of contents ceiling, and sliding-window catalogs are derived directly from the window writer", () => {
		const HASH_HEX = "0".repeat(64);
		const indexBefore = {
			versioning: VERSIONING_BEFORE_LAYOUT_4,
			findings: { about: FINDINGS, url: `${DEFAULT_BASE}/v1/findings.json`, schema_url: `${DEFAULT_BASE}/v1/schemas/findings.schema.json` },
			methods: Array.from({ length: 7 }, (_, i) => ({ key: `m${i}`, method: { name: "m", version: 1 }, series: MAX })),
		};
		const indexAfter = {
			versioning: VERSIONING,
			findings: {
				about: FINDINGS_V2,
				url: `${DEFAULT_BASE}/v1/findings-v2.json`,
				schema_url: `${DEFAULT_BASE}/v1/schemas/findings-v2.schema.json`,
				v1_url: `${DEFAULT_BASE}/v1/findings.json`,
				v1_schema_url: `${DEFAULT_BASE}/v1/schemas/findings.schema.json`,
			},
			windows: {
				about: WINDOWS_ABOUT,
				schema_url: `${DEFAULT_BASE}/v1/schemas/window.schema.json`,
				generated_at: TIME,
				"1d": { url: `${DEFAULT_BASE}/v1/windows/1d.json`, sha256: HASH_HEX, bytes: MAX },
				"7d": { url: `${DEFAULT_BASE}/v1/windows/7d.json`, sha256: HASH_HEX, bytes: MAX },
				"30d": { url: `${DEFAULT_BASE}/v1/windows/30d.json`, sha256: HASH_HEX, bytes: MAX },
				"365d": { url: `${DEFAULT_BASE}/v1/windows/365d.json`, sha256: HASH_HEX, bytes: MAX },
			},
			methods: [...indexBefore.methods, { key: "findings_v2", method: FINDINGS_V2_METHOD, series: MAX }],
		};
		const extraSchemas =
			`    {"name":"findings-v2","describes":"v1/findings-v2.json","url":"${DEFAULT_BASE}/v1/schemas/findings-v2.schema.json"},\n`.length +
			`    {"name":"window","describes":"v1/windows/<window>.json","url":"${DEFAULT_BASE}/v1/schemas/window.schema.json"},\n`.length;
		const indexBound = LAYOUT_3_METHODS.index + written(indexAfter, shapes.index) - written(indexBefore, shapes.index) + extraSchemas;
		expect([ceiling("the table of contents") >= indexBound, ceiling("the table of contents") - indexBound < 2_000]).toEqual([true, true]);

		// Sliding-window catalog (v1/windows/*.json): derived directly from the window writer (`apiJson` with
		// `shapes.window`) for all PUBLISHED Series (2,166 active scheduled + 464 retained historical = 2,630 total:
		// 522 requests_v1, 1,159 ops_v1, 95 requests_v2, 31 probes_v1), with worst-case schedule.json identity/params,
		// full base rows and full requests_v1 / ops_v1 / requests_v2 / probes_v1 / economics_v1 / findings_v2 summaries,
		// and up to WINDOW_GROUPS_MAX (32) distinct two-letter group IDs per window row ("AA".."BF", accounting for
		// historical group IDs preserved across window filtering).
		const { identity } = worstScheduleIdentity();
		const windowGroups = Array.from({ length: WINDOW_GROUPS_MAX }, (_, i) => groupLetter(26 + i));
		const windowHeaderDoc = {
			schema: SCHEMA_IDS.window,
			schema_url: `${DEFAULT_BASE}/v1/schemas/window.schema.json`,
			index: `${DEFAULT_BASE}/v1/index.json`,
			url: `${DEFAULT_BASE}/v1/windows/365d.json`,
			layout: LAYOUT,
			generated_at: TIME,
			window: "365d",
			start: TIME,
			end: TIME,
			series_count: MAX,
			series: [] as Json[],
		};
		const windowBaseRow = {
			...identity,
			runs: MAX,
			counted_runs: MAX,
			failed_runs: MAX,
			groups: windowGroups,
			derivations: {
				runs_v1: {
					method: { name: "runs", version: 1 },
					runs: MAX,
					counted_runs: MAX,
					failed_runs: MAX,
					groups: windowGroups,
					percentiles: { time_per_repetition_ns: statSummary, bytes_per_second: statSummary },
				},
			},
		};
		const windowHeaderBytes = written(windowHeaderDoc, shapes.window);
		const windowOneRowDocBytes = written({ ...windowHeaderDoc, series: [windowBaseRow] }, shapes.window);
		const windowFirstRowDelta = windowOneRowDocBytes - windowHeaderBytes;
		const windowEachRowDelta = written({ ...windowHeaderDoc, series: [windowBaseRow, windowBaseRow] }, shapes.window) - windowOneRowDocBytes;
		const windowRowAdd = (extra: Json): number =>
			written({ ...windowHeaderDoc, series: [{ ...windowBaseRow, derivations: { ...windowBaseRow.derivations, ...extra } }] }, shapes.window) - windowOneRowDocBytes;
		const windowBaseRowsBound = windowFirstRowDelta + (PUBLISHED.series - 1) * windowEachRowDelta;
		expect({ windowHeaderBytes, windowFirstRowDelta, windowEachRowDelta, windowBaseRowsBound }).toEqual({
			windowHeaderBytes: 460,
			windowFirstRowDelta: 1_487,
			windowEachRowDelta: 1_485,
			windowBaseRowsBound: 3_905_552,
		});
		const windowReqV1 = { ...summaries.requests_v1, runs: MAX, groups: windowGroups };
		const windowOps = { ...summaries.ops_v1, runs: MAX, groups: windowGroups };
		const windowReqV2 = { ...summaries.requests_v2, runs: MAX, groups: windowGroups };
		const windowProbes = { ...summaries.probes_v1, runs: MAX, groups: windowGroups };
		const windowEcon = { ...summaries.economics_v1, basis_runs: MAX };
		const windowBound =
			windowHeaderBytes +
			windowBaseRowsBound +
			PUBLISHED.requestsV1 * windowRowAdd({ requests_v1: windowReqV1 }) +
			PUBLISHED.ops * windowRowAdd({ ops_v1: windowOps }) +
			PUBLISHED.requestsV2 * windowRowAdd({ requests_v2: windowReqV2 }) +
			PUBLISHED.probes * windowRowAdd({ probes_v1: windowProbes }) +
			PUBLISHED.series * (windowRowAdd({ economics_v1: windowEcon }) + windowRowAdd({ findings_v2: summaries.findings_v2 }));
		expect(windowBound).toBe(14_021_555);
		expect([ceiling("a sliding-window catalog") >= windowBound, ceiling("a sliding-window catalog") - windowBound < 2_000]).toEqual([true, true]);
	});

	test("a Series file and a month file of the four Methods stay far under their ceilings: a month of four Runs a day of the largest points is under a fifth of its ceiling", async () => {
		const fixture = await makeMethodsFixture();
		const tree = buildApi({
			base: DEFAULT_BASE,
			docs: "https://example.test/docs",
			runsV1: fixture.runsV1,
			requests: fixture.requests,
			ops: fixture.ops,
			requestsV2: fixture.requestsV2,
			probes: fixture.probes,
			economics: fixture.economics,
			findings: fixture.findings,
			prices: readPriceFiles(fixture.runs),
			boots: readBootSummaries(fixture.runs),
			bootFiles: readBootFiles(fixture.runs),
			schemas: readApiSchemas(),
		});
		const size = (path: string): number => (tree.get(path) as Uint8Array).length;
		for (const id of [fixture.head, fixture.netRtt, fixture.ec2Probe, fixture.syscall]) expect(size(seriesPath(id))).toBeLessThan(ceiling("a Series file") / 10);
		// A single-threaded syscall Series with 250 actual hourly Runs, each in a distinct group (written by buildApi and checked by checkApi), stays under the Series file ceiling.
		const startMs = Date.parse("2026-11-01T00:00:00Z");
		const many250 = await makeManyFixture(
			Array.from({ length: 250 }, (_, i) => ({
				benchmark: "syscall",
				params: { name: "getpid" },
				startedAt: new Date(startMs + i * 3_600_000).toISOString(),
				processor: `processor ${i}`,
			})),
		);
		const cpu250: Record<string, economics.RunCpu> = {};
		const smtTopo: economics.ObservedCpu = { vcpus: 96, physical_cores: 48, threads_per_core: 2, source: "lscpu" };
		for (const s of many250.runsV1.derivations) {
			for (const p of s.points) cpu250[p.run] = { cpu: smtTopo, reason: null };
		}
		const prices250 = readPriceDirectory(join(fixture.runs, "prices"));
		const econ250 = JSON.parse(
			economics.serialize(economics.derive({ runs: many250.runsV1, prices: prices250, evidence: { runs: {}, cpu: cpu250 } })),
		) as economics.EconomicsFile;
		const tree250 = buildApi({
			base: DEFAULT_BASE,
			docs: "https://example.test/docs",
			runsV1: many250.runsV1,
			requests: many250.requests,
			economics: econ250,
			prices: readPriceFiles(fixture.runs),
			boots: new Map(),
			bootFiles: [],
			schemas: readApiSchemas(),
		});
		const id250 = many250.runsV1.derivations[0]!.series.id;
		const detail250Bytes = (tree250.get(seriesPath(id250)) as Uint8Array).length;
		expect(detail250Bytes).toBeLessThan(ceiling("a Series file"));
		const dir250 = mkdtempSync(join(tmpdir(), "api-ceilings-250-"));
		try {
			for (const [path, content] of tree250) {
				mkdirSync(dirname(join(dir250, path)), { recursive: true });
				writeFileSync(join(dir250, path), content);
			}
			// Copy price files into many250.runs so checkApi can verify price evidence.
			for (const pf of readPriceFiles(fixture.runs)) {
				const dest = join(many250.runs, pf.path);
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, pf.bytes);
			}
			const checked250 = checkApi({
				tree: dir250,
				runs: many250.runs,
				base: DEFAULT_BASE,
				runsV1: many250.runsV1,
				requests: many250.requests,
				economics: econ250,
			});
			expect(checked250.problems).toEqual([]);
		} finally {
			rmSync(dir250, { recursive: true, force: true });
			rmSync(many250.runs, { recursive: true, force: true });
		}
		// A month of 31 days at four Runs a day, each Run's points as large as the largest the fixture gives of its Series.
		for (const id of [fixture.head, fixture.netRtt, fixture.ec2Probe]) {
			const month = JSON.parse(new TextDecoder().decode(tree.get(monthPath(id, "2026-11")))) as Json;
			const perRun = (Object.values(month.derivations) as Json[]).reduce((total, block) => total + Math.max(...(block.points as Json[]).map((point) => bytes(point) + 10)), 0);
			expect(perRun * 31 * 4).toBeLessThan(ceiling("a month file") / 5);
		}
	});
});

/** A tree built from many valid Runs, written out, and what the check says of it. */
async function built(entries: Parameters<typeof makeManyFixture>[0]) {
	const fixture = await makeManyFixture(entries);
	const tree = buildApi({ base: DEFAULT_BASE, docs: "https://example.test/docs", runsV1: fixture.runsV1, requests: fixture.requests, prices: [], boots: new Map(), bootFiles: [], schemas: readApiSchemas() });
	const directory = mkdtempSync(join(tmpdir(), "api-ceilings-tree-"));
	for (const [path, content] of tree) {
		mkdirSync(dirname(join(directory, path)), { recursive: true });
		writeFileSync(join(directory, path), content);
	}
	const problems = checkApi({ tree: directory, runs: fixture.runs, base: DEFAULT_BASE, runsV1: fixture.runsV1, requests: fixture.requests }).problems;
	return { tree, problems, json: (path: string): Json => JSON.parse(new TextDecoder().decode(tree.get(path))) };
}

/** A file's size as layout 1 wrote it: without what layout 2 added, written by the same writer, in the same order. */
function layout1Size(path: string, value: Json): number {
	const out = structuredClone(value);
	if (path === LIST_PATH) for (const row of out.series) delete row.boots;
	else {
		delete out.boots;
		for (const block of Object.values(out.derivations) as Json[]) for (const group of block.groups) for (const key of ["counted_runs", "failed_runs", "oldest_run_started_at", "newest_run_started_at"]) delete group[key];
	}
	return new TextEncoder().encode(writerForm(path, out)).length;
}

describe("trees layout 1 accepted are accepted; trees past the new ceilings are refused", () => {
	/** 64 Series of one benchmark, one Run each, each with a param of `length` characters: a list near its ceiling. */
	const sixtyFour = (length: number) => Array.from({ length: 64 }, (_, i) => ({ benchmark: "test", params: { n: String(i).padStart(3, "0"), p: "x".repeat(length) } }));
	/** One Series of twelve Runs, each on another processor (so a group each), with a param of `length` characters: a Series file near its ceiling. */
	const twelve = (length: number) => Array.from({ length: 12 }, (_, i) => ({ benchmark: "test", params: { p: "x".repeat(length) }, startedAt: `2026-11-01T01:${String(i).padStart(2, "0")}:03Z`, processor: `processor ${i}` }));

	test("64 Series whose list layout 1 wrote within its ceiling, and layout 2 writes past the old one: accepted", async () => {
		const small = await built(sixtyFour(0));
		const grow = LAYOUT_1.list - layout1Size(LIST_PATH, small.json(LIST_PATH));
		const length = Math.floor(grow / 64);
		const { tree, problems, json } = await built(sixtyFour(length));
		const before = layout1Size(LIST_PATH, json(LIST_PATH));
		const now = (tree.get(LIST_PATH) as Uint8Array).length;
		expect([before <= LAYOUT_1.list, now > LAYOUT_1.list, now <= ceiling("the list of Series")]).toEqual([true, true, true]);
		expect(problems).toEqual([]);
	});

	test("a Series of twelve groups whose file layout 1 wrote within its ceiling, and layout 2 writes past the old one: accepted", async () => {
		const small = await built(twelve(1));
		const first = (small.json(LIST_PATH).series[0] as Json).id as string;
		// A few bytes short of the layout-1 ceiling: the month files' sizes, which the Series file lists, gain digits as the param grows.
		const length = LAYOUT_1.series - layout1Size(seriesPath(first), small.json(seriesPath(first))) - 20;
		const { tree, problems, json } = await built(twelve(length));
		// The Series' id is its key's, which holds its params: another Series.
		const id = (json(LIST_PATH).series[0] as Json).id as string;
		expect(json(seriesPath(id)).derivations.runs_v1.groups.length).toBe(12);
		const before = layout1Size(seriesPath(id), json(seriesPath(id)));
		const now = (tree.get(seriesPath(id)) as Uint8Array).length;
		expect([before <= LAYOUT_1.series, before > LAYOUT_1.series - 100, now > LAYOUT_1.series, now <= ceiling("a Series file")]).toEqual([true, true, true, true]);
		expect(problems).toEqual([]);
	});

	test("past the new ceilings, each is refused", async () => {
		const list = await built(sixtyFour(Math.ceil(ceiling("the list of Series") / 64)));
		expect(list.problems).toContainEqual(expect.stringMatching(new RegExp(`^v1/series\\.json is [0-9]+ bytes, over the ceiling of ${ceiling("the list of Series")} for the list of Series`)));
		const series = await built(twelve(ceiling("a Series file")));
		expect(series.problems).toContainEqual(expect.stringMatching(new RegExp(`^v1/series/[0-9a-f]{12}\\.json is [0-9]+ bytes, over the ceiling of ${ceiling("a Series file")} for a Series file`)));
	});
});
