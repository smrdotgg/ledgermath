/**
 * What Method ops v1, Method requests v2, Method economics v1 and Method
 * findings v1 add to the data API's tree, inside the kinds of file it already
 * serves (no new kind of file, so the deployed edge serves the tree as it
 * is): a block per Method under derivations in a Series file, ops v1's and
 * requests v2's points in the month files, a summary in each row, each
 * Method's words in the list of every Series, and in the table of contents
 * the Methods and the first findings. The tree is built from
 * tests/hand-made-methods.ts and checked: every file against its closed
 * schema and against the Derivations. A tree cut from runs v1 and requests v1
 * alone and then from all six is the first publish of the four: every month
 * file it changes, it changes by cause (d), a Method first applying.
 */

import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	type ApiSources,
	buildApi,
	DEFAULT_BASE,
	FINDING_BYTES,
	FINDINGS_FILE_BYTES,
	FINDINGS_FILE_FINDING_BYTES,
	FINDINGS_LISTED,
	FINDINGS_LISTED_BYTES,
	FINDINGS_PATH,
	INDEX_PATH,
	LIST_PATH,
	listedBytes,
	METRIC_NAME_CHARACTERS,
	monthPath,
	readApiSchemas,
	readBootFiles,
	readBootSummaries,
	readPriceFiles,
	ROW_METRICS,
	seriesPath,
} from "../scripts/lib/api";
import { type CheckSources, checkApi, checkStability } from "../scripts/lib/api-check";
import { makeMethodsFixture, type MethodsFixture } from "./hand-made-methods";

setDefaultTimeout(120_000);

type Json = Record<string, any>;

function sourcesOf(fixture: MethodsFixture, which: { ops?: boolean; requestsV2?: boolean; probes?: boolean; economics?: boolean; findings?: boolean } = { ops: true, requestsV2: true, probes: true, economics: true, findings: true }): ApiSources {
	return {
		base: DEFAULT_BASE,
		docs: "https://example.test/docs",
		runsV1: fixture.runsV1,
		requests: fixture.requests,
		ops: which.ops ? fixture.ops : null,
		requestsV2: which.requestsV2 ? fixture.requestsV2 : null,
		probes: which.probes ? fixture.probes : null,
		economics: which.economics ? fixture.economics : null,
		findings: which.findings ? fixture.findings : null,
		prices: readPriceFiles(fixture.runs),
		boots: readBootSummaries(fixture.runs),
		bootFiles: readBootFiles(fixture.runs),
		schemas: readApiSchemas(),
	};
}

function writeTree(tree: Map<string, Uint8Array>): string {
	const directory = mkdtempSync(join(tmpdir(), "api-methods-tree-"));
	for (const [path, bytes] of tree) {
		mkdirSync(dirname(join(directory, path)), { recursive: true });
		writeFileSync(join(directory, path), bytes);
	}
	return directory;
}

const checkOf = (fixture: MethodsFixture, tree: string, sources: ApiSources): CheckSources => ({
	tree,
	runs: fixture.runs,
	base: DEFAULT_BASE,
	runsV1: sources.runsV1,
	requests: sources.requests,
	ops: sources.ops ?? null,
	requestsV2: sources.requestsV2 ?? null,
	probes: sources.probes ?? null,
	economics: sources.economics ?? null,
	findings: sources.findings ?? null,
});

let fixture: MethodsFixture;
let sources: ApiSources;
let tree: Map<string, Uint8Array>;
let directory: string;
const json = (path: string): Json => JSON.parse(new TextDecoder().decode(tree.get(path)));

beforeAll(async () => {
	fixture = await makeMethodsFixture();
	sources = sourcesOf(fixture);
	tree = buildApi(sources);
	directory = writeTree(tree);
});

