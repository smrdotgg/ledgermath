// The site built from a layout 4 tree (fixtures/layout4.ts): its pages rendered in 30 days, the
// window switch on every page that has one, the flags beside the P50s, a pack of every other window
// fetched only when picked, and every check passing (scripts/check-output.ts, scripts/check-figures.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { picks, writeLayout4Tree } from "../fixtures/layout4";
import { readTree, type Tree } from "../src/data/tree";
import { treeFlags, windowedTree, windowInfo } from "../src/data/windows";
import { checkFigures, checkFindingsFigures, checkSite, windowUi } from "./check-figures";
import { checkOutput, WINDOW_PACK_BUDGET_BYTES } from "./check-output";

const SITE = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "site-windows-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

let tree: Tree;
let out: string;
let home: string;
const page = (file: string) => readFileSync(join(out, file), "utf8");

beforeAll(() => {
	const dir = writeLayout4Tree(join(work, "tree"));
	out = join(work, "site");
	const run = Bun.spawnSync(["bun", "scripts/build.ts", "--tree", dir, "--out", out], { cwd: SITE, env: { ...process.env, LEDGERMATH_TREE: "", LEDGERMATH_SITE_ORIGIN: "" }, stdout: "pipe", stderr: "pipe" });
	if (run.exitCode !== 0) throw new Error(`the build failed:\n${run.stderr.toString()}`);
	tree = readTree(dir);
	home = page("index.html");
}, 120_000);

describe("the site of a layout 4 tree", () => {
	test("passes every check: its output and weights, and each page's figures, switch and flags in 30 days", () => {
		const output = checkOutput(out);
		expect(output.problems).toEqual([]);
		expect(output.windowPacks!.count).toBeGreaterThan(50);
		expect(output.windowPacks!.largest!.bytes).toBeLessThan(WINDOW_PACK_BUDGET_BYTES);
		const site = checkSite(out, tree);
		expect(site.problems).toEqual([]);
		expect(site.lines.join(" ")).toMatch(/the window switch on [23]\d pages \(1d, 7d, 30d, 365d, all; 30d on load\) and \d+ flags/);
	}, 60_000);

	test("renders 30 days: the switch with 30d pressed, and the step Series' P50 the 30-day catalog's", () => {
		expect(home).toMatch(/<div[^>]* class="win"[^>]*>/);
		expect(home).toMatch(/<button[^>]* aria-pressed="true" title="Runs that started in the last 30 days: [^"]+">30d<\/button>/);
		const step = picks(tree.seriesList.series).step;
		const flags = treeFlags(tree, "30d").get(step.id)!;
		expect(home).toContain(`data-s="${step.id}"`);
		expect(home).toContain(`>${flags[0]!.t}</button>`);
		expect(flags[0]!.t).toBe("Step +31%");
	});

	test("writes a pack of every page's figures in every window but 30 days, named by no page", () => {
		const packs = readdirSync(join(out, "assets")).filter((f) => f.startsWith("window-"));
		for (const w of ["1d", "7d", "365d", "all"]) expect(packs.some((f) => f.startsWith(`window-${w}-home-`))).toBe(true);
		expect(packs.some((f) => f.startsWith("window-30d-"))).toBe(false);
		expect(home).not.toMatch(/window-(?:1d|7d|365d|all)-home-[0-9a-f]{12}\.json/);
	});

	test("/findings shows the findings that overlap 30 days, each with its dates and an id a flag links to", () => {
		const html = page("findings/index.html");
		expect(html).toContain('id="f-bbbbbbbbbbb1"');
		expect(html).not.toContain('data-finding="bbbbbbbbbbb7"'); // the old step: in 365 days alone
		expect(html).toMatch(/class="fd-when"/);
		expect(checkFindingsFigures(html, tree, out).problems).toEqual([]);
	});

	test("the math page shows no switch, and is of every Run", () => {
		expect(page("math/index.html")).not.toMatch(/class="win"/);
	});
});

