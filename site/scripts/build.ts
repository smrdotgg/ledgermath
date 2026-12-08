/**
 * Builds the site from one tree of the data API into static files.
 *
 *     bun run build --tree DIR [--out DIR]          (or LEDGERMATH_TREE=DIR bun run build)
 *
 * LEDGERMATH_SITE_ORIGIN, when set, is the origin the build will be served at, if not
 * https://ledgermath.com (a pull request's preview): the social-share tags name the page and its
 * image there, and nothing else changes (scripts/share.ts). The image, public/og.png, is also
 * written to assets/og-<hash>.png, named for its content, and the pages name that copy, so that a
 * new image is a new URL to every crawler.
 *
 * TREE is a directory in the API's own layout: v1/index.json, the Series list and the newest
 * price file at the places the table of contents' links give (src/data/tree.ts). Get one with
 * `bun run fetch-tree DIR` (scripts/fetch-tree.ts); in the `runs` workflow it will be the tree
 * the run just built. With no tree given, the build fails and says so: it never builds from
 * numbers nobody chose.
 *
 * The tree is read and checked first (src/data/tree.ts), and what the pages render is taken from
 * it (src/data: siteData, then pageData, plain JSON). The documentation is made next
 * (scripts/docs.ts): the API reference generated from the schemas (scripts/api-reference.ts,
 * which needs the repository's packages), every page rendered from its Markdown and its links
 * checked, and a module for the application written (virtual:ledgermath-docs: each page's meta,
 * and each page's body as a lazy() component of its own module). Then Vite, with Solid's plugin
 * (ssr: true: hydratable output), makes two bundles, each with that JSON compiled in (`define`,
 * as __PAGE_DATA__): the browser's, from src/entry-client.tsx, the application's script and a
 * chunk per documentation page (ADR-0036, ADR-0037); and the server's, from src/entry-server.tsx,
 * which writes the stylesheet and the fonts beside it. The server bundle renders each page once
 * with Solid's server renderer, and the pages, with a <link> to the stylesheet and a
 * <script type="module"> for the application in their <head>, and the comment for agents at
 * their top, are written with the assets, public/, each documentation page's Markdown and
 * llms.txt. Every line the tree gives the build (what the page leaves out, and why) is printed.
 *
 * What OUT (default dist/client) holds:
 *   index.html                    the home page (src/pages.text.ts)
 *   regions/index.html            Between Regions
 *   op/<benchmark>/index.html     each benchmark's operation page (src/op/Page.tsx, scripts/op-pages.ts)
 *   compare/index.html            the showdowns' index (src/compare/Index.tsx, scripts/compare-pages.ts)
 *   compare/<slug>/index.html     each showdown (src/compare/Page.tsx)
 *   findings/index.html           the findings (src/findings/Page.tsx, scripts/findings-page.ts)
 *   math/index.html               the scratchpad (src/math/Page.tsx, scripts/math-page.ts)
 *   machines/index.html           the machine directory (src/machines/Index.tsx, scripts/machine-pages.ts)
 *   machines/<type>/index.html    each machine type's profile (src/machines/Page.tsx)
 *   runs/index.html               the Run inspector (src/runs/Page.tsx, scripts/run-pages.ts), which the host also serves at /runs/<id> (infra/site/site-functions.ts)
 *   docs/…/index.html, docs/….md  each documentation page, and its Markdown (scripts/docs.ts)
 *   blog/index.html               the blog's index (src/blog/Index.tsx)
 *   blog/<name>/index.html, blog/<name>.md  each blog post, and its Markdown (scripts/docs.ts, buildBlog)
 *   llms.txt                      the index of the documentation for agents, the blog's posts last
 *   sitemap.xml                   every page above by its canonical address, with the newest Run's day (scripts/sitemap.ts)
 *   assets/…                      the application's script, the documentation's chunks, the stylesheet and the two fonts, their names hashed
 *   assets/drawers-<hash>.json    the drawers pack: the Series files the drawers of / and /regions open, trimmed, with the pooled histograms of /math's operations alone (scripts/drawers-pack.ts); none when the tree holds none
 *   assets/window-<w>-<page>-<hash>.json  a page's figures in window <w>, each window the tree gives (v1/windows/<w>.json) but the one the pages are rendered in (scripts/window-packs.ts), fetched when the reader picks it; none when the tree gives no window
 *   assets/og-<hash>.png          public/og.png's copy named for its content, the social-share image every page names (scripts/share.ts)
 *   robots.txt, favicon.* …       public/, copied as it is (third-party-notices.txt, og.png, the icons of src/seo.ts)
 *   .ledgermath-site-build        BUILD_MARK: says a build of this script wrote the directory
 *
 * OUT is replaced whole, so the build guards it (outputProblem): it refuses an empty --out, an
 * output that is or holds the repository, one inside the repository anywhere but under
 * site/dist/ (where the sources are, it could overwrite them), and one that is, holds or is
 * inside the tree it reads. It builds into new directories of its own, with unique names (the two
 * bundles and the documentation's modules under site/dist/, the site beside OUT), and only then
 * puts the site in OUT's place, and only when OUT is absent, empty, or a directory this script
 * wrote (it holds BUILD_MARK). Anything else at OUT is left as it is, and the build fails before
 * writing anything.
 *
 * Exit 0 when it built, 1 when it did not (with why), 2 on a bad command line, no tree, or a
 * LEDGERMATH_SITE_ORIGIN that is not an https origin.
 */

