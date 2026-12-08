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
import { type WindowViews, windowedModule } from "./window-packs";

/** A showdown page's module: its address, its file, and the name of its chunk (its file's, without .tsx). */
export type CompareModule = { path: string; file: string; chunk: string };

/** The showdowns in one window's site data. */
const showsOf = (d: WindowViews["baked"]) => compareData(d.series, d.region, d.machines.map((m) => m.instanceType));

/** Writes the index's module and each showdown's into DIR, each with the default window's figures and the other windows' packs; returns them, for the module that lists the routes. */
export function writeCompareModules(views: WindowViews, dir: string, root: string): CompareModule[] {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const types = JSON.stringify(rel(dir, join(root, "src", "data")));
	const compareTypes = JSON.stringify(`${rel(dir, join(root, "src", "data"))}/compare`);
	const windows = rel(dir, join(root, "src", "windows"));
	const shows = showsOf(views.baked);
	const index = join(dir, "compare-index.tsx");
	writeFileSync(
		index,
		windowedModule({
			imports: [`import type { PageData } from ${types};`, `import type { ShowdownCard } from ${compareTypes};`, `import CompareIndex from ${JSON.stringify(rel(dir, join(root, "src", "compare", "Index")))};`],
			windows,
			name: "cards",
			type: "ShowdownCard[]",
			value: compareCards(shows),
			packs: views.packs("compare-index", (d) => compareCards(showsOf(d))),
			component: "Compare",
			render: "<CompareIndex data={props.data} cards={cards} />",
		}),
	);
	const modules: CompareModule[] = [{ path: COMPARE_PATH, file: index, chunk: "compare-index" }];
	for (const show of shows) {
		const file = join(dir, `compare-${show.slug}.tsx`);
		writeFileSync(
			file,
			windowedModule({
				imports: [`import type { PageData } from ${types};`, `import type { ShowdownData } from ${compareTypes};`, `import ShowdownPage from ${JSON.stringify(rel(dir, join(root, "src", "compare", "Page")))};`],
				windows,
				name: "show",
				type: "ShowdownData",
				value: show,
				packs: views.packs(`compare-${show.slug}`, (d) => showsOf(d).find((s) => s.slug === show.slug) ?? show),
				component: "Showdown",
				render: "<ShowdownPage data={props.data} show={show} />",
			}),
		);
		modules.push({ path: comparePath(show.slug), file, chunk: `compare-${show.slug}` });
	}
	return modules;
}
