/**
 * The scratchpad's module (/math, src/math/Page.tsx), written at build time: it holds the catalog
 * of operations, each with its figures from the home timetable's Reference-stack cell
 * (src/math/catalog.ts), and the address of the drawers pack, whose pooled histograms the page's
 * fan-outs read once it has loaded. So the page is a route of its own, a lazy() component in a
 * chunk of its own (scripts/build.ts, virtual:ledgermath-pages), and no other page loads it.
 */
import { writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { SiteData } from "../src/data";
import { mathCatalog } from "../src/math/catalog";
import { MATH_PATH } from "../src/math/math";

/** Writes the page's module into DIR; returns its address, its file and the name of its chunk. */
export function writeMathModule(data: Pick<SiteData, "timetable" | "machines">, dir: string, root: string, drawers: string | null): { path: string; file: string; chunk: string } {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const file = join(dir, "math-page.tsx");
	writeFileSync(
		file,
		[
			`import type { PageData } from ${JSON.stringify(rel(dir, join(root, "src", "data")))};`,
			`import type { MathOp } from ${JSON.stringify(rel(dir, join(root, "src", "math", "math")))};`,
			`import MathPage from ${JSON.stringify(rel(dir, join(root, "src", "math", "Page")))};`,
			`const catalog: readonly MathOp[] = ${JSON.stringify(mathCatalog(data))};`,
			`const drawers: string | null = ${JSON.stringify(drawers)};`,
			"export default function Scratchpad(props: { data: PageData }) {",
			"\treturn <MathPage data={props.data} catalog={catalog} drawers={drawers} />;",
			"}",
			"",
		].join("\n"),
	);
	return { path: MATH_PATH, file, chunk: "math-page" };
}