import solid from "@solidjs/vite-plugin";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type InlineConfig, type Plugin } from "vite";
import { pageData } from "../src/data";
import { readTree, type Tree } from "../src/data/tree";
import type { RenderedSite } from "../src/entry-server";
import { OG_IMAGE_PATH } from "../src/pages.text";
import { buildBlog, buildDocs, chunkName, generateApiReference, llmsTxt, shownPages, SITE_ORIGIN, writeDocsModules } from "./docs";
import { type DrawersPack, drawersPack } from "./drawers-pack";
import { writeExcerptsModule } from "./excerpts";
import { writeCompareModules } from "./compare-pages";
import { writeFindingsModule } from "./findings-page";
import { writeMachineModules } from "./machine-pages";
import { writeMathModule } from "./math-page";
import { writeOpModules } from "./op-pages";
import { writeRunsModule } from "./run-pages";
import { assetVersion, ogImagePath, ogImageUrl, servedOrigin, SITE_ORIGIN_ENV } from "./share";
import { lastmodOf, SITEMAP_FILE, sitemapUrls, sitemapXml } from "./sitemap";
import { type WindowPack, type WindowViews, windowedModule, windowViews } from "./window-packs";
import { drawerData } from "../src/data/drawers";
import { mathCatalog } from "../src/math/catalog";

// Real paths: Vite loads modules by their real path.
export const SITE = realpathSync(resolve(import.meta.dir, ".."));
/** The repository's root, which site/ is directly inside. */
export const REPOSITORY = dirname(SITE);
/** Where inside the repository a build may write: site/dist/, which git ignores. */
export const BUILD_AREA = join(SITE, "dist");
const ENTRY = join(SITE, "src", "entry-server.tsx");
const CLIENT_ENTRY = join(SITE, "src", "entry-client.tsx");
const PUBLIC = join(SITE, "public");

/**
 * The file a build leaves in its output, so that the next build can tell the directory is one
 * it may replace. It is served with the rest of the site, so its words name nothing private.
 */
export const BUILD_MARK = ".ledgermath-site-build";
const BUILD_MARK_TEXT = "This directory was written by the LedgerMath site's build, which replaces it whole when it builds again.\n";

/** The tree a command names: --tree DIR (or --tree=DIR), else LEDGERMATH_TREE; null when neither is given. */
export function treeArgument(argv: readonly string[], env: Record<string, string | undefined> = process.env): string | null {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--tree") return argv[i + 1] ?? null;
		if (arg.startsWith("--tree=")) return arg.slice("--tree=".length) || null;
	}
	return env.LEDGERMATH_TREE?.trim() || null;
}

/** The value of --NAME VALUE or --NAME=VALUE: undefined when not given, "" when given without a value. */
export function option(argv: readonly string[], name: string): string | undefined {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === `--${name}`) return argv[i + 1] === undefined || argv[i + 1]!.startsWith("--") ? "" : argv[i + 1];
		if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
	}
	return undefined;
}

export const NO_TREE =
	"no tree given: name a directory in the data API's layout with --tree DIR or LEDGERMATH_TREE=DIR " +
	"(get one with `bun run fetch-tree DIR`). The site is never built from numbers nobody chose.";

/** PATH as the file system resolves it, symbolic links followed, though its last parts may not exist yet. */
function realPath(path: string): string {
	const absolute = resolve(path);
	let existing = absolute;
	while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
	return join(realpathSync(existing), relative(existing, absolute));
}

