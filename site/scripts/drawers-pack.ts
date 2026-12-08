/**
 * The site's drawers pack: every Series file a drawer of `/` or `/regions` opens, trimmed to what
 * the drawers read (trimSeries in src/data/drawers.ts), in one static file, assets/drawers-<hash>.json,
 * keyed by Series id. Of the pooled histograms, it keeps those of the Series HISTOGRAMS names alone
 * (the scratchpad's operations, which /math reads from it and never from the API): any other
 * drawer that draws one fetches its Series' own file from the API when it does. The pages fetch it once, same-origin, after they load (src/home/loader.ts), so
 * a drawer opens at once and asks the data API for nothing. It is not in any page's HTML or
 * script, and nothing preloads it: a page's first load weighs what it did without it.
 *
 * The files come from the tree (scripts/fetch-tree.ts and scripts/read-api-tree.ts read them into
 * it). A file the tree lacks, or that is not its Series' file of the tree's publication
 * (seriesFileProblem), is left out and said; its drawer fetches it from the API as before. A tree
 * with none of them (the test fixture, an older tree) makes no pack, and every drawer fetches.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SiteData } from "../src/data";
import { drawerFiles, publicationOf, seriesFileProblem, trimSeries } from "../src/data/drawers";
import type { Tree } from "../src/data/tree";

export type DrawersPack = {
	/** Its place in the site, "assets/drawers-<hash>.json", the hash its content's. */
	file: string;
	/** Its address, as a page asks for it: "/" and the file. */
	url: string;
	json: string;
	/** The Series it holds, and those the pages open. */
	series: number;
	wanted: number;
};

/** The drawers pack of TREE, with what the build says of it; pack null when the tree holds none of the files. */
export function drawersPack(tree: Tree, data: Pick<SiteData, "series" | "timetable" | "regions">, histograms: ReadonlySet<string> = new Set()): { pack: DrawersPack | null; notes: string[] } {
	const wanted = drawerFiles(tree, data);
	const notes: string[] = [];
	const pack: Record<string, unknown> = {};
	let present = 0;
	for (const { row, path } of wanted) {
		const file = join(tree.dir, path);
		if (!existsSync(file)) continue;
		present++;
		let json: unknown;
		try {
			json = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			notes.push(`${path} is not JSON: Series ${row.id} is left out of the drawers pack, and its drawer fetches it from the API`);
			continue;
		}
		const problem = seriesFileProblem(json, row, publicationOf(tree.index));
		if (problem) {
			notes.push(`${path}: ${problem}: Series ${row.id} is left out of the drawers pack, and its drawer fetches it from the API`);
			continue;
		}
		pack[row.id] = trimSeries(json as Record<string, unknown>, { histograms: histograms.has(row.id) });
	}
	if (present === 0) {
		if (wanted.length > 0) notes.push(`the tree holds none of the ${wanted.length} Series files the drawers open (v1/series/): the site has no drawers pack, and every drawer fetches its file from the API`);
		return { pack: null, notes };
	}
	const series = Object.keys(pack).length;
	if (series === 0) return { pack: null, notes };
	if (present < wanted.length) notes.push(`the tree lacks ${wanted.length - present} of the ${wanted.length} Series files the drawers open: their drawers fetch them from the API`);
	const json = JSON.stringify(pack);
	const file = `assets/drawers-${createHash("sha256").update(json).digest("hex").slice(0, 12)}.json`;
	return { pack: { file, url: `/${file}`, json, series, wanted: wanted.length }, notes };
}
