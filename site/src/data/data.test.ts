import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	formatBytes,
	formatCount,
	formatDuration,
	formatDurationPerUnit,
	formatMoment,
	formatRate,
	formatUsd,
	group,
	halve,
	HEADLINE_CHOICES,
	type HeadlineChoice,
	leadFigure,
	matchesChoice,
	pageData,
	perUnit,
	plain,
	powerOfTen,
	roundPlaces,
	roundSignificant,
	shift,
	siteData,
	type SiteData,
} from ".";
import { machinesData } from "./machines";
import { compareMoments, instanceTypeOf, parseSeriesList, readTree, type SeriesRow, type Tree } from "./tree";

const FIXTURE = join(import.meta.dir, "..", "..", "fixtures", "tree");
const tree = readTree(FIXTURE);
const data = siteData(tree);
const headlineSeries = data.headline.flatMap((row) => row.cells.flatMap((cell) => (cell.series ? [cell.series] : [])));

/** A copy of the fixture tree, changed by CHANGE, to read in memory. */
function variant(change: (tree: Tree) => void): Tree {
	const copy = structuredClone(tree);
	change(copy);
	return copy;
}

/** Writes the fixture tree's three files into a new directory, each as CHANGE returns it, and reads it back. */
function onDisk(change: (path: string, json: Record<string, unknown>) => unknown = (_, json) => json): string {
	const dir = mkdtempSync(join(tmpdir(), "site-tree-"));
	for (const path of Object.values(tree.paths)) {
		const json = JSON.parse(readFileSync(join(FIXTURE, path), "utf8")) as Record<string, unknown>;
		const changed = change(path, json);
		if (changed === undefined) continue;
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), typeof changed === "string" ? changed : JSON.stringify(changed));
	}
	return dir;
}

describe("the fixture tree", () => {
	test("is read from its three files, at the places the table of contents' links give", () => {
		expect(tree.base).toBe("https://api.ledgermath.com/");
		expect(tree.paths).toEqual({ index: "v1/index.json", seriesList: "v1/series.json", prices: "v1/prices/2026-11-19.json" });
	});

	test("every row of series.json reads back byte for byte, so String(n) is the figure as written", () => {
		const raw = readFileSync(join(FIXTURE, "v1", "series.json"), "utf8");
		for (const row of data.series) expect(raw.includes(JSON.stringify(row))).toBe(true);
	});

	test("counts", () => {
		expect(data.series.length).toBe(187);
		expect(data.series.reduce((sum, row) => sum + row.runs, 0)).toBe(6335);
		expect(data.series.reduce((sum, row) => sum + row.derivations.runs_v1!.failed_runs, 0)).toBe(0);
		expect(data.newestRunStartedAt).toBe("2026-11-19T17:07:23.182448102Z");
		expect(data.priceDate).toBe("2026-11-19");
		expect(data.region).toBe("us-east-2");
		expect(data.headline.length).toBe(14);
		expect(data.machines.length).toBe(5);
	});

	test("the latest rounds, newest first, as recent_rounds gives them", () => {
		expect(data.rounds).toEqual([
			{ startedAt: "2026-11-19T16:11:43.513987246Z", boots: 5, runs: 187, failedRuns: 0 },
			{ startedAt: "2026-11-19T10:11:03.050566699Z", boots: 5, runs: 187, failedRuns: 0 },
			{ startedAt: "2026-11-19T04:11:03.680646285Z", boots: 5, runs: 187, failedRuns: 0 },
		]);
	});

	test("lacks nothing the page shows, so the build has nothing to say", () => {
		expect(data.notes).toEqual([]);
	});
});

describe("pageData: what the pages render, as the browser gets it", () => {
	const page = pageData(data);

	test("is plain JSON: through JSON and back it is the same value", () => {
		expect(JSON.parse(JSON.stringify(page))).toEqual(page);
	});

	test("holds only the shared application shell data, and no raw Series list", () => {
		const json = JSON.stringify(page);
		for (const row of data.series) expect(json).not.toContain(row.url);
		expect(data.timetable.length).toBeGreaterThan(0);
		expect(data.regions.matrices.length).toBeGreaterThan(0);
	});

	test("the machines, the rounds, the region and the links the pages show", () => {
		expect(page.machines.map((m) => [m.instanceType, m.price.usdPerHour])).toEqual(data.machines.map((m) => [m.instanceType, m.price.usdPerHour]));
		expect(page.rounds).toEqual(data.rounds ? [...data.rounds] : null);
		expect(page.region).toBe(data.region);
		expect(page.links).toEqual({ home: "/", numbers: "/", regions: "/regions", licences: "/third-party-notices.txt", docs: "/docs/", index: data.links.index, prices: data.links.prices });
	});
});

describe("links", () => {
	test("the API's are the tree's own addresses", () => {
		expect(data.links.index).toBe("https://api.ledgermath.com/v1/index.json");
		expect(data.links.seriesList).toBe("https://api.ledgermath.com/v1/series.json");
		expect(data.links.prices).toBe("https://api.ledgermath.com/v1/prices/2026-11-19.json");
		for (const row of data.series) expect(data.links.seriesFile(row)).toBe(`https://api.ledgermath.com/v1/series/${row.id}.json`);
	});

	test("the site's own are inside the site: the home page, its table, the notices", () => {
		expect(data.links.home).toBe("/");
		expect(data.links.numbers).toBe("/");
		expect(data.links.licences).toBe("/third-party-notices.txt");
	});

	test("the documentation is at /docs/, and each benchmark's name goes to its own page there", () => {
		expect(data.links.docs).toBe("/docs/");
		for (const choice of HEADLINE_CHOICES) {
			expect(choice.readme).toBe(`/docs/benchmarks/${choice.benchmark}`);
			expect(data.links.benchmarkDocs(choice.benchmark)).toBe(`/docs/benchmarks/${choice.benchmark}`);
		}
	});

	test("no link goes to GitHub, though the tree's own docs field does", () => {
		expect(tree.index.docs).toStartWith("https://github.com/"); // the fixture is as the generator wrote it
		const links = { ...data.links, benchmarkDocs: HEADLINE_CHOICES.map((c) => data.links.benchmarkDocs(c.benchmark)) };
		expect(JSON.stringify({ links, choices: HEADLINE_CHOICES })).not.toContain("github");
	});

	test("the module's output names no other project: nothing says napkin", () => {
		const everything = JSON.stringify({ data: { ...data, links: null }, choices: HEADLINE_CHOICES });
		expect(everything.length).toBeGreaterThan(0);
		expect(everything.toLowerCase()).not.toContain("napkin");
	});
});

