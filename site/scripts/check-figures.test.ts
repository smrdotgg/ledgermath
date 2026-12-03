// The site built for real from the fixture tree and from changed copies of it, and the
// figures on each held to its tree by scripts/check-figures.ts; then pages changed by hand,
// each of which the check must refuse. Run with `bun test` inside site/.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { instanceTypeOf, readTree, type Tree } from "../src/data/tree";
import { NO_TREE, REPOSITORY } from "./build";
import { checkCompareFigures, checkFigures, checkFindingsFigures, checkOpFigures } from "./check-figures";
import { fixtureFindings } from "../fixtures/findings";
import { fixtureSeriesFiles } from "../fixtures/series-files";
import { SHOWDOWN_META } from "../src/data/showdowns";
import { opBenchmarks } from "../src/data/ops";
import { checkOutput } from "./check-output";

const SITE = join(import.meta.dir, "..");
const FIXTURE = join(SITE, "fixtures", "tree");

const work = mkdtempSync(join(tmpdir(), "site-figures-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A copy of the fixture tree in a new directory, each file as CHANGE leaves its JSON. */
function treeCopy(name: string, change: (path: string, json: Record<string, any>) => void = () => {}): string {
	const dir = join(work, `tree-${name}`);
	for (const path of ["v1/index.json", "v1/series.json", "v1/prices/2026-11-19.json"]) {
		const json = JSON.parse(readFileSync(join(FIXTURE, path), "utf8")) as Record<string, any>;
		change(path, json);
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), JSON.stringify(json, null, 1));
	}
	return dir;
}

type Built = { out: string; status: number; stdout: string; stderr: string; raw: string; html: string; regionsRaw: string; regionsHtml: string; tree: Tree };

/** HTML without Solid's hydration markers and keys, which say nothing a reader sees. */
const withoutHydration = (html: string) => html.replace(/<!--[^>]*-->/g, "").replace(/ _hk=\w+/g, "");