/** True when A is B or inside it. */
const within = (a: string, b: string) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);

/** Why OUT may not be the output of a build that reads the tree at TREE, or null when it may; see the comment at the top. */
export function outputProblem(out: string, tree: string): string | null {
	if (out.trim() === "") return "the output directory is empty: name one with --out DIR, or leave --out out for dist/client";
	const o = realPath(out);
	const t = realPath(tree);
	if (within(REPOSITORY, o)) return `${out} is or holds the repository (${REPOSITORY}), which the build would replace`;
	if (within(o, REPOSITORY) && !within(o, BUILD_AREA)) return `${out} is inside the repository but not under ${relative(REPOSITORY, BUILD_AREA)}/, where the build writes: it could overwrite the sources`;
	if (within(o, t) || within(t, o)) return `${out} is, holds or is inside the tree the site is built from (${t})`;
	if (existsSync(o)) {
		if (!statSync(o).isDirectory()) return `${out} exists and is not a directory`;
		const entries = readdirSync(o);
		if (entries.length > 0 && !entries.includes(BUILD_MARK)) {
			return `${out} exists, holds files, and was not written by this build (it has no ${BUILD_MARK}): give a new or empty directory, or one this build wrote`;
		}
	}
	return null;
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		return entry.isDirectory() ? filesUnder(path) : [path];
	});
}

type Manifest = Record<string, { file: string; css?: string[]; imports?: string[] }>;

export type BuildResult = { out: string; files: string[]; notes: readonly string[]; newestRunStartedAt: string | null; drawers: DrawersPack | null; windows: { default: string; available: readonly string[]; packs: readonly WindowPack[] }; share: { origin: string; image: string } };

/** The name the application imports the documentation's module by (src/docs/content.d.ts). */
const DOCS_MODULE = "virtual:ledgermath-docs";
/** The name the application imports the lazy data-page modules (`/` and `/regions`) by. */
const PAGES_MODULE = "virtual:ledgermath-pages";
/** The name the application imports the code excerpts' build-time syntax colours by (scripts/excerpts.ts). */
const EXCERPTS_MODULE = "virtual:ledgermath-excerpts";

/**
 * Writes the lazy route modules for `/` (holding `timetable`), `/regions` (holding `regions`), each
 * operation page, /op/<benchmark> (holding that benchmark's Series: scripts/op-pages.ts), the
 * showdowns, the machine pages, the findings, the scratchpad and the Run inspector, and the module
 * that lists them (virtual:ledgermath-pages); returns its path and the chunks. Each page that shows
 * figures holds the default window's and names the other windows' packs (scripts/window-packs.ts).
 * Each is given DRAWERS, the address of the drawers pack (or null), and nothing of it.
 */
