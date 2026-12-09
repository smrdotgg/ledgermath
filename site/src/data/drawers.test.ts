// src/data/drawers.ts: which Series the drawers of / and /regions open, and what of each Series file
// the drawers' pack keeps (trimSeries). Run with `bun test` in site/.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { siteData } from ".";
import { drawerFiles, drawerSeries, SERIES_SCHEMA, seriesFileProblem, trimSeries } from "./drawers";
import { readTree } from "./tree";

const TREE = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const DATA = siteData(TREE);

type Loose = Record<string, any>;
type Cell = { id: string } | { absent: string } | null | undefined;
const ids = (cells: readonly Cell[]) => cells.flatMap((c) => (c && "id" in c ? [c.id] : []));

describe("drawerSeries", () => {
	test("is every Series a cell of the timetable (each machine's, each destination's) or of a region matrix opens, each once, in the Series list's order", () => {
		const rows = drawerSeries(DATA);
		const opened = new Set([
			...DATA.timetable.flatMap((row) => [...ids(row.cells), ...(row.destinations?.cells ?? []).flatMap(ids)]),
			...DATA.regions.matrices.flatMap((m) => m.cells.flatMap(ids)),
		]);
		expect(opened.size).toBeGreaterThan(40);
		expect(rows.map((row) => row.id).sort()).toEqual([...opened].sort());
		const order = DATA.series.map((row) => row.id).filter((id) => opened.has(id));
		expect(rows.map((row) => row.id)).toEqual(order);
	});

	test("drawerFiles gives each its address from the Series list and its place in the tree", () => {
		for (const { row, url, path } of drawerFiles(TREE, DATA)) {
			expect(url).toBe(row.url);
			expect(path).toBe(`v1/series/${row.id}.json`);
		}
	});
});

