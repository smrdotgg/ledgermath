/**
 * The findings page's module (/findings, src/findings/Page.tsx), written at build time: it holds
 * the page's cards as src/data/findings.ts shapes them from the tree, so the page is a route of its
 * own, a lazy() component in a chunk of its own (scripts/build.ts, virtual:ledgermath-pages), and
 * no other page loads its findings.
 *
 * And the cited Runs' addresses (runEvidence): a finding names its Runs by id only; a Series file
 * gives the address of each of its newest Runs' files (`evidence`, under each Method's
 * newest_points). Of the Series files the tree holds (the drawers' files, scripts/fetch-tree.ts),
 * those of the findings' Series are read, and a cited Run whose address one gives links its Run
 * file; any other is named by its id. The tree's links are followed, never built.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type FindingsData, findingsData } from "../src/data/findings";
import { opBenchmarks } from "../src/data/ops";
import { type Tree, treePath } from "../src/data/tree";

type Loose = Record<string, unknown>;

/**
 * The address of each Run file the Series files of the tree give, by the Run's id, for the Series
 * the findings are of (each finding's series_id): only addresses under the tree's base.
 */
export function runEvidence(tree: Tree): Map<string, string> {
	const found = new Map<string, string>();
	const listed = tree.findings?.findings ?? tree.index.findings?.list ?? [];
	const ids = new Set(listed.map((f) => f.series_id));
	for (const row of tree.seriesList.series) {
		if (!ids.has(row.id)) continue;
		let path: string;
		try {
			path = treePath(row.url, tree.base, { file: tree.paths.seriesList, path: "url" });
		} catch {
			continue;
		}
		const file = join(tree.dir, path);
		if (!existsSync(file)) continue;
		let json: Loose;
		try {
			json = JSON.parse(readFileSync(file, "utf8")) as Loose;
		} catch {
			continue;
		}
		if (json.id !== row.id) continue;
		const derivations = (json.derivations ?? {}) as Loose;
		for (const derivation of Object.values(derivations)) {
			const points = (derivation as Loose | null)?.newest_points;
			if (!Array.isArray(points)) continue;
			for (const point of points as Loose[]) {
				if (typeof point?.run === "string" && typeof point.evidence === "string" && point.evidence.startsWith(tree.base)) found.set(point.run, point.evidence);
			}
		}
	}
	return found;
}

/** The page's cards, from TREE, as the build writes them and `bun run check` reads them back. */
export function treeFindings(tree: Tree): FindingsData {
	return findingsData(tree, opBenchmarks(tree.seriesList.series), runEvidence(tree));
}

/** Writes the page's module into DIR; returns its address, its file and the name of its chunk. */
export function writeFindingsModule(tree: Tree, dir: string, root: string): { path: string; file: string; chunk: string } {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const file = join(dir, "findings-page.tsx");
	writeFileSync(
		file,
		[
			`import type { PageData } from ${JSON.stringify(rel(dir, join(root, "src", "data")))};`,
			`import type { FindingsData } from ${JSON.stringify(`${rel(dir, join(root, "src", "data"))}/findings`)};`,
			`import FindingsPage from ${JSON.stringify(rel(dir, join(root, "src", "findings", "Page")))};`,
			`const findings: FindingsData = ${JSON.stringify(treeFindings(tree))};`,
			"export default function Findings(props: { data: PageData }) {",
			"\treturn <FindingsPage data={props.data} findings={findings} />;",
			"}",
			"",
		].join("\n"),
	);
	return { path: "/findings", file, chunk: "findings-page" };
}
