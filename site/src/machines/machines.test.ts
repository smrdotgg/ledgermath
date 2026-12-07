// The directory's order (./said.ts): a click on a column's head sorts by it in its first direction,
// another click flips it; a dash sorts last whichever the direction, and ties keep the price file's
// order (cheapest first).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { siteData } from "../data/index";
import { DIRECTORY_FIGURES, type DirectoryEntry, isMachineCell, machinesData } from "../data/machines";
import { readTree } from "../data/tree";
import { sortRows } from "../tables/sort";
import { COST_UNITS } from "../data";
import { DEFAULT_ORDER, DIRECTORY_SORTS, type DirectorySort, isFig, nextOrder, type Order, PROFILE_SORTS, profileBadges, profileCells, profileSortValue, sortEntries, sortValue } from "./said";

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const { entries, profiles } = machinesData(siteData(tree));
const names = (list: readonly DirectoryEntry[]) => list.map((e) => e.facts.instanceType);

/** An entry like the fixture's first, with these facts. */
const like = (instanceType: string, facts: Partial<DirectoryEntry["facts"]>, base = entries[0]!): DirectoryEntry => ({ ...base, facts: { ...base.facts, instanceType, ...facts } });

describe("the directory's columns", () => {
	test("every column sorts, in the table's order, $/hr and Spot cheapest first, Memory (a rate) fastest first and NVMe and S3 (a P50) quickest first", () => {
		expect(DIRECTORY_SORTS.map((s) => s.head)).toEqual(["Machine", "Arch", "vCPU", "RAM", "Local disk", "$/hr", "Spot", ...DIRECTORY_FIGURES.map((f) => f.head)]);
		const first = Object.fromEntries(DIRECTORY_SORTS.map((s) => [s.key, s.first]));
		expect(first).toEqual({ name: "ascending", arch: "ascending", vcpu: "descending", ram: "descending", disk: "descending", price: "ascending", spot: "ascending", memory: "descending", nvme: "ascending", s3: "ascending" });
	});

	test("the page loads sorted by $/hr, cheapest first: the price file's own order", () => {
		expect(DEFAULT_ORDER).toEqual({ key: "price", dir: "ascending" });
		expect(names(sortEntries(entries, DEFAULT_ORDER))).toEqual(names(entries));
	});

	test("a click on another head sorts by it in its first direction; a click on the head sorted by flips it", () => {
		let order: Order = DEFAULT_ORDER;
		order = nextOrder(order, "price");
		expect(order).toEqual({ key: "price", dir: "descending" });
		order = nextOrder(order, "price");
		expect(order).toEqual({ key: "price", dir: "ascending" });
		order = nextOrder(order, "memory");
		expect(order).toEqual({ key: "memory", dir: "descending" });
		order = nextOrder(order, "memory");
		expect(order).toEqual({ key: "memory", dir: "ascending" });
		// Back to a column sorted before: its first direction again, not the one it was left in.
		order = nextOrder(nextOrder(order, "name"), "name");
		expect(order).toEqual({ key: "name", dir: "descending" });
		expect(nextOrder(order, "price")).toEqual({ key: "price", dir: "ascending" });
	});
});

describe("sortValue", () => {
	test("a fact's number is AWS's first number: vCPU, RAM in GiB, the instance store's total GB; no instance store sorts last", () => {
		const one = like("x1", { vcpu: "8", memory: "64 GiB", storage: "1 x 1875 NVMe SSD", localDisk: true });
		const two = like("x2", { vcpu: "192", memory: "1,536 GiB", storage: "2 x 1900 NVMe SSD", localDisk: true });
		const ebs = like("x3", { vcpu: "2", memory: "0.5 GiB", storage: "EBS only", localDisk: false });
		expect([sortValue(one, "vcpu"), sortValue(one, "ram"), sortValue(one, "disk")]).toEqual([8, 64, 1875]);
		expect([sortValue(two, "vcpu"), sortValue(two, "ram"), sortValue(two, "disk")]).toEqual([192, 1536, 3800]);
		expect([sortValue(ebs, "vcpu"), sortValue(ebs, "ram"), sortValue(ebs, "disk")]).toEqual([2, 0.5, null]);
		expect(sortValue(ebs, "nvme")).toBeNull();
		expect(sortValue(like("x4", { arch: null }), "arch")).toBe("unknown");
	});
});