describe("seriesFileProblem", () => {
	const row = { id: "abc", url: "https://api.ledgermath.com/v1/series/abc.json", runs: 3, newest_run_started_at: "2026-11-19T17:07:23.182448102Z" };
	const file = { schema: SERIES_SCHEMA, id: "abc", url: row.url, runs: 3, newest_run_started_at: row.newest_run_started_at, derivations: {} };
	test("takes the row's file of the same publication", () => expect(seriesFileProblem(file, row)).toBeNull());
	test("refuses any other", () => {
		expect(seriesFileProblem([], row)).toBe("it is not a JSON object");
		expect(seriesFileProblem({ ...file, schema: "ledgermath.api.series/2" }, row)).toBe(`its schema is not ${SERIES_SCHEMA}`);
		expect(seriesFileProblem({ ...file, id: "abd" }, row)).toBe("its id is not the Series list's");
		expect(seriesFileProblem({ ...file, url: "https://elsewhere.example/v1/series/abc.json" }, row)).toBe("its address is not the one the Series list gives");
		expect(seriesFileProblem({ ...file, runs: 4 }, row)).toContain("another publication");
		expect(seriesFileProblem({ ...file, newest_run_started_at: "2026-11-20T00:00:00Z" }, row)).toContain("another publication");
		expect(seriesFileProblem({ ...file, derivations: undefined }, row)).toBe("it has no derivations");
	});

	// A file cached at the edge from an earlier publication of the same Runs: its newest Run and count agree, its summary does not.
	const summary = {
		runs_v1: { counted_runs: 3, failed_runs: 0, groups: 1, percentiles: { time_per_repetition_ns: { p50: 51.5 } } },
		ops_v1: { counted_runs: 3, failed_runs: 0, groups: 1, pool: { metrics: { op_ns: { p50_ns: 40 } }, bytes_per_second: { p50: 5e9 } } },
		requests_v1: { counted_runs: 3, failed_runs: 0, groups: 1, pool: { phases: { total: { p50: 1234 } } } },
		economics_v1: { figures: { usd_per_hour: 1.36, usd_per_gb_s: 0.0686, usd_per_10k_iops: null } },
	};
	const cite = (price_file: string) => ({ covered: true, value: 1.36, citations: [{ price_file }, { price_file: "prices/2026/01/01/aws.json" }] });
	const fresh = {
		...file,
		derivations: {
			runs_v1: { ...summary.runs_v1, groups: [{ id: "A" }], percentiles: { time_per_repetition_ns: { p5: 50, p50: 51.5, p95: 52 } } },
			ops_v1: summary.ops_v1,
			requests_v1: summary.requests_v1,
			economics_v1: { ratios: { usd_per_hour: cite("prices/2026/11/19/aws.json"), usd_per_gb_s: { covered: true, value: 0.0686 } } },
		},
	};
	const listed = { ...row, derivations: summary };
	const publication = { priceFile: "prices/2026/11/19/aws.json" };
	const set = (path: string[], value: unknown) => {
		const copy = structuredClone(fresh) as Loose;
		path.slice(0, -1).reduce((o, k) => o[k], copy)[path.at(-1)!] = value;
		return copy;
	};

	test("takes a file whose summary and price file are the Series list's and the tree's", () => {
		expect(seriesFileProblem(fresh, listed, publication)).toBeNull();
		expect(seriesFileProblem(fresh, listed)).toBeNull();
	});

	test("refuses a file of another publication by its counts, medians, economics figures or price file", () => {
		expect(seriesFileProblem(set(["derivations", "runs_v1", "counted_runs"], 2), listed, publication)).toBe("its runs_v1 counted_runs is not the Series list's: it is of another publication");
		expect(seriesFileProblem(set(["derivations", "runs_v1", "failed_runs"], 1), listed, publication)).toContain("runs_v1 failed_runs");
		expect(seriesFileProblem(set(["derivations", "runs_v1", "groups"], [{ id: "A" }, { id: "B" }]), listed, publication)).toContain("runs_v1 groups");
		expect(seriesFileProblem(set(["derivations", "runs_v1", "percentiles", "time_per_repetition_ns", "p50"], 51.6), listed, publication)).toContain("median of time_per_repetition_ns");
		expect(seriesFileProblem(set(["derivations", "ops_v1", "pool", "metrics", "op_ns", "p50_ns"], 41), listed, publication)).toContain("ops_v1 median of op_ns");
		expect(seriesFileProblem(set(["derivations", "ops_v1", "pool", "bytes_per_second", "p50"], 4e9), listed, publication)).toContain("ops_v1 median bytes per second");
		expect(seriesFileProblem(set(["derivations", "requests_v1", "pool", "phases", "total", "p50"], 1300), listed, publication)).toContain("requests_v1 median of total");
		expect(seriesFileProblem(set(["derivations", "economics_v1", "ratios", "usd_per_gb_s", "value"], 0.07), listed, publication)).toBe("its economics v1 usd_per_gb_s is not the Series list's: it is of another publication");
		expect(seriesFileProblem(set(["derivations", "economics_v1", "ratios", "usd_per_hour"], cite("prices/2026/11/18/aws.json")), listed, publication)).toBe(
			"its economics v1 usd_per_hour cites the price file prices/2026/11/18/aws.json, not the tree's newest, prices/2026/11/19/aws.json: it is of another publication",
		);
	});
});

// ---------------------------------------------------------------- what the drawers read