function build(tree: string, name: string, env: Record<string, string> = {}): Built {
	const out = join(work, `site-${name}`);
	const run = Bun.spawnSync(["bun", "scripts/build.ts", "--tree", tree, "--out", out], {
		cwd: SITE,
		env: { ...process.env, LEDGERMATH_TREE: "", ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = run.stdout.toString();
	const stderr = run.stderr.toString();
	let raw = "";
	let regionsRaw = "";
	try {
		raw = readFileSync(join(out, "index.html"), "utf8");
		regionsRaw = readFileSync(join(out, "regions", "index.html"), "utf8");
	} catch {}
	return { out, status: run.exitCode ?? -1, stdout, stderr, raw, html: withoutHydration(raw), regionsRaw, regionsHtml: withoutHydration(regionsRaw), tree: readTree(tree) };
}

let fixture: Built;
let lacking: Built;
let failing: Built;
let nulls: Built;
let requestsOnly: Built;
let withFindings: Built;
let indexFindings: Built;

const hashOn = (tree: Tree, type: string) => tree.seriesList.series.find((r) => r.benchmark === "hash" && instanceTypeOf(r) === type && r.params.algorithm === "sha256" && r.params.size_bytes === 64 && r.build === "static")!;
const s3On = (tree: Tree, type: string) => tree.seriesList.series.find((r) => r.benchmark === "http_get" && instanceTypeOf(r) === type && r.params.object_bytes === 4096 && r.params.connection === "reused" && r.build === "static")!;
const sortOn = (tree: Tree, type: string) => tree.seriesList.series.find((r) => r.benchmark === "sort" && instanceTypeOf(r) === type && r.build === "static")!;

beforeAll(() => {
	const tree = readTree(FIXTURE);
	const hashC8i = hashOn(tree, "c8i.2xlarge");
	const p95Gone = hashOn(tree, "m5.large");
	const untyped = sortOn(tree, "i4i.2xlarge");
	const unused = tree.seriesList.series.find((r) => r.benchmark === "memory_read" && r.build === "dynamic")!;
	nulls = build(
		treeCopy("nulls", (path, json) => {
			if (path !== "v1/series.json") return;
			const find = (id: string) => json.series.find((r: { id: string }) => r.id === id);
			find(hashC8i.id).derivations.runs_v1.percentiles.time_per_repetition_ns.p50 = null;
			find(p95Gone.id).derivations.runs_v1.percentiles.time_per_repetition_ns.p95 = null;
			find(untyped.id).target.instance_type = null;
			find(unused.id).derivations.runs_v1.percentiles.bytes_per_second.p50 = null;
		}),
		"nulls",
	);
	fixture = build(FIXTURE, "fixture");
	lacking = build(
		treeCopy("lacking", (path, json) => {
			if (path === "v1/index.json") {
				delete json.recent_rounds;
				json.series.count -= 1;
			}
			if (path === "v1/series.json") {
				json.series = json.series.filter((r: { id: string }) => r.id !== hashC8i.id);
				json.count -= 1;
			}
		}),
		"lacking",
	);
	const s3 = s3On(tree, "c8i.2xlarge");
	requestsOnly = build(
		treeCopy("requests-only", (path, json) => {
			if (path === "v1/series.json") delete json.series.find((r: { id: string }) => r.id === s3.id).derivations.runs_v1;
		}),
		"requests-only",
	);
	failing = build(
		treeCopy("failing", (path, json) => {
			if (path === "v1/index.json") json.recent_rounds.rounds[0].failed_runs = 3;
		}),
		"failing",
	);
	// The findings: v1/findings.json and the Series file of its multimodal finding (whose Runs then
	// resolve); and a tree with the table of contents' list alone.
	const { file, entry } = fixtureFindings();
	const findingsTree = treeCopy("findings", (path, json) => {
		if (path === "v1/index.json") json.findings = entry;
	});
	writeFileSync(join(findingsTree, "v1", "findings.json"), JSON.stringify(file));
	const opened = fixtureSeriesFiles().find((f) => f.id === (file.findings[1] as { series_id: string }).series_id)!;
	mkdirSync(dirname(join(findingsTree, opened.path)), { recursive: true });
	writeFileSync(join(findingsTree, opened.path), opened.body);
	withFindings = build(findingsTree, "findings");
	indexFindings = build(
		treeCopy("index-findings", (path, json) => {
			if (path === "v1/index.json") json.findings = entry;
		}),
		"index-findings",
	);
}, 240_000);

describe("the build", () => {
	test("from the fixture tree: the home page, /regions and the documentation build cleanly", () => {
		expect(fixture.status).toBe(0);
		expect(fixture.html).toContain('id="row-hash-sha256"');
		expect(fixture.regionsHtml).toContain("Between Regions");
		expect(readFileSync(join(fixture.out, "docs", "index.html"), "utf8")).toMatch(/>All pages<\/h2>|Every page of LedgerMath's documentation, by section\./);
	});

	test("with no tree given, fails and says so, never building from old numbers", () => {
		const run = Bun.spawnSync(["bun", "scripts/build.ts", "--out", join(work, "site-none")], { cwd: SITE, env: { ...process.env, LEDGERMATH_TREE: "" }, stderr: "pipe" });
		expect(run.exitCode).toBe(2);
		expect(run.stderr.toString()).toContain(NO_TREE);
	});

	test("from a directory that is not a tree, fails, saying why", () => {
		const run = Bun.spawnSync(["bun", "scripts/build.ts", "--out", join(work, "site-nothing")], { cwd: SITE, env: { ...process.env, LEDGERMATH_TREE: join(work, "nothing") }, stderr: "pipe" });
		expect(run.exitCode).toBe(1);
		expect(run.stderr.toString()).toContain("is not a directory");
	});

	test("from a tree without recent_rounds and without one Series: builds without Latest runs and invents nothing", () => {
		expect(lacking.status).toBe(0);
		expect(lacking.stdout).toContain('note: v1/index.json has no recent_rounds: the page is built without "Latest runs"');
		expect(lacking.html).not.toContain("Latest runs");
		expect(lacking.html).not.toContain('class="latest"');
	});

	test("from a tree with nulls and from a requests-only S3 Series: builds cleanly", () => {
		expect(nulls.status).toBe(0);
		expect(requestsOnly.status).toBe(0);
		const s3 = s3On(requestsOnly.tree, "c8i.2xlarge");
		expect(Object.keys(s3.derivations)).toEqual(["requests_v1"]);
		expect(checkFigures(requestsOnly.html, requestsOnly.tree).problems).toEqual([]);
	});

	test("a round with failed Runs says how many; the others say 0 because the tree does", () => {
		expect(failing.status).toBe(0);
		expect(failing.html).toContain("5 machines · 187 Runs · 3 failed");
		expect(failing.html.match(/187 Runs · 0 failed/g)).toHaveLength(2);
	});
});

describe("checkFigures passes", () => {
	test("the home page and /regions built from the fixture tree", () => {
		const home = checkFigures(fixture.html, fixture.tree);
		expect(home.problems).toEqual([]);
		expect(home.figures).toBeGreaterThan(20);
		expect(home.prices).toBe(5);
		expect(home.rounds).toBe(3);

		const rg = checkFigures(fixture.regionsHtml, fixture.tree, "regions/index.html", { home: false, regions: true });
		expect(rg.problems).toEqual([]);
		// The 7×7 matrix, and the Same AZ vs cross AZ card's five rows of two.
		expect(rg.figures + rg.dashes + rg.prices).toBe(49 + 10);
	});

	test("the pages built from lacking, failing, and nulls trees", () => {
		expect(checkFigures(lacking.html, lacking.tree).problems).toEqual([]);
		expect(checkFigures(lacking.html, lacking.tree).rounds).toBe(0);
		expect(checkFigures(failing.html, failing.tree).problems).toEqual([]);
		expect(checkFigures(nulls.html, nulls.tree).problems).toEqual([]);
	});

	test("each page as the build wrote it, hydration markers and keys in, reads as without them", () => {
		for (const built of [fixture, lacking, failing, nulls]) {
			expect(built.raw).toContain(" _hk=");
			expect(checkFigures(built.raw, built.tree)).toEqual(checkFigures(built.html, built.tree));
		}
	});

	test("and the output check passes each built site: words, links, budget", () => {
		for (const built of [fixture, lacking, failing, nulls]) expect(checkOutput(built.out).problems).toEqual([]);
	}, 15_000);
});

describe("checkFigures refuses", () => {
	const problems = (html: string, tree = fixture.tree) => checkFigures(html, tree).problems;

	test("a P50 figure shown with a digit changed", () => {
		const html = fixture.html.replace(/(<tr id="row-hash-sha256"[\s\S]*?<td class="num"><span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(html).not.toBe(fixture.html);
		expect(problems(html)).toEqual([expect.stringMatching(/row "SHA-256 of 64 B" P50 shows .*; expected/)]);
	});

	test("a P50 title run count changed", () => {
		const html = fixture.html.replace(/\(median across (\d+) runs\)/, (_, n: string) => `(median across ${Number(n) + 1} runs)`);
		expect(html).not.toBe(fixture.html);
		expect(problems(html)).toEqual([expect.stringMatching(/P50 title is .*; expected/)]);
	});

	test("a machine pill price changed", () => {
		const html = fixture.html.replace("($0.096/h).", "($0.095/h).");
		expect(html).not.toBe(fixture.html);
		expect(problems(html).some((p) => p.includes("m5.large pill title is"))).toBe(true);
	});

	test("a ruler marker figure changed", () => {
		const html = fixture.html.replace(/(<button type="button" class="ruler-label" title="[^"]+"><span>[^<]+<\/span><span class="muted">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(html).not.toBe(fixture.html);
		expect(problems(html)).toEqual([expect.stringMatching(/ruler marker .* shows .*; expected/)]);
	});

	test("a figure the check does not know, in the text or in a title", () => {
		expect(problems(fixture.html.replace("</main>", "<p>Up to 42% faster.</p></main>"))).toEqual(['index.html: a figure this check does not know, in <p>: "Up to 42% faster."']);
		expect(problems(fixture.html.replace('<h2 id="numbers">', '<h2 id="numbers" title="Since 2026">'))).toEqual([
			'index.html: a title this check does not know holds a digit, on <h2>: "Since 2026"',
		]);
	});

	test("a round's counts or start changed, or \"Latest runs\" missing while the tree gives rounds", () => {
		expect(problems(fixture.html.replace("187 Runs · 0 failed", "187 Runs · 1 failed"))).toEqual([
			'index.html: "Latest runs" item 1 says "5 machines · 187 Runs · 1 failed"; the tree gives "5 machines · 187 Runs · 0 failed"',
		]);
		expect(problems(fixture.html.replace(">19 Nov 2026, 16:11 UTC<", ">19 Nov 2026, 16:12 UTC<"))[0]).toContain('"Latest runs" item 1 says "19 Nov 2026, 16:12 UTC"');
		expect(problems(fixture.html.replace(/<section class="latest"[\s\S]*?<\/section>/, ""))).toEqual(['index.html: the tree gives recent_rounds, but the page has no "Latest runs"']);
		expect(problems(fixture.html, lacking.tree).some((p) => p.includes('"Latest runs" is on the page, but the tree gives no recent_rounds'))).toBe(true);
	});

	test("a timetable row missing or column header changed", () => {
		const row = fixture.html.replace(/<tr id="row-hash-sha256"[\s\S]*?<\/tr>/, "");
		expect(row).not.toBe(fixture.html);
		expect(problems(row).some((p) => p.includes('no row for "SHA-256 of 64 B"'))).toBe(true);
		const col = fixture.html.replace('<th scope="col">P50</th>', '<th scope="col">Median</th>');
		expect(problems(col).some((p) => p.includes("the timetable columns are"))).toBe(true);
	});

	test("a region the price file does not give", () => {
		expect(problems(fixture.html.replace("AWS us-east-2", "AWS us-west-2"))[0]).toContain("the timetable note says");
	});

	test("a /regions cell tampered with", () => {
		const tampered = fixture.regionsHtml.replace("us-east-2 → us-east-2: not measured", "us-east-2 → us-east-2: 999 MB/s");
		expect(tampered).not.toBe(fixture.regionsHtml);
		const ps = checkFigures(tampered, fixture.tree, "regions/index.html", { home: false, regions: true }).problems;
		expect(ps.some((p) => p.includes("/regions us-east-2 → us-east-2 title is"))).toBe(true);
	});

	test("a Same AZ vs cross AZ card whose two columns are not Same AZ then Cross AZ", () => {
		const check = (html: string) => checkFigures(html, fixture.tree, "regions/index.html", { home: false, regions: true }).problems;
		const twice = fixture.regionsHtml.replace('<th scope="col">Same AZ</th>', '<th scope="col">Cross AZ</th>');
		expect(twice).not.toBe(fixture.regionsHtml);
		expect(check(twice)).toEqual(['regions/index.html: /regions card columns are ["Cross AZ","Cross AZ"]; expected ["Same AZ","Cross AZ"]']);
		const one = fixture.regionsHtml.replace('<th scope="col">Same AZ</th>', "");
		expect(check(one)).toEqual(['regions/index.html: /regions card columns are ["Cross AZ"]; expected ["Same AZ","Cross AZ"]']);
	});
});

describe("the operation pages", () => {
	const opHtml = (built: Built, benchmark: string) => withoutHydration(readFileSync(join(built.out, "op", benchmark, "index.html"), "utf8"));
	const opProblems = (html: string, benchmark: string, tree = fixture.tree) => checkOpFigures(html, tree, benchmark, REPOSITORY).problems;

	test("one for each benchmark of the tree, each passing the figures check", () => {
		const benchmarks = opBenchmarks(fixture.tree.seriesList.series);
		expect(benchmarks.length).toBeGreaterThan(5);
		let figures = 0;
		for (const b of benchmarks) {
			const result = checkOpFigures(opHtml(fixture, b), fixture.tree, b, REPOSITORY);
			expect(result.problems).toEqual([]);
			figures += result.figures;
		}
		expect(figures).toBeGreaterThan(50);
		for (const built of [lacking, nulls, requestsOnly]) for (const b of opBenchmarks(built.tree.seriesList.series)) expect(opProblems(opHtml(built, b), b, built.tree)).toEqual([]);
	});

	test("refuse a P50 figure changed, a row missing, and a figure the check does not know", () => {
		const html = opHtml(fixture, "hash");
		const changed = html.replace(/(<tr[^>]* data-id="[^"]+"[\s\S]*?<td class="num"><span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(changed).not.toBe(html);
		expect(opProblems(changed, "hash")).toEqual([expect.stringMatching(/op\/hash\/index\.html: row .* cell 1 shows .*; expected/)]);
		const gone = html.replace(/<tr[^>]* data-id="[^"]+"[\s\S]*?<\/tr>/, "");
		expect(gone).not.toBe(html);
		expect(opProblems(gone, "hash").some((p) => p.includes("the default filter shows"))).toBe(true);
		expect(opProblems(html.replace("</main>", "<p>Up to 42% faster.</p></main>"), "hash")).toEqual(['op/hash/index.html: a figure this check does not know, in <p>: "Up to 42% faster."']);
	});

	test("refuse a Series' configuration changed", () => {
		const html = opHtml(fixture, "hash");
		const changed = html.replace(/(<span class="muted">params\.size_bytes<\/span><span>)(\d+)/, (_, open: string, n: string) => `${open}${Number(n) + 1}`);
		expect(changed).not.toBe(html);
		expect(opProblems(changed, "hash").some((p) => p.includes("Configuration lists"))).toBe(true);
	});

	const compareFile = (built: Built, slug: string | null) => join(built.out, "compare", ...(slug ? [slug] : []), "index.html");
	const compareProblems = (html: string, slug: string | null, tree = fixture.tree) => checkCompareFigures(html, tree, slug, REPOSITORY).problems;

	test("the showdowns: the index and each showdown, from every tree, as the build wrote them and without hydration markers", () => {
		for (const built of [fixture, lacking, nulls, requestsOnly, failing]) {
			for (const slug of [null, ...SHOWDOWN_META.map((m) => m.slug)]) {
				const raw = readFileSync(compareFile(built, slug), "utf8");
				expect(compareProblems(raw, slug, built.tree)).toEqual([]);
				expect(compareProblems(withoutHydration(raw), slug, built.tree)).toEqual([]);
			}
		}
		const x86 = checkCompareFigures(readFileSync(compareFile(fixture, "x86-vs-arm"), "utf8"), fixture.tree, "x86-vs-arm", REPOSITORY);
		expect(x86.figures).toBeGreaterThan(10);
	});

	test("refuse a showdown's figure changed, an entry missing, a headline changed, and a figure the check does not know", () => {
		const html = withoutHydration(readFileSync(compareFile(fixture, "x86-vs-arm"), "utf8"));
		const changed = html.replace(/(<tr[^>]* data-entry="hash\/0"[\s\S]*?<td class="num"><span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(changed).not.toBe(html);
		expect(compareProblems(changed, "x86-vs-arm")).toEqual([expect.stringMatching(/compare\/x86-vs-arm\/index\.html: hash "c8i\.2xlarge" P50 shows .*; expected/)]);
		const gone = html.replace(/<tr[^>]* data-entry="hash\/1"[\s\S]*?<\/tr>/, "");
		expect(gone).not.toBe(html);
		expect(compareProblems(gone, "x86-vs-arm").some((p) => p.includes("the tables show entries"))).toBe(true);
		expect(compareProblems(html.replace("</main>", "<p>Graviton is 23% cheaper.</p></main>"), "x86-vs-arm")).toEqual(['compare/x86-vs-arm/index.html: a figure this check does not know, in <p>: "Graviton is 23% cheaper."']);
		const index = withoutHydration(readFileSync(compareFile(fixture, null), "utf8"));
		const headline = index.replace(/(<dd><span title="[^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(headline).not.toBe(index);
		expect(compareProblems(headline, null).some((p) => p.includes("headline"))).toBe(true);
	});
});

describe("the findings page", () => {
	const findingsHtml = (built: Built) => readFileSync(join(built.out, "findings", "index.html"), "utf8");
	const problems = (html: string, built = withFindings) => checkFindingsFigures(html, built.tree, built.out).problems;

	test("passes from every tree, as the build wrote it and without hydration markers: a card per finding, or its empty state", () => {
		for (const built of [fixture, lacking, nulls, requestsOnly, failing, withFindings, indexFindings]) {
			const raw = findingsHtml(built);
			expect(problems(raw, built)).toEqual([]);
			expect(problems(withoutHydration(raw), built)).toEqual([]);
		}
		const full = checkFindingsFigures(findingsHtml(withFindings), withFindings.tree, withFindings.out);
		expect(full.cards).toBe(5);
		expect(full.figures).toBeGreaterThan(30);
		expect(checkFindingsFigures(findingsHtml(indexFindings), indexFindings.tree, indexFindings.out).cards).toBe(3);
		expect(withoutHydration(findingsHtml(fixture))).toContain('<p class="fd-empty">The tree this site was built from gives no findings.</p>');
		// The multimodal finding's resolvable Run links its Run file, first of its level.
		expect(findingsHtml(withFindings)).toMatch(/<a[^>]* href="https:\/\/api\.ledgermath\.com\/runs\/2026\/11\/19\/run-[0-9a-f]{12}-2\.json"/);
	});

	test("refuses a count, a summary, a figure, a cited Run or a link changed, a card missing, and a figure it does not know", () => {
		const html = withoutHydration(findingsHtml(withFindings));
		const say = (changed: string) => {
			expect(changed).not.toBe(html);
			return problems(changed);
		};
		expect(say(html.replace(/(data-kind="best_value"[^>]*>Best Value <span class="n">)1</, "$12<"))).toContain('findings/index.html: the kind filter "Best Value" says "Best Value 2"; expected "Best Value 1"');
		expect(say(html.replace("moved 21.37% slower", "moved 12.37% slower")).some((p) => p.includes("card aaaaaaaaaaa1's summary"))).toBe(true);
		expect(say(html.replace(">+21.4 %<", ">+21.5 %<")).some((p) => p.includes("card aaaaaaaaaaa1's figure 1"))).toBe(true);
		expect(say(html.replace('title="9.1234567"', 'title="9.1234568"')).some((p) => p.includes("card aaaaaaaaaaa1's figure 4"))).toBe(true);
		expect(say(html.replace(">01a00000<", ">01a00001<")).some((p) => p.includes("card aaaaaaaaaaa1 cites Runs"))).toBe(true);
		expect(say(html.replace('href="/op/sort"', 'href="/op/hash"')).some((p) => p.includes("card aaaaaaaaaaa4 links"))).toBe(true);
		expect(say(html.replace(/<li class="fd-card" data-finding="aaaaaaaaaaa3"[\s\S]*?<\/li>/, "")).some((p) => p.includes("its cards are 4 findings"))).toBe(true);
		expect(say(html.replace("</main>", "<p>Drift is up 40% this week.</p></main>"))).toEqual(['findings/index.html: a figure this check does not know, in <p>: "Drift is up 40% this week."']);
	});
});
