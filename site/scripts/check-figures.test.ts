// The site built for real from the fixture tree and from changed copies of it, and the
// figures on each held to its tree by scripts/check-figures.ts; then pages changed by hand,
// each of which the check must refuse. Run with `bun test` inside site/.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { instanceTypeOf, readTree, regionOf, type Tree } from "../src/data/tree";
import { cellOf, matchesRow, TIMETABLE_ROWS } from "../src/data/timetable";
import { profileCells } from "../src/machines/said";
import { NO_TREE, REPOSITORY } from "./build";
import { checkCompareFigures, checkFigures, checkFindingsFigures, checkMachineFigures, checkMathFigures, checkOpFigures, docsPageFiles, type Element, mathHourProblems, parseHtml, rawCellProblems, tableProblems, treeCost } from "./check-figures";
import type { MathOp } from "../src/math/math";
import { docsTableUnsorted, UNSORTED_DOCS_TABLES } from "../src/docs/tables";
import { fixtureFindings } from "../fixtures/findings";
import { fixtureSeriesFiles } from "../fixtures/series-files";
import { SHOWDOWN_META } from "../src/data/showdowns";
import { opBenchmarks } from "../src/data/ops";
import { checkOutput, structuredData } from "./check-output";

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

async function build(tree: string, name: string, env: Record<string, string> = {}): Promise<Built> {
	const out = join(work, `site-${name}`);
	const proc = Bun.spawn(["bun", "scripts/build.ts", "--tree", tree, "--out", out], {
		cwd: SITE,
		// LEDGERMATH_SITE_ORIGIN cleared: these sites are checked as production's, whatever the shell says.
		env: { ...process.env, LEDGERMATH_TREE: "", LEDGERMATH_SITE_ORIGIN: "", ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	let raw = "";
	let regionsRaw = "";
	try {
		raw = readFileSync(join(out, "index.html"), "utf8");
		regionsRaw = readFileSync(join(out, "regions", "index.html"), "utf8");
	} catch {}
	return { out, status: exitCode ?? -1, stdout, stderr, raw, html: withoutHydration(raw), regionsRaw, regionsHtml: withoutHydration(regionsRaw), tree: readTree(tree) };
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

beforeAll(async () => {
	const tree = readTree(FIXTURE);
	const hashC8i = hashOn(tree, "c8i.2xlarge");
	const p95Gone = hashOn(tree, "m5.large");
	const untyped = sortOn(tree, "i4i.2xlarge");
	const unused = tree.seriesList.series.find((r) => r.benchmark === "memory_read" && r.build === "dynamic")!;
	const nullsTree = treeCopy("nulls", (path, json) => {
		if (path !== "v1/series.json") return;
		const find = (id: string) => json.series.find((r: { id: string }) => r.id === id);
		find(hashC8i.id).derivations.runs_v1.percentiles.time_per_repetition_ns.p50 = null;
		find(p95Gone.id).derivations.runs_v1.percentiles.time_per_repetition_ns.p95 = null;
		find(untyped.id).target.instance_type = null;
		find(unused.id).derivations.runs_v1.percentiles.bytes_per_second.p50 = null;
	});
	const lackingTree = treeCopy("lacking", (path, json) => {
		if (path === "v1/index.json") {
			delete json.recent_rounds;
			json.series.count -= 1;
		}
		if (path === "v1/series.json") {
			json.series = json.series.filter((r: { id: string }) => r.id !== hashC8i.id);
			json.count -= 1;
		}
	});
	const s3 = s3On(tree, "c8i.2xlarge");
	const requestsOnlyTree = treeCopy("requests-only", (path, json) => {
		if (path === "v1/series.json") delete json.series.find((r: { id: string }) => r.id === s3.id).derivations.runs_v1;
	});
	const failingTree = treeCopy("failing", (path, json) => {
		if (path === "v1/index.json") json.recent_rounds.rounds[0].failed_runs = 3;
	});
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
	const indexFindingsTree = treeCopy("index-findings", (path, json) => {
		if (path === "v1/index.json") json.findings = entry;
	});
	// Run up to 4 Vite builds concurrently to match 4-vCPU CI runners without thrashing.
	const specs: Array<[string, string]> = [
		[nullsTree, "nulls"],
		[FIXTURE, "fixture"],
		[lackingTree, "lacking"],
		[requestsOnlyTree, "requests-only"],
		[failingTree, "failing"],
		[findingsTree, "findings"],
		[indexFindingsTree, "index-findings"],
	];
	const built = new Array<Built>(specs.length);
	let next = 0;
	const worker = async () => {
		while (next < specs.length) {
			const i = next++;
			const [t, name] = specs[i]!;
			built[i] = await build(t, name);
		}
	};
	await Promise.all(Array.from({ length: 4 }, worker));
	[nulls, fixture, lacking, requestsOnly, failing, withFindings, indexFindings] = built as [Built, Built, Built, Built, Built, Built, Built];
}, 240_000);

describe("the build", () => {
	test("from the fixture tree: the home page, /regions and the documentation build cleanly", () => {
		expect(fixture.status).toBe(0);
		expect(fixture.html).toContain('id="row-hash-sha256"');
		expect(fixture.regionsHtml).toContain("Between Regions");
		expect(readFileSync(join(fixture.out, "docs", "index.html"), "utf8")).toMatch(/>All pages<\/h2>|Every page of LedgerMath's documentation, by section\./);
	});

	test("with no tree given, fails and says so, never building from old numbers", () => {
		const run = Bun.spawnSync(["bun", "scripts/build.ts", "--out", join(work, "site-none")], { cwd: SITE, env: { ...process.env, LEDGERMATH_TREE: "", LEDGERMATH_SITE_ORIGIN: "" }, stderr: "pipe" });
		expect(run.exitCode).toBe(2);
		expect(run.stderr.toString()).toContain(NO_TREE);
	});

	test("from a directory that is not a tree, fails, saying why", () => {
		const run = Bun.spawnSync(["bun", "scripts/build.ts", "--out", join(work, "site-nothing")], { cwd: SITE, env: { ...process.env, LEDGERMATH_TREE: join(work, "nothing"), LEDGERMATH_SITE_ORIGIN: "" }, stderr: "pipe" });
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

	test("a round with failed Runs says its machine and Run counts, and how many passed and failed in its title", () => {
		expect(failing.status).toBe(0);
		expect(failing.html).toContain('<span title="184 of 187 Runs passed; 3 failed">5 machines · 187 Runs</span>');
		expect(failing.html.match(/<span title="187 of 187 Runs passed; 0 failed">5 machines · 187 Runs<\/span>/g)).toHaveLength(2);
		expect(failing.html).not.toContain("% pass");
		expect(checkFigures(failing.html, failing.tree).problems).toEqual([]);
	});

	test("a round's age is not in the built page: its <time> is empty, with the exact start in datetime, title and aria-label", () => {
		expect(fixture.html).toMatch(/<time datetime="2026-11-19T16:11:43.513987246Z" title="2026-11-19 16:11:43.513987246 UTC" aria-label="2026-11-19 16:11:43.513987246 UTC"><\/time>/);
		expect(fixture.html).not.toContain(" ago<");
	});
});

describe("checkFigures passes", () => {
	test("the home page and /regions built from the fixture tree", () => {
		const home = checkFigures(fixture.html, fixture.tree);
		expect(home.problems).toEqual([]);
		expect(home.figures).toBeGreaterThan(20);
		expect(home.prices).toBe(0);
		expect(home.rounds).toBe(3);

		const rg = checkFigures(fixture.regionsHtml, fixture.tree, "regions/index.html", { home: false, regions: true });
		expect(rg.problems).toEqual([]);
		// The 7×7 matrix, and the Same AZ vs cross AZ card's six rows of two.
		expect(rg.figures + rg.dashes + rg.prices).toBe(49 + 12);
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
		const html = fixture.html.replace(/(<tr id="row-hash-sha256"[\s\S]*?<td class="num">(?:<span class="flags"[^>]*>(?:<(?:button|span|a)[^>]*>[^<]*<\/(?:button|span|a)>)*<\/span>)?<span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(html).not.toBe(fixture.html);
		expect(problems(html)).toEqual([expect.stringMatching(/row "SHA-256 of 64 B" P50 shows .*; expected/)]);
	});

	test("a P50 title run count changed", () => {
		const html = fixture.html.replace(/\(median across (\d+) runs\)/, (_, n: string) => `(median across ${Number(n) + 1} runs)`);
		expect(html).not.toBe(fixture.html);
		expect(problems(html)).toEqual([expect.stringMatching(/P50 title is .*; expected/)]);
	});

	test("a host cell price changed", () => {
		const html = fixture.html.replace(/\(\$[\d.]+\/h\)\./, "($9.999/h).");
		expect(html).not.toBe(fixture.html);
		expect(problems(html).some((p) => p.includes("Host title is"))).toBe(true);
	});

	test("a figure the check does not know, in the text or in a title", () => {
		expect(problems(fixture.html.replace("</main>", "<p>Up to 42% faster.</p></main>"))).toEqual(['index.html: a figure this check does not know, in <p>: "Up to 42% faster."']);
		expect(problems(fixture.html.replace('<h2 id="numbers">', '<h2 id="numbers" title="Since 2026">'))).toEqual([
			'index.html: a title this check does not know holds a digit, on <h2>: "Since 2026"',
		]);
	});

	test("a round's counts or start changed, its exact moment unnamed, an age baked into the built page, or \"Latest runs\" missing while the tree gives rounds", () => {
		expect(problems(fixture.html.replace("5 machines · 187 Runs", "5 machines · 186 Runs"))).toEqual([
			'index.html: "Latest runs" item 1 says "5 machines · 186 Runs"; the tree gives "5 machines · 187 Runs"',
		]);
		expect(problems(fixture.html.replace('title="187 of 187 Runs passed; 0 failed"', 'title="186 of 187 Runs passed; 1 failed"'))).toEqual([
			'index.html: "Latest runs" item 1\'s title is "186 of 187 Runs passed; 1 failed"; the tree gives "187 of 187 Runs passed; 0 failed"',
		]);
		expect(problems(fixture.html.replace('datetime="2026-11-19T16:11:43.513987246Z"', 'datetime="2026-11-19T16:12:43.513987246Z"'))[0]).toContain('"Latest runs" item 1\'s <time> is 2026-11-19T16:12:43.513987246Z');
		expect(problems(fixture.html.replace(' aria-label="2026-11-19 16:11:43.513987246 UTC"', ""))[0]).toContain("aria-label undefined); the tree's round started at 2026-11-19T16:11:43.513987246Z");
		expect(problems(fixture.html.replace('UTC"></time>', 'UTC">3 hours ago</time>'))).toEqual([
			'index.html: "Latest runs" item 1\'s <time> says "3 hours ago" in the built page; its age is the browser\'s to say',
		]);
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
		const changed = html.replace(/(<tr[^>]* data-id="[^"]+"[\s\S]*?<td class="num">(?:<span class="flags"[^>]*>(?:<(?:button|span|a)[^>]*>[^<]*<\/(?:button|span|a)>)*<\/span>)?<span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
		expect(changed).not.toBe(html);
		expect(opProblems(changed, "hash")).toEqual([expect.stringMatching(/op\/hash\/index\.html: row .* cell 1 shows .*; expected/)]);
		const gone = html.replace(/<tr[^>]* data-id="[^"]+"[\s\S]*?<\/tr>/, "");
		expect(gone).not.toBe(html);
		expect(opProblems(gone, "hash").some((p) => p.includes("the default filter shows"))).toBe(true);
		expect(opProblems(html.replace("</main>", "<p>Up to 42% faster.</p></main>"), "hash")).toEqual(['op/hash/index.html: a figure this check does not know, in <p>: "Up to 42% faster."']);
	});

	test("a race is built paused, its frames not running, under a Playback switch with Pause pressed; anything else is refused", () => {
		const html = opHtml(fixture, "http_get");
		const chart = /<section[^>]* class="op-panel op-wide rc"[^>]*>/.exec(html)?.[0] ?? "";
		expect(chart).toContain('data-state="paused"');
		expect(chart).toContain('data-running="false"');
		const playback = /<div class="seg" role="group" aria-label="Playback">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
		expect([...playback.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*>\s*(\w+)\s*<\/button>/g)].map((m) => `${m[2]}=${m[1]}`)).toEqual(["Play=false", "Pause=true"]);
		expect(opProblems(html, "http_get")).toEqual([]);
		const where = "op/http_get/index.html's race";
		const playing = html.replace('data-state="paused"', 'data-state="playing"');
		expect(playing).not.toBe(html);
		expect(opProblems(playing, "http_get")).toEqual([`${where} is built "playing"; it starts paused`]);
		const running = html.replace('data-running="false"', 'data-running="true"');
		expect(running).not.toBe(html);
		expect(opProblems(running, "http_get")).toEqual([`${where} is built with data-running "true"; its frames run only once Play is pressed`]);
		const swapped = html.replace(/(aria-label="Playback">[\s\S]*?)aria-pressed="false"([\s\S]*?)aria-pressed="true"/, '$1aria-pressed="true"$2aria-pressed="false"');
		expect(swapped).not.toBe(html);
		expect(opProblems(swapped, "http_get")).toEqual([`${where}'s Playback switch is built "Play=true Pause=false"; expected Play not pressed and Pause pressed`]);
		const toggle = html.replace(/<div class="seg" role="group" aria-label="Playback">[\s\S]*?<\/div>/, '<button type="button" class="rc-btn">Play</button>');
		expect(toggle).not.toBe(html);
		expect(opProblems(toggle, "http_get")).toEqual([`${where} has 0 Playback switches; it has one`]);
	});

	test("mutex's spread chart ticks per critical section (ns), as its table says; ticks per repetition (µs) are refused", () => {
		const html = opHtml(fixture, "mutex");
		const yaxis = /<section[^>]* aria-label="Tail"[\s\S]*?<div class="op-yaxis"[^>]*>[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
		const ticks = [...yaxis.matchAll(/<span[^>]* class="tick"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]!);
		// The fixture's checked Series run about 10 to 18 ns a critical section (100 to 180 µs a repetition).
		expect(ticks.length).toBeGreaterThan(1);
		for (const t of ticks) expect(t).toMatch(/^\d+ ns$/);
		expect(opProblems(html, "mutex")).toEqual([]);
		// The same chart drawn per repetition of 10,000 critical sections: 100 µs where the table says 10 ns.
		const wrong = ticks.map((t) => `${Number(t.split(" ")[0]) * 10} µs`);
		const perRepetition = html.replace(yaxis, yaxis.replace(/(<span[^>]* class="tick"[^>]*>)(\d+) ns</g, (_, open: string, n: string) => `${open}${Number(n) * 10} µs<`));
		expect(perRepetition).not.toBe(html);
		const problems = opProblems(perRepetition, "mutex");
		expect(problems).toContainEqual(`op/mutex/index.html's tail chart's axis says ${JSON.stringify(wrong)}; expected ${JSON.stringify(ticks)}`);
		expect(problems.filter((p) => p.includes("outside the times its table says")).length).toBe(ticks.length);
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
		const changed = html.replace(/(<tr[^>]* data-entry="hash\/0"[\s\S]*?<td class="num">(?:<span class="flags"[^>]*>(?:<(?:button|span|a)[^>]*>[^<]*<\/(?:button|span|a)>)*<\/span>)?<span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10))}`);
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
		expect(say(html.replace(/<li class="fd-card"[^>]* data-finding="aaaaaaaaaaa3"[\s\S]*?<\/li>/, "")).some((p) => p.includes("its cards are 4 findings"))).toBe(true);
		expect(say(html.replace("</main>", "<p>Drift is up 40% this week.</p></main>"))).toEqual(['findings/index.html: a figure this check does not know, in <p>: "Drift is up 40% this week."']);
		// A benchmark option whose label is right but whose value would filter for another benchmark.
		expect(say(html.replace(/(<option value=")sort(")/, "$1hash$2")).some((p) => p.includes("the benchmark filter's options have the values"))).toBe(true);
	});
});

describe("the scratchpad", () => {
	const mathHtml = (built: Built) => readFileSync(join(built.out, "math", "index.html"), "utf8");
	const problems = (html: string, built = fixture) => checkMathFigures(html, built.tree).problems;

	test("passes from every tree, as the build wrote it and without hydration markers", () => {
		for (const built of [fixture, lacking, nulls, requestsOnly, failing, withFindings]) {
			const raw = mathHtml(built);
			expect(problems(raw, built)).toEqual([]);
			expect(problems(withoutHydration(raw), built)).toEqual([]);
		}
		const full = checkMathFigures(mathHtml(fixture), fixture.tree);
		expect(full.figures).toBeGreaterThan(5);
		expect(full.estimates).toBe(24);
		// The drawers pack is the page's script's to name, never its HTML's.
		expect(mathHtml(fixture)).not.toMatch(/drawers-[0-9a-f]{12}\.json/);
	});

	test("refuses a catalog figure or title changed, an estimate changed or missing, another workload, and a figure it does not know", () => {
		const html = withoutHydration(mathHtml(fixture));
		const say = (changed: string) => {
			expect(changed).not.toBe(html);
			return problems(changed);
		};
		expect(say(html.replace(/(<tr data-op="s3-get">[\s\S]*?data-label="P50"[^>]*>)22\.94 ms/, "$122.95 ms")).some((p) => p.includes("catalog row s3-get's P50 says \"22.95 ms\""))).toBe(true);
		expect(say(html.replace('title="22.9376 ms (the data: 22937600 ns)"', 'title="22.9377 ms (the data: 22937700 ns)"')).some((p) => p.includes("catalog row s3-get's P50"))).toBe(true);
		expect(say(html.replace('href="/op/http_get"', 'href="/op/http_head"')).some((p) => p.includes("catalog row s3-get links"))).toBe(true);
		expect(say(html.replace(/data-est="p50">[^<]*/, 'data-est="p50">≥ 81.5 ms')).some((p) => p.includes("its estimate p50 says \"≥ 81.5 ms\""))).toBe(true);
		expect(say(html.replace(/<dd data-est="r0-p99">[^<]*<\/dd>/, "<dd>≥ 33.8 ms</dd>")).some((p) => p.includes("its estimates are"))).toBe(true);
		expect(say(html.replace('data-row="s3-get" data-mode="parallel"', 'data-row="s3-get" data-mode="serial"')).some((p) => p.includes("its workload's rows are"))).toBe(true);
		expect(say(html.replace('data-preset="search" aria-pressed="true"', 'data-preset="search" aria-pressed="false"'))).toEqual(["math/index.html: its presets are not PRESETS, in order, with the first pressed"]);
		expect(say(html.replace("</main>", "<p>Fan-out of 32 costs $9.</p></main>"))).toEqual(['math/index.html: a figure this check does not know, in <p>: "Fan-out of 32 costs $9."']);
	});
});

describe("the machine pages", () => {
	const machineFile = (built: Built, type: string | null) => join(built.out, "machines", ...(type ? [type] : []), "index.html");
	const machineProblems = (html: string, type: string | null, tree = fixture.tree) => checkMachineFigures(html, tree, type).problems;
	const typesOf = (tree: Tree) => tree.prices.measured.instance_types;
	const bump = (figure: string) => figure.replace(/\d$/, (d) => String((Number(d) + 1) % 10));

	test("the directory and a profile for each priced type, from every tree, as the build wrote them and without hydration markers", () => {
		for (const built of [fixture, lacking, nulls, requestsOnly, failing]) {
			for (const type of [null, ...typesOf(built.tree)]) {
				const raw = readFileSync(machineFile(built, type), "utf8");
				expect(machineProblems(raw, type, built.tree)).toEqual([]);
				expect(machineProblems(withoutHydration(raw), type, built.tree)).toEqual([]);
			}
		}
		const c8i = checkMachineFigures(readFileSync(machineFile(fixture, "c8i.2xlarge"), "utf8"), fixture.tree, "c8i.2xlarge");
		expect(c8i.figures).toBeGreaterThan(20);
		expect(c8i.prices).toBe(1);
		expect(checkMachineFigures(readFileSync(machineFile(fixture, null), "utf8"), fixture.tree, null).prices).toBe(typesOf(fixture.tree).length);
	});

	test("refuse a profile's figure changed, a row missing, a price changed, a Spot price invented, and a figure the check does not know", () => {
		const html = withoutHydration(readFileSync(machineFile(fixture, "c8i.2xlarge"), "utf8"));
		const changed = html.replace(/(<tr[^>]* data-row="hash-sha256"[\s\S]*?<td class="num">(?:<span class="flags"[^>]*>(?:<(?:button|span|a)[^>]*>[^<]*<\/(?:button|span|a)>)*<\/span>)?<span title="P50 [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${bump(figure)}`);
		expect(changed).not.toBe(html);
		expect(machineProblems(changed, "c8i.2xlarge")).toEqual([expect.stringMatching(/machines\/c8i\.2xlarge\/index\.html: cpu "SHA-256 of 64 B" P50 shows .*; expected/)]);
		const gone = html.replace(/<tr[^>]* data-row="hash-sha256"[\s\S]*?<\/tr>/, "");
		expect(gone).not.toBe(html);
		expect(machineProblems(gone, "c8i.2xlarge").some((p) => p.includes("section cpu shows rows"))).toBe(true);
		const price = html.replace(/(<div data-fact="price"[\s\S]*?<span title="[^"]+">\$)([\d.]+)/, (_, open: string, figure: string) => `${open}${bump(figure)}`);
		expect(price).not.toBe(html);
		expect(machineProblems(price, "c8i.2xlarge").some((p) => p.includes("On-Demand price"))).toBe(true);
		const spot = html.replace(/(<div data-fact="spot"[\s\S]*?<dd>)<span class="dash"[^>]*>(—|&#8212;)<\/span>/, '$1<span title="Spot">$0.12</span>');
		expect(spot).not.toBe(html);
		expect(machineProblems(spot, "c8i.2xlarge").some((p) => p.includes("its Spot price has"))).toBe(true);
		expect(machineProblems(html.replace("</main>", "<p>c8i is 23% faster.</p></main>"), "c8i.2xlarge")).toEqual(['machines/c8i.2xlarge/index.html: a figure this check does not know, in <p>: "c8i is 23% faster."']);
	});

	test("refuse a price or figure cell with a number appended, a Spot dash that says anything else, and an untitled dash", () => {
		const html = withoutHydration(readFileSync(machineFile(fixture, "c8i.2xlarge"), "utf8"));
		const price = html.replace(/(<div data-fact="price"[\s\S]*?<dd>[\s\S]*?<\/span><\/span>)/, "$1 9");
		expect(price).not.toBe(html);
		expect(machineProblems(price, "c8i.2xlarge").some((p) => p.includes("On-Demand price shows"))).toBe(true);
		const figure = html.replace(/(<tr[^>]* data-row="hash-sha256"[\s\S]*?<td class="num">(?:<span class="flags"[^>]*>(?:<(?:button|span|a)[^>]*>[^<]*<\/(?:button|span|a)>)*<\/span>)?<span title="P50 [^"]+">[\s\S]*?<\/span><\/span>)/, "$1<span>2</span>");
		expect(figure).not.toBe(html);
		expect(machineProblems(figure, "c8i.2xlarge")).toEqual([expect.stringMatching(/cpu "SHA-256 of 64 B" P50 shows .*; expected/)]);
		const free = html.replace(/(<div data-fact="spot"[\s\S]*?<dd><span class="dash"[^>]*>)(—|&#8212;)/, "$1Free");
		expect(free).not.toBe(html);
		expect(machineProblems(free, "c8i.2xlarge").some((p) => p.includes("its Spot price has"))).toBe(true);
		const directory = withoutHydration(readFileSync(machineFile(fixture, null), "utf8"));
		const listed = directory.replace(/(<tr[^>]* data-machine="c8i\.2xlarge"[\s\S]*?<span title="[^"]+">\$[\s\S]*?<\/span><\/span>)/, "$1 9");
		expect(listed).not.toBe(directory);
		expect(machineProblems(listed, null)).toEqual([expect.stringMatching(/machines\/index\.html: c8i\.2xlarge \$\/hr shows .*; expected/)]);
		// Every dash, a row's Runs and Rate too, says why in its title (as a type with no Series says of its rows).
		expect(html).toContain('title="No figure: no Runs yet."');
		expect(html).toContain('title="No figure: No rate for this benchmark."');
		const untitled = html.replace(/<span class="dash" title="No figure: no Runs yet\.">/, '<span class="dash">');
		expect(untitled).not.toBe(html);
		expect(machineProblems(untitled, "c8i.2xlarge").some((p) => p.includes("1 of its dashes have no title"))).toBe(true);
	});

	test("refuse a directory that loads unsorted by $/hr, says another column is sorted, or has a head that does not sort", () => {
		const directory = withoutHydration(readFileSync(machineFile(fixture, null), "utf8"));
		expect(directory).toContain('data-sort="price" aria-sort="ascending"');
		const unsorted = directory.replace(' aria-sort="ascending"', "");
		expect(machineProblems(unsorted, null)).toEqual(['machines/index.html: the directory\'s $/hr head has aria-sort null; the page loads sorted by price (ascending), so expected "ascending"']);
		const other = directory.replace('data-sort="vcpu"', 'data-sort="vcpu" aria-sort="descending"');
		expect(other).not.toBe(directory);
		expect(machineProblems(other, null)).toEqual(['machines/index.html: the directory\'s vCPU head has aria-sort "descending"; the page loads sorted by price (ascending), so expected null']);
		const plain = directory.replace(/(<th[^>]* data-sort="s3"[^>]*>)<button[^>]*>([\s\S]*?)<\/button>/, "$1$2");
		expect(plain).not.toBe(directory);
		expect(machineProblems(plain, null)).toEqual(["machines/index.html: the directory's S3 head is not a button that sorts by s3"]);
		const arrowless = directory.replace(/(data-sort="ram"[\s\S]*?<span class="sorter-arrow"[^>]*>)[↑↓]/, "$1");
		expect(arrowless).not.toBe(directory);
		expect(machineProblems(arrowless, null)).toEqual(["machines/index.html: the directory's RAM head has no arrow (↑ or ↓, aria-hidden) to keep its room"]);
	});

	test("hold a rate to ops v1's own where ops v1 publishes one, to runs v1's otherwise, and say which in its title", () => {
		const tree = structuredClone(fixture.tree);
		const def = TIMETABLE_ROWS.find((d) => d.rate && d.metric && tree.seriesList.series.some((r) => matchesRow(d, r) && r.derivations.runs_v1))!;
		const row = tree.seriesList.series.find((r) => matchesRow(def, r) && r.derivations.runs_v1)!;
		const type = instanceTypeOf(row)!;
		const region = regionOf(row)!;
		const d = row.derivations as Record<string, any>;
		d.runs_v1.percentiles = { ...d.runs_v1.percentiles, bytes_per_second: { p50: 1_000_000, count: 3 } };
		// ops v1 with no pooled rate: the rate falls back to runs v1's, and says so.
		d.ops_v1 = { counted_runs: 3, failed_runs: 0, pool: { metrics: { [def.metric!]: { p50_ns: 1000, p99_ns: 4000, count: 300 } } } };
		const fallback = cellOf(def, row);
		expect([fallback.method, fallback.rate, fallback.rateMethod]).toEqual(["ops_v1", 1_000_000, "runs_v1"]);
		expect(rawCellProblems(fallback, def, tree, type, region)).toEqual([]);
		const said = (cell: typeof fallback) => profileCells({ key: def.key, subsystem: def.subsystem, label: def.label, benchmark: def.benchmark, rate: true, cost: def.cost, badges: [], cell, linked: true }).rate;
		expect(said(fallback)).toMatchObject({ title: expect.stringMatching(/^Median throughput \(runs v1\): /) });
		// ops v1 publishes its own, different rate: the cell is ops v1's, and a cell with runs v1's is refused.
		d.ops_v1.pool.bytes_per_second = { p50: 2_500_000, count: 300 };
		const own = cellOf(def, row);
		expect([own.rate, own.rateMethod]).toEqual([2_500_000, "ops_v1"]);
		expect(rawCellProblems(own, def, tree, type, region)).toEqual([]);
		expect(said(own)).toMatchObject({ title: expect.stringMatching(/^Median throughput \(ops v1\): /) });
		expect(rawCellProblems({ ...own, rate: 1_000_000, rateMethod: "runs_v1" }, def, tree, type, region)).toEqual([`Series ${row.id}'s rate is 2500000 in the tree, the page's 1000000`]);
		expect(rawCellProblems({ ...own, rateMethod: "runs_v1" }, def, tree, type, region)).toEqual([`Series ${row.id}'s rate is ops_v1's in the tree, the page says runs_v1's`]);
	});

	test("hold a unit cost to per_physical_core where economics v1 gives one, else to the whole box's, and a cell's bases to the tree's", () => {
		const tree = structuredClone(fixture.tree);
		const def = TIMETABLE_ROWS.find((d) => d.key === "hash-sha256")!;
		const row = tree.seriesList.series.find((r) => matchesRow(def, r) && instanceTypeOf(r) === "c8i.2xlarge")!;
		const [type, region] = [instanceTypeOf(row)!, regionOf(row)!];
		const figures = { usd_per_hour: 4.08, total_usd_per_hour: 4.08, compute_usd_per_1m_ops: 0.00006 };
		const d = row.derivations as Record<string, any>;
		// A legacy tree: the whole box's.
		d.economics_v1 = { covered: true, figures };
		expect(treeCost(row, "compute_usd_per_1m_ops")).toEqual({ cost: 0.00006, core: undefined });
		expect(rawCellProblems(cellOf(def, row), def, tree, type, region)).toEqual([]);
		// SMT 2:1, per physical core.
		d.economics_v1 = { covered: true, figures, cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2 }, per_physical_core: { usd_per_hour: 0.085, compute_usd_per_1m_ops: 0.00000125 }, per_vcpu: { usd_per_hour: 0.0425, compute_usd_per_1m_ops: 0.000000625 } };
		const core = cellOf(def, row);
		expect(core.cost).toBe(0.00000125);
		expect(rawCellProblems(core, def, tree, type, region)).toEqual([]);
		expect(rawCellProblems({ ...core, cost: 0.00006 }, def, tree, type, region)).toEqual([expect.stringMatching(new RegExp(`^Series ${row.id}'s compute_usd_per_1m_ops is 0\\.00000125 in the tree \\(per physical core where economics v1 gives one, else the whole box's\\), the page's 0\\.00006$`))]);
		expect(rawCellProblems({ ...core, core: { ...core.core!, vcpu: 0.00000125 } }, def, tree, type, region)).toEqual([expect.stringMatching(/cost bases are .* in the tree, the page's /)]);
		// Mixed topologies in the window: the whole box's, the bases null.
		d.economics_v1 = { covered: true, figures, cpu: null, per_physical_core: { usd_per_hour: null, compute_usd_per_1m_ops: null }, per_vcpu: { usd_per_hour: null, compute_usd_per_1m_ops: null } };
		expect(treeCost(row, "compute_usd_per_1m_ops")).toEqual({ cost: 0.00006, core: { core: null, vcpu: null, box: 0.00006, cpu: null } });
		expect(rawCellProblems(cellOf(def, row), def, tree, type, region)).toEqual([]);
		// An I/O or multi-threaded Series: the whole box's.
		d.economics_v1 = { covered: true, figures, cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2 }, per_physical_core: null, per_vcpu: null };
		expect(treeCost(row, "compute_usd_per_1m_ops")).toEqual({ cost: 0.00006, core: undefined });
	});

	test("hold /math's hourly price to the tree's per_physical_core usd_per_hour where the cost is per core, and a 1 GiB volume's cost to it, independently of the estimator", () => {
		const tree = structuredClone(fixture.tree);
		const def = TIMETABLE_ROWS.find((d) => d.key === "hash-sha256")!;
		const row = tree.seriesList.series.find((r) => matchesRow(def, r) && instanceTypeOf(r) === "c8i.2xlarge")!;
		const figures = { usd_per_hour: 4.08, total_usd_per_hour: 4.08, compute_usd_per_1m_ops: 0.00006 };
		const d = row.derivations as Record<string, any>;
		const rate = 834_456_707.65;
		const op = (over: Partial<MathOp>): MathOp => ({ key: "hash-sha256", label: "SHA-256 of 64 B", group: "CPU & memory", benchmark: "hash", per: "hash", machine: "c8i.2xlarge", seriesId: row.id, url: row.url, method: "runs_v1", p50: 76.7, p99: null, rate, costKey: "compute_usd_per_1m_ops", cost: 0.00000125, costUnit: null, usdPerHour: 0.085, usdPerHourBasis: "core", costExcludes: null, tally: null, absent: null, ...over });
		// Per physical core: one core's hourly price.
		d.economics_v1 = { covered: true, figures, cpu: { vcpus: 96, physical_cores: 48, threads_per_core: 2 }, per_physical_core: { usd_per_hour: 0.085, compute_usd_per_1m_ops: 0.00000125 }, per_vcpu: { usd_per_hour: 0.0425, compute_usd_per_1m_ops: 0.000000625 } };
		expect(mathHourProblems(op({}), tree, row.id)).toEqual([]);
		// The whole box's hourly price for a per-core cost: refused, and so is the 1 GiB it overprices.
		const boxed = mathHourProblems(op({ usdPerHour: 4.08, usdPerHourBasis: undefined }), tree, row.id);
		expect(boxed).toEqual([expect.stringMatching(/^its price per hour is 4\.08 \(box\); the tree's economics v1 per_physical_core usd_per_hour .* is 0\.085$/), expect.stringMatching(/^1 GiB costs .* in the scratchpad; the tree's per_physical_core usd_per_hour .* of 0\.085\/h/)]);
		// Mixed topologies, or a legacy tree: the whole box's.
		d.economics_v1 = { covered: true, figures, cpu: null, per_physical_core: { usd_per_hour: null, compute_usd_per_1m_ops: null }, per_vcpu: { usd_per_hour: null, compute_usd_per_1m_ops: null } };
		expect(mathHourProblems(op({ cost: 0.00006, usdPerHour: 4.08, usdPerHourBasis: undefined }), tree, row.id)).toEqual([]);
		expect(mathHourProblems(op({ cost: 0.00006 }), tree, row.id)).toEqual([expect.stringMatching(/^its price per hour is 0\.085 \(core\); the tree's economics v1 total_usd_per_hour is 4\.08$/), expect.stringMatching(/^1 GiB costs/)]);
		d.economics_v1 = { covered: true, figures };
		expect(mathHourProblems(op({ cost: 0.00006, usdPerHour: 4.08, usdPerHourBasis: undefined }), tree, row.id)).toEqual([]);
	});

	test("refuse a directory figure changed, a type missing, and a Spot price mismatch; accept real probes_v1 Spot prices on directory and profile", async () => {
		const html = withoutHydration(readFileSync(machineFile(fixture, null), "utf8"));
		const changed = html.replace(/(<tr[^>]* data-machine="c8i\.2xlarge"[\s\S]*?<span title="Sequential read, all cores: [^"]+">)([\d.]+)/, (_, open: string, figure: string) => `${open}${bump(figure)}`);
		expect(changed).not.toBe(html);
		expect(machineProblems(changed, null)).toEqual([expect.stringMatching(/machines\/index\.html: c8i\.2xlarge Memory shows .*; expected/)]);
		const gone = html.replace(/<tr[^>]* data-machine="m5\.large"[\s\S]*?<\/tr>/, "");
		expect(gone).not.toBe(html);
		expect(machineProblems(gone, null).some((p) => p.includes("the directory lists"))).toBe(true);

		// A tree with real probes_v1 Spot prices: the directory and profiles show them (and keep dashes where absent), and the check verifies them strictly.
		const spotTree = treeCopy("with-spot", (path, json) => {
			if (path === "v1/index.json") {
				json.series.count += 2;
				return;
			}
			if (path !== "v1/series.json") return;
			const makeSpotRow = (id: string, targetType: string, latestUsd: number, minUsd: number, p50Usd: number, maxUsd: number) => ({
				id,
				url: `https://api.ledgermath.com/v1/series/${id}.json`,
				benchmark: "ec2_launch_probe",
				params: { mode: "spot_price", target_instance_type: targetType, target_zone: "us-east-2c" },
				build: "static",
				target: { provider: "aws", instance_type: "m5.large", availability_zone_id: "use2-az3" },
				service: "ec2_api",
				runs: 3,
				boots: 3,
				oldest_run_started_at: "2026-11-17T00:00:00.000000000Z",
				newest_run_started_at: "2026-11-19T00:00:00.000000000Z",
				derivations: {
					runs_v1: { method: { name: "runs", version: 1 }, counted_runs: 3, failed_runs: 0, groups: 1, percentiles: { time_per_repetition_ns: { count: 3, p5: 60_000_000, p50: 64_000_000, p95: 70_000_000 }, bytes_per_second: null } },
					ops_v1: { method: { name: "ops", version: 1 }, counted_runs: 3, failed_runs: 0, groups: 1, pool: { runs: 3, metrics: { ec2_probe_latency: { runs: 3, count: 15, overflow: 0, min_ns: 50_000_000, max_ns: 80_000_000, mean_ns: 64_000_000, p50_ns: 64_225_280, p90_ns: 75_000_000, p95_ns: null, p99_ns: null, p99_9_ns: null } }, metrics_left_out: 0, bytes_per_second: null } },
					probes_v1: {
						method: { name: "probes", version: 1 },
						counted_runs: 3,
						failed_runs: 0,
						groups: 1,
						pool: {
							runs: 3,
							counts: { total: 15, ok: 15, capacity_error: 0, timeout: 0, error: 0, offering_available_true: 15, offering_available_false: 0 },
							spot_price: { runs: 3, count: 15, latest_usd: latestUsd, latest_at: "2026-11-19T00:00:00.000000000Z", min_usd: minUsd, p50_usd: p50Usd, max_usd: maxUsd },
							launch_latency: null,
						},
					},
				},
			});
			json.series.push(
				makeSpotRow("aaaa00000001", "c8i.2xlarge", 0.1315, 0.128, 0.13, 0.135),
				makeSpotRow("aaaa00000002", "i4i.2xlarge", 0.245, 0.24, 0.2425, 0.25),
			);
			json.count = json.series.length;
		});
		const withSpot = await build(spotTree, "with-spot");
		expect(withSpot.status).toBe(0);
		const dirHtml = withoutHydration(readFileSync(machineFile(withSpot, null), "utf8"));
		expect(dirHtml).toContain('data-sort="spot"');
		expect(dirHtml).toContain("$0.1315");
		expect(dirHtml).toContain("$0.245");
		expect(machineProblems(dirHtml, null, withSpot.tree)).toEqual([]);
		expect(tableProblems(dirHtml, "machines/index.html")).toEqual([]);
		for (const type of typesOf(withSpot.tree)) {
			const pageHtml = withoutHydration(readFileSync(machineFile(withSpot, type), "utf8"));
			expect(machineProblems(pageHtml, type, withSpot.tree)).toEqual([]);
		}
		const c8iHtml = withoutHydration(readFileSync(machineFile(withSpot, "c8i.2xlarge"), "utf8"));
		expect(c8iHtml).toContain("$0.1315");
		// Tampering with a rendered Spot price fails the check; rendering a dash when probes_v1 has a Spot price fails too.
		const tamperedDir = dirHtml.replace("$0.1315", "$0.1316");
		expect(machineProblems(tamperedDir, null, withSpot.tree)).toEqual([expect.stringMatching(/c8i\.2xlarge Spot shows .*; expected "\$0\.1315 \/h"/)]);
		const tamperedProfile = c8iHtml.replace("$0.1315", "$0.1316");
		expect(machineProblems(tamperedProfile, "c8i.2xlarge", withSpot.tree)).toEqual([expect.stringMatching(/its Spot price shows .*; expected "\$0\.1315 \/h"/)]);
		expect(machineProblems(html, null, withSpot.tree).some((p) => p.includes("c8i.2xlarge Spot shows"))).toBe(true);
	}, 60_000);
});

describe("every table", () => {
	const pages = (built: Built) => {
		const files = ["index.html", "regions/index.html", "math/index.html", "machines/index.html", "machines/c8i.2xlarge/index.html", ...SHOWDOWN_META.map((m) => `compare/${m.slug}/index.html`), ...opBenchmarks(built.tree.seriesList.series).map((b) => `op/${b}/index.html`)];
		return files.map((file) => ({ file, html: readFileSync(join(built.out, file), "utf8") }));
	};

	test("sorts by any column (but the timetable, the matrix and the AZ card), loads in its own order, and shows P99/P50 beside every P50 and P99, from every tree", () => {
		for (const built of [fixture, lacking, nulls, requestsOnly, failing]) for (const { file, html } of pages(built)) expect(tableProblems(html, file)).toEqual([]);
		for (const { file, html } of pages(fixture)) expect(tableProblems(withoutHydration(html), file)).toEqual([]);
	});

	test("the pages' tables all have sortable heads, and the ratio where they show a P50 and a P99", () => {
		const all = pages(fixture).map((p) => p.html).join("");
		for (const cls of ["optbl cmptbl", "optbl mcprof", "optbl mctbl", "nm-cat"]) expect(all).toContain(`class="${cls}"`);
		expect(all).toContain('<span class="sorter-label">P99/P50</span>');
		const op = readFileSync(join(fixture.out, "op", "hash", "index.html"), "utf8");
		expect(op).toContain('data-sort="tail"');
		expect(op).not.toContain("aria-sort=");
	});

	test("refuse a head that does not sort, one that has lost its arrow, a table that loads sorted, and a P50 and a P99 without their ratio", () => {
		const file = "compare/nvme-vs-ebs/index.html";
		const html = withoutHydration(readFileSync(join(fixture.out, file), "utf8"));
		const plain = html.replace(/(<th[^>]* data-sort="setup"[^>]*>)<button[^>]*>([\s\S]*?)<\/button>/, "$1$2");
		expect(plain).not.toBe(html);
		expect(tableProblems(plain, file)).toEqual([expect.stringMatching(/^compare\/nvme-vs-ebs\/index\.html: table 1 \(optbl cmptbl\): its "Setup" head is not a button that sorts by its column$/)]);
		const arrowless = html.replace(/(data-sort="p50"[\s\S]*?<span class="sorter-arrow"[^>]*>)[↑↓]/, "$1");
		expect(tableProblems(arrowless, file)).toEqual([expect.stringMatching(/its "P50" head has no arrow/)]);
		const sorted = html.replace('data-sort="p50"', 'data-sort="p50" aria-sort="ascending"');
		expect(tableProblems(sorted, file)).toEqual([expect.stringMatching(/it loads saying it is sorted by P50 \(ascending\); it loads in its own order$/)]);
		const swatch = html.replace(/<th scope="col" class="ck">/, '<th scope="col" class="ck" aria-sort="ascending">');
		expect(tableProblems(swatch, file).some((p) => p.includes("its Colour head sorts"))).toBe(true);
		const noTail = html.replace(/<th[^>]* data-sort="tail"[\s\S]*?<\/th>/, "");
		expect(noTail).not.toBe(html);
		expect(tableProblems(noTail, file)).toContainEqual(expect.stringMatching(/: it shows P50 and P99 without P99\/P50$/));
		const card = '<body><table class="az-table"><thead><tr><td></td><th scope="col">Same AZ</th><th scope="col">Cross AZ</th></tr></thead><tbody><tr><th scope="row">RTT P50</th></tr><tr><th scope="row">RTT P99</th></tr></tbody></table></body>';
		expect(tableProblems(card, "regions/index.html")).toEqual(["regions/index.html: table 1 (az-table): it shows RTT P50 and P99 without RTT P99/P50"]);
		expect(tableProblems(card.replace("</tbody>", '<tr><th scope="row">RTT P99/P50</th></tr></tbody>'), "regions/index.html")).toEqual([]);
	});
});

describe("the documentation's tables", () => {
	const docs = () => docsPageFiles(fixture.out).map((file) => ({ file, html: readFileSync(join(fixture.out, file), "utf8") }));
	/** Every table of the documentation: its page, its heads' words and its count of body rows. */
	const tables = () =>
		docs().flatMap(({ file, html }) =>
			[...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].map((m) => ({
				file,
				heads: [...m[1]!.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((h) => (/<span class="sorter-label">([\s\S]*?)<\/span>/.exec(h[1]!)?.[1] ?? h[1]!).replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").trim()),
				rows: (/<tbody>([\s\S]*?)<\/tbody>/.exec(m[1]!)?.[1]?.match(/<tr>/g) ?? []).length,
				sorts: m[1]!.includes(" data-sort="),
			})),
		);

	test("are in the sitewide scan: every one sorts or is of a kind src/docs/tables.ts says does not, and the scan holds them to it", () => {
		const all = tables();
		expect(all.length).toBeGreaterThan(40);
		for (const { file, html } of docs()) expect(tableProblems(html, file)).toEqual([]);
		for (const t of all) expect(t.sorts).toBe(docsTableUnsorted(t.heads, t.rows) === null);
		// The tables that compare machines and builds sort: memory_read's two, mutex's two, the machine reference's two.
		const sorting = all.filter((t) => t.sorts).map((t) => `${t.file.replace(/^docs\/|\/index\.html$/g, "")}: ${t.heads[0]}`);
		for (const want of ["benchmarks/memory_read: Instance type", "benchmarks/memory_read: Box", "benchmarks/mutex: Instance type", "benchmarks/mutex: Level", "machines: Instance type"]) expect(sorting).toContain(want);
		// Parameter sets measured on each instance type sort; mutex's, described in prose alone, does not.
		for (const page of ["disk_write", "disk_read_random", "disk_read_sequential", "disk_read_io_uring"]) expect(sorting.some((t) => t.startsWith(`benchmarks/${page}: Parameter set`))).toBe(true);
		expect(sorting.some((t) => t.startsWith("benchmarks/mutex: Parameter set"))).toBe(false);
	});

	test("every kind that does not sort is one the documentation has: no reason kept for a table that is gone", () => {
		const all = tables();
		for (const kind of UNSORTED_DOCS_TABLES) expect({ kind: kind.kind, tables: all.filter((t) => t.heads.length > 0 && kind.matches(t.heads, t.rows)).length }).not.toEqual({ kind: kind.kind, tables: 0 });
	});

	test("refuse a reference table whose heads sort, and a comparison whose head does not", () => {
		const file = "docs/benchmarks/memory_read/index.html";
		const html = withoutHydration(readFileSync(join(fixture.out, file), "utf8"));
		const plain = html.replace(/<th scope="col" data-sort="c2"[^>]*><button[^>]*><span class="sorter-label">([\s\S]*?)<\/span><span class="sorter-arrow"[^>]*>(?:[↑↓]|&#8593;|&#8595;)<\/span><\/button><\/th>/, '<th scope="col">$1</th>');
		expect(plain).not.toBe(html);
		expect(tableProblems(plain, file)).toEqual([expect.stringMatching(/its "One thread" head is not a button that sorts by its column$/)]);
		const sortedRef = html.replace(/<th scope="col">Variable<\/th>/, '<th scope="col" data-sort="c0"><button type="button" class="sorter"><span class="sorter-label">Variable</span><span class="sorter-arrow" aria-hidden="true">↑</span></button></th>');
		expect(sortedRef).not.toBe(html);
		expect(tableProblems(sortedRef, file)).toEqual([expect.stringMatching(/its "Variable" head sorts, though the table is parameters \(Variable, \.\.\.\): /)]);
		const loadsSorted = html.replace('data-sort="c0"', 'data-sort="c0" aria-sort="ascending"');
		expect(tableProblems(loadsSorted, file)).toEqual([expect.stringMatching(/it loads saying it is sorted by Instance type \(ascending\); it loads in its own order$/)]);
	});
});

describe("the home page's structured data (src/seo.ts)", () => {
	test("is one script in <head>, whose text parseHtml gives no node: the figures read the same with it or without it", () => {
		expect(structuredData(fixture.raw)).toHaveLength(1);
		const scripts: Element[] = [];
		const walk = (el: Element) => {
			if (el.tag === "script") scripts.push(el);
			for (const child of el.children) if ("tag" in child) walk(child);
		};
		walk(parseHtml(fixture.raw));
		const ld = scripts.filter((script) => script.attributes.get("type") === "application/ld+json");
		expect(ld).toHaveLength(1);
		expect(ld[0]!.children).toEqual([]);
		const without = fixture.raw.replace(/<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/, "");
		expect(without).not.toBe(fixture.raw);
		expect(checkFigures(fixture.raw, fixture.tree).problems).toEqual([]);
		expect(checkFigures(without, fixture.tree)).toEqual(checkFigures(fixture.raw, fixture.tree));
	});
});
