// The bars of a drawer's Across machines (./Inspector.tsx), by speed or by unit cost. A unit cost
// is per physical core or the whole box's (../data/corecost.ts), and the two never share a scale:
// each basis' bars are drawn against that basis' longest, in a group of their own, named, so that a
// whole-box cost (a machine whose window recorded no single CPU topology) never shrinks every
// per-core bar. Plain TypeScript, so the tests read it.

/** What a bar needs to be drawn: its figure (null: none), and the basis of a cost. */
export type Scalable = { value: number | null; basis?: "core" | "box" };

/** One group of bars on one scale: its name (null when the bars are all of one basis), and each bar with its width in percent. */
export type BarGroup<T> = { label: string | null; bars: (T & { width: number })[] };

/** What each basis' group is called beside its bars. */
export const BASIS_GROUP = { core: "Per physical core", box: "Whole box" } as const;

/**
 * BARS (in their order) as groups on their own scales: one group, unnamed, when no bar is a per-core
 * cost beside a whole-box one; else the per-core bars, then the whole-box ones (a bar without a
 * figure with them), each against its own group's longest.
 */
export function barGroups<T extends Scalable>(bars: readonly T[]): BarGroup<T>[] {
	const mixed = bars.some((b) => b.basis === "core") && bars.some((b) => b.basis === "box");
	const scaled = (list: readonly T[], label: string | null): BarGroup<T> => {
		const most = Math.max(0, ...list.map((b) => b.value ?? 0));
		return { label, bars: list.map((b) => ({ ...b, width: b.value !== null && most > 0 ? (b.value / most) * 100 : 0 })) };
	};
	if (!mixed) return [scaled(bars, null)];
	return [scaled(bars.filter((b) => b.basis === "core"), BASIS_GROUP.core), scaled(bars.filter((b) => b.basis !== "core"), BASIS_GROUP.box)];
}
