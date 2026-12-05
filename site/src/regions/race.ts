// The race of /regions' Race view (./charts.tsx's RegionRace), as plain data: one lane per
// destination from the Region picked, each at its cell's figure for the matrix and percentile
// shown. Plain TypeScript with no DOM, so that the tests read the same lanes the page races.
import type { TimetableCell, TimetableRow } from "../data";
import { colorOf, type Race, type RaceLane } from "../race/lanes";
import { cellTitle, type Measure, type Pct, PCTS, shownOf } from "./said";

/**
 * The race from Region FROM of the matrix shown (GRID, its figures at percentile PCT; CELL, its
 * cells): a lane per destination with a positive figure, or null for fewer than two. A latency
 * race's span is every percentile the pills offer of every cell from FROM, so that the race keeps
 * one slow-motion factor whichever percentile is picked, and a P99 is always slower on screen than
 * its P50.
 */
export function regionRace(o: {
	measure: Measure;
	row: Pick<TimetableRow, "perCount">;
	regions: readonly string[];
	grid: readonly (readonly (number | null)[])[];
	pct: Pct;
	from: number;
	cell: (from: number, to: number) => TimetableCell | null;
}): Race | null {
	const f = o.from;
	const lanes: RaceLane[] = o.regions.flatMap((to, j) => {
		const v = o.grid[f]?.[j] ?? null;
		if (v === null || !(v > 0)) return [];
		const cell = o.cell(f, j);
		const s = shownOf(o.measure, o.row, v);
		const title = cellTitle(o.measure, o.row, o.regions[f]!, to, cell, o.pct);
		return [{ key: String(j), label: to, color: colorOf(j), main: { v, text: `${s.short} ${s.unit}`, title }, median: cell?.p50 ?? null, aria: `${o.regions[f]} → ${to} ${s.short} ${s.unit}, open its drawer` }];
	});
	if (lanes.length < 2) return null;
	if (o.measure === "throughput") return { kind: "throughput", lanes };
	const span = o.regions.flatMap((_, j) => {
		const c = o.cell(f, j);
		return c ? PCTS.flatMap((p) => (c[p.id] !== null && c[p.id]! > 0 ? [c[p.id]!] : [])) : [];
	});
	return { kind: "latency", lanes, span };
}