describe("the tree cut from all six Methods", () => {
	test("matches its closed schemas and the Derivations: the check finds no problem", () => {
		expect(checkApi(checkOf(fixture, directory, sources)).problems).toEqual([]);
	});

	test("adds only v1/findings.json beside the paths the tree cut from two Methods holds", () => {
		const kinds = [/^v1\/index\.json$/, /^v1\/series\.json$/, /^v1\/findings\.json$/, /^v1\/windows\/(?:1d|7d|30d|365d)\.json$/, /^v1\/benchmarks\/[^/]+\.json$/, /^v1\/series\/[0-9a-f]{12}\.json$/, /^v1\/series\/[0-9a-f]{12}\/[0-9]{4}-[0-9]{2}\.json$/, /^v1\/prices\/[^/]+\.json$/, /^v1\/schemas\/[^/]+\.schema\.json$/];
		for (const path of tree.keys()) expect([path, kinds.some((kind) => kind.test(path))]).toEqual([path, true]);
		const two = buildApi(sourcesOf(fixture, {}));
		expect([...tree.keys()].sort()).toEqual([...two.keys(), FINDINGS_PATH].sort());
	});

	test("a Series file holds a block per Method that derives it, in the schema's order; economics v1 and findings v1 every Series of runs v1", () => {
		const blocks = (id: string): string[] => Object.keys(json(seriesPath(id)).derivations);
		expect(blocks(fixture.netRtt)).toEqual(["runs_v1", "ops_v1", "economics_v1", "findings_v1"]);
		expect(blocks(fixture.ec2Probe)).toEqual(["runs_v1", "ops_v1", "probes_v1", "economics_v1", "findings_v1"]);
		expect(blocks(fixture.head)).toEqual(["runs_v1", "requests_v2", "economics_v1", "findings_v1"]);
		expect(blocks(fixture.get)).toEqual(["runs_v1", "requests_v1", "economics_v1", "findings_v1"]);
		expect(blocks(fixture.syscall)).toEqual(["runs_v1", "economics_v1", "findings_v1"]);
		const probesBlock = json(seriesPath(fixture.ec2Probe)).derivations.probes_v1;
		expect(probesBlock.pool.runs).toBe(2);
		expect(probesBlock.pool.spot_price.latest_usd).toBe(0.435);
		expect(probesBlock.newest_points.length).toBe(2);
		expect(probesBlock.groups[0].runs).toBeUndefined();
		const ops = json(seriesPath(fixture.netRtt)).derivations.ops_v1;
		expect(Object.keys(ops.pool.metrics)).toEqual(["tcp_rtt", "tls_rtt"]);
		expect(ops.pool.metrics.tcp_rtt.histogram.length).toBeGreaterThan(0);
		expect(ops.newest_points.length).toBe(2);
		expect(ops.newest_points[0].metrics.tcp_rtt.histogram).toBeUndefined();
		// Nothing that grows with the Runs: a group's Runs and economics v1's Runs behind its basis are left out, recoverable from the month files.
		expect(ops.groups[0].runs).toBeUndefined();
		const economics = json(seriesPath(fixture.memoryC6i)).derivations.economics_v1;
		expect(economics.runs).toBeUndefined();
		expect(economics.ratios.usd_per_gb_s.covered).toBe(true);
		expect(economics.ratios.usd_per_gb_s.citations[0].price_file).toBe("prices/2026/11/11/aws.json");
	});

	test("findings v1's findings are in the files of the Series they are of, the leader's and the runner-up's, in rank order", () => {
		const drift = json(seriesPath(fixture.syscall)).derivations.findings_v1.findings as Json[];
		expect(drift.map((finding) => [finding.kind, finding.severity])).toEqual([["cloud_drift", "high"]]);
		for (const id of [fixture.memoryC6i, fixture.memoryM5]) expect((json(seriesPath(id)).derivations.findings_v1.findings as Json[]).map((finding) => finding.kind)).toEqual(["best_value"]);
		expect(json(seriesPath(fixture.netRtt)).derivations.findings_v1.findings).toEqual([]);
	});

	test("a month file holds ops v1's, requests v2's and probes v1's points, never economics v1's nor findings v1's; requests v2's group_through as it stood through each Run", () => {
		expect(Object.keys(json(monthPath(fixture.netRtt, "2026-11")).derivations)).toEqual(["runs_v1", "ops_v1"]);
		expect(Object.keys(json(monthPath(fixture.netRtt, "2026-12")).derivations)).toEqual(["runs_v1", "ops_v1"]);
		expect(Object.keys(json(monthPath(fixture.ec2Probe, "2026-11")).derivations)).toEqual(["runs_v1", "ops_v1", "probes_v1"]);
		expect(Object.keys(json(monthPath(fixture.ec2Probe, "2026-12")).derivations)).toEqual(["runs_v1", "ops_v1", "probes_v1"]);
		const november = json(monthPath(fixture.head, "2026-11")).derivations;
		expect(Object.keys(november)).toEqual(["runs_v1", "requests_v2"]);
		// December's Run brought a second group: the Derivation's group_through of November's points is their through, and the tree writes null.
		const derived = fixture.requestsV2.derivations.find((derivation) => derivation.series.id === fixture.head) as Json;
		expect(derived.points[0].group_through).toEqual(derived.points[0].through);
		expect(november.requests_v2.points.map((point: Json) => point.group_through_as_of_run)).toEqual([null, null]);
		expect(november.requests_v2.points[0].group_through).toBeUndefined();
		for (const path of tree.keys()) {
			if (!/^v1\/series\/[0-9a-f]{12}\/.+\.json$/.test(path)) continue;
			expect(Object.keys(json(path).derivations).filter((key) => key === "economics_v1" || key === "findings_v1")).toEqual([]);
		}
	});

	test("each row summarises each Method, the same in the list of every Series and in its benchmark's list", () => {
		const rows = new Map((json(LIST_PATH).series as Json[]).map((row) => [row.id, row]));
		const head = rows.get(fixture.head) as Json;
		expect(Object.keys(head.derivations)).toEqual(["runs_v1", "requests_v2", "economics_v1", "findings_v1"]);
		expect(head.derivations.requests_v2.pool.phases.total.histogram).toBeUndefined();
		expect(head.derivations.requests_v2.counted_runs).toBe(3);
		const rtt = (rows.get(fixture.netRtt) as Json).derivations.ops_v1;
		expect([Object.keys(rtt.pool.metrics), rtt.pool.metrics_left_out, rtt.pool.metrics.tcp_rtt.histogram]).toEqual([["tcp_rtt", "tls_rtt"], 0, undefined]);
		const memory = (rows.get(fixture.memoryM5) as Json).derivations;
		expect(memory.economics_v1.covered).toBe(true);
		expect(memory.economics_v1.figures.usd_per_gb_s).toBe((fixture.economics.derivations.find((one) => one.series.id === fixture.memoryM5) as Json).ratios.usd_per_gb_s.value);
		expect(memory.economics_v1.figures.usd_per_10k_iops).toBeNull();
		expect(memory.findings_v1).toEqual({ method: { name: "findings", version: 1 }, count: 1, by_severity: { high: 1, medium: 0, info: 0 }, by_kind: { code_or_kernel_shift: 0, cloud_drift: 0, multimodal_levels: 0, best_value: 1 } });
		const probeRow = (rows.get(fixture.ec2Probe) as Json).derivations.probes_v1;
		expect(probeRow.counted_runs).toBe(2);
		expect(probeRow.pool.spot_price.latest_usd).toBe(0.435);
		for (const benchmark of ["http_head", "net_rtt", "ec2_launch_probe", "memory_read"]) {
			for (const row of json(`v1/benchmarks/${benchmark}.json`).series as Json[]) expect(row).toEqual(rows.get(row.id));
		}
	});

	test("the list gives each Method's words once; the table of contents the Methods and the first findings, in rank order", () => {
		expect(Object.keys(json(LIST_PATH).methods)).toEqual(["runs_v1", "requests_v1", "ops_v1", "requests_v2", "probes_v1", "economics_v1", "findings_v1"]);
		expect(json(LIST_PATH).methods.economics_v1.price_files).toBeUndefined();
		const index = json(INDEX_PATH);
		expect(index.methods).toEqual([
			{ key: "runs_v1", method: { name: "runs", version: 1 }, series: 7 },
			{ key: "requests_v1", method: { name: "requests", version: 1 }, series: 1 },
			{ key: "ops_v1", method: { name: "ops", version: 1 }, series: 2 },
			{ key: "requests_v2", method: { name: "requests", version: 2 }, series: 1 },
			{ key: "probes_v1", method: { name: "probes", version: 1 }, series: 1 },
			{ key: "economics_v1", method: { name: "economics", version: 1 }, series: 7 },
			{ key: "findings_v1", method: { name: "findings", version: 1 }, series: 7 },
		]);
		expect([index.findings.url, index.findings.schema_url]).toEqual([`${DEFAULT_BASE}/${FINDINGS_PATH}`, `${DEFAULT_BASE}/v1/schemas/findings.schema.json`]);
		expect([index.findings.count, index.findings.unlisted]).toEqual([2, 0]);
		expect(index.findings.list.map((entry: Json) => entry.id)).toEqual(fixture.findings.findings.map((finding) => finding.id));
		expect(index.findings.list[0].url).toBe(`${DEFAULT_BASE}/${seriesPath(index.findings.list[0].series_id)}`);

		const findingsDoc = json(FINDINGS_PATH);
		expect(findingsDoc).toMatchObject({
			schema: "ledgermath.api.findings/1",
			schema_url: `${DEFAULT_BASE}/v1/schemas/findings.schema.json`,
			index: `${DEFAULT_BASE}/${INDEX_PATH}`,
			url: `${DEFAULT_BASE}/${FINDINGS_PATH}`,
			method: fixture.findings.method,
			count: 2,
			left_out: 0,
			by_severity: { high: 2, medium: 0, info: 0 },
			by_kind: { code_or_kernel_shift: 0, cloud_drift: 1, multimodal_levels: 0, best_value: 1 },
		});
		expect(findingsDoc.findings.map((entry: Json) => entry.id)).toEqual(fixture.findings.findings.map((finding) => finding.id));
		for (const entry of findingsDoc.findings as Json[]) expect(entry.url).toBe(`${DEFAULT_BASE}/${seriesPath(entry.series_id)}`);
	});

	test("the failed Runs of a round are counted by requests v2 for a Series it derives: a Run of HEAD requests that exited 4 is counted, as runs v1 does not count it", () => {
		const derived = fixture.runsV1.derivations.find((derivation) => derivation.series.id === fixture.head) as Json;
		expect(derived.points.map((point: Json) => point.counted)).toEqual([false, true, true]);
		const v2 = fixture.requestsV2.derivations.find((derivation) => derivation.series.id === fixture.head) as Json;
		expect(v2.points.map((point: Json) => point.counted)).toEqual([true, true, true]);
		// The first day's boot lists five of its Runs, that one among them: none failed, by the Method that decides for each.
		const round = (json(INDEX_PATH).recent_rounds.rounds as Json[]).find((one) => one.started_at.startsWith("2026-11-12")) as Json;
		expect([round.runs, round.failed_runs]).toEqual([5, 0]);
	});
});