describe("sortEntries", () => {
	const keys = DIRECTORY_SORTS.map((s) => s.key);
	const sorted = (key: DirectorySort, dir: Order["dir"]) => sortEntries(entries, { key, dir });

	test("every column, both ways: its values in order, every dash after every figure", () => {
		for (const key of keys) {
			for (const dir of ["ascending", "descending"] as const) {
				const values = sorted(key, dir).map((e) => sortValue(e, key));
				const firstDash = values.indexOf(null);
				if (firstDash >= 0) expect(values.slice(firstDash).every((v) => v === null)).toBe(true);
				const figures = values.filter((v) => v !== null);
				for (let i = 1; i < figures.length; i++) {
					const [a, b] = [figures[i - 1]!, figures[i]!];
					const cmp = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
					expect(dir === "ascending" ? cmp <= 0 : cmp >= 0).toBe(true);
				}
			}
		}
	});

	test("a dash stays at the bottom when the direction flips", () => {
		const disk = (storage: string) => ({ storage, localDisk: storage !== "EBS only" });
		const list = [like("e1", disk("EBS only")), like("s", disk("1 x 474 NVMe SSD")), like("e2", disk("EBS only")), like("l", disk("2 x 1900 NVMe SSD")), like("m", disk("1 x 1875 NVMe SSD"))];
		expect(names(sortEntries(list, { key: "disk", dir: "descending" }))).toEqual(["l", "m", "s", "e1", "e2"]);
		expect(names(sortEntries(list, { key: "disk", dir: "ascending" }))).toEqual(["s", "m", "l", "e1", "e2"]);
		// The fixture's NVMe column, both ways: its dashes (every type without an instance store, and any with no figure) last, in the price file's order.
		const dashed = names(entries.filter((e) => sortValue(e, "nvme") === null));
		expect(dashed.length).toBeGreaterThan(0);
		for (const dir of ["ascending", "descending"] as const) expect(names(sorted("nvme", dir)).slice(-dashed.length)).toEqual(dashed);
	});

	test("ties keep the price file's order, both ways", () => {
		const list = [like("b", { vcpu: "8" }), like("a", { vcpu: "4" }), like("c", { vcpu: "8" }), like("d", { vcpu: "?" })];
		expect(names(sortEntries(list, { key: "vcpu", dir: "ascending" }))).toEqual(["a", "b", "c", "d"]);
		expect(names(sortEntries(list, { key: "vcpu", dir: "descending" }))).toEqual(["b", "c", "a", "d"]);
	});

	test("by name, A to Z and back", () => {
		const az = names(sorted("name", "ascending"));
		expect(az).toEqual([...names(entries)].sort((a, b) => a.localeCompare(b)));
		expect(names(sorted("name", "descending"))).toEqual([...az].reverse());
	});

	test("RAM normalises MiB, GiB and TiB before comparing", () => {
		const list = [like("small", { memory: "512 MiB" }), like("mid", { memory: "64 GiB" }), like("big", { memory: "1 TiB" })];
		expect(names(sortEntries(list, { key: "ram", dir: "descending" }))).toEqual(["big", "mid", "small"]);
		expect(names(sortEntries(list, { key: "ram", dir: "ascending" }))).toEqual(["small", "mid", "big"]);
	});

	test("Spot sorts cheapest first, flips to most expensive first, and keeps dashes last both ways", () => {
		const withSpot = (instanceType: string, latestUsd: number | null): DirectoryEntry => ({
			...like(instanceType, {}),
			spot: {
				probes:
					latestUsd === null
						? []
						: [
								{
									id: `p-${instanceType}`,
									url: `https://api.ledgermath.com/v1/series/p-${instanceType}.json`,
									zone: "us-east-2c",
									from: "m5.large",
									p50: 50_000_000,
									calls: 10,
									counted: 2,
									spotPrice: { runs: 2, count: 10, latestUsd, latestAt: "2026-12-02T10:00:00.000000000Z", minUsd: latestUsd, p50Usd: latestUsd, maxUsd: latestUsd },
								},
							],
			},
		});
		const list = [withSpot("dash-1", null), withSpot("mid", 0.1315), withSpot("dash-2", null), withSpot("high", 0.41), withSpot("low", 0.035)];
		expect(names(sortEntries(list, { key: "spot", dir: "ascending" }))).toEqual(["low", "mid", "high", "dash-1", "dash-2"]);
		expect(names(sortEntries(list, { key: "spot", dir: "descending" }))).toEqual(["high", "mid", "low", "dash-1", "dash-2"]);
		expect(nextOrder(DEFAULT_ORDER, "spot")).toEqual({ key: "spot", dir: "ascending" });
		expect(nextOrder({ key: "spot", dir: "ascending" }, "spot")).toEqual({ key: "spot", dir: "descending" });
	});
});

