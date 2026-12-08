import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { DerivationsFile as RequestsFile } from "../methods/requests/v1/output";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { SERIES_DEFINITION, seriesId } from "../methods/series";
import {
	type ApiSources,
	apiJson,
	benchmarkPath,
	BENCHMARKS,
	buildApi,
	DEFAULT_BASE,
	LIST_UPDATES,
	monthPath,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	ROW_BYTES,
	SERIES_FILES,
	seriesPath,
	writerForm,
} from "../scripts/lib/api";
import { CEILINGS, checkApi, closeSchema, difference } from "../scripts/lib/api-check";
import { isServedKey } from "../infra/runs/public-blobs";
import { ADDRESS_PARAM, type ApiFixture, EMPTY_BOOT, FIRST_BOOT, makeApiFixture, OVERFLOW_X } from "./api-fixtures";
import { makeMethodsFixture } from "./hand-made-methods";

// Deriving the hand-made Runs, and reading a whole tree back, can take longer than bun's five-second default on a loaded machine.
setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");

type Json = Record<string, any>;

function sourcesOf(fixture: ApiFixture, base = DEFAULT_BASE): ApiSources {
	return {
		base,
		docs: "https://example.test/docs",
		runsV1: structuredClone(fixture.runsV1),
		requests: structuredClone(fixture.requests),
		prices: readPriceFiles(fixture.runs),
		boots: readBootSummaries(fixture.runs),
		bootFiles: readBootFiles(fixture.runs),
		schemas: readApiSchemas(),
	};
}

function writeTree(tree: Map<string, Uint8Array>): string {
	const directory = mkdtempSync(join(tmpdir(), "api-tree-"));
	for (const [path, bytes] of tree) {
		mkdirSync(dirname(join(directory, path)), { recursive: true });
		writeFileSync(join(directory, path), bytes);
	}
	return directory;
}

const text = (tree: Map<string, Uint8Array>, path: string): string => new TextDecoder().decode(tree.get(path));
const json = (tree: Map<string, Uint8Array>, path: string): Json => JSON.parse(text(tree, path));
/** Every Run of the fixture's Series started in November 2026: each Series has that one month file. */
const NOVEMBER = "2026-11";
const november = (id: string): string => monthPath(id, NOVEMBER);
/** A stat of the Derivations as the Series file writes it: without the Runs behind it. */
const summary = (stat: Json | null): Json | null => (stat === null ? null : { count: stat.count, p5: stat.p5, p50: stat.p50, p95: stat.p95 });

/** A seeded shuffle, so a failure can be seen again. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
	const out = [...items];
	let state = seed;
	for (let i = out.length - 1; i > 0; i--) {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		const j = state % (i + 1);
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

/** The same value with every object's members in the reverse order: what the input could hold, and the same data. */
function reversedKeys<T>(value: T): T {
	if (Array.isArray(value)) return value.map(reversedKeys) as T;
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversedKeys(item)])) as T;
}

let fixture: ApiFixture;
let tree: Map<string, Uint8Array>;
let directory: string;

beforeAll(async () => {
	fixture = await makeApiFixture();
	tree = buildApi(sourcesOf(fixture));
	directory = writeTree(tree);
});

describe("the tree", () => {
	test("holds the table of contents, the list, one list per benchmark, one file per Series, one per price file and the schemas, laid out as served", () => {
		expect([...tree.keys()]).toEqual([
			"v1/benchmarks/http_get.json",
			"v1/benchmarks/memory_read.json",
			"v1/benchmarks/syscall.json",
			"v1/index.json",
			"v1/prices/2026-11-11.json",
			"v1/prices/2026-11-12.json",
			"v1/schemas/benchmark.schema.json",
			"v1/schemas/events.schema.json",
			"v1/schemas/findings-v2.schema.json",
			"v1/schemas/findings.schema.json",
			"v1/schemas/index.schema.json",
			"v1/schemas/prices.schema.json",
			"v1/schemas/series-list.schema.json",
			"v1/schemas/series-month.schema.json",
			"v1/schemas/series.schema.json",
			"v1/schemas/window.schema.json",
			"v1/series.json",
			...[fixture.http, fixture.memory, fixture.syscall].sort().flatMap((id) => [seriesPath(id), november(id)]),
			"v1/windows/1d.json",
			"v1/windows/30d.json",
			"v1/windows/365d.json",
			"v1/windows/7d.json",
		]);
		// The price files and their schema, byte for byte; and the schema of one line of a Run's stdout, which the Methods' definitions name.
		expect(Buffer.from(tree.get("v1/prices/2026-11-12.json") as Uint8Array).equals(readFileSync(join(fixture.runs, "prices/2026/11/12/aws.json")))).toBe(true);
		expect(Buffer.from(tree.get("v1/schemas/prices.schema.json") as Uint8Array).equals(readFileSync(join(ROOT, "schemas/prices.schema.json")))).toBe(true);
		expect(Buffer.from(tree.get("v1/schemas/events.schema.json") as Uint8Array).equals(readFileSync(join(ROOT, "schemas/events.schema.json")))).toBe(true);
	});

	test("matches its schemas, closed, and the check finds no problem", () => {
		const result = checkApi({ tree: directory, runs: fixture.runs, base: DEFAULT_BASE, runsV1: fixture.runsV1, requests: fixture.requests });
		expect(result.problems).toEqual([]);
		expect(result.series).toBe(3);
		expect(result.months).toBe(3);
		// Every Run file the Derivations cite, the unreadable one included.
		expect(result.runFiles).toBe(fixture.runsV1.runs_read);
	});

	test("the table of contents links the list, every price file with the newest marked, the schemas and the docs", () => {
		const index = json(tree, "v1/index.json");
		expect(index.schema).toBe("ledgermath.api.index/1");
		expect(index.url).toBe(`${DEFAULT_BASE}/v1/index.json`);
		expect(index.series).toEqual({
			url: `${DEFAULT_BASE}/v1/series.json`,
			schema_url: `${DEFAULT_BASE}/v1/schemas/series-list.schema.json`,
			count: 3,
			series_file_schema_url: `${DEFAULT_BASE}/v1/schemas/series.schema.json`,
			month_file_schema_url: `${DEFAULT_BASE}/v1/schemas/series-month.schema.json`,
			series_file_url_template: `${DEFAULT_BASE}/v1/series/{id}.json`,
			about: SERIES_FILES,
			// What a Series is: LedgerMath's own, the same for every Method, never a Method's.
			definition: SERIES_DEFINITION,
		});
		expect(index.series.definition.key.map((field: Json) => field.field)).toEqual(["benchmark", "params", "build", "target", "service"]);
		// The template gives each Series file's address from its id, which is the address its row gives.
		for (const row of json(tree, "v1/series.json").series) expect(index.series.series_file_url_template.replace("{id}", row.id)).toBe(row.url);
		expect(index.prices.files.map((file: Json) => file.date)).toEqual(["2026-11-11", "2026-11-12"]);
		expect(index.prices.newest).toEqual({ date: "2026-11-12", path: "prices/2026/11/12/aws.json", url: `${DEFAULT_BASE}/v1/prices/2026-11-12.json` });
		expect(index.schemas.map((schema: Json) => schema.name)).toEqual(["index", "series-list", "benchmark", "findings", "findings-v2", "window", "series", "series-month", "prices", "events"]);
		// The events schema describes no file of the tree, and says what it does describe.
		expect(index.schemas.at(-1)).toEqual({ name: "events", describes: "one line of a Run's stdout: the blob at blobs/sha256/<hex> that the Run file's stdout names", url: `${DEFAULT_BASE}/v1/schemas/events.schema.json` });
		expect(index.schemas.find((schema: Json) => schema.name === "series-month").describes).toBe("v1/series/<id>/<yyyy-mm>.json");
		expect(index.docs).toBe("https://example.test/docs");
		expect(index.evidence.blob_url_template).toBe(`${DEFAULT_BASE}/blobs/sha256/{hex}`);
		expect(index.versioning).toContain("only ever gains fields");
		// The newest Run's start, from the data: no clock.
		expect(index.newest_run_started_at).toBe("2026-11-15T04:12:00.000000000Z");
	});

	test("writes each row of the list on a line of its own, and each object of the Series' arrays", () => {
		const lines = text(tree, "v1/series.json").split("\n");
		// A row begins with its id and then its url; an unreadable Run file, listed at the same depth, with its id and then its path.
		const rows = lines.filter((line) => line.startsWith('    {"id":') && line.includes('","url":'));
		expect(rows.length).toBe(3);
		for (const row of rows) expect(JSON.parse(row.replace(/,$/, "")).url).toMatch(/^https:\/\/api\.ledgermath\.com\/v1\/series\/[0-9a-f]{12}\.json$/);
		for (const path of [seriesPath(fixture.memory), november(fixture.memory)]) {
			const points = text(tree, path)
				.split("\n")
				.filter((line) => line.startsWith('        {"run":'));
			expect(points.length).toBe(4);
		}
		expect(apiJson({ a: [1, 2], b: [{ c: { d: 1 } }, { c: null }], e: {} })).toBe('{\n  "a": [1,2],\n  "b": [\n    {"c":{"d":1}},\n    {"c":null}\n  ],\n  "e": {}\n}\n');
	});

	test("takes the base address from its input, for every link", () => {
		const other = buildApi(sourcesOf(fixture, "http://localhost:8080/private/"));
		const all = [...other.entries()].filter(([path]) => !path.startsWith("v1/prices/") && !path.startsWith("v1/schemas/")).map(([, bytes]) => new TextDecoder().decode(bytes));
		expect(all.join("\n")).not.toContain("api.ledgermath.com");
		expect(json(other, seriesPath(fixture.memory)).url).toBe(`http://localhost:8080/private/v1/series/${fixture.memory}.json`);
		expect(() => buildApi(sourcesOf(fixture, "https://api.ledgermath.com/?x=1"))).toThrow("is not a base address");
	});
});