describe("machines", () => {
	test("five, cheapest first, each with its On-Demand Linux price as the price file writes it", () => {
		expect(data.machines.map((m) => m.instanceType)).toEqual(["m5.large", "c8i.2xlarge", "c8a.2xlarge", "i4i.2xlarge", "c6i.8xlarge"]);
		const m5 = data.machines[0]!;
		expect(m5.price.usdPerHour).toBe("0.0960000000");
		expect(m5.price.description).toBe("$0.096 per On Demand Linux m5.large Instance Hour");
		expect(m5.vcpu).toBe("2");
		for (const m of data.machines) {
			expect(m.price.unit).toBe("Hrs");
			expect(m.series.length).toBeGreaterThan(0);
		}
	});
});

describe("the headline selection", () => {
	test("14 rows × 5 machine types = 70 Series, all distinct, every cell with its figure", () => {
		expect(headlineSeries.length).toBe(70);
		expect(new Set(headlineSeries.map((row) => row.id)).size).toBe(70);
		for (const row of data.headline) {
			expect(row.cells.map((c) => c.machine.instanceType)).toEqual(data.machines.map((m) => m.instanceType));
			for (const cell of row.cells) {
				expect(cell.series === null ? null : instanceTypeOf(cell.series)).toBe(cell.machine.instanceType);
				expect(cell.figure).toEqual(leadFigure(row.choice, cell.series!));
				expect(Number.isFinite(cell.figure!.p50)).toBe(true);
			}
		}
	});

	test("rule steps 1 to 3: static build, the root volume, one thread", () => {
		for (const row of headlineSeries) {
			expect(row.build).toBe("static");
			if ("disk" in row.params) expect(row.params.disk).toBe("root_volume");
			if ("threads" in row.params) expect(row.params.threads).toBe(1);
		}
	});

	test("every benchmark of the tree has a row", () => {
		expect(HEADLINE_CHOICES.map((c) => c.benchmark).sort()).toEqual([...new Set(data.series.map((row) => row.benchmark))].sort());
	});

	test("every choice matches at most one scheduled execution per target in schedule.json", () => {
		const schedule = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", "schedule.json"), "utf8")) as {
			targets: Array<{ instance_type: string }>;
			benchmarks: Array<{
				name: string;
				builds: string[];
				service?: string;
				scope?: string;
				instance_types?: string[];
				params: Array<Record<string, unknown>>;
			}>;
		};
		const allTargets = schedule.targets.map((target) => target.instance_type);
		for (const target of allTargets) {
			for (const choice of HEADLINE_CHOICES) {
				const hits = schedule.benchmarks.flatMap((entry) => {
					if (entry.scope === "remote") return [];
					if (entry.name !== choice.benchmark) return [];
					if (!(entry.instance_types ?? allTargets).includes(target)) return [];
					if (!entry.builds.includes(choice.build)) return [];
					if ((entry.service ?? null) !== (choice.service ?? null)) return [];
					return entry.params.filter((params) => Object.entries(choice.params).every(([k, v]) => params[k] === v));
				});
				expect(hits.length, `${choice.benchmark} on ${target} matched ${hits.length} scheduled parameter sets`).toBeLessThanOrEqual(1);
			}
		}
	});

	test("http_get's remote-region Series does not collide with the primary region's headline choice", () => {
		const httpGetChoice = HEADLINE_CHOICES.find((c) => c.benchmark === "http_get")!;
		const single = data.series.find((row) => matchesChoice(httpGetChoice, row) && instanceTypeOf(row) === "c8i.2xlarge")!;
		const remote: SeriesRow = {
			...structuredClone(single),
			id: "abcdef012345",
			url: "https://api.ledgermath.com/v1/series/abcdef012345.json",
			target: { ...single.target, availability_zone_id: "use1-az1" },
		};
		const d = siteData(variant((t) => t.seriesList.series.push(remote)));
		const cell = d.headline.find((row) => row.choice.benchmark === "http_get")!.cells.find((c) => c.machine.instanceType === "c8i.2xlarge")!;
		expect(cell.series?.id).toBe(single.id);
	});

	test("http_get's 64-key pool Series does not collide with the single-key headline choice", () => {
		const httpGetChoice = HEADLINE_CHOICES.find((c) => c.benchmark === "http_get")!;
		const single = data.series.find((row) => matchesChoice(httpGetChoice, row) && instanceTypeOf(row) === "m5.large")!;
		const pool: SeriesRow = {
			...structuredClone(single),
			id: "0432ba733d50",
			url: "https://api.ledgermath.com/v1/series/0432ba733d50.json",
			params: { ...single.params, key: "http_get/v1/pool/4096", key_pool_size: 64, budget_seconds: 120 },
		};
		expect(matchesChoice(httpGetChoice, pool)).toBe(false);
		const d = siteData(variant((t) => t.seriesList.series.push(pool)));
		const cell = d.headline.find((row) => row.choice.benchmark === "http_get")!.cells.find((c) => c.machine.instanceType === "m5.large")!;
		expect(cell.series?.id).toBe(single.id);
	});

	test("multi-AZ Series in us-east-2: non-Express prefers use2-az3; S3 Express prefers same-AZ use2-az2 once counted and falls back to use2-az3 when 0 counted", () => {
		const httpGetChoice = HEADLINE_CHOICES.find((c) => c.benchmark === "http_get")!;
		const baseGet = data.series.find((row) => matchesChoice(httpGetChoice, row) && instanceTypeOf(row) === "c8i.2xlarge")!;
		const baseGetC6i = data.series.find((row) => matchesChoice(httpGetChoice, row) && instanceTypeOf(row) === "c6i.8xlarge")!;
		const cloneAs = (base: SeriesRow, id: string, az: string, opts: { service?: string; auth?: string; counted?: number } = {}): SeriesRow => {
			const row = structuredClone(base);
			row.id = id;
			row.url = `https://api.ledgermath.com/v1/series/${id}.json`;
			row.target = { provider: "aws", instance_type: base.target.instance_type, availability_zone_id: az };
			if (opts.service !== undefined) row.service = opts.service;
			if (opts.auth !== undefined) row.params = { ...row.params, auth: opts.auth };
			if (opts.counted !== undefined) {
				row.derivations.runs_v1!.counted_runs = opts.counted;
				const req = row.derivations.requests_v1 as Record<string, unknown> | undefined;
				if (req) {
					req.counted_runs = opts.counted;
					if (opts.counted === 0) req.pool = { runs: 0, requests: 0, failed: 0, phases: {} };
				}
			}
			return row;
		};

		// 1. Standard GET across all 3 AZs (with MORE runs in az1/az2): headline & timetable stay on use2-az3.
		// 2. S3 Express across az3 (counted) and az2 (0 counted): falls back to use2-az3 with "cross AZ" badge.
		const fallbackTree = variant((t) => {
			t.seriesList.series.push(
				cloneAs(baseGet, "aaa000000001", "use2-az1", { counted: 500 }),
				cloneAs(baseGet, "aaa000000002", "use2-az2", { counted: 500 }),
				cloneAs(baseGet, "bbb000000003", "use2-az3", { service: "s3_express", auth: "s3express", counted: 10 }),
				cloneAs(baseGet, "bbb000000002", "use2-az2", { service: "s3_express", auth: "s3express", counted: 0 }),
				cloneAs(baseGetC6i, "ccc000000003", "use2-az3", { service: "s3_express", auth: "s3express", counted: 10 }),
			);
		});
		const fallbackData = siteData(fallbackTree);
		const headlineC8i = fallbackData.headline.find((r) => r.choice.benchmark === "http_get")!.cells.find((c) => c.machine.instanceType === "c8i.2xlarge")!;
		expect(headlineC8i.series?.id).toBe(baseGet.id);
		const c8iIdx = fallbackData.machines.findIndex((m) => m.instanceType === "c8i.2xlarge");
		const stdRow = fallbackData.timetable.find((r) => r.key === "s3-get")!;
		expect((stdRow.cells[c8iIdx] as { id: string }).id).toBe(baseGet.id);
		const expFallbackRow = fallbackData.timetable.find((r) => r.key === "s3x-get")!;
		expect((expFallbackRow.cells[c8iIdx] as { id: string }).id).toBe("bbb000000003");
		expect(expFallbackRow.badges).toContain("cross AZ");
		expect(expFallbackRow.badges).not.toContain("same AZ");

		// 3. Once use2-az2 has counted Runs for S3 Express, it wins on c8i.2xlarge ("same AZ") while c6i.8xlarge stays on use2-az3 ("cross AZ").
		const liveAz2Tree = variant((t) => {
			t.seriesList.series.push(
				cloneAs(baseGet, "aaa000000001", "use2-az1", { counted: 500 }),
				cloneAs(baseGet, "aaa000000002", "use2-az2", { counted: 500 }),
				cloneAs(baseGet, "bbb000000001", "use2-az1", { service: "s3_express", auth: "s3express", counted: 20 }),
				cloneAs(baseGet, "bbb000000003", "use2-az3", { service: "s3_express", auth: "s3express", counted: 50 }),
				cloneAs(baseGet, "bbb000000002", "use2-az2", { service: "s3_express", auth: "s3express", counted: 2 }),
				cloneAs(baseGetC6i, "ccc000000003", "use2-az3", { service: "s3_express", auth: "s3express", counted: 10 }),
			);
		});
		const liveData = siteData(liveAz2Tree);
		const expLiveRow = liveData.timetable.find((r) => r.key === "s3x-get")!;
		expect((expLiveRow.cells[c8iIdx] as { id: string }).id).toBe("bbb000000002");
		expect(expLiveRow.badges).toContain("same AZ");
		expect(expLiveRow.badges).not.toContain("cross AZ");

		const { profiles } = machinesData(liveData);
		const c8iProfileRow = profiles.find((p) => p.facts.instanceType === "c8i.2xlarge")!.groups.flatMap((g) => g.rows).find((r) => r.key === "s3x-get")!;
		const c6iProfileRow = profiles.find((p) => p.facts.instanceType === "c6i.8xlarge")!.groups.flatMap((g) => g.rows).find((r) => r.key === "s3x-get")!;
		expect(c8iProfileRow.badges).toContain("same AZ");
		expect(c6iProfileRow.badges).toContain("cross AZ");
	});
});