describe("a profile's tables", () => {
	const rows = profiles.flatMap((p) => p.groups.flatMap((g) => g.rows));
	test("every column sorts, in the table's order, words from A and figures the best first", () => {
		expect(PROFILE_SORTS.map((s) => s.head)).toEqual(["Operation", "Variant", "P50", "P99 (tail)", "Rate", "Unit cost", "Runs"]);
		expect(Object.fromEntries(PROFILE_SORTS.map((s) => [s.key, s.first]))).toEqual({ op: "ascending", variant: "ascending", p50: "ascending", p99: "ascending", rate: "descending", cost: "ascending", runs: "descending" });
	});
	test("a figure column sorts by what its cell shows, a dash by null", () => {
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			const cells = profileCells(row);
			for (const key of ["p50", "p99", "rate", "cost"] as const) expect(profileSortValue(row, key) === null).toBe(!isFig(cells[key]));
			expect(profileSortValue(row, "op")).toBe(row.label);
			expect(profileSortValue(row, "variant")).toBe(profileBadges(row).join(" ") || null);
		}
	});
	test("a P50 per critical section where the profile says so", () => {
		const mutex = rows.find((r) => r.perCount && "p50" in r.cell && r.cell.p50 !== null);
		if (!mutex || !("p50" in mutex.cell)) return;
		expect(profileSortValue(mutex, "p50")).toBe(mutex.cell.p50! / mutex.perCount!.count);
	});
	test("a unit cost among those of its unit only: no unit's rows interleaved with another's, whichever the direction", () => {
		const base = profiles.flatMap((p) => p.groups.flatMap((g) => g.rows)).find((r) => isMachineCell(r.cell))!;
		// Prices in two units, as a profile's Network or Storage group has them: per GB moved and per GB/s-hour.
		const priced = ([["transfer_usd_per_gb", 0.02], ["usd_per_gb_s", 0.5], ["transfer_usd_per_gb", 0.01], ["usd_per_gb_s", 0.03], ["usd_per_gb_s", 9]] as const).map(([cost, value], i) => ({ ...base, key: `r${i}`, cost, cell: { ...(base.cell as object), cost: value } }) as typeof base);
		for (const r of priced) expect(profileSortValue(r, "cost")).toEqual({ group: COST_UNITS[r.cost!].short, by: (r.cell as { cost: number }).cost });
		const keys = (dir: "ascending" | "descending") => sortRows(priced, { key: "cost", dir }, profileSortValue).map((r) => r.key);
		expect(keys("ascending")).toEqual(["r2", "r0", "r3", "r1", "r4"]);
		expect(keys("descending")).toEqual(["r0", "r2", "r4", "r1", "r3"]);
	});
	test("the dashes last both ways, the rest turned round", () => {
		const group = profiles.flatMap((p) => p.groups).find((g) => g.rows.some((r) => profileSortValue(r, "p50") === null) && g.rows.filter((r) => profileSortValue(r, "p50") !== null).length > 1);
		if (!group) return;
		const dashed = group.rows.filter((r) => profileSortValue(r, "p50") === null).map((r) => r.key);
		for (const dir of ["ascending", "descending"] as const) expect(sortRows(group.rows, { key: "p50", dir }, profileSortValue).slice(-dashed.length).map((r) => r.key)).toEqual(dashed);
	});
});