const histogram = [
	[812, 3],
	[813, 40],
	[815, 7],
];
const tally = (k: string) => ({ count: 50, runs: 12, histogram, [`p50${k}`]: 1, [`p90${k}`]: 2, [`p95${k}`]: 3, [`p99${k}`]: 4, [`min${k}`]: 0.5, [`max${k}`]: 9, unread_extra: { big: "x".repeat(100) } });
const opsTally = () => ({ ...tally("_ns"), p99_9_ns: 5 });
const reqTally = () => ({ ...tally(""), "p99.9": 5 });
const samples = Array.from({ length: 20 }, (_, i) => ({ sample: i, ns: 1e9, repetitions: 1e6, ns_per_repetition: 1000 }));
const runsPoint = (i: number, counted = true) => ({
	metrics: { op_ns: { p50_ns: 40 + i, p99_ns: 90, histogram }, wait_ns: { p50_ns: 7, count: 3 } },
	run: `r${i}`,
	path: `runs/2026/11/19/r${i}.json`,
	sha256: "f".repeat(64),
	evidence: `https://api.ledgermath.com/runs/2026/11/19/r${i}.json`,
	boot_summary: "https://api.ledgermath.com/boots/x.json",
	boot: "b",
	started_at: `2026-11-${10 + i}T00:00:00.000000000Z`,
	group: i < 6 ? "A" : "B",
	counted,
	failure: counted ? null : { reasons: ["the box ran out of disk"], detail: { exit: 1 } },
	samples,
	time_per_repetition_ns: 100 + i,
	bytes_per_repetition: 4096,
	bytes_per_second: 4e9,
});
const requestsPoint = (i: number) => ({
	run: `q${i}`,
	evidence: `https://api.ledgermath.com/runs/2026/11/19/q${i}.json`,
	started_at: `2026-11-${10 + i}T00:00:00.000000000Z`,
	counted: true,
	failure: null,
	succeeded: 990,
	failed: 10,
	failures: [
		{ phase: "connect", kind: "timeout", count: 7 },
		{ phase: "headers", kind: "status_403", count: 3 },
	],
	phases: { total: { p50: 1234, p99: 9999, histogram }, dns: { p50: 3 } },
	samples,
});
const groups = [
	{ id: "A", facts: { binary: "sha256:aa", kernel: "k" }, runs: 6 },
	{ id: "B", facts: { binary: "sha256:bb", kernel: "k" }, runs: 6 },
];
const derivation = (method: string, points: Loose[]) => ({
	method,
	definitions: { long: "words ".repeat(50) },
	split_on: [{ fact: "binary", what: "binary.blob: the bytes that ran" }],
	left_out: [],
	counted_runs: 11,
	failed_runs: 1,
	percentiles: { time_per_repetition_ns: { count: 11, p5: 1, p50: 2, p95: 3 } },
	groups,
	sections: { cpuid: "…" },
	newest_points: points,
});
const citation = { price_file: "prices/2026/11/19/aws.json", sku: "SKU", rate_code: "RC", price_usd: 1.36, unit: "Hrs", rule: "ec2" };
const ratio = (value: number) => ({ covered: true, value, unit: "USD per hour per GB/s", formula: "1.36 per hour ÷ (19813993795.189438 bytes per second ÷ 10^9)", citations: [citation, { ...citation, price_file: "prices/other.json" }] });
const runsPoints = Array.from({ length: 12 }, (_, i) => runsPoint(i, i !== 3));

/** A Series file as the API writes one, every Method a drawer reads, and much it does not. */
const FILE: Loose = {
	schema: SERIES_SCHEMA,
	schema_url: "https://api.ledgermath.com/v1/schemas/series.json",
	index: "https://api.ledgermath.com/v1/index.json",
	id: "abc123",
	url: "https://api.ledgermath.com/v1/series/abc123.json",
	benchmark: "s3_throughput",
	params: { concurrency: 64, object_bytes: 1048576, target_region: "eu-west-1" },
	build: "static",
	target: { provider: "aws", instance_type: "c8i.2xlarge", availability_zone_id: "use2-az1", region: "us-east-2" },
	service: "s3_fixtures_eu_west_1",
	runs: 12,
	boots: 12,
	oldest_run_started_at: "2026-11-10T00:00:00.000000000Z",
	newest_run_started_at: "2026-11-21T00:00:00.000000000Z",
	newest_runs: [{ run: "r11" }],
	months: [{ month: "2026-11", url: "https://api.ledgermath.com/v1/series/abc123/2026-11.json" }],
	derivations: {
		runs_v1: derivation("runs", runsPoints),
		ops_v1: { ...derivation("ops", runsPoints), pool: { metrics: { op_ns: opsTally(), wait_ns: opsTally() }, bytes_per_second: { p50: 5e9 }, unread_pool: [1, 2, 3] } },
		requests_v1: { ...derivation("requests", Array.from({ length: 12 }, (_, i) => requestsPoint(i))), pool: { requests: 11880, failed: 120, failures: requestsPoint(0).failures, phases: { total: reqTally(), dns: reqTally(), connect: reqTally() }, unread_pool: 1 } },
		requests_v2: { ...derivation("requests", [requestsPoint(1)]), groups: 3, pool: { requests: 990, failed: 10, failures: [], phases: { total: reqTally() } } },
		economics_v1: {
			method: "economics",
			definitions: { long: "words ".repeat(50) },
			constants: { hours_per_month: 730 },
			ratios: { usd_per_hour: ratio(1.36), usd_per_gb_s: ratio(0.0686), usd_per_1m_ops: ratio(0.5), transfer_usd_per_gb: { covered: false, value: null, unit: "USD per GB", reason: "no price" }, volume_usd_per_month: null },
		},
		findings_v1: { method: "findings", findings: [{ long: "x".repeat(500) }] },
	},
};

