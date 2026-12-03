// The directory's order (./said.ts): a click on a column's head sorts by it in its first direction,
// another click flips it; a dash sorts last whichever the direction, and ties keep the price file's
// order (cheapest first).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { siteData } from "../data/index";
import { DIRECTORY_FIGURES, type DirectoryEntry, machinesData } from "../data/machines";
import { readTree } from "../data/tree";
import { DEFAULT_ORDER, DIRECTORY_SORTS, type DirectorySort, nextOrder, type Order, sortEntries, sortValue } from "./said";

const tree = readTree(join(import.meta.dir, "..", "..", "fixtures", "tree"));
const { entries } = machinesData(siteData(tree));
const names = (list: readonly DirectoryEntry[]) => list.map((e) => e.facts.instanceType);

/** An entry like the fixture's first, with these facts. */
const like = (instanceType: string, facts: Partial<DirectoryEntry["facts"]>, base = entries[0]!): DirectoryEntry => ({ ...base, facts: { ...base.facts, instanceType, ...facts } });

describe("the directory's columns", () => {
	test("every column sorts but Spot, in the table's order, Memory (a rate) fastest first and NVMe and S3 (a P50) quickest first", () => {
		expect(DIRECTORY_SORTS.map((s) => s.head)).toEqual(["Machine", "Arch", "vCPU", "RAM", "Local disk", "$/hr", ...DIRECTORY_FIGURES.map((f) => f.head)]);
		const first = Object.fromEntries(DIRECTORY_SORTS.map((s) => [s.key, s.first]));
		expect(first).toEqual({ name: "ascending", arch: "ascending", vcpu: "descending", ram: "descending", disk: "descending", price: "ascending", memory: "descending", nvme: "ascending", s3: "ascending" });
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
});