describe("what a tree lacks, the page leaves out, and the build says so", () => {
	const m5 = (d: SiteData) => d.headline.find((row) => row.choice.benchmark === "hash")!.cells.find((cell) => cell.machine.instanceType === "m5.large")!;
	const hashOnM5 = m5(data).series!;

	test("no recent_rounds: no rounds, and one line saying \"Latest runs\" is left out", () => {
		const d = siteData(variant((t) => delete t.index.recent_rounds));
		expect(d.rounds).toBeNull();
		expect(d.notes).toEqual(['v1/index.json has no recent_rounds: the page is built without "Latest runs"']);
	});

	test("recent_rounds with no round: the same", () => {
		const d = siteData(variant((t) => (t.index.recent_rounds!.rounds = [])));
		expect(d.rounds).toBeNull();
		expect(d.notes).toEqual(['v1/index.json lists no round in recent_rounds: the page is built without "Latest runs"']);
	});

	test("a round's failed Runs are given as the tree counts them, never as 0 unless it says 0", () => {
		const d = siteData(variant((t) => (t.index.recent_rounds!.rounds[0]!.failed_runs = 3)));
		expect(d.rounds![0]!.failedRuns).toBe(3);
	});

	test("a headline Series the tree lacks: its cell has no Series and no figure, and the build goes on", () => {
		const d = siteData(variant((t) => (t.seriesList.series = t.seriesList.series.filter((row) => row.id !== hashOnM5.id))));
		expect(m5(d)).toMatchObject({ series: null, figure: null });
		expect(d.notes).toEqual(["no Series for hash on m5.large: its cell shows no figure"]);
		expect(d.headline.flatMap((row) => row.cells).filter((cell) => !cell.figure)).toHaveLength(1);
	});

	test("a headline Series with no figure (no counted Run): its cell has no figure", () => {
		const d = siteData(
			variant((t) => {
				const row = t.seriesList.series.find((r) => r.id === hashOnM5.id)!;
				row.derivations.runs_v1!.percentiles.time_per_repetition_ns = null;
			}),
		);
		expect(m5(d).series?.id).toBe(hashOnM5.id);
		expect(m5(d).figure).toBeNull();
		expect(m5(d).absent).toBe("no Run of this Series counts yet");
		expect(d.notes).toEqual([`Series ${hashOnM5.id} (hash on m5.large) has no time median (no Run of this Series counts yet): its cell shows none`]);
	});

	test("a headline Series whose median the tree gives as null, as the schema allows: no figure, and why", () => {
		const d = siteData(variant((t) => (t.seriesList.series.find((r) => r.id === hashOnM5.id)!.derivations.runs_v1!.percentiles.time_per_repetition_ns!.p50 = null)));
		expect(m5(d)).toMatchObject({ figure: null, absent: "the data give this Series' median as null: infinite or undefined" });
		expect(d.notes).toEqual([`Series ${hashOnM5.id} (hash on m5.large) has no time median (the data give this Series' median as null: infinite or undefined): its cell shows none`]);
	});

	test("a headline Series with a percentile given as null: the figure stands, the percentile is null, and the build says so", () => {
		const d = siteData(variant((t) => (t.seriesList.series.find((r) => r.id === hashOnM5.id)!.derivations.runs_v1!.percentiles.time_per_repetition_ns!.p95 = null)));
		expect(m5(d).figure).toMatchObject({ p95: null });
		expect(m5(d).figure!.p50).toBe(hashOnM5.derivations.runs_v1!.percentiles.time_per_repetition_ns!.p50!);
		expect(d.notes).toEqual([`Series ${hashOnM5.id} (hash on m5.large) has a percentile given as null: its title says so`]);
	});

	test("a Series that names no instance type, as the schema allows: it stands under no machine type, and the build says so", () => {
		const d = siteData(
			variant((t) => t.seriesList.series.push({ ...structuredClone(hashOnM5), id: "222222222222", url: "https://api.ledgermath.com/v1/series/222222222222.json", target: { provider: "aws", instance_type: null, availability_zone_id: "use2-az3" } })),
		);
		expect(d.notes).toEqual(["1 Series name no instance type (222222222222): they stand under no machine type, and the table leaves them out"]);
		expect(m5(d).series?.id).toBe(hashOnM5.id);
	});

	test("two Series a choice matches on one machine type: the build fails, since the rule no longer says which to show", () => {
		const t = variant((t) => t.seriesList.series.push({ ...structuredClone(hashOnM5), id: "000000000000", url: "https://api.ledgermath.com/v1/series/000000000000.json" }));
		expect(() => siteData(t)).toThrow("headline hash on m5.large: 2 Series match its settings (");
	});

	test("a machine type with no Series, Series on a type with no price, a benchmark with no choice: each said, and left out", () => {
		const d = siteData(
			variant((t) => {
				t.seriesList.series = t.seriesList.series.filter((row) => instanceTypeOf(row) !== "c6i.8xlarge").map((row) => (row.benchmark === "sort" ? { ...row, benchmark: "sort2" } : row));
				t.seriesList.series.push({ ...structuredClone(hashOnM5), id: "111111111111", url: "https://api.ledgermath.com/v1/series/111111111111.json", target: { provider: "aws", instance_type: "x9.large", availability_zone_id: "use2-az3" } });
			}),
		);
		expect(d.notes).toContain("no Series ran on c6i.8xlarge: its column shows a dash in every cell");
		expect(d.notes).toContain("Series ran on x9.large, which the newest price file does not price: the table leaves them out");
		expect(d.notes).toContain("no headline choice in src/data/headline.ts for sort2: the table leaves them out");
		expect(d.machines.map((m) => m.instanceType)).toContain("c6i.8xlarge");
	});

	test("a Series whose address is not under the tree's base: the build fails", () => {
		const t = variant((t) => (t.seriesList.series[0]!.url = "https://example.com/v1/series/x.json"));
		expect(() => siteData(t)).toThrow("is not under the tree's base https://api.ledgermath.com/");
	});
});

