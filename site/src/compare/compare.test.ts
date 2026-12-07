// The showdowns' tables (./said.ts, ../data/compare.ts): P99/P50 beside every P50 and P99, and an
// order by any column but the colour's, each entry keeping its place in the section (its colour,
// its data-entry) whatever the order.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { compareData, type Column, SHOWDOWNS, statusOf, withTail } from "../data/compare";
import { siteData } from "../data/index";
import { readTree, type SeriesRow } from "../data/tree";
import { isFig } from "../op/said";
import { type Order, sortRows } from "../tables/sort";
import { COLUMN_HEAD, COMPARE_FIRST, type CompareSort, entryBadges, entryItems, entrySortValue } from "./said";

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const data = siteData(tree);
const shows = compareData(data.series, data.region, data.machines.map((m) => m.instanceType));

describe("P99/P50 beside every P50 and P99", () => {
	test("withTail puts it after the P99 where a section has both and lacks it, and leaves any other alone", () => {
		expect(withTail(["p50", "p99", "cost"])).toEqual(["p50", "p99", "tail", "cost"]);
		expect(withTail(["p50", "p99", "rate", "cost"])).toEqual(["p50", "p99", "tail", "rate", "cost"]);
		expect(withTail(["p50", "p99", "tail", "cost"])).toEqual(["p50", "p99", "tail", "cost"]);
		expect(withTail(["p50", "rate", "cost"])).toEqual(["p50", "rate", "cost"]);
		expect(withTail(["rate", "cost"])).toEqual(["rate", "cost"]);
		expect(withTail(["p99", "cost"])).toEqual(["p99", "cost"]);
	});

	test("every section of every showdown that shows a P50 and a P99 shows P99/P50 right after the P99, once", () => {
		const defined = SHOWDOWNS.flatMap((s) => s.sections).filter((s) => s.columns.includes("p50") && s.columns.includes("p99") && !s.columns.includes("tail"));
		// The definitions still leave some out: the build adds it, so no showdown can forget it.
		expect(defined.length).toBeGreaterThan(0);
		for (const show of shows)
			for (const section of show.sections) {
				const c: Column[] = section.columns;
				if (!(c.includes("p50") && c.includes("p99"))) continue;
				expect(c.filter((x) => x === "tail").length).toBe(1);
				expect(c.indexOf("tail")).toBe(c.indexOf("p99") + 1);
			}
		expect(COLUMN_HEAD.tail).toBe("P99/P50");
	});

	test("each entry's P99/P50 is the timetable's ratio of its own P50 and P99, or a dash saying why", () => {
		let figures = 0;
		for (const show of shows)
			for (const section of show.sections)
				for (const item of entryItems(show, section)) {
					const q = item.row?.q;
					const cell = item.cells.tail;
					if (q && q[0] && q[3] && q[0] > 0 && q[3] > 0) {
						figures += 1;
						expect(cell).toEqual({ short: `×${(q[3] / q[0]).toFixed(1)}`, unit: "", title: `P99/P50 = ${(q[3] / q[0]).toFixed(2)}` });
					} else expect(isFig(cell)).toBe(false);
				}
		expect(figures).toBeGreaterThan(0);
	});
});

describe("a showdown's table sorts", () => {
	const all = shows.flatMap((show) => show.sections.map((section) => ({ show, section, items: entryItems(show, section) })));

	test("each entry keeps its place in the section, so its colour and its data-entry, whatever the order", () => {
		for (const { section, items } of all) {
			expect(items.map((it) => it.i)).toEqual(section.entries.map((_, i) => i));
			for (const key of [...section.columns, "setup", "runs"] as CompareSort[])
				for (const dir of ["ascending", "descending"] as const) {
					const sorted = sortRows(items, { key, dir }, entrySortValue);
					expect(sorted.map((it) => it.i).sort((a, b) => a - b)).toEqual(items.map((it) => it.i));
					for (const it of sorted) expect(it.entry).toBe(section.entries[it.i]!);
				}
		}
	});

	test("with no order, the section's own (the built page's)", () => {
		for (const { section, items } of all) expect(sortRows(items, null, entrySortValue).map((it) => it.entry)).toEqual(section.entries);
	});

	test("a column's dashes last both ways; a figure column sorts by what its cell shows", () => {
		for (const { section, items } of all)
			for (const key of section.columns) {
				for (const it of items) expect(entrySortValue(it, key) === null).toBe(!isFig(it.cells[key]));
				const dashed = items.filter((it) => entrySortValue(it, key) === null).map((it) => it.i);
				for (const dir of ["ascending", "descending"] as const) {
					const order: Order<CompareSort> = { key, dir };
					const tailEnd = sortRows(items, order, entrySortValue).slice(items.length - dashed.length).map((it) => it.i);
					expect(tailEnd).toEqual(dashed);
				}
			}
	});

	test("words from A, figures the best first; the Variant column by its badges", () => {
		expect(COMPARE_FIRST).toEqual({ setup: "ascending", variant: "ascending", machine: "ascending", p50: "ascending", p99: "ascending", tail: "ascending", rate: "descending", cost: "ascending", runs: "descending" });
		const item = all.flatMap((a) => a.items).find((it) => it.entry.badges.length > 0)!;
		expect(entrySortValue(item, "variant")).toBe(entryBadges(item.entry).join(" "));
		expect(entrySortValue(item, "setup")).toBe(item.entry.label);
		expect(entrySortValue(item, "machine")).toBe(item.row?.type ?? item.entry.preferred);
	});
});

