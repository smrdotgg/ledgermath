/**
 * The Run inspector's module (/runs, src/runs/Page.tsx), written at build time: a lazy() route of
 * its own chunk (scripts/build.ts, virtual:ledgermath-pages), holding what /runs lists with no
 * request (the newest Run of each benchmark, src/data/runs.ts, read from the tree's Series files)
 * and the benchmarks and machine types the site has a page for, which a Run's facts link to.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { recentRuns } from "../src/data/runs";
import type { Tree } from "../src/data/tree";

export type RunsModule = { path: string; file: string; chunk: string };

/** The Series files of TREE that it holds (v1/series/<id>.json), parsed; none for a tree without them. */
export function seriesFiles(tree: Pick<Tree, "dir" | "base" | "seriesList">): unknown[] {
	return tree.seriesList.series.flatMap((row) => {
		if (!row.url.startsWith(tree.base)) return [];
		const file = join(tree.dir, row.url.slice(tree.base.length));
		if (!existsSync(file)) return [];
		try {
			return [JSON.parse(readFileSync(file, "utf8"))];
		} catch {
			return [];
		}
	});
}

/** Writes the module into DIR; returns it, for the module that lists the routes. */
export function writeRunsModule(tree: Pick<Tree, "dir" | "base" | "seriesList">, benchmarks: readonly string[], machines: readonly string[], dir: string, root: string): RunsModule {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const file = join(dir, "runs.tsx");
	writeFileSync(
		file,
		[
			`import type { PageData } from ${JSON.stringify(rel(dir, join(root, "src", "data")))};`,
			`import type { RecentRun } from ${JSON.stringify(`${rel(dir, join(root, "src", "data"))}/runs`)};`,
			`import RunsPage from ${JSON.stringify(rel(dir, join(root, "src", "runs", "Page")))};`,
			`const recent: RecentRun[] = ${JSON.stringify(recentRuns(seriesFiles(tree)))};`,
			`const benchmarks: string[] = ${JSON.stringify(benchmarks)};`,
			`const machines: string[] = ${JSON.stringify(machines)};`,
			"export default function Runs(props: { data: PageData }) {",
			"\treturn <RunsPage data={props.data} recent={recent} benchmarks={benchmarks} machines={machines} />;",
			"}",
			"",
		].join("\n"),
	);
	return { path: "/runs", file, chunk: "runs" };
}