/** Each place in a Series file a drawer of `/` or `/regions` reads, by where it reads it. */
const READ: { path: (string | number)[]; by: string }[] = [
	// Provenance: what the Series fixed.
	...["benchmark", "build", "service", "params"].map((k) => ({ path: [k], by: "Provenance config()" })),
	...["instance_type", "availability_zone_id", "region"].map((k) => ({ path: ["target", k], by: "Provenance target()/region()" })),
	// Inspector's Distribution, ops v1: every metric's tally.
	...["op_ns", "wait_ns"].flatMap((m) =>
		["p50_ns", "p90_ns", "p95_ns", "p99_ns", "p99_9_ns", "count", "min_ns", "max_ns", "runs"].map((k) => ({ path: ["derivations", "ops_v1", "pool", "metrics", m, k], by: "Inspector Distribution (ops)" })),
	),
	// Inspector's Distribution and Phases, requests v1 and v2: every phase's tally, and how many requests failed and how.
	...(["requests_v1", "requests_v2"] as const).flatMap((d) => [
		...Object.keys(FILE.derivations[d].pool.phases).flatMap((ph) =>
			["p50", "p90", "p95", "p99", "p99.9", "count", "min", "max", "runs"].map((k) => ({ path: ["derivations", d, "pool", "phases", ph, k], by: "Inspector Distribution/Phases (requests)" })),
		),
		...["requests", "failed", "failures"].map((k) => ({ path: ["derivations", d, "pool", k], by: "Inspector Distribution pool()" })),
	]),
	// Provenance summary(): counts of every Method a cell may use.
	...["runs_v1", "ops_v1", "requests_v1", "requests_v2"].flatMap((d) => ["counted_runs", "failed_runs"].map((k) => ({ path: ["derivations", d, k], by: "Provenance summary()" }))),
	// Inspector's OverTime and NewestRuns, Provenance's newest(): every point, with what each reads of it.
	...["runs_v1", "ops_v1"].flatMap((d) =>
		runsPoints.flatMap((_, i) => ["run", "started_at", "evidence", "counted", "failure", "group", "time_per_repetition_ns", "bytes_per_second"].map((k) => ({ path: ["derivations", d, "newest_points", i, k], by: "Inspector OverTime/NewestRuns, Provenance newest()" }))),
	),
	...Array.from({ length: 12 }, (_, i) =>
		["run", "started_at", "evidence", "counted", "failure", "succeeded", "failed", "failures"].map((k) => ({ path: ["derivations", "requests_v1", "newest_points", i, k], by: "Inspector NewestRuns (requests)" })),
	).flat(),
	...Array.from({ length: 12 }, (_, i) => ({ path: ["derivations", "requests_v1", "newest_points", i, "phases", "total", "p50"], by: "Inspector NewestRuns (requests) p.phases.total.p50" })),
	// The operation page's daily history (src/op/files.ts historyOf): an ops Run's own P50 of each metric.
	...runsPoints.flatMap((_, i) => ["op_ns", "wait_ns"].map((m) => ({ path: ["derivations", "ops_v1", "newest_points", i, "metrics", m, "p50_ns"], by: "op historyOf (ops)" }))),
	// Inspector's CostSummary, Provenance's ratio(), priceMath() and priceFile().
	...["usd_per_gb_s", "usd_per_1m_ops"].flatMap((r) => ["covered", "value", "unit", "formula"].map((k) => ({ path: ["derivations", "economics_v1", "ratios", r, k], by: "CostSummary, Provenance" }))),
	{ path: ["derivations", "economics_v1", "ratios", "usd_per_gb_s", "citations", 0, "price_file"], by: "Provenance priceFile()" },
	{ path: ["derivations", "economics_v1", "ratios", "transfer_usd_per_gb", "covered"], by: "CostSummary (not covered)" },
];

const at = (value: unknown, path: readonly (string | number)[]): unknown => path.reduce<unknown>((v, k) => (v == null ? undefined : (v as Loose)[k]), value);