describe("the layouts of the Series list", () => {
	const LAYOUT_2 = join(import.meta.dir, "..", "..", "fixtures", "tree-layout-2");
	const before = readTree(LAYOUT_2);
	/** A Series by what it measured and where, whatever its id: a layout-2 id and a layout-3 id of one Series differ. */
	const keyOf = (row: SeriesRow): string => JSON.stringify([row.benchmark, Object.entries(row.params).sort(), row.build, instanceTypeOf(row), row.target.availability_zone_id ?? null]);

	test("layout 3, the fixture tree: each row gives its target and service, and Method runs v1's summary, as written", () => {
		const raw = JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8")) as { series: Record<string, unknown>[] };
		for (const row of raw.series) {
			expect(Object.keys(row)).toEqual(expect.arrayContaining(["target", "service"]));
			expect(Object.keys(row)).not.toContain("instance_type");
			expect(Object.keys(row.derivations as object)).not.toContain("series_v1");
		}
		const memory = tree.seriesList.series.find((row) => row.benchmark === "memory_read" && instanceTypeOf(row) === "c6i.8xlarge")!;
		expect(memory.target).toEqual({ provider: "aws", instance_type: "c6i.8xlarge", availability_zone_id: "use2-az3" });
		expect(memory.service).toBeNull();
		expect(tree.seriesList.series.filter((row) => row.benchmark === "http_get").every((row) => row.service === "s3_fixtures")).toBe(true);
		expect(memory.derivations.runs_v1!.counted_runs).toBeGreaterThan(0);
	});

	test("layout 2, as the API served it until it was migrated: each row is read as layout 3 writes it, the same figures under runs_v1", () => {
		const raw = JSON.parse(readFileSync(join(LAYOUT_2, "v1", "series.json"), "utf8")) as { series: Array<Record<string, any>> };
		expect(raw.series.every((row) => "instance_type" in row && "series_v1" in row.derivations && !("target" in row))).toBe(true);
		expect(before.seriesList.series.length).toBe(raw.series.length);
		before.seriesList.series.forEach((row, i) => {
			const old = raw.series[i]!;
			expect(row.target).toEqual({ provider: "aws", instance_type: old.instance_type, availability_zone_id: old.availability_zone_id });
			expect(row.service).toBeNull();
			expect(row.derivations.runs_v1).toEqual(old.derivations.series_v1);
			expect(Object.keys(row)).not.toContain("instance_type");
			expect(Object.keys(row)).not.toContain("availability_zone_id");
			expect(Object.keys(row.derivations)).not.toContain("series_v1");
			expect([row.id, row.url, row.runs]).toEqual([old.id, old.url, old.runs]);
		});
	});

	test("the two give the same page: every Series' figures, every machine and every headline cell's figure, Series for Series", () => {
		const after = new Map(tree.seriesList.series.map((row) => [keyOf(row), row] as const));
		expect(after.size).toBe(before.seriesList.series.length);
		for (const row of before.seriesList.series) {
			const same = after.get(keyOf(row));
			expect([keyOf(row), same === undefined]).toEqual([keyOf(row), false]);
			const { method: _was, ...figures } = row.derivations.runs_v1!;
			const { method: _is, ...now } = same!.derivations.runs_v1!;
			expect(now).toEqual(figures);
			expect(same!.runs).toBe(row.runs);
		}
		const old = siteData(before);
		expect(old.machines.map((m) => [m.instanceType, m.series.length])).toEqual(data.machines.map((m) => [m.instanceType, m.series.length]));
		expect(old.headline.map((row) => row.cells.map((cell) => cell.figure))).toEqual(data.headline.map((row) => row.cells.map((cell) => cell.figure)));
		expect(old.notes).toEqual(data.notes);
	});

	test("a list with rows of neither shape is refused, naming the row and the field", () => {
		const raw = JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8")) as { series: Array<Record<string, any>> };
		const { target: _target, ...lacking } = raw.series[0]!;
		raw.series[0] = lacking;
		expect(() => parseSeriesList(raw, "v1/series.json")).toThrow("v1/series.json: series[0].target is not an object");
		const layout2 = JSON.parse(readFileSync(join(LAYOUT_2, "v1", "series.json"), "utf8")) as { series: Array<Record<string, any>> };
		expect(Object.keys(layout2.series[0]!.derivations)).toEqual(["series_v1"]);
		delete layout2.series[0]!.derivations.series_v1;
		expect(() => parseSeriesList(layout2, "v1/series.json")).toThrow("v1/series.json: series[0].derivations names no Method: a Series is derived by at least one");
		// Runs v1 given, but not as an object: refused, as before.
		const broken = JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8")) as { series: Array<Record<string, any>> };
		broken.series[0]!.derivations.runs_v1 = null;
		expect(() => parseSeriesList(broken, "v1/series.json")).toThrow("v1/series.json: series[0].derivations.runs_v1 is not an object");
	});

	test("layout 3 lets a Series be derived by requests v1 alone: such a row is read, and only its own headline cell goes without a figure", () => {
		const raw = JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8")) as { series: Array<Record<string, any>> };
		const chosen = tree.seriesList.series.find((row) => row.benchmark === "http_get" && row.params.object_bytes === 4096 && row.params.connection === "reused" && instanceTypeOf(row) === "m5.large")!;
		const i = raw.series.findIndex((row) => row.id === chosen.id);
		expect(Object.keys(raw.series[i]!.derivations)).toEqual(["runs_v1", "requests_v1"]);
		delete raw.series[i]!.derivations.runs_v1;
		const list = parseSeriesList(raw, "v1/series.json");
		expect(list.fromLayout2).toBeUndefined();
		const row = list.series[i]!;
		expect(Object.keys(row.derivations)).toEqual(["requests_v1"]);
		const d = siteData({ ...tree, seriesList: list });
		const cells = d.headline.flatMap((r) => r.cells.map((cell) => ({ choice: r.choice, cell })));
		const its = cells.find(({ cell }) => cell.series?.id === chosen.id)!;
		expect(its.choice.label).toBe("GET 4 KiB from S3");
		expect(its.cell).toMatchObject({ figure: null, absent: "Method runs v1 does not derive this Series, so the data give it no runs v1 figures" });
		expect(d.notes).toEqual([`Series ${chosen.id} (http_get on m5.large) has no time median (Method runs v1 does not derive this Series, so the data give it no runs v1 figures): its cell shows none`]);
		// Every other cell as before.
		for (const { cell } of cells) if (cell !== its.cell) expect(cell.figure).not.toBeNull();
		expect(cells.filter(({ cell }) => cell.figure === null)).toHaveLength(1);
		expect(() => pageData(d)).not.toThrow();
	});
});