describe("the check holds the tree to what it was cut from", () => {
	test("a Method's part the check was not given is a problem, and one it was given that the tree lacks", () => {
		const withoutOps = checkApi({ ...checkOf(fixture, directory, sources), ops: null }).problems;
		expect(withoutOps).toContainEqual(expect.stringMatching(/derivations holds ops_v1, which it should not/));
		const withoutProbes = checkApi({ ...checkOf(fixture, directory, sources), probes: null }).problems;
		expect(withoutProbes).toContainEqual(expect.stringMatching(/derivations holds probes_v1, which it should not/));
		const lacking = writeTree(buildApi(sourcesOf(fixture, { requestsV2: true, probes: true, economics: true, findings: true })));
		expect(checkApi(checkOf(fixture, lacking, sources)).problems).toContainEqual(expect.stringMatching(/derivations lacks ops_v1/));
	});

	test("a figure that is not the Derivation's is a problem", () => {
		const changed = structuredClone(fixture.economics);
		const memory = changed.derivations.find((one) => one.series.id === fixture.memoryM5) as Json;
		memory.ratios.usd_per_gb_s.value *= 2;
		const problems = checkApi({ ...checkOf(fixture, directory, sources), economics: changed }).problems;
		expect(problems).toContainEqual(expect.stringMatching(new RegExp(`^v1/series/${fixture.memoryM5}\\.json: economics_v1: /ratios/usd_per_gb_s/value is`)));
	});

	test("the build refuses Methods that do not hold together", () => {
		// requests v1 and requests v2 never derive one Series.
		const both = structuredClone(fixture.requestsV2);
		both.derivations.push(structuredClone(fixture.requests.derivations[0]) as never);
		expect(() => buildApi({ ...sources, requestsV2: both })).toThrow(/requests v1 and requests v2 both derive Series/);
		// economics v1 prices every Series of runs v1, from the price files the tree copies.
		const fewer = { ...structuredClone(fixture.economics), derivations: fixture.economics.derivations.slice(1) };
		expect(() => buildApi({ ...sources, economics: fewer })).toThrow(/economics v1 does not price Series/);
		expect(() => buildApi({ ...sources, prices: [] })).toThrow(/economics v1 read 1 price files/);
		// what the tree leaves out must be recoverable: economics v1's Runs behind its basis.
		const cites = structuredClone(fixture.economics);
		(cites.derivations[0] as Json).runs = [];
		expect(() => buildApi({ ...sources, economics: cites })).toThrow(/economics v1 cites other Runs/);
	});

	test("a price file changed at its path after economics v1 read it: the build refuses to copy it, and the check finds a tree that serves it", () => {
		const [original] = sources.prices;
		if (original === undefined) throw new Error("the fixture has no price file");
		const text = new TextDecoder().decode(original.bytes);
		// m5.large's On-Demand price, doubled: economics v1 cites 0.096, so a tree serving this file would cite a price it does not serve.
		const doubled = new TextEncoder().encode(text.replace('"USD": "0.0960000000"', '"USD": "0.1920000000"'));
		expect(doubled).not.toEqual(original.bytes);
		expect(() => buildApi({ ...sources, prices: [{ path: original.path, bytes: doubled }] })).toThrow(
			new RegExp(`^economics v1 read ${original.path.replaceAll("/", "\\/")} as sha256:[0-9a-f]{64}, and the tree would copy other bytes at that path \\(sha256:[0-9a-f]{64}\\)`),
		);
		// A checkout and a tree that both hold the changed file: byte for byte the same, but not the file economics v1 read.
		const runs = mkdtempSync(join(tmpdir(), "api-methods-runs-"));
		cpSync(fixture.runs, runs, { recursive: true });
		writeFileSync(join(runs, ...original.path.split("/")), doubled);
		const served = mkdtempSync(join(tmpdir(), "api-methods-tree-"));
		cpSync(directory, served, { recursive: true });
		const at = `v1/prices/${original.path.slice("prices/".length, -"/aws.json".length).replaceAll("/", "-")}.json`;
		writeFileSync(join(served, ...at.split("/")), doubled);
		const problems = checkApi({ ...checkOf(fixture, served, sources), runs }).problems;
		expect(problems).toEqual([expect.stringMatching(new RegExp(`^${at.replaceAll("/", "\\/").replaceAll(".", "\\.")} has sha256 sha256:[0-9a-f]{64}, but economics v1 read ${original.path.replaceAll("/", "\\/")} as "sha256:[0-9a-f]{64}"`))]);
	});

	test("a finding without the figures of its kind is refused by its kind's part of the schema: a best_value with no leader", () => {
		const changed = structuredClone(fixture.findings);
		const best = changed.findings.find((finding) => finding.kind === "best_value") as Json;
		delete best.leader;
		const built = writeTree(buildApi({ ...sources, findings: changed }));
		const problems = checkApi({ ...checkOf(fixture, built, sources), findings: changed }).problems;
		const files = [fixture.memoryC6i, fixture.memoryM5].map((id) => seriesPath(id));
		for (const file of files) expect(problems).toContainEqual(expect.stringMatching(new RegExp(`^${file.replaceAll("/", "\\/").replaceAll(".", "\\.")} does not match v1\\/schemas\\/series\\.schema\\.json: .*must have required property 'leader'`)));
		expect(problems).toContainEqual(expect.stringMatching(/^v1\/findings\.json does not match v1\/schemas\/findings\.schema\.json: .*must have required property 'leader'/));
	});

	test("a missing or stray v1/findings.json, or one whose findings disagree with the Derivation, is a problem", () => {
		const withoutFindings = checkApi({ ...checkOf(fixture, directory, sources), findings: null }).problems;
		expect(withoutFindings).toContainEqual("v1/findings.json is in the tree, but the check was given no file of findings v1's Derivations");
		const missing = mkdtempSync(join(tmpdir(), "api-methods-no-findings-"));
		cpSync(directory, missing, { recursive: true });
		writeFileSync(join(missing, "v1", "findings.json"), JSON.stringify({ ...json(FINDINGS_PATH), count: 999 }));
		const tampered = checkApi(checkOf(fixture, missing, sources)).problems;
		expect(tampered).toContainEqual(expect.stringMatching(/^v1\/findings\.json: \/count is 999, not 2/));
	});
});

