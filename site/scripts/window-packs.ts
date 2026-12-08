/**
 * The sliding windows at build time (src/data/windows.ts): the site's data in each window the tree
 * gives, and the window packs.
 *
 * Every page that shows figures is rendered in the default window (30d when the tree gives it,
 * else "all"): its route's chunk holds that window's figures, so a first load is the static page
 * it was. Each other window's figures for the page are a JSON file of their own, a window pack,
 * assets/window-<window>-<chunk>-<hash>.json, named by the page's chunk and by nothing else: the
 * page fetches one (same origin) only when the reader picks its window (src/windows.tsx), and no
 * first load brings any. `bun run check` holds them to that (scripts/check-output.ts).
 *
 * What a pack holds is what the page's chunk holds for the default window, made by the same
 * function from windowedTree (the tree as the window sees it), so a page reads the same in every
 * window, over the Runs in it.
 */

import { createHash } from "node:crypto";
import { siteData, type SiteData } from "../src/data";
import type { Tree } from "../src/data/tree";
import { type SiteWindow, type WindowInfo, windowedTree, windowInfo } from "../src/data/windows";

/** A window pack: its place in the site ("assets/window-…json"), its address ("/" and the file), and its text. */
export type WindowPack = { file: string; url: string; json: string; window: SiteWindow; chunk: string };

/**
 * The packs' place in the site, as the scripts that fetch them name them (windowPackFile's names):
 * what `bun run check` finds them by (scripts/check-output.ts).
 */
export const WINDOW_PACK = /\/(assets\/window-(?:1d|7d|30d|365d|all)-[\w-]+-[0-9a-f]{12}\.json)\b/g;

/** The place in the site of CHUNK's pack of window W whose text is JSON: named for its content. */
export const windowPackFile = (w: SiteWindow, chunk: string, json: string) => `assets/window-${w}-${chunk}-${createHash("sha256").update(json).digest("hex").slice(0, 12)}.json`;

export type WindowViews = {
	info: WindowInfo;
	/** The tree as window W sees it, and the site's data in it (each made once). */
	tree: (w: SiteWindow) => Tree;
	data: (w: SiteWindow) => SiteData;
	/** The default window's data: what every page's chunk holds. */
	baked: SiteData;
	/** Writes nothing: records the packs of CHUNK (MAKE run on each window but the default), and returns their addresses by window. */
	packs: (chunk: string, make: (data: SiteData, w: SiteWindow) => unknown) => Partial<Record<SiteWindow, string>>;
	/** Every pack recorded, to be written into the site. */
	written: WindowPack[];
};

/** The site's data in each window TREE gives, made on demand and kept. */
export function windowViews(tree: Tree): WindowViews {
	const info = windowInfo(tree);
	const trees = new Map<SiteWindow, Tree>();
	const datas = new Map<SiteWindow, SiteData>();
	const treeOf = (w: SiteWindow) => {
		let t = trees.get(w);
		if (!t) {
			t = windowedTree(tree, w);
			trees.set(w, t);
		}
		return t;
	};
	const dataOf = (w: SiteWindow) => {
		let d = datas.get(w);
		if (!d) {
			d = siteData(treeOf(w));
			datas.set(w, d);
		}
		return d;
	};
	const written: WindowPack[] = [];
	return {
		info,
		tree: treeOf,
		data: dataOf,
		baked: dataOf(info.default),
		written,
		packs(chunk, make) {
			const out: Partial<Record<SiteWindow, string>> = {};
			for (const w of info.available) {
				if (w === info.default) continue;
				const json = JSON.stringify(make(dataOf(w), w));
				const file = windowPackFile(w, chunk, json);
				written.push({ file, url: `/${file}`, json, window: w, chunk });
				out[w] = `/${file}`;
			}
			return out;
		},
	};
}

/**
 * The lines of a route module whose page is window-aware: NAME, its default window's VALUE, its
 * packs, and a default export that renders RENDER (JSX of the page, naming NAME) inside Windowed
 * (src/windows.tsx), which swaps NAME for the reader's window's.
 */
export function windowedModule(opts: { imports: string[]; windows: string; name: string; type: string; value: unknown; packs: Partial<Record<SiteWindow, string>>; consts?: string[]; component: string; render: string }): string {
	// RENDER may name `shown` too: the window NAME is of (Windowed's), which is the reader's only once its pack is in.
	return [
		...opts.imports,
		`import { Windowed } from ${JSON.stringify(opts.windows)};`,
		`const baked: ${opts.type} = ${JSON.stringify(opts.value)};`,
		`const packs: Record<string, string> = ${JSON.stringify(opts.packs)};`,
		...(opts.consts ?? []),
		`export default function ${opts.component}(props: { data: PageData }) {`,
		`\treturn <Windowed info={props.data.windows} baked={baked} packs={packs}>{(${opts.name}: ${opts.type}, shown) => ${opts.render}}</Windowed>;`,
		"}",
		"",
	].join("\n");
}