function writePageModules(tree: Tree, views: WindowViews, dir: string, root: string, drawers: string | null): { entry: string; benchmarks: string[]; compare: string[]; machines: string[] } {
	const pagesDir = join(dir, "route-pages");
	mkdirSync(pagesDir, { recursive: true });
	const rel = (from: string, to: string) => relative(from, to).split(sep).join("/");
	const homeFile = join(pagesDir, "home.tsx");
	const regionsFile = join(pagesDir, "regions.tsx");
	const homeTarget = rel(pagesDir, join(root, "src", "home", "Page"));
	const regionsTarget = rel(pagesDir, join(root, "src", "regions", "Page"));
	const dataTarget = rel(pagesDir, join(root, "src", "data"));
	const windows = rel(pagesDir, join(root, "src", "windows"));
	const drawersConst = `const drawers: string | null = ${JSON.stringify(drawers)};`;
	writeFileSync(
		homeFile,
		windowedModule({
			imports: [`import type { PageData, TimetableRow } from ${JSON.stringify(dataTarget)};`, `import HomePage from ${JSON.stringify(homeTarget)};`],
			windows,
			name: "timetable",
			type: "readonly TimetableRow[]",
			value: views.baked.timetable,
			packs: views.packs("home", (d) => d.timetable),
			consts: [drawersConst],
			component: "Home",
			render: "<HomePage data={props.data} timetable={timetable} drawers={drawers} />",
		}),
	);
	writeFileSync(
		regionsFile,
		windowedModule({
			imports: [`import type { PageData, RegionsData } from ${JSON.stringify(dataTarget)};`, `import RegionsPage from ${JSON.stringify(regionsTarget)};`],
			windows,
			name: "regions",
			type: "RegionsData",
			value: views.baked.regions,
			packs: views.packs("regions", (d) => d.regions),
			consts: [drawersConst],
			component: "Regions",
			render: "<RegionsPage data={props.data} regions={regions} shown={shown} drawers={drawers} />",
		}),
	);
	const all = views.data("all");
	const ops = writeOpModules(views, pagesDir, root, REPOSITORY, drawers);
	const compare = [...writeCompareModules(views, pagesDir, root), writeFindingsModule(tree, pagesDir, root), writeMathModule(all, pagesDir, root, drawers)];
	const machines = writeMachineModules(views, pagesDir, root);
	const runs = writeRunsModule(
		tree,
		ops.map((op) => op.benchmark),
		machines.flatMap((m) => (m.type ? [m.type] : [])),
		pagesDir,
		root,
	);
	const entry = join(dir, "pages.tsx");
	writeFileSync(
		entry,
		[
			'import { type Component, lazy } from "solid-js";',
			`import type { PageData } from ${JSON.stringify(rel(dir, join(root, "src", "data")))};`,
			"export const PAGE_LOADED = new Set<string>();",
			"const body = (address: string, load: () => Promise<{ default: Component<{ data: PageData }> }>, moduleUrl: string) =>",
			"\tlazy(() => load().then((module) => (PAGE_LOADED.add(address), module)), undefined, moduleUrl);",
			"export const PAGE_BODIES = {",
			`\t"/": body("/", () => import(${JSON.stringify(`./${rel(dir, homeFile)}`)}), ${JSON.stringify(rel(root, homeFile))}),`,
			`\t"/regions": body("/regions", () => import(${JSON.stringify(`./${rel(dir, regionsFile)}`)}), ${JSON.stringify(rel(root, regionsFile))}),`,
			...ops.map((op) => `\t${JSON.stringify(`/op/${op.benchmark}`)}: body(${JSON.stringify(`/op/${op.benchmark}`)}, () => import(${JSON.stringify(`./${rel(dir, op.file)}`)}), ${JSON.stringify(rel(root, op.file))}),`),
			...compare.map((c) => `\t${JSON.stringify(c.path)}: body(${JSON.stringify(c.path)}, () => import(${JSON.stringify(`./${rel(dir, c.file)}`)}), ${JSON.stringify(rel(root, c.file))}),`),
			...machines.map((m) => `\t${JSON.stringify(m.path)}: body(${JSON.stringify(m.path)}, () => import(${JSON.stringify(`./${rel(dir, m.file)}`)}), ${JSON.stringify(rel(root, m.file))}),`),
			`\t${JSON.stringify(runs.path)}: body(${JSON.stringify(runs.path)}, () => import(${JSON.stringify(`./${rel(dir, runs.file)}`)}), ${JSON.stringify(rel(root, runs.file))}),`,
			"};",
			`export const OP_BENCHMARKS: readonly string[] = ${JSON.stringify(ops.map((op) => op.benchmark))};`,
			`export const MACHINE_TYPES: readonly string[] = ${JSON.stringify(machines.flatMap((m) => (m.type ? [m.type] : [])))};`,
			"",
		].join("\n"),
	);
	return { entry, benchmarks: ops.map((op) => op.benchmark), compare: compare.map((c) => c.chunk), machines: machines.map((m) => m.chunk) };
}

/**
 * The comment at the top of every page, for an agent reading the HTML: where the site is in
 * Markdown. The documentation's pages also name their Markdown in <head> (src/app.tsx).
 */
export const AGENTS_COMMENT = `<!-- For agents: ${SITE_ORIGIN}/llms.txt lists this site's documentation as Markdown. Each documentation page is also Markdown at its address with .md added (index.md in it, for an address that ends in /), and at its own address when the request says Accept: text/markdown. -->`;