describe("trimSeries", () => {
	const trimmed = trimSeries(FILE);

	test("keeps every place a drawer reads, as it is", () => {
		expect(READ.length).toBeGreaterThan(300);
		for (const { path, by } of READ) {
			const want = at(FILE, path);
			expect(want, `the test's file lacks ${path.join(".")}`).not.toBeUndefined();
			expect([path.join("."), by, at(trimmed, path)]).toEqual([path.join("."), by, want]);
		}
	});

	test("keeps each Method's Groups, their ids, counts and split facts, each fact a short id of its whole value, which a drawer's Groups and Provenance read", () => {
		for (const d of ["runs_v1", "ops_v1", "requests_v1"]) {
			expect(trimmed.derivations[d].groups).toEqual([
				{ id: "A", facts: { binary: 0, kernel: 0 }, runs: 6 },
				{ id: "B", facts: { binary: 1, kernel: 0 }, runs: 6 },
			]);
		}
		expect(trimmed.derivations.requests_v2.groups).toBe(3);
	});

	test("tells two values of a fact apart however long the prefix they share (canonical-json-sha256: and sha256: hashes), and the same value of a fact by the same id in every Group, A → B → A", () => {
		const kernel = (hex: string) => `canonical-json-sha256:${hex}`;
		const a = kernel(`${"d5037e797af8".repeat(5)}abcd`);
		const b = kernel(`${"d5037e797af8".repeat(5)}abce`);
		const groupsOf = [
			{ id: "A", facts: { kernel: a, binary: "sha256:x", samples: 10 } },
			{ id: "B", facts: { kernel: b, binary: "sha256:x", samples: 10 } },
			{ id: "C", facts: { kernel: a, binary: "sha256:x", samples: 12 } },
		];
		const t = trimSeries({ ...FILE, derivations: { runs_v1: { ...FILE.derivations.runs_v1, groups: groupsOf } } });
		const facts = t.derivations.runs_v1.groups.map((g: Loose) => g.facts);
		expect(facts).toEqual([
			{ kernel: 0, binary: 0, samples: 0 },
			{ kernel: 1, binary: 0, samples: 0 },
			{ kernel: 0, binary: 0, samples: 1 },
		]);
		// Whatever two Groups' whole facts say alike or different, their ids say the same.
		for (let i = 0; i < groupsOf.length; i++)
			for (let j = 0; j < groupsOf.length; j++)
				for (const k of ["kernel", "binary", "samples"] as const) expect(facts[i][k] === facts[j][k]).toBe(groupsOf[i]!.facts[k] === groupsOf[j]!.facts[k]);
	});

	test("leaves out the pooled histograms, and says so (deferred), unless asked to keep them", () => {
		expect(trimmed.deferred).toEqual(["histograms"]);
		expect(JSON.stringify(trimmed)).not.toContain('"histogram"');
		const whole = trimSeries(FILE, { histograms: true });
		expect(whole.deferred).toBeUndefined();
		for (const m of ["op_ns", "wait_ns"]) expect(whole.derivations.ops_v1.pool.metrics[m].histogram).toEqual(histogram);
		for (const d of ["requests_v1", "requests_v2"]) for (const ph of Object.keys(FILE.derivations[d].pool.phases)) expect(whole.derivations[d].pool.phases[ph].histogram).toEqual(histogram);
		// A Series with no histogram to leave out says nothing.
		expect(trimSeries({ ...FILE, derivations: { runs_v1: FILE.derivations.runs_v1 } }).deferred).toBeUndefined();
	});

	test("keeps the Series' count of Runs, their span and its months (each one's address and span), whose Runs a drawer's window may need beyond the newest points", () => {
		const months = [{ month: "2026-11", url: "https://api.ledgermath.com/v1/series/abc123/2026-11.json", runs: 9, oldest_run_started_at: "2026-11-10T00:00:00Z", newest_run_started_at: "2026-11-30T00:00:00Z", sha256: "f".repeat(64) }];
		const t = trimSeries({ ...FILE, months });
		expect(t.months).toEqual([{ month: "2026-11", url: months[0]!.url, oldest_run_started_at: months[0]!.oldest_run_started_at, newest_run_started_at: months[0]!.newest_run_started_at }]);
		expect([t.runs, t.oldest_run_started_at, t.newest_run_started_at]).toEqual([FILE.runs, FILE.oldest_run_started_at, FILE.newest_run_started_at]);
	});

	test("keeps each window and its Groups' figures, economics v1's windows and findings v2's findings, without what no drawer reads", () => {
		const windows = { "30d": { start: "2026-10-20T00:00:00Z", end: "2026-11-19T00:00:00Z", runs: 4, counted_runs: 4, failed_runs: 0, groups: ["A", "B"], percentiles: { time_per_repetition_ns: { count: 4, p5: 1, p50: 2, p95: 3 } }, by_group: { A: { runs: 2, counted_runs: 2, failed_runs: 0, first_run_started_at: "a", newest_run_started_at: "b", percentiles: { time_per_repetition_ns: { count: 2, p5: 1, p50: 2, p95: 3 } } } } } };
		const econ = { ratios: {}, windows: { "30d": { start: "s", end: "e", covered: true, figures: { usd_per_gb_s: 0.5, usd_per_hour: 1 }, ratios: { long: "…" }, by_group: { A: { covered: true, figures: { usd_per_gb_s: 0.4 } } } } } };
		const finding = { id: "f1", kind: "cloud_step", severity: "high", started_at: "s", ended_at: "e", group: "A", summary: "words", series_id: "x", before: { runs: 3 }, after: { group: "A", runs: 3 } };
		const t = trimSeries({ ...FILE, derivations: { runs_v1: { ...FILE.derivations.runs_v1, windows }, economics_v1: econ, findings_v2: { method: {}, findings: [finding] } } });
		expect(t.derivations.runs_v1.windows["30d"]).toEqual({ start: windows["30d"].start, end: windows["30d"].end, runs: 4, counted_runs: 4, failed_runs: 0, groups: ["A", "B"], percentiles: { time_per_repetition_ns: { p50: 2 } }, by_group: { A: { runs: 2, counted_runs: 2, failed_runs: 0, first_run_started_at: "a", newest_run_started_at: "b", percentiles: { time_per_repetition_ns: { p50: 2 } } } } });
		expect(t.derivations.economics_v1.windows).toEqual({ "30d": { figures: { usd_per_gb_s: 0.5 }, by_group: { A: { figures: { usd_per_gb_s: 0.4 } } } } });
		expect(t.derivations.findings_v2).toEqual({ findings: [{ id: "f1", kind: "cloud_step", severity: "high", started_at: "s", ended_at: "e", group: "A", summary: "words", after: { group: "A" } }] });
	});

	test("keeps the Series' id and address, by which the pack is keyed and a page finds it", () => {
		expect(trimmed.id).toBe(FILE.id);
		expect(trimmed.url).toBe(FILE.url);
	});

	test("leaves out what no drawer reads: samples, words, split facts, findings v1, the ratios no row shows and every citation but the first's price file", () => {
		const text = JSON.stringify(trimmed);
		for (const gone of ['"samples"', '"definitions"', '"split_on"', '"sections"', '"percentiles"', '"newest_runs"', '"findings_v1"', '"usd_per_hour"', '"volume_usd_per_month"', '"sku"', '"unread_extra"', '"unread_pool"', '"sha256"', '"boot_summary"', "prices/other.json"]) {
			expect(text).not.toContain(gone);
		}
		expect(Object.keys(trimmed.derivations).sort()).toEqual(["economics_v1", "ops_v1", "requests_v1", "requests_v2", "runs_v1"]);
		expect(trimmed.derivations.requests_v1.newest_points[0].phases).toEqual({ total: { p50: 1234 } });
		expect(trimmed.derivations.ops_v1.newest_points[0].metrics).toEqual({ op_ns: { p50_ns: 40 }, wait_ns: { p50_ns: 7 } });
		expect(text.length).toBeLessThan(JSON.stringify(FILE).length / 3);
	});

	test("keeps the code path each Run took, on the Series and on each newest point, which picks Provenance's excerpt", () => {
		const withPaths = structuredClone(FILE);
		withPaths.path_taken = "avx512";
		withPaths.derivations.runs_v1.newest_points.forEach((p: Loose, i: number) => (p.path_taken = i % 2 ? "avx512" : "avx2"));
		withPaths.derivations.ops_v1.newest_points[0].path_taken = "neon";
		const kept = trimSeries(withPaths);
		expect(kept.path_taken).toBe("avx512");
		expect(kept.derivations.runs_v1.newest_points.map((p: Loose) => p.path_taken)).toEqual(withPaths.derivations.runs_v1.newest_points.map((p: Loose) => p.path_taken));
		expect(kept.derivations.ops_v1.newest_points[0].path_taken).toBe("neon");
		expect("path_taken" in trimmed).toBe(false);
		expect("path_taken" in trimmed.derivations.runs_v1.newest_points[0]).toBe(false);
	});

	test("trims findings v2 for all 6 kinds: keeps compact structured fields, drops summary and heavy evidence", () => {
		const noise = {
			series_id: "s1",
			url: "https://api.ledgermath.com/v1/series/s1.json",
			benchmark: "hash",
			params: { algorithm: "sha256" },
			build: "static",
			service: null,
			target: { provider: "aws", instance_type: "c8i.2xlarge" },
			summary: "Verbose prose summary that should be dropped",
		};
		const findings = [
			{
				...noise,
				id: "f-levels",
				kind: "multimodal_levels",
				severity: "high",
				started_at: "2026-12-01T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				k: 2,
				runs: 10,
				variance_explained: 0.96,
				levels: [
					{ median_ns: 212_000, min_ns: 210_000, max_ns: 214_000, runs: 4, share: 0.4, mad_ns: 500, run_ids: ["r1", "r2"] },
					{ median_ns: 242_700, min_ns: 240_000, max_ns: 245_000, runs: 6, share: 0.6, mad_ns: 600, run_ids: ["r3", "r4"] },
					{ median_ns: Number.NaN, runs: 1 },
				],
			},
			{
				...noise,
				id: "f-step",
				kind: "cloud_step",
				severity: "medium",
				started_at: "2026-12-05T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				pct_change: 18.4,
				direction: "slower",
				variance_explained: 0.91,
				before: { runs: 5, median_ns: 212_000, mad_ns: 400, first_run: "r1", last_run: "r5" },
				after: { group: "A", runs: 4, median_ns: 251_000, mad_ns: 500, first_run: "r6", last_run: "r9" },
			},
			{
				...noise,
				id: "f-drift",
				kind: "cloud_drift",
				severity: "medium",
				started_at: "2026-12-04T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				window: "tail",
				pct_change: 21.4,
				direction: "slower",
				z_score: 4.5,
				robust_z_score: 5.1,
				recent: { runs: 4, median_ns: 1_230_000, run_ids: ["r7", "r8", "r9", "r10"] },
				baseline: { runs: 12, median_ns: 1_020_000, mad_ns: 1000, stddev_ns: 1500, first_run: "r1", last_run: "r6" },
			},
			{
				...noise,
				id: "f-spike",
				kind: "transient_spike",
				severity: "high",
				started_at: "2026-12-03T00:00:00Z",
				ended_at: "2026-12-04T00:00:00Z",
				group: "B",
				pct_change: 41.5,
				direction: "slower",
				z_score: 6.2,
				robust_z_score: 7.4,
				spike: { runs: 2, median_ns: 300_000, run_ids: ["r4", "r5"] },
				baseline: { runs: 10, median_ns: 212_000, mad_ns: 300, stddev_ns: 450 },
			},
			{
				...noise,
				id: "f-shift",
				kind: "code_or_kernel_shift",
				severity: "info",
				started_at: "2026-12-02T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				cause: "kernel",
				pct_change: -9.4,
				direction: "faster",
				changed_facts: ["kernel"],
				before: { group: "A", runs: 5, median_ns: 234_000, mad_ns: 400, first_run_started_at: "a", newest_run_started_at: "b" },
				after: { group: "B", runs: 6, median_ns: 212_000, mad_ns: 350, first_run_started_at: "c", newest_run_started_at: "d" },
			},
			{
				...noise,
				id: "f-value",
				kind: "best_value",
				severity: "high",
				started_at: "2026-12-07T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				metric: "compute_usd_per_1m_ops",
				unit: "USD per 1M ops",
				advantage: 2.51,
				candidates: 4,
				instance_types: ["c8g.2xlarge", "c8i.2xlarge", "m5.large"],
				leader: { series_id: "s1", instance_type: "c8g.2xlarge", value: 0.00123, formula: "f1", citations: [citation] },
				runner_up: { series_id: "s2", instance_type: "c8i.2xlarge", value: 0.00309, formula: "f2", citations: [citation] },
			},
		];

		const t = trimSeries({ ...FILE, derivations: { findings_v2: { method: { name: "findings", version: 2 }, findings } } });
		expect(t.derivations.findings_v2.findings).toEqual([
			{
				id: "f-levels",
				kind: "multimodal_levels",
				severity: "high",
				started_at: "2026-12-01T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				levels: [
					{ median_ns: 212_000, runs: 4 },
					{ median_ns: 242_700, runs: 6 },
				],
			},
			{
				id: "f-step",
				kind: "cloud_step",
				severity: "medium",
				started_at: "2026-12-05T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				pct_change: 18.4,
				direction: "slower",
				before: { median_ns: 212_000, runs: 5 },
				after: { group: "A", median_ns: 251_000, runs: 4 },
			},
			{
				id: "f-drift",
				kind: "cloud_drift",
				severity: "medium",
				started_at: "2026-12-04T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				group: "A",
				pct_change: 21.4,
				direction: "slower",
				window: "tail",
				recent: { median_ns: 1_230_000, runs: 4 },
				baseline: { median_ns: 1_020_000, runs: 12 },
			},
			{
				id: "f-spike",
				kind: "transient_spike",
				severity: "high",
				started_at: "2026-12-03T00:00:00Z",
				ended_at: "2026-12-04T00:00:00Z",
				group: "B",
				pct_change: 41.5,
				direction: "slower",
				spike: { median_ns: 300_000, runs: 2 },
				baseline: { median_ns: 212_000, runs: 10 },
			},
			{
				id: "f-shift",
				kind: "code_or_kernel_shift",
				severity: "info",
				started_at: "2026-12-02T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				cause: "kernel",
				pct_change: -9.4,
				direction: "faster",
				before: { group: "A", median_ns: 234_000, runs: 5 },
				after: { group: "B", median_ns: 212_000, runs: 6 },
			},
			{
				id: "f-value",
				kind: "best_value",
				severity: "high",
				started_at: "2026-12-07T00:00:00Z",
				ended_at: "2026-12-07T00:00:00Z",
				metric: "compute_usd_per_1m_ops",
				advantage: 2.51,
				leader: { instance_type: "c8g.2xlarge", value: 0.00123 },
				runner_up: { instance_type: "c8i.2xlarge", value: 0.00309 },
			},
		]);

		const json = JSON.stringify(t.derivations.findings_v2);
		for (const gone of ['"summary"', '"run_ids"', '"mad_ns"', '"stddev_ns"', '"z_score"', '"robust_z_score"', '"variance_explained"', '"citations"', '"formula"', '"first_run"', '"last_run"', '"instance_types"', '"series_id"', '"benchmark"', '"params"']) {
			expect(json).not.toContain(gone);
		}
	});

	test("keeps summary as fallback for unrecognized finding kinds or incomplete structured fields", () => {
		const findings = [
			{ id: "u1", kind: "future_kind", severity: "info", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", group: "A", summary: "Future finding prose", extra: 123 },
			{ id: "i1", kind: "multimodal_levels", severity: "medium", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", group: "A", summary: "Only one valid level", levels: [{ median_ns: 100, runs: 4 }] },
			{ id: "i2", kind: "code_or_kernel_shift", severity: "medium", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", cause: "unknown_cause", pct_change: 10, direction: "slower", before: { group: "A", median_ns: 100 }, after: { group: "B", median_ns: 110 }, summary: "Shift fallback" },
			{ id: "i3", kind: "best_value", severity: "high", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", advantage: 2.0, leader: { instance_type: "a", value: 1 }, runner_up: { value: 2 }, summary: "Missing runner_up type" },
			{ id: "i4", kind: "best_value", severity: "high", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", advantage: 2.0, leader: { value: 1 }, runner_up: { instance_type: "b", value: 2 }, summary: "Missing leader type" },
		];
		const t = trimSeries({ ...FILE, derivations: { findings_v2: { findings } } });
		expect(t.derivations.findings_v2.findings).toEqual([
			{ id: "u1", kind: "future_kind", severity: "info", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", group: "A", summary: "Future finding prose" },
			{ id: "i1", kind: "multimodal_levels", severity: "medium", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", group: "A", summary: "Only one valid level" },
			{ id: "i2", kind: "code_or_kernel_shift", severity: "medium", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", after: { group: "B" }, summary: "Shift fallback" },
			{ id: "i3", kind: "best_value", severity: "high", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", summary: "Missing runner_up type" },
			{ id: "i4", kind: "best_value", severity: "high", started_at: "2026-12-01T00:00:00Z", ended_at: "2026-12-02T00:00:00Z", summary: "Missing leader type" },
		]);
	});

	test("a Series derived by runs v1 alone keeps only it and its ratios", () => {
		const only = trimSeries({ ...FILE, derivations: { runs_v1: FILE.derivations.runs_v1, economics_v1: FILE.derivations.economics_v1 } });
		expect(Object.keys(only.derivations).sort()).toEqual(["economics_v1", "runs_v1"]);
		expect(only.derivations.runs_v1.pool).toBeUndefined();
	});
});