describe("the same inputs give the same bytes", () => {
	test("whatever order the Series, the price files and the boot summaries come in", () => {
		for (const seed of [1, 2, 3]) {
			const sources = sourcesOf(fixture);
			sources.runsV1.derivations = shuffled(sources.runsV1.derivations, seed);
			sources.requests.derivations = shuffled(sources.requests.derivations, seed + 10);
			sources.runsV1.sections = shuffled(sources.runsV1.sections, seed + 20);
			sources.runsV1.unreadable = shuffled(sources.runsV1.unreadable, seed + 30);
			sources.prices = shuffled(sources.prices, seed + 40);
			sources.boots = new Map(shuffled([...sources.boots], seed + 50));
			const again = buildApi(sources);
			expect([...again.keys()]).toEqual([...tree.keys()]);
			for (const [path, bytes] of tree) expect(Buffer.from(again.get(path) as Uint8Array).equals(Buffer.from(bytes))).toBe(true);
		}
	});

	test("whatever order the members of any object of the Derivations come in, the free-form ones (params, facts, definitions, a Service's inputs) written by UTF-16 code unit", () => {
		const sources = sourcesOf(fixture);
		sources.runsV1 = reversedKeys(sources.runsV1);
		sources.requests = reversedKeys(sources.requests);
		const again = buildApi(sources);
		expect([...again.keys()]).toEqual([...tree.keys()]);
		for (const [path, bytes] of tree) expect(text(again, path)).toBe(new TextDecoder().decode(bytes));
		// Only the params, reversed (the case first seen), changes nothing either.
		const params = sourcesOf(fixture);
		for (const derivation of [...params.runsV1.derivations, ...params.requests.derivations]) derivation.series.params = reversedKeys(derivation.series.params);
		for (const [path, bytes] of buildApi(params)) expect(new TextDecoder().decode(bytes)).toBe(text(tree, path));
		// Free-form objects by UTF-16 code unit (JavaScript's default string order); known fields in the order of their schema.
		const memory = text(tree, seriesPath(fixture.memory));
		expect(memory).toContain('"params": {\n    "path": "scalar",\n    "size_bytes": 1073741824,\n    "threads": 1\n  },');
		const facts = Object.keys(json(tree, seriesPath(fixture.memory)).derivations.runs_v1.groups[0].facts);
		expect(facts).toEqual([...facts].sort());
		const services = json(tree, seriesPath(fixture.http)).derivations.requests_v1.recorded.services;
		for (const service of services) expect(Object.keys(service.inputs)).toEqual(Object.keys(service.inputs).sort());
		expect(Object.keys(json(tree, november(fixture.memory)).derivations.runs_v1.points[0]).slice(0, 6)).toEqual(["run", "path", "sha256", "evidence", "boot_summary", "started_at"]);
		expect(Object.keys(json(tree, seriesPath(fixture.memory)).derivations.runs_v1.newest_points[0]).slice(0, 6)).toEqual(["run", "path", "sha256", "evidence", "boot_summary", "started_at"]);
	});

	test("and a Series that gained no Run keeps its month file and non-window fields byte for byte, while sliding windows, the list and the table of contents move on", async () => {
		const later = await makeApiFixture({ extraSyscallRun: true });
		const next = buildApi(sourcesOf(later));
		const stripWindows = (s: Json): Json => ({
			...s,
			derivations: Object.fromEntries(Object.entries(s.derivations).map(([k, v]: [string, any]) => [k, (({ windows: _w, ...rest }) => rest)(v)])),
		});
		for (const id of [fixture.memory, fixture.http]) {
			expect(stripWindows(json(next, seriesPath(id)))).toEqual(stripWindows(json(tree, seriesPath(id))));
			expect(text(next, november(id))).toBe(text(tree, november(id)));
		}
		// When generatedAt is pinned to the earlier anchor, unchanged Series files are byte for byte identical.
		const pinned = buildApi({ ...sourcesOf(later), generatedAt: json(tree, "v1/index.json").newest_run_started_at });
		for (const id of [fixture.memory, fixture.http]) expect(text(pinned, seriesPath(id))).toBe(text(tree, seriesPath(id)));
		// The syscall Series gained a Run in the same month: its Series file and that month's file change.
		expect(text(next, seriesPath(fixture.syscall))).not.toBe(text(tree, seriesPath(fixture.syscall)));
		expect(text(next, november(fixture.syscall))).not.toBe(text(tree, november(fixture.syscall)));
		expect(json(next, "v1/series.json").newest_run_started_at).toBe("2026-11-16T04:13:00.000000000Z");
		expect(json(next, "v1/index.json").newest_run_started_at).toBe("2026-11-16T04:13:00.000000000Z");
		for (const path of ["v1/prices/2026-11-11.json", "v1/schemas/series.schema.json"]) expect(text(next, path)).toBe(text(tree, path));
	});
});

describe("a Series", () => {
	/** A point as the Derivation holds it: the API's point without what it adds. */
	const asDerived = (point: Json): Json => {
		const { sha256: _sha256, evidence: _evidence, boot_summary: _bootSummary, group_through_as_of_run: asOfRun, ...rest } = point;
		// The fixture's Series of requests has one group: there the Derivation's group_through is the tree's group_through_as_of_run, null.
		return asOfRun === undefined ? rest : { ...rest, group_through: asOfRun };
	};

	test("of both Methods carries each one's summary in its Series file and each one's points in its month file, labelled with its name and version, and its row each one's summary", () => {
		const file = json(tree, seriesPath(fixture.http));
		const month = json(tree, november(fixture.http));
		const seriesV1 = fixture.runsV1.derivations.find((d) => d.series.id === fixture.http) as RunsFile["derivations"][number];
		const requestsV1 = fixture.requests.derivations.find((d) => d.series.id === fixture.http) as RequestsFile["derivations"][number];
		for (const of of [file, month]) {
			expect(Object.keys(of.derivations)).toEqual(["runs_v1", "requests_v1"]);
			expect(of.derivations.runs_v1.method).toEqual({ name: "runs", version: 1 });
			expect(of.derivations.requests_v1.method).toEqual({ name: "requests", version: 1 });
		}
		expect(month.derivations.runs_v1.points.map(asDerived)).toEqual(seriesV1.points);
		expect(month.derivations.requests_v1.points.map(asDerived)).toEqual(requestsV1.points);
		expect(month.derivations.runs_v1.differed).toEqual(seriesV1.differed);
		// Fewer than 12 Runs: every point is among the newest, in the Series file too.
		expect(file.derivations.runs_v1.newest_points).toEqual(month.derivations.runs_v1.points);
		expect(file.derivations.requests_v1.newest_points).toEqual(month.derivations.requests_v1.points);
		expect(file.derivations.runs_v1.percentiles).toEqual({ time_per_repetition_ns: summary(seriesV1.percentiles.time_per_repetition_ns), bytes_per_second: summary(seriesV1.percentiles.bytes_per_second) });
		expect(file.derivations.runs_v1.sections).toEqual(seriesV1.sections);
		expect(file.derivations.runs_v1.groups.map((group: Json) => [group.id, group.facts])).toEqual(seriesV1.groups.map((group) => [group.id, group.facts]));
		for (const key of ["recorded", "pool"] as const) expect(file.derivations.requests_v1[key]).toEqual(requestsV1[key]);
		// What each group's figures rest on, counted as its Method counts: the Run that exited 4 is counted by requests v1, not by runs v1.
		const restsOn = { oldest_run_started_at: "2026-11-12T22:20:00.000000000Z", newest_run_started_at: "2026-11-13T04:20:00.000000000Z" };
		expect(file.derivations.requests_v1.groups).toEqual(requestsV1.groups.map((group) => ({ id: group.id, facts: group.facts, counted_runs: 2, failed_runs: 0, ...restsOn, pool: group.pool })));
		expect(file.derivations.runs_v1.groups.map((group: Json) => [group.counted_runs, group.failed_runs, group.oldest_run_started_at, group.newest_run_started_at])).toEqual([[1, 1, restsOn.oldest_run_started_at, restsOn.newest_run_started_at]]);
		expect(file.derivations.requests_v1.definitions).toEqual(fixture.requests.definitions);
		expect(file.derivations.runs_v1.definitions).toEqual(fixture.runsV1.definitions);
		// The second Run exited 4 with one timed-out request: runs v1 does not count it, requests v1 does.
		expect(month.derivations.runs_v1.points.map((point: Json) => point.counted)).toEqual([true, false]);
		expect(month.derivations.requests_v1.points.map((point: Json) => point.counted)).toEqual([true, true]);
		expect([file.derivations.runs_v1.counted_runs, file.derivations.runs_v1.failed_runs]).toEqual([1, 1]);
		expect([file.derivations.requests_v1.counted_runs, file.derivations.requests_v1.failed_runs]).toEqual([2, 0]);

		const row = json(tree, "v1/series.json").series.find((r: Json) => r.id === fixture.http);
		expect(row.derivations.runs_v1).toEqual({
			method: { name: "runs", version: 1 },
			counted_runs: 1,
			failed_runs: 1,
			groups: 1,
			percentiles: {
				time_per_repetition_ns: { count: 1, p5: seriesV1.percentiles.time_per_repetition_ns?.p5, p50: seriesV1.percentiles.time_per_repetition_ns?.p50, p95: seriesV1.percentiles.time_per_repetition_ns?.p95 },
				bytes_per_second: null,
			},
		});
		const { histogram: _histogram, ...total } = requestsV1.pool.phases.total as Json;
		expect(row.derivations.requests_v1.method).toEqual({ name: "requests", version: 1 });
		expect(row.derivations.requests_v1.counted_runs).toBe(2);
		expect(row.derivations.requests_v1.pool).toMatchObject({ runs: 2, requests: requestsV1.pool.requests, failed: 1 });
		expect(row.derivations.requests_v1.pool.phases.total).toEqual(total);
		// A Series of runs v1 alone has no requests_v1, in its row or its file.
		expect(Object.keys(json(tree, seriesPath(fixture.memory)).derivations)).toEqual(["runs_v1"]);
		expect(Object.keys(json(tree, "v1/series.json").series.find((r: Json) => r.id === fixture.memory).derivations)).toEqual(["runs_v1"]);
	});

	test("split into groups shows its groups, their facts and figures, and what differed, as the Derivation has them; a group's Runs are its points", () => {
		const file = json(tree, seriesPath(fixture.memory));
		const month = json(tree, november(fixture.memory));
		const derivation = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		expect(file.derivations.runs_v1.groups.map((group: Json) => group.id)).toEqual(["A", "B"]);
		// Each group with what its percentiles rest on: its Runs, counted and not, and the starts of its oldest and newest, from its points.
		const restsOn: Record<string, Json> = {
			A: { counted_runs: 2, failed_runs: 1, oldest_run_started_at: "2026-11-12T04:12:00.000000000Z", newest_run_started_at: "2026-11-15T04:12:00.000000000Z" },
			B: { counted_runs: 1, failed_runs: 0, oldest_run_started_at: "2026-11-14T04:12:00.000000000Z", newest_run_started_at: "2026-11-14T04:12:00.000000000Z" },
		};
		expect(file.derivations.runs_v1.groups).toEqual(
			derivation.groups.map((group) => ({
				id: group.id,
				facts: group.facts,
				...restsOn[group.id],
				percentiles: { time_per_repetition_ns: summary(group.percentiles.time_per_repetition_ns as unknown as Json), bytes_per_second: summary(group.percentiles.bytes_per_second as unknown as Json) },
			})),
		);
		// And they are what the Derivation's own lists hold: a group's count of Runs is its list's length; its oldest and newest, its first and last Run's start.
		const startOf = new Map(derivation.points.map((point) => [point.run, point.started_at] as const));
		for (const group of derivation.groups) {
			const shown = file.derivations.runs_v1.groups.find((one: Json) => one.id === group.id);
			expect([group.id, shown.counted_runs + shown.failed_runs, shown.oldest_run_started_at, shown.newest_run_started_at]).toEqual([group.id, group.runs.length, startOf.get(group.runs[0] as string), startOf.get(group.runs.at(-1) as string)]);
		}
		// The Series' boots: the distinct boots its points name, in its file and its row.
		const boots = new Set(derivation.points.map((point) => point.boot)).size;
		expect(boots).toBeGreaterThan(1);
		expect(file.boots).toBe(boots);
		expect(json(tree, "v1/series.json").series.find((r: Json) => r.id === fixture.memory).boots).toBe(boots);
		// What the file leaves out, each group's Runs, is the month file's points of its letter.
		for (const group of derivation.groups) expect(month.derivations.runs_v1.points.filter((point: Json) => point.group === group.id).map((point: Json) => point.run)).toEqual(group.runs);
		const split = month.derivations.runs_v1.differed.find((entry: Json) => entry.facts.includes("cpuid"));
		expect(split).toBeDefined();
		expect(split.sections.find((section: Json) => section.section === "cpuid").effect).toBe("splits");
		expect(month.derivations.runs_v1.differed).toEqual(derivation.differed);
		expect(file.derivations.runs_v1.differed).toBeUndefined();
		const row = json(tree, "v1/series.json").series.find((r: Json) => r.id === fixture.memory);
		expect(row.derivations.runs_v1.groups).toBe(2);
		expect(row.runs).toBe(4);
		expect(row.oldest_run_started_at).toBe("2026-11-12T04:12:00.000000000Z");
		expect(row.newest_run_started_at).toBe("2026-11-15T04:12:00.000000000Z");
	});

	test("shows a failed Run's point with why and its evidence, counts it as failed, and leaves it out of every percentile", () => {
		const month = json(tree, november(fixture.memory));
		const derivation = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		const failed = month.derivations.runs_v1.points.filter((point: Json) => !point.counted);
		expect(failed.length).toBe(1);
		expect(failed[0].failure).toEqual(expect.any(String));
		expect(failed[0].samples).toEqual([]);
		expect(failed[0].evidence).toBe(`${DEFAULT_BASE}/${failed[0].path}`);
		// The Runs behind the percentiles, which the tree leaves out, are the counted points.
		expect(derivation.percentiles.time_per_repetition_ns?.runs).not.toContain(failed[0].run);
		expect(derivation.percentiles.time_per_repetition_ns?.runs).toEqual(month.derivations.runs_v1.points.filter((point: Json) => point.counted).map((point: Json) => point.run));
		expect(json(tree, seriesPath(fixture.memory)).derivations.runs_v1.percentiles.time_per_repetition_ns.runs).toBeUndefined();
		const row = json(tree, "v1/series.json").series.find((r: Json) => r.id === fixture.memory);
		expect([row.derivations.runs_v1.counted_runs, row.derivations.runs_v1.failed_runs]).toEqual([3, 1]);
		expect(row.derivations.runs_v1.percentiles.time_per_repetition_ns.count).toBe(3);
	});

	test("links each point's Run file with its sha256, and its boot's summary when the Runs repository holds one", () => {
		const file = json(tree, november(fixture.memory));
		const derivation = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		file.derivations.runs_v1.points.forEach((point: Json, i: number) => {
			expect(point.sha256).toBe(derivation.runs[i]?.sha256);
			expect(point.evidence).toBe(`${DEFAULT_BASE}/${derivation.runs[i]?.path}`);
		});
		expect(file.derivations.runs_v1.points.map((point: Json) => point.boot_summary)).toEqual([`${DEFAULT_BASE}/boots/2026/11/12/${FIRST_BOOT}.json`, null, null, null]);
	});

	test("writes every number exactly as the Derivation holds it", () => {
		const derivation = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		const fileText = text(tree, november(fixture.memory));
		for (const point of derivation.points) {
			if (point.time_per_repetition_ns !== null) expect(fileText).toContain(`"time_per_repetition_ns":${JSON.stringify(point.time_per_repetition_ns)}`);
			if (point.bytes_per_second !== null) expect(fileText).toContain(`"bytes_per_second":${JSON.stringify(point.bytes_per_second)}`);
		}
		const p50 = derivation.percentiles.bytes_per_second?.p50 as number;
		expect(text(tree, "v1/series.json")).toContain(`"p50":${JSON.stringify(p50)}`);
	});
});