/** Builds the site from the tree in TREE into OUT. Throws with the reason when it cannot, leaving OUT as it was. */
export async function buildSite(options: { tree: string; out: string; quiet?: boolean; origin?: string }): Promise<BuildResult> {
	const tree = readTree(options.tree);
	const problem = outputProblem(options.out, options.tree);
	if (problem) throw new Error(problem);
	const out = realPath(options.out);
	// What the social-share tags name (src/share.ts): the origin the build is served at, and the
	// image there with its content's version.
	const origin = servedOrigin({ [SITE_ORIGIN_ENV]: options.origin });
	const ogImage = join(PUBLIC, OG_IMAGE_PATH);
	if (!existsSync(ogImage)) throw new Error(`${relative(SITE, ogImage)} is missing: every page names it as its social-share image`);
	const ogVersion = assetVersion(readFileSync(ogImage));
	const share = { origin, image: ogImageUrl(origin, ogVersion) };
	// What the pages render in each window (scripts/window-packs.ts): the default window's in the
	// pages, the others' in their packs; the application shell's JSON (src/data's pageData) is the
	// same in every window. The notes are of every Run.
	const views = windowViews(tree);
	const data = views.data("all");
	// The drawers pack, from the tree's Series files: a static file of its own, its address all the pages hold of it.
	// It keeps the pooled histograms of the scratchpad's operations (/math reads them from it, and nothing from the API); every other drawer fetches its Series' own file for one.
	const drawers = drawersPack(tree, drawerData(tree), new Set(mathCatalog(data).flatMap((op) => (op.seriesId ? [op.seriesId] : []))));
	mkdirSync(dirname(out), { recursive: true });
	mkdirSync(BUILD_AREA, { recursive: true });
	// The build's own directories, new and named uniquely: the two bundles and the documentation's
	// modules under site/dist/ (they import Solid from site/node_modules), and the site beside OUT
	// (so on the same file system), which then takes OUT's place.
	const docsWork = mkdtempSync(join(BUILD_AREA, ".docs-"));
	const client = mkdtempSync(join(BUILD_AREA, ".client-"));
	const server = mkdtempSync(join(BUILD_AREA, ".server-"));
	const work = mkdtempSync(join(dirname(out), `.${basename(out)}.building-`));
	// A production build whatever the caller's NODE_ENV (`bun test` sets "test"): Vite picks the
	// packages' development builds, Solid's among them, and compiles in process.env.NODE_ENV, by it.
	const nodeEnv = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		// The documentation: every page from its Markdown, its links checked, and the application's
		// module of it (virtual:ledgermath-docs), which the plugin below resolves for both bundles.
		const docs = buildDocs(REPOSITORY, generateApiReference(REPOSITORY, docsWork));
		// The blog: every post from its Markdown, its links checked, in the same module.
		const posts = buildBlog(REPOSITORY, docs);
		const docsModule = writeDocsModules(docs, join(docsWork, "modules"), SITE, posts);
		const { entry: pagesModule, benchmarks, compare, machines } = writePageModules(tree, views, join(docsWork, "modules"), SITE, drawers.pack?.url ?? null);
		const excerptsModule = await writeExcerptsModule(join(docsWork, "modules"));
		const docsPlugin: Plugin = {
			name: "ledgermath-docs",
			enforce: "pre",
			resolveId: (id) => (id === DOCS_MODULE ? docsModule : id === PAGES_MODULE ? pagesModule : id === EXCERPTS_MODULE ? excerptsModule : null),
		};
		const shared: InlineConfig = {
			configFile: false,
			root: SITE,
			base: "/",
			logLevel: options.quiet ? "error" : "warn",
			publicDir: false,
			// Hydratable output: the server's HTML carries what the browser's hydration claims. One
			// plugin for both builds: Solid's hands the browser's manifest to the server's
			// (virtual:solid-manifest, which src/entry-server.tsx renders with).
			plugins: [docsPlugin, solid({ ssr: true })],
			define: { __PAGE_DATA__: JSON.stringify(pageData(views.baked)), __SHARE__: JSON.stringify(share) },
		};

		// The browser's bundle: the application's script, and a chunk per documentation page (ADR-0036, ADR-0037).
		await build({
			...shared,
			build: {
				outDir: client,
				emptyOutDir: true,
				manifest: true,
				copyPublicDir: false,
				modulePreload: { polyfill: false },
				rollupOptions: { input: CLIENT_ENTRY, output: { entryFileNames: "assets/app-[hash].js", chunkFileNames: "assets/[name]-[hash].js" } },
			},
		});
		const clientManifest = JSON.parse(readFileSync(join(client, ".vite", "manifest.json"), "utf8")) as Manifest;
		const entry = Object.values(clientManifest).find((record) => record.file.startsWith("assets/app-"));
		const app = entry?.file;
		if (!entry || !app) throw new Error("the browser's build wrote no application script");
		// The application's script and what it imports (Solid's runtime), one chunk for each
		// documentation page's body, one for `/`, `/regions` and each operation page, and any shared
		// chunk those route chunks import, directly or through another (such as Inspector, or the
		// operation pages' component): nothing else.
		const imported = new Set((entry.imports ?? []).map((key) => clientManifest[key]?.file));
		const scripts = filesUnder(client)
			.filter((file) => /\.m?js$/.test(file))
			.map((file) => relative(client, file).split(sep).join("/"));
		// A documentation page for agents alone has no route, so no chunk (scripts/docs.ts, shownPages).
		const shown = shownPages(docs);
		const chunks = new Set([...shown.map((page) => chunkName(page.address)), ...posts.map((post) => chunkName(post.address)), "home", "regions", "runs", ...benchmarks.map((b) => `op-${b}`), ...compare, ...machines]);
		const pageChunks = scripts.filter((file) => chunks.has(/^assets\/(.+)-[\w-]{8}\.js$/.exec(file)?.[1] ?? ""));
		const chunkImported = new Set<string>();
		const byFile = new Map(Object.values(clientManifest).map((record) => [record.file, record]));
		const follow = (file: string) => {
			for (const imp of byFile.get(file)?.imports ?? []) {
				const f = clientManifest[imp]?.file;
				if (f && !chunkImported.has(f)) {
					chunkImported.add(f);
					follow(f);
				}
			}
		};
		for (const file of pageChunks) follow(file);
		const stray = scripts.filter((file) => file !== app && !imported.has(file) && !pageChunks.includes(file) && !chunkImported.has(file));
		const expected = shown.length + posts.length + 3 + benchmarks.length + compare.length + machines.length;
		if (stray.length > 0 || pageChunks.length !== expected) {
			throw new Error(`the browser's build wrote ${scripts.length} scripts (${scripts.join(", ")}), not the application, what it imports, and one chunk for each of the ${shown.length} documentation pages the site shows, the ${posts.length} blog posts, home, regions, runs, the ${benchmarks.length} operation pages, the ${compare.length} showdown, findings and scratchpad pages and the ${machines.length} machine pages (${pageChunks.length} found, ${expected} expected)${stray.length ? `; not one of those: ${stray.join(", ")}` : ""}`);
		}

		await build({
			...shared,
			build: {
				ssr: ENTRY,
				ssrEmitAssets: true,
				cssCodeSplit: false,
				cssMinify: true,
				outDir: server,
				emptyOutDir: true,
				manifest: true,
				copyPublicDir: false,
				rollupOptions: { output: { entryFileNames: "render.mjs" } },
			},
		});

		const manifestPath = join(server, ".vite", "manifest.json");
		const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest) : {};
		const css = [...new Set(Object.values(manifest).flatMap((entry) => [entry.file, ...(entry.css ?? [])]).filter((file) => file.endsWith(".css")))];
		if (css.length === 0) throw new Error("the server build wrote no stylesheet");

		const module = (await import(`${pathToFileURL(join(server, "render.mjs")).href}?t=${Date.now()}`)) as { render(): Promise<RenderedSite> };
		const pages = await module.render();

		const built = join(work, "site");
		mkdirSync(built);
		if (existsSync(PUBLIC)) cpSync(PUBLIC, built, { recursive: true });
		// The server's assets (the stylesheet, the fonts), not its code; and the browser's scripts.
		const assets = [
			...filesUnder(server).filter((file) => !file.endsWith(".js") && !file.endsWith(".mjs")).map((file) => ({ from: server, file })),
			...filesUnder(client).map((file) => ({ from: client, file })),
		];
		for (const { from, file } of assets) {
			if (file.includes(`${sep}.vite${sep}`)) continue;
			const to = join(built, relative(from, file));
			mkdirSync(dirname(to), { recursive: true });
			cpSync(file, to);
		}
		// The social-share image the pages name, a copy of public/og.png named for its content (scripts/share.ts).
		const ogCopy = join(built, ...ogImagePath(ogVersion).split("/").filter(Boolean));
		mkdirSync(dirname(ogCopy), { recursive: true });
		cpSync(ogImage, ogCopy);
		// A module script runs once the HTML is parsed, so the page paints as it would without it.
		// And llms.txt, as its convention asks, for the agent that reads the HTML's <head>.
		const head = css.map((file) => `<link rel="stylesheet" href="/${file}">`).join("") + `<script type="module" src="/${app}"></script><link rel="describedby" type="text/markdown" href="/llms.txt">`;
		for (const { page, html } of pages) {
			if (!/<\/head>/i.test(html)) throw new Error(`${page.path} renders no <head>: Document.tsx must render the whole <html> document`);
			const text = `<!DOCTYPE html>${AGENTS_COMMENT}${html.replace(/^\s*<!doctype html>/i, "").replace(/<\/head>/i, `${head}</head>`)}`;
			const file = join(built, page.file);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text);
		}
		// Each documentation page's and post's Markdown, beside its HTML (a page for agents alone has
		// only its Markdown), and the index of them for agents.
		for (const page of [...docs, ...posts]) {
			const file = join(built, page.markdownFile);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, page.markdown);
		}
		writeFileSync(join(built, "llms.txt"), llmsTxt(docs, posts));
		// Every page rendered, by its canonical address, and the day the figures last changed (scripts/sitemap.ts).
		writeFileSync(join(built, SITEMAP_FILE), sitemapXml(sitemapUrls(pages.map(({ page }) => page.path)), lastmodOf(tree.index.newest_run_started_at)));
		if (drawers.pack) {
			mkdirSync(join(built, "assets"), { recursive: true });
			writeFileSync(join(built, drawers.pack.file), drawers.pack.json);
		}
		// Each page's other windows' figures (scripts/window-packs.ts), fetched only when a reader picks one.
		for (const pack of views.written) {
			mkdirSync(join(built, "assets"), { recursive: true });
			writeFileSync(join(built, pack.file), pack.json);
		}
		writeFileSync(join(built, BUILD_MARK), BUILD_MARK_TEXT);

		// Into OUT's place: asked again now, since OUT may have changed while the site was built.
		const late = outputProblem(options.out, options.tree);
		if (late) throw new Error(late);
		if (existsSync(out)) {
			const previous = join(work, "previous");
			renameSync(out, previous);
			try {
				renameSync(built, out);
			} catch (error) {
				renameSync(previous, out);
				throw error;
			}
		} else {
			renameSync(built, out);
		}
		return {
			out,
			files: filesUnder(out).map((file) => relative(out, file)),
			notes: [...data.notes, ...data.timetableNotes, ...drawers.notes],
			newestRunStartedAt: tree.index.newest_run_started_at,
			drawers: drawers.pack,
			windows: { default: views.info.default, available: views.info.available, packs: views.written },
			share,
		};
	} finally {
		if (nodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = nodeEnv;
		// Only the build's own directories: the documentation's modules, the two bundles, and the site's, with the previous output it replaced.
		rmSync(docsWork, { recursive: true, force: true });
		rmSync(client, { recursive: true, force: true });
		rmSync(server, { recursive: true, force: true });
		rmSync(work, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const tree = treeArgument(argv);
	if (!tree) {
		console.error(NO_TREE);
		process.exit(2);
	}
	const given = option(argv, "out");
	if (given !== undefined && given.trim() === "") {
		console.error("--out was given without a directory: name one, or leave --out out for dist/client");
		process.exit(2);
	}
	const out = given ?? join(SITE, "dist", "client");
	let origin: string;
	try {
		origin = servedOrigin();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
	const started = performance.now();
	try {
		const result = await buildSite({ tree, out, origin });
		for (const note of result.notes) console.log(`note: ${note}`);
		const pack = result.drawers;
		console.log(`social-share image: ${result.share.image}`);
		console.log(`windows: ${result.windows.available.join(", ")}, the pages rendered in ${result.windows.default}; ${result.windows.packs.length} window packs, ${result.windows.packs.reduce((n, p) => n + Buffer.byteLength(p.json), 0).toLocaleString("en")} bytes raw`);
		console.log(pack ? `drawers pack: ${pack.file}, ${pack.series} of the ${pack.wanted} Series the drawers open, ${Buffer.byteLength(pack.json).toLocaleString("en")} bytes` : "drawers pack: none (the tree holds no Series file a drawer opens)");
		console.log(
			`built the site from the tree at ${tree} (newest Run ${result.newestRunStartedAt ?? "none"}) in ${Math.round(performance.now() - started)} ms -> ${relative(process.cwd(), result.out) || "."}: ${result.files.join(", ")}`,
		);
	} catch (error) {
		console.error(`the site does not build from the tree at ${tree}:\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		process.exit(1);
	}
}
