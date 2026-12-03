// src/data/findings.ts and the list of findings in src/data/tree.ts: where /findings' cards come
// from (v1/findings.json, else the table of contents' list, else nothing), what each says, and the
// checks a list of findings must pass. Run with `bun test` inside site/.

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureFindings } from "../../fixtures/findings";
import { FIXTURE_TREE } from "../../fixtures/series-files";
import { citedRunIds, emptyNote, figuresOf, filterCards, findingsData, RUNS_PER_LEVEL } from "./findings";
import { findingsMismatches, parseFindings, parseIndex, readTree, TreeError, TwoPublications } from "./tree";

const work = mkdtempSync(join(tmpdir(), "site-findings-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let n = 0;

/** The fixture tree, with the table of contents' findings entry and, unless FILE is false, v1/findings.json. */
function treeWith(change: (index: Record<string, any>, file: Record<string, any>) => void = () => {}, file = true): string {
	const dir = join(work, `tree-${++n}`);
	cpSync(FIXTURE_TREE, dir, { recursive: true });
	const { file: list, entry } = fixtureFindings();
	const index = JSON.parse(readFileSync(join(dir, "v1", "index.json"), "utf8"));
	index.findings = entry;
	const json = structuredClone(list) as unknown as Record<string, any>;
	change(index, json);
	writeFileSync(join(dir, "v1", "index.json"), JSON.stringify(index));
	if (file) writeFileSync(join(dir, "v1", "findings.json"), JSON.stringify(json));
	return dir;
}

describe("the cards come from", () => {
	test("v1/findings.json, when the tree holds it: every finding, in its order, with its figures, its Series' words and its runner-up", () => {
		const tree = readTree(treeWith());
		expect(tree.findingsPath).toBe("v1/findings.json");
		const data = findingsData(tree, ["hash", "sort"]);
		expect(data.source).toBe("file");
		expect(data.cards.map((c) => c.id)).toEqual(["aaaaaaaaaaa1", "aaaaaaaaaaa2", "aaaaaaaaaaa3", "aaaaaaaaaaa4", "aaaaaaaaaaa5"]);
		expect(data.byKind).toEqual({ cloud_drift: 1, code_or_kernel_shift: 2, multimodal_levels: 1, best_value: 1 });
		expect(data.bySeverity).toEqual({ high: 2, medium: 1, info: 2 });
		expect(data.total).toBe(5);
		expect(data.notes).toEqual([]);
		const [drift, , value, shift, unknown] = data.cards;
		expect(drift!.opPath).toBe("/op/hash");
		expect(drift!.context).toEqual(["static build", "c8i.2xlarge", "use2-az3"]);
		expect(value!.related).toEqual([{ label: "Runner-up Series JSON", href: tree.seriesList.series.find((r) => r.id === (tree.findings!.findings[2] as any).runner_up.series_id)!.url }]);
		expect(shift!.opPath).toBe("/op/sort");
		// A Series the list does not hold: the finding's own words, and no operation page.
		expect(unknown!.benchmark).toBe("no_such_benchmark");
		expect(unknown!.opPath).toBeNull();
		expect(unknown!.context).toEqual(["static build", "m5.large", "use2-az3"]);
	});

	test("the table of contents' list, when the tree has no v1/findings.json: those findings alone, said to be the first of all", () => {
		const tree = readTree(treeWith(() => {}, false));
		expect(tree.findings).toBeNull();
		const data = findingsData(tree, ["hash"]);
		expect(data.source).toBe("index");
		expect(data.cards).toHaveLength(3);
		expect(data.cards[0]!.figures).toEqual([]);
		expect(data.cards[0]!.benchmark).toBe("hash");
		expect(data.notes).toEqual(["These are the first 3 of the 5 findings, as the table of contents lists them: v1/findings.json lists every one."]);
	});

	test("nothing, from a tree written before the API gave findings", () => {
		const data = findingsData(readTree(FIXTURE_TREE), []);
		expect(data).toMatchObject({ source: "none", url: null, total: 0, cards: [] });
		expect(emptyNote(data, "all")).toBe("The tree this site was built from gives no findings.");
	});

	test("a list that leaves findings out says how many, and where they are", () => {
		const tree = readTree(
			treeWith((index, file) => {
				file.left_out = 7;
				index.findings.count = 12;
			}),
		);
		expect(findingsData(tree, []).notes).toEqual(["7 of the 12 findings are left out of v1/findings.json, each over its size limit: each is in its Series' file, under derivations.findings_v1."]);
	});
});

describe("a card says", () => {
	const { file } = fixtureFindings();
	const [drift, levels, value, shift] = file.findings as unknown as Record<string, any>[];

	test("a drift's change, z-scores, window and groups, rounded with every digit in the title", () => {
		expect(figuresOf(drift!)).toEqual([
			{ label: "Change", text: "+21.4 %", title: "+21.371234 %" },
			{ label: "Direction", text: "slower", title: null },
			{ label: "z", text: "7.25", title: null },
			{ label: "Robust z", text: "9.12", title: "9.1234567" },
			{ label: "Window", text: "tail", title: null },
			{ label: "Group", text: "A", title: null },
			{ label: "Recent", text: "4 Runs · median 1.235 µs", title: "1.2345678 µs" },
			{ label: "Baseline", text: "12 Runs · median 1.017 µs", title: "1.01725 µs" },
		]);
	});

	test("a shift's cause, change and the groups either side", () => {
		expect(figuresOf(shift!)).toEqual([
			{ label: "Cause", text: "binary", title: null },
			{ label: "Change", text: "-6.25 %", title: null },
			{ label: "Direction", text: "faster", title: null },
			{ label: "Before", text: "group A · 5 Runs · median 2 ms", title: null },
			{ label: "After", text: "group B · 4 Runs · median 1.875 ms", title: null },
			{ label: "Changed facts", text: "binary", title: null },
		]);
	});

	test("each level of a multimodal group, and the share of the variance they explain", () => {
		expect(figuresOf(levels!)).toEqual([
			{ label: "Group", text: "A", title: null },
			{ label: "Runs", text: "9", title: null },
			{ label: "Level 1", text: "median 100.5 ns · 5 Runs", title: null },
			{ label: "Level 2", text: "median 150.3 ns · 4 Runs", title: "150.25 ns" },
			{ label: "Interleaved", text: "yes", title: null },
			{ label: "Variance explained", text: "97.5 %", title: "97.531 %" },
		]);
	});

	test("a best value's metric, leader, runner-up and advantage", () => {
		expect(figuresOf(value!)).toEqual([
			{ label: "Metric", text: "compute_usd_per_1m_ops", title: null },
			{ label: "Unit", text: "USD per 10^6 operations", title: null },
			{ label: "Leader", text: "m5.large · $0.001235", title: "$0.0012345678" },
			{ label: "Runner-up", text: "c8i.2xlarge · $0.003085", title: null },
			{ label: "Advantage", text: "2.50×", title: "2.4989×" },
			{ label: "Instance types", text: "c8i.2xlarge, m5.large", title: null },
		]);
	});

	test("nothing of a figure that has not the schema's type", () => {
		expect(figuresOf({ ...drift, pct_change: "21", recent: null, z_score: Number.NaN })).toEqual(figuresOf(drift!).filter((f) => !["Change", "Recent", "z"].includes(f.label)));
	});

	test("the Runs it cites: a drift's recent and its baseline's ends; of each level, those with a Run file first, RUNS_PER_LEVEL at most, the rest counted", () => {
		expect(citedRunIds(drift!)).toEqual({ ids: ["01a00000-0000-7000-8000-000000000001", "01a00000-0000-7000-8000-000000000002", "01a00000-0000-7000-8000-0000000000f1", "01a00000-0000-7000-8000-0000000000f2"], more: 0 });
		const resolvable = (levels!.levels[0].run_ids as string[]).at(-1)!;
		const cited = citedRunIds(levels!, new Map([[resolvable, "https://api.ledgermath.com/runs/x.json"]]));
		expect(RUNS_PER_LEVEL).toBe(3);
		expect(cited).toEqual({ ids: [resolvable, "r-1", "r-2", "r-6", "r-7", "r-8"], more: 3 });
		expect(citedRunIds(value!)).toEqual({ ids: [], more: 0 });
	});

	test("the filters narrow by kind, severity and benchmark, and the empty state says which", () => {
		const data = findingsData(readTree(treeWith()), []);
		expect(filterCards(data.cards, "code_or_kernel_shift", "info", "all").map((c) => c.id)).toEqual(["aaaaaaaaaaa4", "aaaaaaaaaaa5"]);
		expect(filterCards(data.cards, "all", "all", "sort").map((c) => c.id)).toEqual(["aaaaaaaaaaa4"]);
		expect(emptyNote({ ...data, byKind: { ...data.byKind, cloud_drift: 0 } }, "cloud_drift")).toBe("The data give no cloud_drift finding.");
		expect(emptyNote(data, "cloud_drift")).toBe("No cloud_drift finding matches these filters.");
	});
});

describe("a list of findings is refused", () => {
	const good = () => structuredClone(fixtureFindings().file) as unknown as Record<string, any>;
	const refused = (change: (json: Record<string, any>) => void) => {
		const json = good();
		change(json);
		return () => parseFindings(json, "v1/findings.json");
	};

	test("when it says it is something else, a kind or severity is unknown, or its counts disagree", () => {
		expect(() => parseFindings(good(), "v1/findings.json")).not.toThrow();
		expect(refused((j) => (j.schema = "ledgermath.api.findings/2"))).toThrow(TreeError);
		expect(refused((j) => (j.findings[0].kind = "vibes"))).toThrow('v1/findings.json: findings[0].kind is "vibes", not one of');
		expect(refused((j) => (j.findings[0].severity = "low"))).toThrow("findings[0].severity");
		expect(refused((j) => (j.count = 4))).toThrow("v1/findings.json: count is 4, but the file lists 5 findings");
		expect(refused((j) => (j.by_kind.best_value = 2))).toThrow("by_kind adds up to 6");
		expect(refused((j) => delete j.findings[1].summary)).toThrow("findings[1].summary is not a string");
	});

	test("when the table of contents' entry for it is malformed", () => {
		const index = JSON.parse(readFileSync(join(FIXTURE_TREE, "v1", "index.json"), "utf8"));
		expect(() => parseIndex({ ...index, findings: { url: 1, count: 0 } })).toThrow("findings.url is not a string");
		expect(() => parseIndex({ ...index, findings: { url: "https://api.ledgermath.com/v1/findings.json", count: 1, list: [{ id: "x" }] } })).toThrow("findings.list[0].series_id");
	});

	test("when it is of another publication than the table of contents: the tree is not built from", () => {
		const index = readTree(treeWith()).index;
		expect(findingsMismatches(index, { ...good(), count: 4 } as never)).toEqual(['the count of findings, in the table of contents and in the list of findings (listed and left out): 5 and 4']);
		expect(() =>
			readTree(
				treeWith((idx) => {
					idx.findings.count = 6;
				}),
			),
		).toThrow(TwoPublications);
	});
});