describe("a benchmark's list of Series", () => {
	/** Each row of a list as it is written: its line without the indentation before it or the comma after it (the last row has none). */
	const rowLines = (path: string): string[] =>
		text(tree, path)
			.split("\n")
			.filter((line) => line.startsWith('    {"id":') && line.includes('","url":'))
			.map((line) => line.trim().replace(/,$/, ""));

	test("tells a reader, word for word in the table of contents, the schema benchmark, ADR-0030 and the README, that files of different updates can differ, and what to do", () => {
		const flat = (value: string): string => value.replace(/\s+/g, " ");
		const rule = flat(LIST_UPDATES);
		// Each file is whole; fetched together they can be of different updates, for the causes the month files' rule gives; and what a reader does.
		expect(rule).toContain("The table of contents, a benchmark's list, the list of every Series and a Series' file are each whole, but fetched together they can be of different updates of the files:");
		expect(rule).toContain("a cache may hold one of them from before another changed, and an update that stopped part way leaves them so until the next one.");
		expect(rule).toContain("Their counts and rows can then differ");
		expect(rule).toContain("where two of them differ, it fetches them again later");
		// Where a reader of benchmarks meets it: right after the promise of the same rows, which says when it holds.
		const index = json(tree, "v1/index.json");
		expect(index.benchmarks.about).toContain(`in files of one update, each row is the same, byte for byte, in the same order. ${LIST_UPDATES} `);
		expect(index.benchmarks.about.indexOf(LIST_UPDATES)).toBeLessThan(index.benchmarks.about.indexOf("Every benchmark whose name"));
		const schema = (name: string): Json => JSON.parse(readFileSync(join(ROOT, "schemas", "api", "v1", `${name}.schema.json`), "utf8"));
		expect(schema("benchmark").description).toContain(`and in files of one update the same, value for value and byte for byte, in the same order;`);
		expect(schema("benchmark").description).toContain(LIST_UPDATES);
		expect(schema("series-list").description).toContain("byte for byte as they are here when both files are of one update");
		// No published words promise the same rows without saying when.
		for (const name of ["index", "series-list", "benchmark"]) expect([name, JSON.stringify(schema(name))]).not.toEqual([name, expect.stringMatching(/value for value and byte for byte, in the same order, by the same definition|byte for byte as they are here, so/)]);
		expect(flat(readFileSync(join(ROOT, "docs", "adr", "0030-the-data-api-is-static-files-cut-from-the-derivations.md"), "utf8"))).toContain(rule);
		expect(flat(readFileSync(join(ROOT, "docs", "operations.md"), "utf8"))).toContain(rule);
	});

	test("holds its benchmark's rows of the list, each row byte for byte the list's and in its order, under the list's head; the table of contents gives each with its counts, and a row's name reaches its list at the template's address", () => {
		const index = json(tree, "v1/index.json");
		const list = json(tree, "v1/series.json");
		expect(index.benchmarks.schema_url).toBe(`${DEFAULT_BASE}/v1/schemas/benchmark.schema.json`);
		expect(index.benchmarks.about).toBe(BENCHMARKS);
		expect(index.benchmarks.benchmark_file_url_template).toBe(`${DEFAULT_BASE}/v1/benchmarks/{benchmark}.json`);
		expect([index.benchmarks.count, index.benchmarks.unlisted, index.benchmarks.left_out]).toEqual([3, 0, 0]);
		// Each row's benchmark, at the template's address, is a list of the tree: a reader holding a name reaches its list.
		for (const row of list.series) expect(tree.has(index.benchmarks.benchmark_file_url_template.replace("{benchmark}", row.benchmark).slice(`${DEFAULT_BASE}/`.length))).toBe(true);
		// No Series file links its benchmark's list: a link to a file of a later phase could be left hanging by an upload that stopped.
		for (const row of list.series) expect(Object.keys(json(tree, seriesPath(row.id)))).not.toContain("benchmark_url");
		expect(index.benchmarks.list.map((entry: Json) => entry.name)).toEqual(["http_get", "memory_read", "syscall"]);
		const allLines = rowLines("v1/series.json");
		let rows = 0;
		for (const entry of index.benchmarks.list) {
			const path = benchmarkPath(entry.name);
			expect(entry.url).toBe(`${DEFAULT_BASE}/${path}`);
			const file = json(tree, path);
			const ofList = list.series.filter((row: Json) => row.benchmark === entry.name);
			const newest = ofList.map((row: Json) => row.newest_run_started_at).sort().at(-1);
			const { series: _rows, ...head } = file;
			expect(head).toEqual({
				schema: "ledgermath.api.benchmark/1",
				schema_url: `${DEFAULT_BASE}/v1/schemas/benchmark.schema.json`,
				index: `${DEFAULT_BASE}/v1/index.json`,
				url: entry.url,
				benchmark: entry.name,
				count: ofList.length,
				left_out: 0,
				newest_run_started_at: newest,
			});
			expect(file.series).toEqual(ofList);
			// Each row byte for byte the list's row: one definition of a row. (A file's last row has no comma after it, so its line may differ by one byte.)
			expect(rowLines(path)).toEqual(allLines.filter((line) => JSON.parse(line).benchmark === entry.name));
			expect(entry).toEqual({ name: entry.name, url: entry.url, series: ofList.length, runs: ofList.reduce((total: number, row: Json) => total + row.runs, 0), newest_run_started_at: newest });
			rows += file.series.length;
		}
		expect(rows).toBe(list.series.length);
		// A row's bytes, written as JSON with no white space, are its line's: whatever the order of its members.
		for (const [i, row] of list.series.entries()) expect(new TextEncoder().encode(JSON.stringify(reversedKeys(row))).length).toBe(new TextEncoder().encode(allLines[i] as string).length);
	});

	test("from the table of contents, a reader reaches any Series' figures in two requests, neither over its ceiling; with its id alone, in one", () => {
		const index = json(tree, "v1/index.json");
		const ceiling = (path: string): number => (CEILINGS.find((one) => one.path.test(path)) as (typeof CEILINGS)[number]).bytes;
		const pathOf = (url: string): string => url.slice(`${DEFAULT_BASE}/`.length);
		let reached = 0;
		for (const row of json(tree, "v1/series.json").series) {
			// First request: the benchmark's list, found by name in the table of contents.
			const entry = index.benchmarks.list.find((one: Json) => one.name === row.benchmark);
			const first = pathOf(entry.url);
			expect((tree.get(first) as Uint8Array).length).toBeLessThanOrEqual(ceiling(first));
			const listed = json(tree, first).series.find((one: Json) => one.id === row.id);
			expect(listed.derivations.runs_v1.percentiles).toEqual(row.derivations.runs_v1.percentiles);
			// Second request: the Series' file, at the row's url, with every figure.
			const second = pathOf(listed.url);
			expect((tree.get(second) as Uint8Array).length).toBeLessThanOrEqual(ceiling(second));
			const file = json(tree, second);
			expect([file.id, Object.keys(file.derivations)]).toEqual([row.id, Object.keys(row.derivations)]);
			expect(file.derivations.runs_v1.groups.length).toBe(row.derivations.runs_v1.groups);
			// With its id alone: the template, one request.
			expect(pathOf(index.series.series_file_url_template.replace("{id}", row.id))).toBe(second);
			reached++;
		}
		expect(reached).toBe(3);
		expect(ceiling(benchmarkPath("memory_read"))).toBe(1_024_000);
	});

	test("leaves out, and counts, a Series of a benchmark whose name the address does not take, or whose row is too long; neither stops the build or the check, and every Series keeps its row and its file", () => {
		const encoder = new TextEncoder();
		const memoryLine = rowLines("v1/series.json").find((line) => JSON.parse(line).id === fixture.memory) as string;
		const base = encoder.encode(memoryLine).length;
		/** The fixture's sources with runs v1's Derivations changed, the tree built from them, and what the check says of it. */
		const built = (change: (series: RunsFile) => void) => {
			const sources = sourcesOf(fixture);
			change(sources.runsV1);
			const changed = buildApi(sources);
			const problems = checkApi({ tree: writeTree(changed), runs: fixture.runs, base: DEFAULT_BASE, runsV1: sources.runsV1, requests: sources.requests }).problems;
			return { changed, problems, index: json(changed, "v1/index.json") };
		};
		const of = (series: RunsFile, id: string) => (series.derivations.find((d) => d.series.id === id) as RunsFile["derivations"][number]).series;
		/** Changes a Series' key, and its id with it, as LedgerMath makes an id from a key (the build refuses any other id): the new id. */
		const rekey = (series: RunsFile, id: string, change: (key: RunsFile["derivations"][number]["series"]) => void): string => {
			const found = of(series, id);
			change(found);
			found.id = seriesId(found);
			return found.id;
		};
		const longest = `s${"y".repeat(63)}`;
		// A name of 64 characters is taken; one of 65, or one in upper case (which the Run schema would refuse), is not.
		for (const [name, listed] of [
			[longest, true],
			[`${longest}s`, false],
			["Syscall", false],
			["sys-call", false],
		] as const) {
			let id = "";
			const { changed, problems, index } = built((series) => (id = rekey(series, fixture.syscall, (key) => (key.benchmark = name))));
			expect([name, problems]).toEqual([name, []]);
			expect([name, index.benchmarks.left_out, changed.has(benchmarkPath(name))]).toEqual([name, listed ? 0 : 1, listed]);
			expect(index.benchmarks.list.map((entry: Json) => entry.name)).toEqual(listed ? ["http_get", "memory_read", name].sort() : ["http_get", "memory_read"]);
			expect(json(changed, "v1/series.json").series.some((row: Json) => row.id === id && row.benchmark === name)).toBe(true);
			expect(changed.has(seriesPath(id))).toBe(true);
			// Every link the table of contents gives is to a shape the edge serves.
			for (const entry of index.benchmarks.list) expect([entry.url, isServedKey(entry.url.slice(`${DEFAULT_BASE}/`.length))]).toEqual([entry.url, true]);
		}
		// A row of exactly ROW_BYTES is listed; one byte more, and it is in the list alone, counted in its benchmark's list.
		const padding = ROW_BYTES - base - ',"pad":""'.length;
		for (const [extra, listed] of [
			[0, true],
			[1, false],
		] as const) {
			let id = "";
			const { changed, problems, index } = built((series) => (id = rekey(series, fixture.memory, (key) => (key.params.pad = "x".repeat(padding + extra)))));
			expect([extra, problems]).toEqual([extra, []]);
			const row = json(changed, "v1/series.json").series.find((one: Json) => one.id === id);
			expect(encoder.encode(JSON.stringify(row)).length).toBe(ROW_BYTES + extra);
			const file = json(changed, benchmarkPath("memory_read"));
			expect([file.count, file.left_out, file.newest_run_started_at === null]).toEqual(listed ? [1, 0, false] : [0, 1, true]);
			expect(index.benchmarks.left_out).toBe(listed ? 0 : 1);
			expect(index.benchmarks.list.find((entry: Json) => entry.name === "memory_read")).toEqual({
				name: "memory_read",
				url: `${DEFAULT_BASE}/${benchmarkPath("memory_read")}`,
				series: listed ? 1 : 0,
				runs: listed ? 4 : 0,
				newest_run_started_at: listed ? "2026-11-15T04:12:00.000000000Z" : null,
			});
			expect(changed.has(seriesPath(id))).toBe(true);
		}
	});
});

