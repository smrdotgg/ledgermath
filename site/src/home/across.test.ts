// Across machines' bars (./across.ts): per-core and whole-box costs never share a scale.
import { describe, expect, test } from "bun:test";
import { BASIS_GROUP, barGroups } from "./across";

describe("barGroups", () => {
	test("one basis: one unnamed group, every bar against the longest", () => {
		const g = barGroups([
			{ value: 1, basis: "core" as const },
			{ value: 4, basis: "core" as const },
			{ value: null },
		]);
		expect(g).toHaveLength(1);
		expect(g[0]!.label).toBeNull();
		expect(g[0]!.bars.map((b) => b.width)).toEqual([25, 100, 0]);
	});

	test("speed bars (no basis): one unnamed group", () => {
		const g = barGroups([{ value: 2 }, { value: 8 }]);
		expect(g.map((x) => x.label)).toEqual([null]);
		expect(g[0]!.bars.map((b) => b.width)).toEqual([25, 100]);
	});

	test("per-core beside whole-box costs: two named groups, each against its own longest, so a whole-box bar never shrinks the per-core ones", () => {
		// m5.large's window of mixed topologies: its whole-box cost is ~100× the per-core ones.
		const bars = [
			{ name: "c8i", value: 0.0000031, basis: "core" as const },
			{ name: "c8a", value: 0.0000062, basis: "core" as const },
			{ name: "m5", value: 0.00075, basis: "box" as const },
			{ name: "none", value: null },
		];
		const g = barGroups(bars);
		expect(g.map((x) => x.label)).toEqual([BASIS_GROUP.core, BASIS_GROUP.box]);
		expect(g[0]!.bars.map((b) => [b.name, b.width])).toEqual([
			["c8i", 50],
			["c8a", 100],
		]);
		expect(g[1]!.bars.map((b) => [b.name, b.width])).toEqual([
			["m5", 100],
			["none", 0],
		]);
		// On one scale the per-core bars would be under 1%.
		expect(Math.min(...g[0]!.bars.map((b) => b.width))).toBeGreaterThan(1);
	});
});