describe("bounded: what the Runs hold cannot make a row or the table of contents grow without end", () => {
	test("a row gives at most ROW_METRICS of ops v1's metrics, of names of at most METRIC_NAME_CHARACTERS, and counts the rest", () => {
		const many = structuredClone(fixture.ops);
		const derivation = many.derivations.find((one) => one.series.id === fixture.netRtt) as Json;
		const metric = derivation.pool.metrics.tcp_rtt;
		for (let i = 0; i < 12; i++) derivation.pool.metrics[`m${String(i).padStart(2, "0")}`] = metric;
		derivation.pool.metrics[`n${"x".repeat(METRIC_NAME_CHARACTERS)}`] = metric;
		const built = buildApi({ ...sources, ops: many });
		const row = (JSON.parse(new TextDecoder().decode(built.get(LIST_PATH))).series as Json[]).find((one) => one.id === fixture.netRtt) as Json;
		expect(Object.keys(row.derivations.ops_v1.pool.metrics)).toEqual(["m00", "m01", "m02", "m03", "m04", "m05", "m06", "m07"].slice(0, ROW_METRICS));
		expect(row.derivations.ops_v1.pool.metrics_left_out).toBe(14 + 1 - ROW_METRICS);
		const checked = writeTree(built);
		expect(checkApi({ ...checkOf(fixture, checked, sources), ops: many }).problems).toEqual([]);
	});

	test("the table of contents lists findings in rank order as many as fit, and counts the rest", () => {
		const many = structuredClone(fixture.findings);
		const first = many.findings[0] as Json;
		for (let i = 0; i < 80; i++) {
			const id = `${String(i).padStart(4, "0")}${"0".repeat(8)}`;
			many.findings.push({ ...first, id, summary: "y".repeat(400) } as never);
			many.by_series[first.series_id]?.push(id);
		}
		// One whose entry is longer than FINDING_BYTES is not listed, and does not stop those after it.
		many.findings.splice(1, 0, { ...first, id: "ffffffffffff", summary: "z".repeat(FINDING_BYTES) } as never);
		many.by_series[first.series_id]?.splice(1, 0, "ffffffffffff");
		const built = buildApi({ ...sources, findings: many });
		const index = JSON.parse(new TextDecoder().decode(built.get(INDEX_PATH)));
		const listed = index.findings.list as Json[];
		expect(listed.length).toBeLessThanOrEqual(FINDINGS_LISTED);
		expect(listed.reduce((total, entry) => total + listedBytes(entry), 0)).toBeLessThanOrEqual(FINDINGS_LISTED_BYTES);
		expect(listed.map((entry) => entry.id)).not.toContain("ffffffffffff");
		expect(index.findings.count).toBe(many.findings.length);
		expect(index.findings.unlisted).toBe(many.findings.length - listed.length);
		// Meanwhile v1/findings.json keeps all entries that fit its much larger budget, skipping none under FINDINGS_FILE_FINDING_BYTES.
		const fullDoc = JSON.parse(new TextDecoder().decode(built.get(FINDINGS_PATH)));
		expect(fullDoc.count).toBe(many.findings.length);
		expect(fullDoc.left_out).toBe(0);
		expect(checkApi({ ...checkOf(fixture, writeTree(built), sources), findings: many }).problems).toEqual([]);

		// One entry past FINDINGS_FILE_FINDING_BYTES is left out of v1/findings.json without stopping those after it.
		const oversized = structuredClone(fixture.findings);
		oversized.findings.splice(1, 0, { ...first, id: "eeeeeeeeeeee", summary: "q".repeat(FINDINGS_FILE_FINDING_BYTES) } as never);
		oversized.by_series[first.series_id]?.splice(1, 0, "eeeeeeeeeeee");
		const builtOversized = buildApi({ ...sources, findings: oversized });
		const oversizedDoc = JSON.parse(new TextDecoder().decode(builtOversized.get(FINDINGS_PATH)));
		expect(oversizedDoc.count).toBe(fixture.findings.findings.length);
		expect(oversizedDoc.left_out).toBe(1);
		expect((oversizedDoc.findings as Json[]).map((entry) => entry.id)).not.toContain("eeeeeeeeeeee");
		expect((oversizedDoc.findings as Json[]).reduce((total, entry) => total + listedBytes(entry), 0)).toBeLessThanOrEqual(FINDINGS_FILE_BYTES);
		expect(checkApi({ ...checkOf(fixture, writeTree(builtOversized), sources), findings: oversized }).problems).toEqual([]);
	});
});