describe("Run files that could not be read", () => {
	test("are listed once, at the top of the list, with why and their evidence, beside how many were read: decided before any Method runs, under no Method", () => {
		const list = json(tree, "v1/series.json");
		expect(list.unreadable.map((run: Json) => run.path)).toEqual([fixture.unreadable]);
		expect(list.unreadable[0].reason).toEqual(expect.any(String));
		expect(list.unreadable[0].evidence).toBe(`${DEFAULT_BASE}/${fixture.unreadable}`);
		expect(list.runs_read).toBe(fixture.runsV1.runs_read);
		expect(list.runs_read).toBe(fixture.requests.runs_read);
		for (const key of ["runs_v1", "requests_v1"]) expect([key, Object.keys(list.methods[key]).filter((name) => name === "unreadable" || name === "runs_read")]).toEqual([key, []]);
		// And what a Series is, beside them: LedgerMath's words, the same as the table of contents gives.
		expect(list.definition).toEqual(SERIES_DEFINITION);
		expect(Object.keys(list).slice(0, 10)).toEqual(["schema", "schema_url", "index", "url", "count", "newest_run_started_at", "definition", "runs_read", "unreadable", "methods"]);
	});
});

describe("a Series is LedgerMath's own, whatever Methods derive it", () => {
	test("one requests v1 alone derives is in the tree, with that Method alone, and passes the check", () => {
		const alone = sourcesOf(fixture);
		alone.runsV1.derivations = alone.runsV1.derivations.filter((d) => d.series.id !== fixture.http);
		const built = buildApi(alone);
		for (const path of [seriesPath(fixture.http), monthPath(fixture.http, NOVEMBER)]) expect([path, Object.keys(json(built, path).derivations)]).toEqual([path, ["requests_v1"]]);
		const row = json(built, "v1/series.json").series.find((one: Json) => one.id === fixture.http);
		expect(Object.keys(row.derivations)).toEqual(["requests_v1"]);
		expect(row.target).toEqual({ provider: "aws", instance_type: "c6i.8xlarge", availability_zone_id: "use2-az3" });
		expect(row.service).toBe("s3_fixtures");
		expect(checkApi({ tree: writeTree(built), runs: fixture.runs, base: DEFAULT_BASE, runsV1: alone.runsV1, requests: alone.requests }).problems).toEqual([]);
	});

	test("every row, Series file and month file gives the Series' key, target and service in place of instance type and zone ID, and its id is its key's", () => {
		const list = json(tree, "v1/series.json");
		for (const row of list.series) {
			const file = json(tree, seriesPath(row.id));
			const month = json(tree, file.months[0].url.slice(`${DEFAULT_BASE}/`.length));
			for (const one of [row, file, month]) {
				expect(Object.keys(one)).toEqual(expect.arrayContaining(["benchmark", "params", "build", "target", "service"]));
				expect(Object.keys(one)).not.toContain("instance_type");
				expect(Object.keys(one)).not.toContain("availability_zone_id");
				expect(seriesId({ benchmark: one.benchmark, params: one.params, build: one.build, target: one.target, service: one.service })).toBe(row.id);
			}
		}
	});
});

describe("the build refuses Derivations that do not hold together", () => {
	test("two Methods citing different Runs for one Series, or giving its points other starts, an id that is not one or not its key's, a key of no target, Methods that read different Run files, docs that are no https address", () => {
		const differ = sourcesOf(fixture);
		(differ.requests.derivations[0] as Json).runs = (differ.requests.derivations[0] as Json).runs.slice(1);
		expect(() => buildApi(differ)).toThrow("cite different Runs");
		const later = sourcesOf(fixture);
		((later.requests.derivations[0] as Json).points[0] as Json).started_at = "2026-11-12T22:20:00.000000001Z";
		expect(() => buildApi(later)).toThrow(`runs v1 and requests v1 give Series ${fixture.http} points of other starts or boots`);
		const unsafe = sourcesOf(fixture);
		(unsafe.runsV1.derivations[0] as Json).series.id = "../../etc";
		expect(() => buildApi(unsafe)).toThrow("not 12 hex digits");
		// A key changed, its id not: the id is not the key's, so no Method may name the Series so.
		const misnamed = sourcesOf(fixture);
		const memory = misnamed.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		memory.series.service = "s3_fixtures";
		expect(() => buildApi(misnamed)).toThrow(`runs v1 has Series ${fixture.memory}, whose key makes the id ${seriesId(memory.series)}`);
		// Derivations written before the Series was LedgerMath's own: instance_type and availability_zone_id, no target or service.
		const older = sourcesOf(fixture);
		const { target: _target, service: _service, ...rest } = (older.runsV1.derivations[0] as RunsFile["derivations"][number]).series;
		(older.runsV1.derivations[0] as Json).series = { ...rest, instance_type: "c6i.8xlarge", availability_zone_id: "use2-az3" };
		expect(() => buildApi(older)).toThrow("has no target and service");
		const reading = sourcesOf(fixture);
		reading.requests.runs_read += 1;
		expect(() => buildApi(reading)).toThrow("the Methods are given the same Runs, and which can be read is decided before any of them runs");
		for (const docs of ["https://", "http://example.test/docs", "https://example.test/a b"]) expect(() => buildApi({ ...sourcesOf(fixture), docs })).toThrow("is not an address for the docs");
	});
});