describe("core-aware unit costs on a layout 4 tree (fixtures/layout4.ts: economics v1 made up)", () => {
	test("the home timetable: SHA-256's cost per physical core on c8i.2xlarge (SMT 2:1), every basis in its title", () => {
		expect(home).toMatch(/<span[^>]* title="\$[\d.]+ per physical core · \$[\d.]+ per vCPU \(SMT 2:1\) · \$[\d.]+ whole box of 4 cores, 8 vCPUs: USD per 10\^6 operations of the machine's time \(economics v1, compute_usd_per_1m_ops\)">(?:<!--\$-->)?\$[\d.]+(?:<!--\/-->)? <span class="u">\/1M ops·core<\/span><\/span>/);
	});
	test("/op/hash: c8a.2xlarge without SMT (1 vCPU = 1 core), m5.large's 30 days of mixed topologies the whole box's with why, c6i.8xlarge's legacy economics the whole box's", () => {
		const html = page("op/hash/index.html");
		expect(html).toMatch(/title="\$[\d.]+ per core \(1 vCPU = 1 core\) · \$[\d.]+ whole box of 8 cores: /);
		expect(html).toMatch(/title="\$[\d.]+ whole box: USD per 10\^6 operations of the box's time \(economics v1, compute_usd_per_1m_ops\)\. No per-core figure: [^"]+"/);
		expect(html).toMatch(/title="\$[\d.]+ USD per 10\^6 operations of the box's time \(economics v1, compute_usd_per_1m_ops\)"/);
	});
	test("an I/O Series and a multi-threaded one keep the whole box's cost; a one-thread memory read is per core", () => {
		expect(page("op/disk_read_random/index.html")).toMatch(/title="\$[\d.]+ USD per hour per 10,000 IOPS \(economics v1, usd_per_10k_iops\)"/);
		const machine = page("machines/c8i.2xlarge/index.html");
		expect(machine).toMatch(/title="\$[\d.]+ USD of machine time per hour per GB\/s of the rate \(economics v1, usd_per_gb_s\)"/);
		expect(machine).toContain("/GB/s·h·core");
	});
	test("the drawers pack keeps the bases: m5.large's 30 days with the API's reason", () => {
		const pack = readdirSync(join(out, "assets")).find((f) => f.startsWith("drawers-"))!;
		const files = JSON.parse(readFileSync(join(out, "assets", pack), "utf8")) as Record<string, any>;
		const m5 = Object.values(files).find((f) => f.benchmark === "hash" && f.params.algorithm === "sha256" && f.target.instance_type === "m5.large")!;
		expect(m5.derivations.economics_v1.cpu).toEqual({ vcpus: 2, physical_cores: 1, threads_per_core: 2 });
		expect(m5.derivations.economics_v1.windows["30d"]).toMatchObject({ cpu: null, per_physical_core: { reason: "contributing groups in this window recorded different CPU topologies" } });
		expect(m5.derivations.economics_v1.windows["365d"].per_physical_core.compute_usd_per_1m_ops).toBeGreaterThan(0);
	});
	test("the figures check refuses a per-core cell said as the whole box's", () => {
		const changed = home.replace(/( title=")\$([\d.]+) per physical core · [^"]*("[^>]*>(?:<!--\$-->)?\$[\d.]+(?:<!--\/-->)? <span class="u">\/1M ops)·core/, "$1$$$2 USD per 10^6 operations of the box's time (economics v1, compute_usd_per_1m_ops)$3");
		expect(changed).not.toBe(home);
		expect(checkFigures(changed, tree).problems.some((p) => /Unit cost (shows|title)/.test(p))).toBe(true);
	});
});

describe("the figures check refuses", () => {
	const step = () => picks(tree.seriesList.series).step;
	test("a flag's words changed, or a flag invented", () => {
		const changed = home.replace(">Step +31%</button>", ">Step +32%</button>");
		expect(changed).not.toBe(home);
		expect(checkFigures(changed, tree).problems).toEqual([expect.stringMatching(new RegExp(`index\\.html: the flags of Series ${step().id} are .*Step \\+32%`))]);
	});
	test("a P50's flags missing", () => {
		const changed = home.replace(new RegExp(`<span[^>]* class="flags" data-s="${step().id}">.*?</span>`), "");
		expect(changed).not.toBe(home);
		expect(checkFigures(changed, tree).problems).toContain(`index.html: the P50 of Series ${step().id} shows none of its flags (Step +31%)`);
	});
	test("the switch opening on another window, or missing", () => {
		const pressed = home.replace(/aria-pressed="true"( title="Runs that started in the last 30 days)/, 'aria-pressed="false"$1').replace(/aria-pressed="false"( title="Runs that started in the last 7 days)/, 'aria-pressed="true"$1');
		expect(checkFigures(pressed, tree).problems).toEqual([expect.stringMatching(/^index\.html: its window switch is .*"7d\|true\|.*; expected/)]);
		const gone = windowUi(home, "index.html", windowInfo(tree), treeFlags(tree, "30d"), { switch: true });
		expect(gone.problems).toEqual([]);
		const noSwitch = home.replace(/<div[^>]* class="win"[^>]*>[\s\S]*?Every Run">all<\/button><\/div>(?:<!--[^>]*-->)*<\/div>/, "");
		expect(noSwitch).not.toBe(home);
		expect(checkFigures(noSwitch, tree).problems).toEqual(["index.html: it has 0 window switches; expected 1"]);
	});
	test("a figure of every Run where the page shows 30 days'", () => {
		const all = windowedTree(tree, "all");
		const thirty = windowedTree(tree, "30d");
		const id = step().id;
		const p50 = (t: Tree) => (t.seriesList.series.find((r) => r.id === id)!.derivations.runs_v1 as Record<string, any>).percentiles.time_per_repetition_ns.p50;
		expect(p50(thirty)).not.toBe(p50(all));
	});
});
