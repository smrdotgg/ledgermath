/**
 * The operation pages' modules (/op/<benchmark>, src/op/Page.tsx), written at build time: one per
 * benchmark the tree holds, each holding its Series as src/data/ops.ts shapes them and what the
 * benchmark's README says it measures and does not (aboutOf). Each is a route of its own, a lazy()
 * component in a chunk of its own (scripts/build.ts, virtual:ledgermath-pages), so that a page
 * loads its own Series and no other page's.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type About, type AboutSegment, opBenchmarks, opData, type OpData } from "../src/data/ops";
import { type WindowViews, windowedModule } from "./window-packs";

/** Markdown inline text as plain segments: links become their text, emphasis goes, `code` stays code. */
export function segments(markdown: string): AboutSegment[] {
	const text = markdown
		.replace(/\s+/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/(^|[\s(])[*_]([^*_]+)[*_](?=[\s).,;:]|$)/g, "$1$2")
		.trim();
	const out: AboutSegment[] = [];
	text.split(/(`[^`]+`)/).forEach((part) => {
		if (!part) return;
		if (part.startsWith("`") && part.endsWith("`") && part.length > 1) out.push({ code: part.slice(1, -1) });
		else out.push(part);
	});
	return out;
}

/** The first sentence of TEXT, or the whole of it when it is short. */
function firstSentence(text: string, most = 260): string {
	if (text.length <= most) return text;
	const end = /[.;:](?=\s+[A-Z(`])/.exec(text);
	return end && end.index < most * 1.6 ? text.slice(0, end.index + 1) : text;
}

/**
 * What a benchmark's README says, cut short: its first paragraph (what a figure measures), and
 * the first three points of its section "What a figure does not show", each to its first sentence.
 */
export function aboutOf(markdown: string): About {
	const lines = markdown.split("\n");
	const sectionAt = (title: RegExp) => lines.findIndex((line) => title.test(line));
	// The first paragraph after the title.
	const top = lines.findIndex((line) => /^# /.test(line));
	const intro: string[] = [];
	for (let i = top + 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^#/.test(line)) break;
		if (line.trim() === "") {
			if (intro.length) break;
			continue;
		}
		intro.push(line.trim());
	}
	const not: AboutSegment[][] = [];
	const start = sectionAt(/^## What a figure does not (show|mean)/i);
	if (start >= 0) {
		let item: string[] | null = null;
		const items: string[] = [];
		for (let i = start + 1; i < lines.length; i++) {
			const line = lines[i]!;
			if (/^#/.test(line)) break;
			if (/^- /.test(line)) {
				if (item) items.push(item.join(" "));
				item = [line.slice(2).trim()];
			} else if (item && /^\s+\S/.test(line)) item.push(line.trim());
			else if (item && line.trim() === "") {
				items.push(item.join(" "));
				item = null;
			}
		}
		if (item) items.push(item.join(" "));
		for (const text of items.slice(0, 3)) not.push(segments(firstSentence(text.replace(/\s+/g, " "))));
	}
	return { measures: segments(firstSentence(intro.join(" "), 420)), not };
}

/** The README of BENCHMARK in REPOSITORY, or "" when it has none. */
export function readmeOf(repository: string, benchmark: string): string {
	const file = join(repository, "benchmarks", benchmark, "README.md");
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export type OpModule = { benchmark: string; file: string; data: OpData };

/** BENCHMARK's page data in one window's site data. */
const opOf = (benchmark: string, d: WindowViews["baked"]) => opData(benchmark, d.series, d.region, d.machines.map((m) => m.instanceType));

/**
 * Writes one module per benchmark the tree holds (every window's: the benchmarks of every Run)
 * into DIR (route-pages/op-<benchmark>.tsx), each rendering src/op/Page.tsx with the default
 * window's data, the other windows' packs (scripts/window-packs.ts) and DRAWERS, the address of
 * the drawers pack (or null); returns them, for the module that lists the routes.
 */
export function writeOpModules(views: WindowViews, dir: string, root: string, repository: string, drawers: string | null = null): OpModule[] {
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const page = rel(dir, join(root, "src", "op", "Page"));
	const types = rel(dir, join(root, "src", "data"));
	return opBenchmarks(views.data("all").series).map((benchmark) => {
		const data = opOf(benchmark, views.baked);
		const about = aboutOf(readmeOf(repository, benchmark));
		const file = join(dir, `op-${benchmark}.tsx`);
		writeFileSync(
			file,
			windowedModule({
				imports: [`import type { PageData } from ${JSON.stringify(types)};`, `import type { About, OpData } from ${JSON.stringify(`${types}/ops`)};`, `import OpPage from ${JSON.stringify(page)};`],
				windows: rel(dir, join(root, "src", "windows")),
				name: "op",
				type: "OpData",
				value: data,
				packs: views.packs(`op-${benchmark}`, (d) => opOf(benchmark, d)),
				consts: [`const about: About = ${JSON.stringify(about)};`, `const drawers: string | null = ${JSON.stringify(drawers)};`],
				component: "Op",
				render: "<OpPage data={props.data} op={op} about={about} drawers={drawers} />",
			}),
		);
		return { benchmark, file, data };
	});
}