describe("the headline selection names the Service it shows", () => {
	const LAYOUT_2 = join(import.meta.dir, "..", "..", "fixtures", "tree-layout-2");
	const s3 = HEADLINE_CHOICES.find((choice) => choice.label === "GET 4 KiB from S3")!;
	const cell = (d: SiteData, choice: HeadlineChoice, type: string) => d.headline.find((row) => row.choice === choice)!.cells.find((c) => c.machine.instanceType === type)!;
	const chosen = cell(data, s3, "m5.large").series!;
	const withService = (service: string | null, id = chosen.id): SeriesRow => ({ ...structuredClone(chosen), id, url: `https://api.ledgermath.com/v1/series/${id}.json`, service });

	test("GET 4 KiB from S3 is of s3_fixtures; every other choice of no Service", () => {
		expect(s3.service).toBe("s3_fixtures");
		expect(chosen.service).toBe("s3_fixtures");
		for (const choice of HEADLINE_CHOICES) if (choice !== s3) expect(choice.service).toBeUndefined();
		for (const row of data.headline) for (const c of row.cells) expect(c.series!.service).toBe(row.choice.service ?? null);
	});

	for (const service of ["other_service", null]) {
		test(`layout 3: the matching http_get row of Service ${JSON.stringify(service)} does not stand for GET 4 KiB from S3, alone or beside s3_fixtures'`, () => {
			const alone = siteData(variant((t) => (t.seriesList.series = t.seriesList.series.map((row) => (row.id === chosen.id ? withService(service) : row)))));
			expect(cell(alone, s3, "m5.large")).toMatchObject({ series: null, figure: null });
			expect(alone.notes).toEqual(["no Series for http_get on m5.large: its cell shows no figure"]);
			expect(matchesChoice(s3, withService(service), false)).toBe(false);
			const beside = siteData(variant((t) => t.seriesList.series.push(withService(service, "333333333333"))));
			expect(cell(beside, s3, "m5.large").series?.id).toBe(chosen.id);
			expect(beside.notes).toEqual([]);
		});
	}

	test("a machine choice of no Service does not take a Series that measured one", () => {
		const hash = HEADLINE_CHOICES.find((choice) => choice.benchmark === "hash")!;
		const hashOnM5 = cell(data, hash, "m5.large").series!;
		const d = siteData(variant((t) => t.seriesList.series.push({ ...structuredClone(hashOnM5), id: "444444444444", url: "https://api.ledgermath.com/v1/series/444444444444.json", service: "s3_fixtures" })));
		expect(cell(d, hash, "m5.large").series?.id).toBe(hashOnM5.id);
	});

	test("layout 2, read through the fallback: its rows of no Service still stand for GET 4 KiB from S3, one per machine type", () => {
		const before = readTree(LAYOUT_2);
		expect(before.seriesList.fromLayout2).toBe(true);
		expect(tree.seriesList.fromLayout2).toBeUndefined();
		const old = siteData(before);
		const row = old.headline.find((r) => r.choice === s3)!;
		for (const c of row.cells) expect([c.series?.service, c.figure === null]).toEqual([null, false]);
		expect(matchesChoice(s3, withService(null), true)).toBe(true);
		expect(matchesChoice(s3, withService("other_service"), true)).toBe(false);
	});
});