describe("the check fails loudly", () => {
	/** The checkout a broken copy is checked against: a copy of the fixture's, made anew for each check. */
	let runs = "";
	/** A copy of the good tree and of the checkout, changed by `change`, checked. */
	function check(change: (tree: string, runs: string) => void, options: { series?: RunsFile; base?: string } = {}): string[] {
		const copy = mkdtempSync(join(tmpdir(), "api-broken-"));
		cpSync(directory, copy, { recursive: true });
		runs = mkdtempSync(join(tmpdir(), "api-broken-runs-"));
		cpSync(fixture.runs, runs, { recursive: true });
		change(copy, runs);
		return checkApi({ tree: copy, runs, base: options.base ?? DEFAULT_BASE, runsV1: options.series ?? fixture.runsV1, requests: fixture.requests }).problems;
	}
	/** A file of a copy changed by `change`, written as the build writes it (writerForm()), so a test of a rule sees only that rule's problems. */
	const edit = (path: string, change: (value: Json) => void) => (copy: string) => {
		const value = JSON.parse(readFileSync(join(copy, path), "utf8"));
		change(value);
		writeFileSync(join(copy, path), writerForm(path, value));
		keepEntry(copy, path);
	};
	/**
	 * A changed month file's entry in its Series file made to give its new
	 * sha256 and size, so that a test of another rule sees only that rule's
	 * problems (tests/api-months.test.ts tests the entry itself).
	 */
	const keepEntry = (copy: string, path: string): void => {
		const month = /^v1\/series\/([^/]+)\/([^/]+)\.json$/.exec(path);
		if (month === null) return;
		const at = join(copy, seriesPath(month[1] as string));
		const series = JSON.parse(readFileSync(at, "utf8"));
		const entry = (series.months as Json[]).find((one) => one.month === month[2]) as Json;
		const bytes = readFileSync(join(copy, path));
		entry.sha256 = createHash("sha256").update(bytes).digest("hex");
		entry.bytes = bytes.length;
		writeFileSync(at, writerForm(seriesPath(month[1] as string), series));
	};

	test("when a file does not match its schema: a field the schema does not describe, or one of the wrong type", () => {
		const extra = check(edit(november(fixture.memory), (file) => (file.derivations.runs_v1.points[0].colour = "red")));
		const run = json(tree, november(fixture.memory)).derivations.runs_v1.points[0].run;
		expect(extra).toEqual([
			expect.stringContaining(`${november(fixture.memory)} does not match v1/schemas/series-month.schema.json: /derivations/runs_v1/points/0 must NOT have additional properties: colour`),
			`${november(fixture.memory)}: runs_v1: point 0: /colour is "red", where nothing is expected, as runs v1's Derivation of Series ${fixture.memory} holds it for ${NOVEMBER}`,
			`${seriesPath(fixture.memory)}: runs_v1: newest_points/0, Run ${run}, is not its point in the month file of ${NOVEMBER}: /colour is absent, not "red"`,
		]);
		const newest = check(edit(seriesPath(fixture.memory), (file) => (file.derivations.runs_v1.newest_points[0].colour = "red")));
		expect(newest[0]).toContain(`${seriesPath(fixture.memory)} does not match v1/schemas/series.schema.json: /derivations/runs_v1/newest_points/0 must NOT have additional properties: colour`);
		const wrong = check(edit("v1/series.json", (list) => (list.series[0].runs = "four")));
		expect(wrong[0]).toContain("v1/series.json does not match v1/schemas/series-list.schema.json: /series/0/runs must be integer");
		expect(wrong[1]).toMatch(/^v1\/series\.json: the row of Series [0-9a-f]{12} differs from its file v1\/series\/[0-9a-f]{12}\.json: \/runs is "four", not [0-9]+$/);
		expect(wrong.length).toBe(2);
		const index = check(edit("v1/index.json", (value) => delete value.prices));
		expect(index[0]).toContain("v1/index.json does not match v1/schemas/index.schema.json: / must have required property 'prices'");
		expect(index.filter((problem) => problem.startsWith("v1/index.json: prices: /")).map((problem) => problem.split(" ")[2])).toEqual(["/schema_url", "/files", "/newest"]);
	});

	test("when a file is not strict JSON: a member twice in one object, a byte that is not UTF-8, a byte-order mark", () => {
		const count = check((copy) => {
			const path = join(copy, "v1/series.json");
			const value = readFileSync(path, "utf8");
			const [line] = value.match(/^  "count": [0-9]+,$/m) ?? [];
			expect(line).toBeDefined();
			writeFileSync(path, value.replace(line as string, `  "count": 999,\n${line}`));
		});
		expect(count).toEqual(['v1/series.json is not strict JSON: the object at / holds the member "count" twice']);
		const nested = check((copy) => {
			const path = join(copy, november(fixture.memory));
			writeFileSync(path, readFileSync(path, "utf8").replace('{"run":', '{"run":"x","\\u0072un":'));
			keepEntry(copy, november(fixture.memory));
		});
		expect(nested).toEqual([`${november(fixture.memory)} is not strict JSON: the object at /derivations/runs_v1/points/0 holds the member "run" twice`]);
		// A number a double does not hold exactly: a reader's parse would change it.
		const digits = check((copy) => {
			const path = join(copy, november(fixture.memory));
			writeFileSync(path, readFileSync(path, "utf8").replace('"sample":1,', '"sample":9007199254740993,'));
			keepEntry(copy, november(fixture.memory));
		});
		expect(digits).toEqual([
			`${november(fixture.memory)} is not strict JSON: the number at /derivations/runs_v1/points/0/samples/0/sample is 9007199254740993, which a double does not hold exactly: it would be written 9007199254740992, another value`,
		]);
		const byte = check((copy) => {
			const path = join(copy, "v1/index.json");
			const value = readFileSync(path);
			const at = value.indexOf('"about": "') + 12;
			writeFileSync(path, Buffer.concat([value.subarray(0, at), Buffer.from([0xff]), value.subarray(at)]));
		});
		expect(byte).toEqual([expect.stringMatching(/^v1\/index\.json is not strict JSON: it is not UTF-8: byte [0-9]+ is 0xff$/)]);
		const mark = check((copy) => {
			const path = join(copy, seriesPath(fixture.syscall));
			writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(path)]));
		});
		expect(mark).toEqual([`${seriesPath(fixture.syscall)} is not strict JSON: it begins with a byte-order mark`]);
	});

	test("when the docs are not an absolute https address with a host", () => {
		for (const docs of ["https://", "https:///README.md", "http://example.test/docs", "https://user@example.test/docs", "example.test/docs"]) {
			const problems = check(edit("v1/index.json", (value) => (value.docs = docs)));
			expect(problems).toContain(`v1/index.json: docs is ${JSON.stringify(docs)}, not an absolute https address with a host`);
			expect(problems).toContain('v1/index.json does not match v1/schemas/index.schema.json: /docs must match pattern "' + JSON.parse(readFileSync(join(ROOT, "schemas/api/v1/index.schema.json"), "utf8")).properties.docs.pattern + '"');
		}
		expect(check(edit("v1/index.json", (value) => (value.docs = "https://Example.test:8443/a/b?c=d#e")))).toEqual([]);
	});

	test("when a link in the list or the table of contents names a file the tree lacks", () => {
		const series = check((copy) => rmSync(join(copy, seriesPath(fixture.syscall))));
		expect(series).toContain(`${seriesPath(fixture.syscall)} is missing: Series ${fixture.syscall} of runs v1 has no file in the tree`);
		// Its month file, read first, links it back; and nothing leads to the month file now.
		expect(series).toContain(`${november(fixture.syscall)} links ${DEFAULT_BASE}/${seriesPath(fixture.syscall)}, which is not a file of the tree`);
		expect(series).toContain(`${november(fixture.syscall)} is in the tree, but no link leads to it from v1/index.json`);
		const price = check((copy) => rmSync(join(copy, "v1/prices/2026-11-11.json")));
		expect(price).toContain(`v1/index.json links ${DEFAULT_BASE}/v1/prices/2026-11-11.json, which is not a file of the tree`);
		const schema = check(edit("v1/index.json", (value) => (value.schemas[0].url = `${DEFAULT_BASE}/v1/schemas/nothing.schema.json`)));
		expect(schema).toEqual([
			`v1/index.json: /schemas/0/url is "${DEFAULT_BASE}/v1/schemas/nothing.schema.json", not "${DEFAULT_BASE}/v1/schemas/index.schema.json", as the tree and the Derivations make it`,
			`v1/index.json links ${DEFAULT_BASE}/v1/schemas/nothing.schema.json, which is not a file of the tree`,
			"v1/schemas/index.schema.json is a schema, but v1/index.json does not list it",
		]);
	});

	test("when a Series of the Derivations is missing from the tree, or the tree holds one the Derivations lack", () => {
		const noRow = check(edit("v1/series.json", (list) => (list.series = list.series.filter((row: Json) => row.id !== fixture.memory))));
		expect(noRow).toContain(`v1/series.json has no row for Series ${fixture.memory} of runs v1`);
		const stray = check((copy) => writeFileSync(join(copy, seriesPath("ffffffffffff")), readFileSync(join(copy, seriesPath(fixture.memory)))));
		expect(stray).toContain(`${seriesPath("ffffffffffff")} is in the tree, but Series ffffffffffff is in neither file of Derivations`);
		const fewer = structuredClone(fixture.runsV1);
		fewer.derivations = fewer.derivations.filter((d) => d.series.id !== fixture.syscall);
		const gone = check(() => {}, { series: fewer });
		expect(gone).toContain(`${seriesPath(fixture.syscall)} is in the tree, but Series ${fixture.syscall} is in neither file of Derivations`);
		expect(gone).toContain(`v1/series.json has a row for Series ${fixture.syscall}, which is in neither file of Derivations`);
		const unexpected = check((copy) => writeFileSync(join(copy, "v1/latest.json"), "{}\n"));
		expect(unexpected).toEqual([
			"v1/latest.json is in the tree, but is no file the tree should hold",
			"v1/latest.json is of no kind of file a schema listed in v1/index.json describes",
			"v1/latest.json is in the tree, but no link leads to it from v1/index.json",
		]);
	});

	test("when an evidence link names a Run file that is not in the Runs repository checkout, or one with other bytes", () => {
		const derivation = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		const first = derivation.runs[0] as RunsFile["derivations"][number]["runs"][number];
		const missing = check((_copy, checkout) => rmSync(join(checkout, first.path)));
		expect(missing).toContain(`${november(fixture.memory)}: runs_v1's point ${first.id}: evidence ${DEFAULT_BASE}/${first.path} names a Run file that is not in the Runs repository checkout ${runs}`);
		expect(missing).toContain(`${seriesPath(fixture.memory)}: runs_v1: newest_points's point ${first.id}: evidence ${DEFAULT_BASE}/${first.path} names a Run file that is not in the Runs repository checkout ${runs}`);
		const changed = check((_copy, checkout) => writeFileSync(join(checkout, first.path), `${readFileSync(join(checkout, first.path), "utf8")} `));
		expect(changed).toEqual([
			expect.stringContaining(`${november(fixture.memory)}: runs_v1's point ${first.id}: the Run file ${first.path} in the checkout has sha256`),
			expect.stringContaining(`${seriesPath(fixture.memory)}: runs_v1: newest_points's point ${first.id}: the Run file ${first.path} in the checkout has sha256`),
		]);
		const unreadable = check((_copy, checkout) => rmSync(join(checkout, fixture.unreadable)));
		expect(unreadable).toContain(`v1/series.json: the unreadable Run not-a-run: evidence ${DEFAULT_BASE}/${fixture.unreadable} names a Run file that is not in the Runs repository checkout ${runs}`);
		// Every point of the first day's boot links its summary, and the table of contents' two rounds of boots that one and the summary of a boot
		// that left no Run; once all are gone, each point says so, the rounds and the summary left out are what the checkout no longer makes, and
		// each link is reported once, from the table of contents, read first.
		const boot = check((_copy, checkout) => rmSync(join(checkout, "boots"), { recursive: true }));
		const summary = `${DEFAULT_BASE}/boots/2026/11/12/${FIRST_BOOT}.json`;
		const empty = `${DEFAULT_BASE}/boots/2026/11/13/${EMPTY_BOOT}.json`;
		const firstDay = (id: string, key: string) =>
			(json(tree, november(id)).derivations[key].points as Json[])
				.filter((point) => point.boot_summary === summary)
				.flatMap((point) => [
					`${november(id)}: ${key}'s point ${point.run}: boot_summary is ${summary}, but the checkout ${runs} holds no summary of boot ${FIRST_BOOT}`,
					`${seriesPath(id)}: ${key}: newest_points's point ${point.run}: boot_summary is ${summary}, but the checkout ${runs} holds no summary of boot ${FIRST_BOOT}`,
				]);
		expect(boot.filter((problem) => problem.includes(" links "))).toEqual([
			`v1/index.json links ${empty}, which is not a file of the Runs repository checkout ${runs}`,
			`v1/index.json links ${summary}, which is not a file of the Runs repository checkout ${runs}`,
		]);
		expect(boot.filter((problem) => !problem.includes(" links ")).sort()).toEqual(
			[
				"v1/index.json: /recent_rounds/rounds has 2 items, not 0, as the boot summaries of the checkout and the Derivations make it",
				"v1/index.json: /recent_rounds/left_out/count is 1, not 0, as the boot summaries of the checkout and the Derivations make it",
				...firstDay(fixture.memory, "runs_v1"),
				...firstDay(fixture.syscall, "runs_v1"),
				...firstDay(fixture.http, "runs_v1"),
				...firstDay(fixture.http, "requests_v1"),
			].sort(),
		);
	});

	test("when a price file is not the checkout's, byte for byte, or the tree was built for another base", () => {
		const price = check((copy) => writeFileSync(join(copy, "v1/prices/2026-11-12.json"), `${readFileSync(join(copy, "v1/prices/2026-11-12.json"), "utf8")}\n`));
		expect(price).toEqual(["v1/prices/2026-11-12.json is not byte for byte prices/2026/11/12/aws.json of the checkout"]);
		const base = check(() => {}, { base: "https://staging.example.test" });
		expect(base).toEqual([`v1/index.json says its address is ${DEFAULT_BASE}/v1/index.json, not https://staging.example.test/v1/index.json: the tree was built for another base`, ...base.slice(1)]);
		expect(base.length).toBeGreaterThan(1);
	});

	test("when economics v1's price_files entry omits sha256, checkApi refuses it", async () => {
		const methods = await makeMethodsFixture();
		const built = writeTree(
			buildApi({
				base: DEFAULT_BASE,
				docs: "https://example.test/docs",
				runsV1: methods.runsV1,
				requests: methods.requests,
				ops: methods.ops,
				requestsV2: methods.requestsV2,
				economics: methods.economics,
				findings: methods.findings,
				prices: readPriceFiles(methods.runs),
				boots: readBootSummaries(methods.runs),
				bootFiles: readBootFiles(methods.runs),
				schemas: readApiSchemas(),
			}),
		);
		const missingHash = structuredClone(methods.economics);
		const first = missingHash.price_files[0] as Json;
		delete first.sha256;
		const problems = checkApi({
			tree: built,
			runs: methods.runs,
			base: DEFAULT_BASE,
			runsV1: methods.runsV1,
			requests: methods.requests,
			ops: methods.ops,
			requestsV2: methods.requestsV2,
			economics: missingHash,
			findings: methods.findings,
		}).problems;
		expect(problems).toEqual([
			expect.stringMatching(/^v1\/prices\/2026-11-11\.json has sha256 sha256:[0-9a-f]{64}, but economics v1 read prices\/2026\/11\/11\/aws\.json as absent: the prices its figures cite may not be the prices the tree serves$/),
		]);
	});

	test("when a point cites another Run's evidence: the Run file at its path is another Run's, of another boot", () => {
		const file = json(tree, november(fixture.memory));
		const [a, b] = file.derivations.runs_v1.points as Json[];
		if (a === undefined || b === undefined) throw new Error("the memory_read Series has fewer than two points");
		// Point A keeps its Run id and its figures; B's path, sha256, evidence and boot summary are copied onto it.
		const copied = check(
			edit(november(fixture.memory), (value) => {
				for (const key of ["path", "sha256", "evidence", "boot_summary"]) value.derivations.runs_v1.points[0][key] = b[key];
			}),
		);
		const where = `${november(fixture.memory)}: runs_v1's point ${a.run}`;
		expect(copied).toContain(`${where}: the Run file ${b.path} in the checkout is Run ${b.run}, not ${a.run}`);
		expect(copied).toContain(`${where}: the Run file ${b.path} in the checkout is of boot ${b.boot}, not ${a.boot}`);
		expect(copied).toContain(`${november(fixture.memory)}: runs_v1: point 0: /path is ${JSON.stringify(b.path)}, not ${JSON.stringify(a.path)}, as runs v1's Derivation of Series ${fixture.memory} holds it for ${NOVEMBER}`);
		// And the other way: B with A's evidence, whose boot has a summary, now B's too.
		const back = check(
			edit(november(fixture.memory), (value) => {
				for (const key of ["path", "sha256", "evidence", "boot_summary"]) value.derivations.runs_v1.points[1][key] = a[key];
			}),
		);
		expect(back).toContain(`${november(fixture.memory)}: runs_v1's point ${b.run}: the Run file ${a.path} in the checkout is Run ${a.run}, not ${b.run}`);
	});

	test("when a point's boot_summary is not the summary of its Run's boot, as the summaries in the checkout name their boots", () => {
		const file = json(tree, november(fixture.memory));
		const [a, b] = file.derivations.runs_v1.points as Json[];
		if (a === undefined || b === undefined) throw new Error("the memory_read Series has fewer than two points");
		const other = check(edit(november(fixture.memory), (value) => (value.derivations.runs_v1.points[1].boot_summary = a.boot_summary)));
		expect(other).toEqual([
			`${november(fixture.memory)}: runs_v1's point ${b.run}: boot_summary is ${a.boot_summary}, but the checkout ${runs} holds no summary of boot ${b.boot}`,
			`${seriesPath(fixture.memory)}: runs_v1: newest_points/1, Run ${b.run}, is not its point in the month file of ${NOVEMBER}: /boot_summary is null, not ${JSON.stringify(a.boot_summary)}`,
		]);
		// A summary is its boot's by what it says, not by its file's name.
		const renamed = check((_copy, checkout) => {
			const path = join(checkout, `boots/2026/11/12/${FIRST_BOOT}.json`);
			writeFileSync(path, readFileSync(path, "utf8").replace(`"boot": "${FIRST_BOOT}"`, '"boot": "another-boot"'));
		});
		expect(renamed).toContain(`${november(fixture.memory)}: runs_v1's point ${a.run}: boot_summary is ${a.boot_summary}, but the checkout ${runs} holds no summary of boot ${a.boot}`);
	});

	test("when an unreadable Run's entry is not its Run file's: another id, or another Run file's sha256", () => {
		const id = check(edit("v1/series.json", (list) => (list.unreadable[0].id = "another")));
		expect(id).toContain(`v1/series.json: the unreadable Run another: its id is another, but its Run file is named not-a-run.json`);
		expect(id).toContain(`v1/series.json: /unreadable/0/id is "another", not "not-a-run", as the tree and the Derivations make it`);
		const memory = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		const sha = check(edit("v1/series.json", (list) => (list.unreadable[0].sha256 = memory.runs[0]?.sha256)));
		expect(sha).toContain(`v1/series.json: the unreadable Run not-a-run: the Run file ${fixture.unreadable} in the checkout has sha256 ${fixture.runsV1.unreadable[0]?.sha256}, not ${memory.runs[0]?.sha256}`);
		// And under a Method, where it was before layout 3: no such field there now.
		const underMethod = check(edit("v1/series.json", (list) => (list.methods.requests_v1.unreadable = list.unreadable)));
		expect(underMethod).toContain("v1/series.json: methods.requests_v1 holds unreadable, which it should not");
	});

	test("when a Series file's figures are not its Derivations': a point's measurement, a percentile, a pooled figure", () => {
		const memory = fixture.runsV1.derivations.find((d) => d.series.id === fixture.memory) as RunsFile["derivations"][number];
		const time = memory.points[0]?.time_per_repetition_ns as number;
		const point = check(edit(november(fixture.memory), (file) => (file.derivations.runs_v1.points[0].time_per_repetition_ns = time + 1)));
		expect(point).toEqual([
			`${november(fixture.memory)}: runs_v1: point 0: /time_per_repetition_ns is ${time + 1}, not ${time}, as runs v1's Derivation of Series ${fixture.memory} holds it for ${NOVEMBER}`,
			`${seriesPath(fixture.memory)}: runs_v1: newest_points/0, Run ${memory.points[0]?.run}, is not its point in the month file of ${NOVEMBER}: /time_per_repetition_ns is ${time}, not ${time + 1}`,
		]);
		const newest = check(edit(seriesPath(fixture.memory), (file) => (file.derivations.runs_v1.newest_points[0].time_per_repetition_ns = time + 1)));
		expect(newest).toEqual([
			`${seriesPath(fixture.memory)}: runs_v1: newest_points: point 0: /time_per_repetition_ns is ${time + 1}, not ${time}, as runs v1's Derivation of Series ${fixture.memory} holds its newest 12`,
			`${seriesPath(fixture.memory)}: runs_v1: newest_points/0, Run ${memory.points[0]?.run}, is not its point in the month file of ${NOVEMBER}: /time_per_repetition_ns is ${time + 1}, not ${time}`,
		]);
		const p50 = memory.percentiles.time_per_repetition_ns?.p50 as number;
		const percentile = check(edit(seriesPath(fixture.memory), (file) => (file.derivations.runs_v1.percentiles.time_per_repetition_ns.p50 = p50 * 2)));
		expect(percentile).toEqual([
			`${seriesPath(fixture.memory)}: runs_v1: /percentiles/time_per_repetition_ns/p50 is ${p50 * 2}, not ${p50}, as runs v1's Derivation of Series ${fixture.memory} holds it`,
			`v1/series.json: the row of Series ${fixture.memory} differs from its file ${seriesPath(fixture.memory)}: /derivations/runs_v1/percentiles/time_per_repetition_ns/p50 is ${p50}, not ${p50 * 2}`,
			`v1/benchmarks/memory_read.json: the row of Series ${fixture.memory} is not the one its file ${seriesPath(fixture.memory)} makes, as v1/series.json holds it: /derivations/runs_v1/percentiles/time_per_repetition_ns/p50 is ${p50}, not ${p50 * 2}`,
		]);
		const http = fixture.requests.derivations.find((d) => d.series.id === fixture.http) as RequestsFile["derivations"][number];
		const pooled = check(edit(seriesPath(fixture.http), (file) => (file.derivations.requests_v1.pool.requests += 1)));
		expect(pooled).toContain(`${seriesPath(fixture.http)}: requests_v1: /pool/requests is ${http.pool.requests + 1}, not ${http.pool.requests}, as requests v1's Derivation of Series ${fixture.http} holds it`);
		const words = check(edit(seriesPath(fixture.http), (file) => (file.derivations.runs_v1.definitions.applies_to = "something else")));
		expect(words).toEqual([expect.stringMatching(/^v1\/series\/[0-9a-f]{12}\.json: runs_v1: \/definitions\/applies_to is "something else", not "Every Series, as LedgerMath defines it/)]);
		const head = check(edit(seriesPath(fixture.http), (file) => (file.params.auth = "none")));
		expect(head).toContain(`${seriesPath(fixture.http)}: /params/auth is "none", not "sigv4", as its Derivations and the base make it`);
	});

	test("when a row is not its Series file's: its count of Runs, or a url to another Series' file", () => {
		const rowOf = (list: Json, id: string): Json => list.series.find((row: Json) => row.id === id);
		const count = check(edit("v1/series.json", (list) => (rowOf(list, fixture.memory).runs = 5)));
		expect(count).toEqual([`v1/series.json: the row of Series ${fixture.memory} differs from its file ${seriesPath(fixture.memory)}: /runs is 5, not 4`]);
		const elsewhere = (row: Json) => (row.url = `${DEFAULT_BASE}/${seriesPath(fixture.syscall)}`);
		const url = check(edit("v1/series.json", (list) => elsewhere(rowOf(list, fixture.memory))));
		const wrongInList = [
			`v1/series.json: the row of Series ${fixture.memory} has url "${DEFAULT_BASE}/${seriesPath(fixture.syscall)}", not ${DEFAULT_BASE}/${seriesPath(fixture.memory)}, the address of its file`,
			`v1/series.json: the row of Series ${fixture.memory} differs from its file ${seriesPath(fixture.memory)}: /url is "${DEFAULT_BASE}/${seriesPath(fixture.syscall)}", not "${DEFAULT_BASE}/${seriesPath(fixture.memory)}"`,
		];
		// Its benchmark's list still leads to the Series file.
		expect(url).toEqual(wrongInList);
		// The same in its benchmark's list and window catalogs too: nothing else leads to the Series file, nor so to its month.
		const both = check((copy) => {
			edit("v1/series.json", (list) => elsewhere(rowOf(list, fixture.memory)))(copy);
			edit("v1/benchmarks/memory_read.json", (list) => elsewhere(rowOf(list, fixture.memory)))(copy);
			for (const w of ["1d", "7d", "30d", "365d"]) edit(`v1/windows/${w}.json`, (cat) => elsewhere(rowOf(cat, fixture.memory)))(copy);
			edit("v1/index.json", (index) => {
				for (const w of ["1d", "7d", "30d", "365d"]) {
					const raw = readFileSync(join(copy, `v1/windows/${w}.json`));
					index.windows[w].sha256 = createHash("sha256").update(raw).digest("hex");
					index.windows[w].bytes = raw.length;
				}
			})(copy);
		});
		expect(both).toEqual([
			...wrongInList,
			`v1/benchmarks/memory_read.json: the row of Series ${fixture.memory} is not the one its file ${seriesPath(fixture.memory)} makes, as v1/series.json holds it: /url is "${DEFAULT_BASE}/${seriesPath(fixture.syscall)}", not "${DEFAULT_BASE}/${seriesPath(fixture.memory)}"`,
			...["1d", "7d", "30d", "365d"].map(
				(w) => `v1/windows/${w}.json: /series/1/url is "${DEFAULT_BASE}/${seriesPath(fixture.syscall)}", not "${DEFAULT_BASE}/${seriesPath(fixture.memory)}", as the Derivations and sliding window bounds make it`,
			),
			`${seriesPath(fixture.memory)} is in the tree, but no link leads to it from v1/index.json`,
			`${november(fixture.memory)} is in the tree, but no link leads to it from v1/index.json`,
		]);
		const total = check(edit("v1/series.json", (list) => (list.count = 4)));
		expect(total).toEqual(["v1/series.json: /count is 4, not 3, as the tree and the Derivations make it"]);
		const read = check(edit("v1/series.json", (list) => (list.runs_read += 1)));
		expect(read).toEqual([`v1/series.json: /runs_read is ${fixture.runsV1.runs_read + 1}, not ${fixture.runsV1.runs_read}, as the tree and the Derivations make it`]);
		const definition = check(edit("v1/series.json", (list) => (list.definition.key = list.definition.key.slice(0, 4))));
		expect(definition).toEqual([expect.stringMatching(/^v1\/series\.json: \/definition\/key has 4 items, not 5, as the tree and the Derivations make it/)]);
		const words = check(edit("v1/series.json", (list) => (list.methods.runs_v1.definitions.counted += " Or not.")));
		expect(words).toEqual([expect.stringMatching(/^v1\/series\.json: methods\.runs_v1: \/definitions\/counted is .*, as runs v1's file of Derivations holds it$/)]);
		const order = check(edit("v1/series.json", (list) => list.series.reverse()));
		expect(order).toEqual(["v1/series.json: the rows are not in the order of benchmark, target, service, params, build"]);
	});

	test("when a template's address is not the base's, or the table of contents' totals of a benchmark are not its list's", () => {
		const series = check(edit("v1/index.json", (index) => (index.series.series_file_url_template = "https://example.test/v1/series/{id}.json")));
		expect(series).toEqual([`v1/index.json: /series/series_file_url_template is "https://example.test/v1/series/{id}.json", not "${DEFAULT_BASE}/v1/series/{id}.json", as the tree and the Derivations make it`]);
		const benchmark = check(edit("v1/index.json", (index) => (index.benchmarks.benchmark_file_url_template = "https://example.test/v1/benchmarks/{benchmark}.json")));
		expect(benchmark).toEqual([`v1/index.json: benchmarks: /benchmark_file_url_template is "https://example.test/v1/benchmarks/{benchmark}.json", not "${DEFAULT_BASE}/v1/benchmarks/{benchmark}.json", as the tree and the Derivations make it`]);
		const runs = json(tree, "v1/index.json").benchmarks.list[1].runs as number;
		const total = check(edit("v1/index.json", (index) => (index.benchmarks.list[1].runs += 1)));
		expect(total).toEqual([`v1/index.json: benchmarks: /list/1/runs is ${runs + 1}, not ${runs}, as the tree and the Derivations make it`]);
		const unlisted = check(edit("v1/index.json", (index) => (index.benchmarks.unlisted = 1)));
		expect(unlisted).toEqual(["v1/index.json: benchmarks: /unlisted is 1, not 0, as the tree and the Derivations make it"]);
		const words = check(edit("v1/index.json", (index) => delete index.series.about));
		expect(words).toEqual([`v1/index.json: /series/about is absent, not "the words of where the Series are listed", as the tree and the Derivations make it`]);
	});

	test("when a benchmark's list lacks a row it should hold, or holds its rows out of order", () => {
		// Two Series of one benchmark: the syscall Series named memory_read.
		const series = structuredClone(fixture.runsV1);
		const renamed = (series.derivations.find((d) => d.series.id === fixture.syscall) as RunsFile["derivations"][number]).series;
		renamed.benchmark = "memory_read";
		renamed.id = seriesId(renamed);
		const merged = writeTree(buildApi({ ...sourcesOf(fixture), runsV1: series }));
		const path = "v1/benchmarks/memory_read.json";
		const checkMerged = (change: (copy: string) => void): string[] => {
			const copy = mkdtempSync(join(tmpdir(), "api-broken-"));
			cpSync(merged, copy, { recursive: true });
			change(copy);
			return checkApi({ tree: copy, runs: fixture.runs, base: DEFAULT_BASE, runsV1: series, requests: fixture.requests }).problems;
		};
		expect(checkMerged(() => {})).toEqual([]);
		const ids = JSON.parse(readFileSync(join(merged, path), "utf8")).series.map((row: Json) => row.id) as string[];
		expect(ids.length).toBe(2);
		const missing = checkMerged(edit(path, (list) => list.series.pop()));
		expect(missing).toEqual([expect.stringContaining(`${path} lists the Series ${JSON.stringify([ids[0]])}, not ${JSON.stringify(ids)}: of the Series of benchmark memory_read whose rows take at most 16384 bytes`)]);
		const reordered = checkMerged(edit(path, (list) => list.series.reverse()));
		expect(reordered).toEqual([expect.stringContaining(`${path} lists the Series ${JSON.stringify([...ids].reverse())}, not ${JSON.stringify(ids)}`)]);
	});

	test("when the table of contents does not list exactly the price files and schemas in the tree, or counts the Series wrong", () => {
		const emptied = check(
			edit("v1/index.json", (index) => {
				index.prices.files = [];
				index.prices.newest = null;
				index.schemas = [];
			}),
		);
		expect(emptied.slice(0, 3)).toEqual([
			"v1/index.json: /schemas has 0 items, not 10, as the tree and the Derivations make it",
			"v1/index.json: prices: /files has 0 items, not 2, as the price files in the tree make it",
			`v1/index.json: prices: /newest is null, not {"date":"2026-11-12","path":"prices/2026/11/12/aws.json","url":"${DEFAULT_BASE}/v1/prices/2026-11-12.json"}, as the price files in the tree make it`,
		]);
		// With no schema listed, no file's kind is described; and nothing leads to the price files now, nor to the events schema, which no file of the tree names as its own.
		const schemas = [...tree.keys()].filter((path) => path.startsWith("v1/schemas/"));
		expect(emptied.slice(3).filter((problem) => problem.endsWith("is of no kind of file a schema listed in v1/index.json describes")).length).toBe(tree.size - schemas.length);
		expect(emptied.filter((problem) => problem.endsWith("is a schema, but v1/index.json does not list it"))).toEqual(schemas.map((path) => `${path} is a schema, but v1/index.json does not list it`));
		expect(emptied.filter((problem) => problem.includes("no link leads to it"))).toEqual(
			["v1/prices/2026-11-11.json", "v1/prices/2026-11-12.json", "v1/schemas/events.schema.json", "v1/schemas/findings-v2.schema.json", "v1/schemas/findings.schema.json"].map(
				(path) => `${path} is in the tree, but no link leads to it from v1/index.json`,
			),
		);
		const count = check(edit("v1/index.json", (index) => (index.series.count = 2)));
		expect(count).toEqual(["v1/index.json: /series/count is 2, not 3, as the tree and the Derivations make it"]);
	});

	test("when a schema in the tree is not this repository's, and validates with this repository's whatever the tree holds", () => {
		const blank = check((copy) => {
			writeFileSync(join(copy, "v1/schemas/series.schema.json"), "{}\n");
			edit(seriesPath(fixture.memory), (file) => (file.derivations.runs_v1.newest_points[0].colour = "red"))(copy);
		});
		expect(blank[0]).toBe("v1/schemas/series.schema.json is not byte for byte schemas/api/v1/series.schema.json of this repository");
		expect(blank).toContainEqual(expect.stringContaining(`${seriesPath(fixture.memory)} does not match v1/schemas/series.schema.json: /derivations/runs_v1/newest_points/0 must NOT have additional properties: colour`));
		// A schema in the tree that is no JSON Schema at all.
		const invalid = check((copy) => writeFileSync(join(copy, "v1/schemas/series-month.schema.json"), '{"type":"thing"}\n'));
		expect(invalid).toContainEqual(expect.stringMatching(/^v1\/schemas\/series-month\.schema\.json is not a valid JSON Schema: /));
	});

	test("when a link field names no file, by its place in the files: a row's url to a Series that is not there", () => {
		const gone = check(edit("v1/series.json", (list) => (list.series[0].url = `${DEFAULT_BASE}/v1/{gone}.json`)));
		const id = json(tree, "v1/series.json").series[0].id;
		expect(gone).toContain(`v1/series.json links ${DEFAULT_BASE}/v1/{gone}.json, which is not a file of the tree`);
		expect(gone).toContain(`v1/series.json: the row of Series ${id} has url "${DEFAULT_BASE}/v1/{gone}.json", not ${DEFAULT_BASE}/${seriesPath(id)}, the address of its file`);
		// The blob address template is the one address that names no file: it is checked to be exactly the base's.
		const template = check(edit("v1/index.json", (index) => (index.evidence.blob_url_template = "https://elsewhere.example/blobs/sha256/{hex}")));
		expect(template).toEqual([`v1/index.json: evidence.blob_url_template is "https://elsewhere.example/blobs/sha256/{hex}", not ${DEFAULT_BASE}/blobs/sha256/{hex}`]);
	});
});

describe("what a Method can emit and today's data do not show", () => {
	let edges: ApiFixture;
	let edgeTree: Map<string, Uint8Array>;
	let edgeDirectory: string;
	beforeAll(async () => {
		edges = await makeApiFixture({ edges: true });
		edgeTree = buildApi(sourcesOf(edges));
		edgeDirectory = writeTree(edgeTree);
	});

	test("matches the schemas, and the check finds no problem", () => {
		const result = checkApi({ tree: edgeDirectory, runs: edges.runs, base: DEFAULT_BASE, runsV1: edges.runsV1, requests: edges.requests });
		expect(result.problems).toEqual([]);
		expect(result.series).toBe(6);
		expect(result.months).toBe(6);
	});

	test("a counted Run of 0 ns per repetition, with bytes per repetition: its bytes per second, and every percentile of it, is null", () => {
		const id = edges.zeroTime as string;
		const file = json(edgeTree, seriesPath(id));
		const [point] = json(edgeTree, monthPath(id, "2026-11")).derivations.runs_v1.points;
		expect([point.counted, point.time_per_repetition_ns, point.bytes_per_repetition, point.bytes_per_second]).toEqual([true, 0, 4096, null]);
		expect(file.derivations.runs_v1.newest_points).toEqual([point]);
		const stat = { count: 1, p5: null, p50: null, p95: null };
		expect(file.derivations.runs_v1.percentiles.bytes_per_second).toEqual(stat);
		expect(file.derivations.runs_v1.groups[0].percentiles.bytes_per_second).toEqual(stat);
		expect(file.derivations.runs_v1.percentiles.time_per_repetition_ns).toEqual({ count: 1, p5: 0, p50: 0, p95: 0 });
		// The Run behind them, which the tree leaves out, is the counted point with a bytes_per_repetition: its bytes per second, null, is infinite.
		expect(edges.runsV1.derivations.find((d) => d.series.id === id)?.percentiles.bytes_per_second?.runs).toEqual([point.run]);
		const row = json(edgeTree, "v1/series.json").series.find((r: Json) => r.id === id);
		expect(row.derivations.runs_v1.percentiles.bytes_per_second).toEqual({ count: 1, p5: null, p50: null, p95: null });
		expect(row.derivations.runs_v1.counted_runs).toBe(1);
	});

	test("a counted Run whose time per repetition overflows a double: its time, and every percentile of time, is null; its bytes per second is 0", () => {
		const id = edges.overflowTime as string;
		const file = json(edgeTree, seriesPath(id));
		const [point] = json(edgeTree, monthPath(id, "2026-11")).derivations.runs_v1.points;
		expect(point.samples.map((sample: Json) => sample.ns)).toEqual([OVERFLOW_X, Number.MAX_VALUE - OVERFLOW_X]);
		expect([point.counted, point.time_per_repetition_ns, point.bytes_per_repetition, point.bytes_per_second]).toEqual([true, null, 4096, 0]);
		const time = { count: 1, p5: null, p50: null, p95: null };
		expect(file.derivations.runs_v1.percentiles.time_per_repetition_ns).toEqual(time);
		expect(file.derivations.runs_v1.groups[0].percentiles.time_per_repetition_ns).toEqual(time);
		expect(file.derivations.runs_v1.percentiles.bytes_per_second).toEqual({ count: 1, p5: 0, p50: 0, p95: 0 });
		// The Run behind them, which the tree leaves out, is the counted point: its time, null, is infinite.
		expect(edges.runsV1.derivations.find((d) => d.series.id === id)?.percentiles.time_per_repetition_ns?.runs).toEqual([point.run]);
		const row = json(edgeTree, "v1/series.json").series.find((r: Json) => r.id === id);
		expect(row.derivations.runs_v1.percentiles.time_per_repetition_ns).toEqual({ count: 1, p5: null, p50: null, p95: null });
		expect(row.derivations.runs_v1.counted_runs).toBe(1);
	});

	test("a parameter whose value is an address under the base is data, not a link", () => {
		const id = edges.addressParam as string;
		expect(json(edgeTree, seriesPath(id)).params).toEqual({ destination: ADDRESS_PARAM });
		expect(ADDRESS_PARAM.startsWith(`${DEFAULT_BASE}/`)).toBe(true);
		expect(text(edgeTree, "v1/series.json")).toContain(`"params":{"destination":"${ADDRESS_PARAM}"}`);
	});
});

describe("the check's comparison of parsed values", () => {
	test("sees objects whatever the order of their members, arrays in order, numbers by value", () => {
		expect(difference({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBeNull();
		expect(difference({ a: 1.5 }, { a: 1.50 })).toBeNull();
		expect(difference({ a: [1, 2] }, { a: [2, 1] })).toBe("/a/0 is 1, not 2");
		expect(difference({ a: [1] }, { a: [1, 2] })).toBe("/a has 1 items, not 2");
		expect(difference({ a: null }, { a: 0 })).toBe("/a is null, not 0");
		expect(difference({}, { a: 0 })).toBe("/a is absent, not 0");
		expect(difference({ a: 0, "b/c": 1 }, { a: 0 })).toBe('/b~1c is 1, where nothing is expected');
	});
});

describe("the schemas", () => {
	const names = ["index", "series-list", "series", "series-month"];
	const schemas = names.map((name) => JSON.parse(readFileSync(join(ROOT, "schemas", "api", "v1", `${name}.schema.json`), "utf8")) as Json);

	test("forbid no member they do not list, so a field v1 gains later does not fail an older reader's check, and say so", () => {
		const visit = (value: unknown): void => {
			if (Array.isArray(value)) value.forEach(visit);
			else if (typeof value === "object" && value !== null) {
				expect((value as Json).additionalProperties).not.toBe(false);
				expect((value as Json).unevaluatedProperties).toBeUndefined();
				Object.values(value).forEach(visit);
			}
		};
		for (const schema of schemas) {
			visit(schema);
			expect(schema.description).toContain("only ever gains fields");
			expect(schema.description).toContain("v2, beside v1");
		}
	});

	test("closed, as the check reads them, still accept a file with every field described", () => {
		const closed = closeSchema({ type: "object", properties: { a: { type: "object", properties: { b: { const: { properties: 1 } } } }, c: { type: "object", additionalProperties: { type: "string" } } } }) as Json;
		expect(closed.additionalProperties).toBe(false);
		expect(closed.properties.a.additionalProperties).toBe(false);
		expect(closed.properties.a.properties.b).toEqual({ const: { properties: 1 } });
		expect(closed.properties.c.additionalProperties).toEqual({ type: "string" });
		// A predicate is left open, so that it can hold of an object with other members; what it then requires is closed.
		const conditional = closeSchema({ type: "object", properties: { kind: { type: "string" } }, allOf: [{ if: { properties: { kind: { const: "a" } }, required: ["kind"] }, then: { required: ["x"], properties: { kind: true, x: { type: "number" } } } }] }) as Json;
		expect(conditional.allOf[0].if).toEqual({ properties: { kind: { const: "a" } }, required: ["kind"] });
		expect(conditional.allOf[0].then.additionalProperties).toBe(false);
	});

	test("are the files the tree serves", () => {
		for (const name of names) expect(text(tree, `v1/schemas/${name}.schema.json`)).toBe(readFileSync(join(ROOT, "schemas", "api", "v1", `${name}.schema.json`), "utf8"));
	});
});

describe("the commands", () => {
	const bun = process.execPath;

	test("build the tree into an empty directory, and check it", () => {
		const out = join(mkdtempSync(join(tmpdir(), "api-cli-")), "api");
		const build = Bun.spawnSync([bun, "scripts/build-api.ts", "--derivations", fixture.derivationsPath, "--requests-derivations", fixture.requestsPath, "--runs", fixture.runs, "--out", out], { cwd: ROOT });
		expect(build.stderr.toString()).toBe("");
		expect(build.exitCode).toBe(0);
		expect(build.stdout.toString()).toContain("3 Series, 3 benchmark lists, 3 month files, 2 price files, 10 schemas");
		const written = readdirSync(join(out, "v1", "series"), { recursive: true }).map(String).sort();
		expect(written).toEqual([fixture.http, fixture.memory, fixture.syscall].sort().flatMap((id) => [id, `${id}.json`, join(id, `${NOVEMBER}.json`)]).sort());
		for (const [path, bytes] of tree) {
			if (path === "v1/index.json") continue; // its docs address is the default here
			expect(Buffer.from(readFileSync(join(out, path))).equals(Buffer.from(bytes))).toBe(true);
		}
		const checked = Bun.spawnSync([bun, "scripts/check-api.ts", "--tree", out, "--derivations", fixture.derivationsPath, "--requests-derivations", fixture.requestsPath, "--runs", fixture.runs], { cwd: ROOT });
		expect(checked.exitCode).toBe(0);
		expect(checked.stdout.toString()).toContain("no problem");

		const again = Bun.spawnSync([bun, "scripts/build-api.ts", "--derivations", fixture.derivationsPath, "--requests-derivations", fixture.requestsPath, "--runs", fixture.runs, "--out", out], { cwd: ROOT });
		expect(again.exitCode).toBe(1);
		expect(again.stderr.toString()).toContain("is not empty");

		rmSync(join(out, seriesPath(fixture.memory)));
		const broken = Bun.spawnSync([bun, "scripts/check-api.ts", "--tree", out, "--derivations", fixture.derivationsPath, "--requests-derivations", fixture.requestsPath, "--runs", fixture.runs], { cwd: ROOT });
		expect(broken.exitCode).toBe(1);
		expect(broken.stderr.toString()).toContain(`${seriesPath(fixture.memory)} is missing`);
	});
});