describe("the gate against the tree before", () => {
	test("the first tree cut from all six, against one cut from runs v1 and requests v1: every month file it changes, it changes by cause (d)", () => {
		const before = writeTree(buildApi(sourcesOf(fixture, {})));
		const result = checkStability(before, directory);
		expect(result.problems).toEqual([]);
		expect(result.compared).toBe(true);
		expect(result.explained.length).toBeGreaterThan(0);
		for (const changed of result.explained) expect(changed.causes.map((cause) => cause.cause)).toEqual(["d"]);
		expect(result.explained.map((changed) => changed.path).sort()).toEqual(
			[
				monthPath(fixture.head, "2026-11"),
				monthPath(fixture.head, "2026-12"),
				monthPath(fixture.netRtt, "2026-11"),
				monthPath(fixture.netRtt, "2026-12"),
				monthPath(fixture.ec2Probe, "2026-11"),
				monthPath(fixture.ec2Probe, "2026-12"),
			].sort(),
		);
	});

	test("a Run of requests v2 that arrives late changes December's letter, through and group_through_as_of_run, by cause (c); the check against the Derivations passes", async () => {
		const late = await makeMethodsFixture({ lateHead: true });
		const lateSources = sourcesOf(late);
		const after = writeTree(buildApi(lateSources));
		expect(checkApi(checkOf(late, after, lateSources)).problems).toEqual([]);
		const result = checkStability(directory, after);
		expect(result.problems).toEqual([]);
		const december = result.explained.find((changed) => changed.path === monthPath(fixture.head, "2026-12")) as { causes: Array<{ cause: string; detail: string }> };
		expect(december.causes.map((cause) => cause.cause)).toEqual(["c"]);
		expect(december.causes[0]?.detail).toMatch(/requests_v2 Run .*'s group, after a Run added late/);
		expect(december.causes[0]?.detail).toMatch(/requests_v2 Run .*'s through, after a Run added late/);
	});
});
