// The two modules the build gives the application that are not files of src/.

/**
 * The documentation's pages and the blog's posts, rendered from their Markdown at build time
 * (scripts/docs.ts, writeDocsModules; scripts/build.ts resolves the name to the module it wrote).
 * DOC_PAGES' shape is DocMeta's (./sections.ts), BLOG_POSTS' PostMeta's (../blog/posts.ts),
 * written out: an ambient module cannot import a relative one.
 */
declare module "virtual:ledgermath-docs" {
	import type { Component } from "solid-js";
	/** Every page's meta, in the navigation's order. */
	export const DOC_PAGES: readonly {
		address: string;
		file: string;
		section: "start" | "api" | "benchmarks" | "reference";
		title: string;
		documentTitle: string;
		description: string;
		markdown: string;
	}[];
	/** Every post's meta, newest first. */
	export const BLOG_POSTS: readonly {
		address: string;
		file: string;
		title: string;
		documentTitle: string;
		description: string;
		markdown: string;
		authorship: "human" | "ai-edited" | "ai-assisted" | "ai-written";
		date: string;
	}[];
	/** Each page's and post's body by its address: a lazy() component, its HTML a chunk of its own. */
	export const DOC_BODIES: Readonly<Record<string, Component & { preload(): Promise<unknown> }>>;
	/** The addresses of the pages and posts whose body has loaded in this tab, through DOC_BODIES. */
	export const LOADED: Set<string>;
}

/**
 * The data-bearing non-documentation pages (`/`, `/regions`, each operation page,
 * /op/<benchmark>, the showdowns and the machine pages), each a lazy() component whose module holds its own figures (the timetable, the
 * region matrices, one benchmark's Series) so no other page loads them. Written by scripts/build.ts
 * at build time.
 */
declare module "virtual:ledgermath-pages" {
	import type { Component } from "solid-js";
	import type { PageData } from "../data";
	export const PAGE_BODIES: Readonly<Record<string, Component<{ data: PageData }> & { preload(): Promise<unknown> }>>;
	export const PAGE_LOADED: Set<string>;
	/** The benchmarks with an operation page: every one the tree holds (scripts/op-pages.ts). */
	export const OP_BENCHMARKS: readonly string[];
	/** The machine types with a profile (/machines/<instance type>): every one the newest price file names (scripts/machine-pages.ts). */
	export const MACHINE_TYPES: readonly string[];
}

/**
 * The code excerpts (src/home/excerpts.ts) as the pages show them, worked out at build time with
 * Shiki (scripts/excerpts.ts): for each excerpt id, its file, range and GitHub link, and each line
 * as [line number, tokens], a token [text] or [text, light, dark], or null for a gap.
 */
declare module "virtual:ledgermath-excerpts" {
	type Token = readonly [string] | readonly [string, string, string];
	export const CODE: Readonly<Record<string, { readonly path: string; readonly from: number; readonly to: number; readonly href: string; readonly lines: readonly (readonly [number, readonly Token[]] | null)[] }>>;
}

/** The browser's build manifest, which Solid's Vite plugin gives the server's build: what the server renderer needs to say which chunks a page's lazy() components are. */
declare module "virtual:solid-manifest" {
	const manifest: import("@solidjs/web").AssetManifest;
	export default manifest;
}
