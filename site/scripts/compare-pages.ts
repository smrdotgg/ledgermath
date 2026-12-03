/**
 * The showdowns' modules (/compare and /compare/<slug>, src/compare/), written at build time: the
 * index, holding each showdown's card, and one per showdown, holding its sections and the Series
 * they show as src/data/compare.ts chooses and shapes them. Each is a route of its own, a lazy()
 * component in a chunk of its own (scripts/build.ts, virtual:ledgermath-pages), so that a page
 * loads its own figures and no other page's.
 */
import { writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { COMPARE_PATH, compareCards, compareData, comparePath } from "../src/data/compare";
import type { SeriesRow } from "../src/data/tree";

/** A showdown page's module: its address, its file, and the name of its chunk (its file's, without .tsx). */
export type CompareModule = { path: string; file: string; chunk: string };

/** Writes the index's module and each showdown's into DIR; returns them, for the module that lists the routes. */
export function writeCompareModules(series: readonly SeriesRow[], region: string, machineOrder: readonly string[], dir: string, root: string): CompareModule[] {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const types = JSON.stringify(rel(dir, join(root, "src", "data")));
	const shows = compareData(series, region, machineOrder);
	const index = join(dir, "compare-index.tsx");
	writeFileSync(
		index,
		[
			`import type { PageData } from ${types};`,
			`import type { ShowdownCard } from ${JSON.stringify(`${rel(dir, join(root, "src", "data"))}/compare`)};`,
			`import CompareIndex from ${JSON.stringify(rel(dir, join(root, "src", "compare", "Index")))};`,
			`const cards: ShowdownCard[] = ${JSON.stringify(compareCards(shows))};`,
			"export default function Compare(props: { data: PageData }) {",
			"\treturn <CompareIndex data={props.data} cards={cards} />;",
			"}",
			"",
		].join("\n"),
	);
	const modules: CompareModule[] = [{ path: COMPARE_PATH, file: index, chunk: "compare-index" }];
	for (const show of shows) {
		const file = join(dir, `compare-${show.slug}.tsx`);
		writeFileSync(
			file,
			[
				`import type { PageData } from ${types};`,
				`import type { ShowdownData } from ${JSON.stringify(`${rel(dir, join(root, "src", "data"))}/compare`)};`,
				`import ShowdownPage from ${JSON.stringify(rel(dir, join(root, "src", "compare", "Page")))};`,
				`const show: ShowdownData = ${JSON.stringify(show)};`,
				"export default function Showdown(props: { data: PageData }) {",
				"\treturn <ShowdownPage data={props.data} show={show} />;",
				"}",
				"",
			].join("\n"),
		);
		modules.push({ path: comparePath(show.slug), file, chunk: `compare-${show.slug}` });
	}
	return modules;
}