describe("S3 showdown: Same AZ vs. cross AZ", () => {
	test("renders 12 AZ entries with graceful pending notes before az1/az2 Series exist", () => {
		const s3 = shows.find((s) => s.slug === "s3")!;
		const az = s3.sections.find((sec) => sec.key === "az")!;
		expect(az.title).toBe("Same AZ vs. cross AZ");
		expect(az.entries).toHaveLength(12);
		const az1Get = az.entries.find((e) => e.label === "Express GET, cross AZ (use2-az1)")!;
		const az2Get = az.entries.find((e) => e.label === "Express GET, same AZ")!;
		expect(az1Get.id).toBeNull();
		expect(az1Get.why).toContain("us-east-2a (use2-az1)");
		expect(az2Get.id).toBeNull();
		expect(az2Get.why).toContain("us-east-2b (use2-az2)");
	});

	test("reports recorded failed Runs honestly instead of claiming no Run yet", () => {
		const stdGet = data.series.find(
			(r) => r.benchmark === "http_get" && r.service === "s3_fixtures" && r.target.instance_type === "c8i.2xlarge" && r.params.connection === "reused" && r.params.object_bytes === 4096,
		)!;
		const failed = structuredClone(stdGet);
		failed.id = "exp-get-az1-failed";
		failed.service = "s3_express";
		failed.params = { auth: "s3express", connection: "reused", object_bytes: 4096 };
		failed.target = { provider: "aws", instance_type: "c8i.2xlarge", availability_zone_id: "use2-az1" };
		failed.derivations = {
			runs_v1: { counted_runs: 0, failed_runs: 2, groups: 0, percentiles: { time_per_repetition_ns: null, bytes_per_second: null } },
			requests_v2: { counted_runs: 0, failed_runs: 2, pool: null },
		};
		const showsWithFailed = compareData([...data.series, failed], data.region, data.machines.map((m) => m.instanceType));
		const s3 = showsWithFailed.find((s) => s.slug === "s3")!;
		const status = statusOf(s3);
		expect(status.pending.some((p) => p.includes("Express GET, cross AZ (use2-az1)") && p.includes("recorded Runs failed"))).toBe(true);
	});

	test("pins each Same AZ vs. cross AZ row to its exact AZ and upgrades S3 Express overview rows to same-AZ use2-az2", () => {
		const stdGet = data.series.find((r) => r.benchmark === "http_get" && r.service === "s3_fixtures" && r.target.instance_type === "c8i.2xlarge" && r.params.object_bytes === 4096 && r.params.connection === "reused" && !("key_pool_size" in r.params))!;
		const mk = (id: string, benchmark: string, service: string, az: string, params: Record<string, string | number | boolean>): SeriesRow => {
			const row = structuredClone(stdGet);
			row.id = id;
			row.url = `https://api.ledgermath.com/v1/series/${id}.json`;
			row.benchmark = benchmark;
			row.service = service;
			row.params = params;
			row.target = { provider: "aws", instance_type: "c8i.2xlarge", availability_zone_id: az };
			return row;
		};
		const extra: SeriesRow[] = [];
		for (const az of ["use2-az1", "use2-az2", "use2-az3"]) {
			extra.push(
				mk(`exp-get-${az}`, "http_get", "s3_express", az, { auth: "s3express", connection: "reused", object_bytes: 4096 }),
				mk(`exp-head-${az}`, "http_head", "s3_express", az, { auth: "s3express", connection: "reused" }),
				mk(`exp-put-${az}`, "http_put", "s3_express", az, { auth: "s3express", connection: "reused", condition: "none", object_bytes: 4096 }),
			);
			if (az !== "use2-az3") {
				extra.push(mk(`std-get-${az}`, "http_get", "s3_fixtures", az, { ...stdGet.params }));
			}
		}
		const multi = compareData([...data.series, ...extra], data.region, data.machines.map((m) => m.instanceType));
		const s3 = multi.find((s) => s.slug === "s3")!;
		const az = s3.sections.find((sec) => sec.key === "az")!;
		expect(az.entries.map((e) => [e.label, e.id])).toEqual([
			["Express GET, same AZ", "exp-get-use2-az2"],
			["Express GET, cross AZ (use2-az1)", "exp-get-use2-az1"],
			["Express GET, cross AZ (use2-az3)", "exp-get-use2-az3"],
			["Express HEAD, same AZ", "exp-head-use2-az2"],
			["Express HEAD, cross AZ (use2-az1)", "exp-head-use2-az1"],
			["Express HEAD, cross AZ (use2-az3)", "exp-head-use2-az3"],
			["Express PUT, same AZ", "exp-put-use2-az2"],
			["Express PUT, cross AZ (use2-az1)", "exp-put-use2-az1"],
			["Express PUT, cross AZ (use2-az3)", "exp-put-use2-az3"],
			["Standard GET (use2-az1)", "std-get-use2-az1"],
			["Standard GET (use2-az2)", "std-get-use2-az2"],
			["Standard GET (use2-az3)", stdGet.id],
		]);
		const small = s3.sections.find((sec) => sec.key === "small")!;
		const expGet = small.entries.find((e) => e.label === "Express GET")!;
		const stdGetEntry = small.entries.find((e) => e.label === "Standard repeated-key GET")!;
		expect(expGet.id).toBe("exp-get-use2-az2");
		expect(expGet.badges).toContain("same AZ");
		expect(stdGetEntry.id).toBe(stdGet.id);
	});
});