describe("readTree", () => {
	test("refuses what is not a tree the site can be built from, saying what is wrong", () => {
		expect(() => readTree(join(FIXTURE, "nothing-here"))).toThrow("is not a directory");
		expect(() => readTree(onDisk((path, json) => (path === "v1/series.json" ? undefined : json)))).toThrow("v1/series.json is missing from the tree");
		expect(() => readTree(onDisk((path, json) => (path === "v1/index.json" ? "{not json" : json)))).toThrow("v1/index.json in the tree at");
		expect(() => readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, schema: "ledgermath.api.index/2" } : json)))).toThrow(
			'v1/index.json: schema is "ledgermath.api.index/2", not "ledgermath.api.index/1"',
		);
		expect(() =>
			readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, series: { ...(json.series as object), url: "https://elsewhere.example/v1/series.json" } } : json))),
		).toThrow("v1/index.json: series.url is \"https://elsewhere.example/v1/series.json\", which is not under the tree's base https://api.ledgermath.com/");
		expect(() =>
			readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, series: { ...(json.series as object), url: "https://api.ledgermath.com/v1/../secret.json" } } : json))),
		).toThrow("whose path is not a plain path to a JSON file under v1/");
		expect(() => readTree(onDisk((path, json) => (path === "v1/series.json" ? { ...json, count: 186 } : json)))).toThrow("v1/series.json: count is 186, but the file lists 187 Series");
	});

	test("refuses recent_rounds that are not newest first, or count more failed Runs than Runs", () => {
		const rounds = (list: unknown[]) => onDisk((path, json) => (path === "v1/index.json" ? { ...json, recent_rounds: { rounds: list } } : json));
		const r = (started_at: string, failed_runs = 0) => ({ started_at, boots: 5, runs: 187, failed_runs });
		expect(() => readTree(rounds([r("2026-11-19T04:11:03Z"), r("2026-11-19T10:11:03Z")]))).toThrow("recent_rounds.rounds[1].started_at is later than the round before it");
		expect(() => readTree(rounds([r("2026-11-19T04:11:03Z", 188)]))).toThrow("recent_rounds.rounds[0].failed_runs is 188, more than the round's 187 Runs");
		expect(() => readTree(rounds([{ ...r("2026-11-19T04:11:03Z"), boots: -1 }]))).toThrow("recent_rounds.rounds[0].boots is not a whole number from 0");
		expect(readTree(rounds([r("2026-11-19T10:11:03.5Z", 2), r("2026-11-19T10:11:03.499999999Z")])).index.recent_rounds!.rounds[0]!.failed_runs).toBe(2);
	});

	test("refuses a moment with the shape of one that is not on the calendar", () => {
		const rounds = (started_at: string) => onDisk((path, json) => (path === "v1/index.json" ? { ...json, recent_rounds: { rounds: [{ started_at, boots: 1, runs: 1, failed_runs: 0 }] } } : json));
		for (const bad of ["2026-13-03T12:00:00Z", "2026-00-03T12:00:00Z", "2026-02-30T12:00:00Z", "2026-12-03T24:00:00Z", "2026-12-03T12:60:00Z", "2026-12-03T12:00:60Z"]) {
			expect(() => readTree(rounds(bad))).toThrow(`recent_rounds.rounds[0].started_at is not a moment on the calendar: "${bad}"`);
		}
		expect(readTree(rounds("2028-02-29T23:59:59.999999999Z")).index.recent_rounds!.rounds[0]!.started_at).toBe("2028-02-29T23:59:59.999999999Z");
	});

	test("takes every null the Series list's schema allows, in any Series, used by the page or not", () => {
		const t = readTree(
			onDisk((path, json) => {
				if (path !== "v1/series.json") return json;
				const rows = json.series as any[];
				rows[0].derivations.runs_v1.percentiles.bytes_per_second.p95 = null;
				rows[1].derivations.runs_v1.percentiles.bytes_per_second.p50 = null;
				rows[2].derivations.runs_v1.percentiles.time_per_repetition_ns = { ...rows[2].derivations.runs_v1.percentiles.time_per_repetition_ns, p5: null, p50: null, p95: null };
				rows[3].target.instance_type = null;
				rows[4].target.availability_zone_id = null;
				return json;
			}),
		);
		expect(t.seriesList.series[1]!.derivations.runs_v1!.percentiles.bytes_per_second!.p50).toBeNull();
		expect(instanceTypeOf(t.seriesList.series[3]!)).toBeNull();
		expect(t.seriesList.series[4]!.target.availability_zone_id).toBeNull();
		expect(() => siteData(t)).not.toThrow();
	});

	test("refuses a tree whose files are of two publications, saying so", () => {
		// The verifier's case: one day's table of contents with an earlier day's Series list, both of 187 Series.
		const newer = (json: Record<string, unknown>) => ({ ...json, newest_run_started_at: "2026-11-24T22:36:16.314088296Z" });
		expect(() => readTree(onDisk((path, json) => (path === "v1/index.json" ? newer(json) : json)))).toThrow(
			/holds files of two publications of the API, and the site is never built from such a tree \(fetch a new one\): the newest Run's start, in the table of contents and in the Series list: "2026-11-24T22:36:16\.314088296Z" and "2026-11-19T17:07:23\.182448102Z"$/,
		);
		expect(() => readTree(onDisk((path, json) => (path === "v1/series.json" ? { ...json, index: "https://mirror.example/v1/index.json" } : json)))).toThrow(
			"the table of contents' address, as itself and as the Series list gives it",
		);
		expect(() => readTree(onDisk((path, json) => (path === "v1/prices/2026-11-19.json" ? { ...json, fetched_at: "2026-11-18T03:23:19.099Z" } : json)))).toThrow(
			"the newest price file's date, in the table of contents and as the file's fetch time gives it",
		);
		expect(() =>
			readTree(
				onDisk((path, json) => {
					if (path === "v1/series.json") return { ...json, count: 186, series: (json.series as unknown[]).slice(1) };
					return json;
				}),
			),
		).toThrow('the count of Series, in the table of contents and in the Series list: 187 and 186');
	});

	test("refuses a table of contents and a Series list of two layouts, which agree on everything else, at the cutover", () => {
		// The two fixtures are one publication written in two layouts: the same count, newest Run and price date.
		const layout2List = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "fixtures", "tree-layout-2", "v1", "series.json"), "utf8"));
		const layout3List = JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8"));
		const withList = (list: unknown, layout: number | undefined) =>
			onDisk((path, json) => (path === "v1/series.json" ? list : path === "v1/index.json" ? { ...json, layout } : json));
		expect(() => readTree(withList(layout2List, 3))).toThrow(
			/two publications of the API.*: the layout, in the table of contents and as the Series list's rows are written: 3 and before layout 3$/,
		);
		expect(() => readTree(withList(layout3List, 2))).toThrow("the layout, in the table of contents and as the Series list's rows are written: 2 and layout 3");
		// A table of contents with no layout was written before the API gave one: before layout 3.
		expect(() => readTree(withList(layout3List, undefined))).toThrow("the layout, in the table of contents and as the Series list's rows are written: none (before layout 3) and layout 3");
		// Of one layout, they are read.
		expect(readTree(withList(layout3List, 3)).seriesList.fromLayout2).toBeUndefined();
		expect(readTree(withList(layout3List, 4)).index.layout).toBe(4);
		expect(readTree(withList(layout2List, 2)).seriesList.fromLayout2).toBe(true);
		expect(readTree(withList(layout2List, undefined)).seriesList.fromLayout2).toBe(true);
		// A list of no rows shows no layout, and is held to none.
		const empty = (list: Record<string, unknown>) => ({ ...list, count: 0, newest_run_started_at: null, series: [] });
		const none = (layout: number) =>
			onDisk((path, json) => (path === "v1/series.json" ? empty(json) : path === "v1/index.json" ? { ...json, layout, newest_run_started_at: null, series: { ...(json.series as object), count: 0 } } : json));
		expect(readTree(none(2)).seriesList.series).toEqual([]);
		expect(readTree(none(3)).seriesList.series).toEqual([]);
	});

	test("refuses a layout that is not a whole number from 1", () => {
		for (const layout of [0, -1, 2.5, "3", null]) {
			expect(() => readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, layout } : json)))).toThrow("v1/index.json: layout is");
		}
	});

	test("refuses a table of contents that names no price file, saying why", () => {
		expect(() => readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, prices: { ...(json.prices as object), newest: null } } : json)))).toThrow(
			"v1/index.json: prices.newest is null: the API holds no price file, and the page's machine types and prices come from the newest one",
		);
	});

	test("takes a member it does not know as version 1 allows, and reads a tree from before recent_rounds", () => {
		const t = readTree(onDisk((path, json) => (path === "v1/index.json" ? { ...json, recent_rounds: undefined, something_new: [1, 2, 3] } : json)));
		expect(t.index.recent_rounds).toBeUndefined();
		expect(t.index.something_new).toEqual([1, 2, 3]);
	});

	test("compares moments to the nanosecond, whatever the fraction's length", () => {
		expect(compareMoments("2026-11-19T10:11:03.5Z", "2026-11-19T10:11:03.499999999Z")).toBe(1);
		expect(compareMoments("2026-11-19T10:11:03Z", "2026-11-19T10:11:03.000Z")).toBe(0);
		expect(compareMoments("2026-11-18T23:59:59.9Z", "2026-11-19T00:00:00Z")).toBe(-1);
	});
});

describe("exact figures", () => {
	test("plain writes exponents out", () => {
		expect(plain(1.5e-7)).toBe("0.00000015");
		expect(plain(2e21)).toBe("2000000000000000000000");
		expect(plain(19868635157.971607)).toBe("19868635157.971607");
		expect(plain(-0.5)).toBe("-0.5");
	});

	test("shift moves the point and drops nothing", () => {
		expect(shift("19868635157.971607", -9)).toBe("19.868635157971607");
		expect(shift("51.53851746022701", -3)).toBe("0.05153851746022701");
		expect(shift("172640713.75", -6)).toBe("172.64071375");
		expect(shift("0.096", 3)).toBe("96");
		expect(shift("-12.5", -1)).toBe("-1.25");
		expect(shift("0", -9)).toBe("0");
	});

	test("halve divides by a power of two exactly", () => {
		expect(halve("1073741824", 30)).toBe("1");
		expect(halve("131072", 10)).toBe("128");
		expect(halve("1", 1)).toBe("0.5");
		expect(halve("125829120.5", 20)).toBe("120.0000004768371582031250".replace(/0+$/, ""));
	});

	test("rounding, half away from zero", () => {
		expect(roundSignificant("19.868635157971607", 4)).toBe("19.87");
		expect(roundSignificant("999.96", 4)).toBe("1000");
		expect(roundSignificant("0.0999", 2)).toBe("0.10");
		expect(roundSignificant("10.0012", 4)).toBe("10.00");
		expect(roundSignificant("9.996", 3)).toBe("10.0");
		expect(roundSignificant("12.5000", 3)).toBe("12.5");
		expect(roundSignificant("19868635157.971607", 4)).toBe("19870000000");
		expect(roundSignificant("-2.345", 3)).toBe("-2.35");
		expect(roundSignificant("12", 4)).toBe("12");
		expect(roundPlaces("1.2345", 2)).toBe("1.23");
		expect(roundPlaces("-1.235", 2)).toBe("-1.24");
		expect(roundPlaces("1.2", 3)).toBe("1.2");
		expect(roundPlaces("1.2001", 2)).toBe("1.20");
		expect(roundPlaces("0.004", 2)).toBe("0.00");
		expect(roundPlaces("9.996", 2)).toBe("10.00");
		expect(roundPlaces("0.5", 0)).toBe("1");
	});

	test("group", () => {
		expect(group("6335")).toBe("6,335");
		expect(group("19868635157.971607", ",")).toBe("19,868,635,157.971607");
		expect(group("19868635157.971607", " ", " ")).toBe("19 868 635 157.971 607");
		expect(group("-1000")).toBe("-1,000");
	});

	test("formatters keep the full figure beside the short one", () => {
		const rate = formatRate(19868635157.971607);
		expect(rate).toMatchObject({ full: "19.868635157971607", short: "19.87", unit: "GB/s", rounded: true, source: "19868635157.971607 B/s" });
		expect(formatRate(131072000, { system: "iec" })).toMatchObject({ full: "125", unit: "MiB/s", rounded: false });
		const time = formatDuration(172640713.75);
		expect(time).toMatchObject({ full: "172.64071375", short: "172.6", unit: "ms", source: "172640713.75 ns" });
		expect(formatDuration(51.53851746022701, { unit: "ns", significant: 20 })).toMatchObject({ full: "51.53851746022701", rounded: false });
		expect(formatBytes(1073741824)).toMatchObject({ full: "1", unit: "GiB", rounded: false });
		expect(formatBytes(1073741824, { system: "si" })).toMatchObject({ full: "1.073741824", unit: "GB" });
		expect(formatCount(6335)).toMatchObject({ full: "6,335", rounded: false });
		expect(formatUsd("0.6860000000", { per: "hour" })).toMatchObject({ full: "0.686", unit: "USD/hour", source: "0.6860000000 USD/hour", rounded: false });
	});

	test("a figure per one of a repetition's parts: an exact division by a power of ten, nothing else", () => {
		expect(powerOfTen(1)).toBe(0);
		expect(powerOfTen(10000)).toBe(4);
		expect(() => powerOfTen(2048)).toThrow();
		expect(() => powerOfTen(0)).toThrow();
		expect(() => powerOfTen(10.5)).toThrow();
		expect(perUnit(175035.7981262207, 10000)).toBe("17.50357981262207");
		expect(perUnit("765134.14", 10000)).toBe("76.513414");
		expect(perUnit(3, 1000)).toBe("0.003");
		expect(() => perUnit(100, 3)).toThrow();
		const each = formatDurationPerUnit(175035.7981262207, { count: 10000, of: "critical section" });
		expect(each).toMatchObject({ full: "17.50357981262207", short: "17.50", unit: "ns", rounded: true, source: "175035.7981262207 ns", per: { count: 10000, of: "critical section" } });
		expect(formatDurationPerUnit(25000000, { count: 1000, of: "x" })).toMatchObject({ full: "25", unit: "µs", rounded: false });
		expect(formatDurationPerUnit(175035.7981262207, { count: 10000, of: "critical section" }, { unit: "µs", significant: 3 })).toMatchObject({ full: "0.01750357981262207", short: "0.0175" });
		// Every headline choice with a `per` divides exactly.
		for (const row of data.headline) {
			const per = row.choice.per;
			if (!per) continue;
			for (const cell of row.cells) {
				const p50 = cell.figure!.p50;
				expect(formatDurationPerUnit(p50, per).full).toBe(shift(shift(plain(p50), -powerOfTen(per.count)), 0));
			}
		}
	});

	test("moments keep their nanoseconds", () => {
		const m = formatMoment("2026-11-19T17:07:23.182448102Z");
		expect(m.full).toBe("2026-11-19 17:07:23.182448102 UTC");
		expect(m.date).toBe("2026-11-19");
		expect(m.minute).toBe("17:07");
		expect(m.longDate).toBe("19 November 2026");
	});
});
