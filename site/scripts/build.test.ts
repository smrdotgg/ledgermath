// scripts/build.ts's guard on its output: what it refuses to replace, and how it replaces what
// it may. Run with `bun test` inside site/.

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureSeriesFiles } from "../fixtures/series-files";
import { BUILD_AREA, BUILD_MARK, buildSite, option, outputProblem, REPOSITORY, SITE } from "./build";
import { isHashedAsset } from "../deploy/upload-aws";
import { HOME_STRUCTURED_DATA } from "../src/seo";
import { checkOutput, checkSeo, structuredData } from "./check-output";
import { assetVersion, servedOrigin, SITE_ORIGIN_ENV } from "./share";
import { SITEMAP_FILE, sitemapXml } from "./sitemap";

const FIXTURE = join(SITE, "fixtures", "tree");
const work = mkdtempSync(join(tmpdir(), "site-build-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A copy of the fixture tree outside the repository. */
const outsideTree = join(work, "trees", "tree");
mkdirSync(dirname(outsideTree), { recursive: true });
cpSync(FIXTURE, outsideTree, { recursive: true });

/** The build's own directories left in DIR, and its two bundles and the documentation's modules left in site/dist/: none, after any build. */
const leftovers = (dir: string) => [
	...readdirSync(dir).filter((name) => name.includes(".building-")),
	...(existsSync(BUILD_AREA) ? readdirSync(BUILD_AREA).filter((name) => name.startsWith(".server-") || name.startsWith(".client-") || name.startsWith(".docs-")) : []),
];

describe("outputProblem refuses", () => {
	test("an empty output", () => {
		expect(outputProblem("", FIXTURE)).toContain("the output directory is empty");
		expect(outputProblem("  ", FIXTURE)).toContain("the output directory is empty");
	});

	test("the repository, or a directory that holds it", () => {
		expect(outputProblem(REPOSITORY, FIXTURE)).toContain("is or holds the repository");
		expect(outputProblem(dirname(REPOSITORY), FIXTURE)).toContain("is or holds the repository");
		expect(outputProblem("/", FIXTURE)).toContain("is or holds the repository");
	});

	test("anywhere in the repository but under site/dist/: the sources, the site, the scripts, the fixture tree", () => {
		for (const path of [SITE, join(SITE, "src"), join(SITE, "src", "home"), join(SITE, "scripts"), join(SITE, "public"), join(REPOSITORY, "docs"), join(SITE, "nothing-yet")]) {
			expect(outputProblem(path, outsideTree)).toContain("is inside the repository but not under site/dist/");
		}
		expect(outputProblem(FIXTURE, FIXTURE)).toContain("is inside the repository but not under site/dist/");
	});

	test("the tree it reads, a directory inside it, or one that holds it", () => {
		expect(outputProblem(outsideTree, outsideTree)).toContain("is, holds or is inside the tree");
		expect(outputProblem(join(outsideTree, "v1"), outsideTree)).toContain("is, holds or is inside the tree");
		expect(outputProblem(join(outsideTree, "site"), outsideTree)).toContain("is, holds or is inside the tree");
		expect(outputProblem(dirname(outsideTree), outsideTree)).toContain("is, holds or is inside the tree");
	});

	test("a directory that holds files and no build mark, or a file", () => {
		const dir = join(work, "someone-elses");
		mkdirSync(dir);
		writeFileSync(join(dir, "notes.txt"), "keep me");
		expect(outputProblem(dir, FIXTURE)).toContain(`was not written by this build (it has no ${BUILD_MARK})`);
		writeFileSync(join(work, "a-file"), "");
		expect(outputProblem(join(work, "a-file"), FIXTURE)).toContain("exists and is not a directory");
	});
});

describe("outputProblem allows", () => {
	test("site/dist/ and anything under it, a new directory, an empty one, one a build wrote", () => {
		expect(outputProblem(join(BUILD_AREA, "client-test-new"), FIXTURE)).toBeNull();
		expect(outputProblem(join(work, "new"), FIXTURE)).toBeNull();
		mkdirSync(join(work, "empty"));
		expect(outputProblem(join(work, "empty"), FIXTURE)).toBeNull();
		mkdirSync(join(work, "marked"));
		writeFileSync(join(work, "marked", BUILD_MARK), "");
		writeFileSync(join(work, "marked", "index.html"), "old");
		expect(outputProblem(join(work, "marked"), FIXTURE)).toBeNull();
	});
});

describe("the command line", () => {
	test("--out without a directory is refused, not taken for the default", () => {
		expect(option(["--out="], "out")).toBe("");
		expect(option(["--out"], "out")).toBe("");
		expect(option(["--out", "--tree", "x"], "out")).toBe("");
		expect(option(["--tree", "x"], "out")).toBeUndefined();
		for (const args of [["--out="], ["--out"]]) {
			const run = Bun.spawnSync(["bun", "scripts/build.ts", "--tree", FIXTURE, ...args], { cwd: SITE, stderr: "pipe", env: { ...process.env, LEDGERMATH_TREE: "" } });
			expect(run.exitCode).toBe(2);
			expect(run.stderr.toString()).toContain("--out was given without a directory");
		}
	});

	test("a refused output fails the build before it writes anything", () => {
		const run = Bun.spawnSync(["bun", "scripts/build.ts", "--tree", FIXTURE, "--out", join(SITE, "src")], { cwd: SITE, stderr: "pipe", env: { ...process.env, LEDGERMATH_TREE: "" } });
		expect(run.exitCode).toBe(1);
		expect(run.stderr.toString()).toContain("is inside the repository but not under site/dist/");
		expect(leftovers(SITE)).toEqual([]);
		expect(existsSync(join(SITE, "src", "Document.tsx"))).toBe(true);
	});
});

describe("buildSite", () => {
	test("leaves a directory that is not its own as it was", async () => {
		const dir = join(work, "keep");
		mkdirSync(dir);
		writeFileSync(join(dir, "notes.txt"), "keep me");
		await expect(buildSite({ tree: FIXTURE, out: dir, quiet: true })).rejects.toThrow("was not written by this build");
		expect(readdirSync(dir)).toEqual(["notes.txt"]);
		expect(leftovers(work)).toEqual([]);
	});

	test("writes into an empty directory, marks it, and leaves no directory of its own behind", async () => {
		const dir = join(work, "fresh");
		mkdirSync(dir);
		const result = await buildSite({ tree: FIXTURE, out: dir, quiet: true });
		expect(result.files).toContain("index.html");
		expect(result.files).toContain(BUILD_MARK);
		expect(readFileSync(join(dir, BUILD_MARK), "utf8")).toContain("written by the LedgerMath site's build");
		expect(leftovers(work)).toEqual([]);
	}, 60_000);

	test("replaces a directory it wrote, whole", async () => {
		const dir = join(work, "again");
		await buildSite({ tree: FIXTURE, out: dir, quiet: true });
		writeFileSync(join(dir, "stale.txt"), "from before");
		await buildSite({ tree: FIXTURE, out: dir, quiet: true });
		expect(existsSync(join(dir, "stale.txt"))).toBe(false);
		expect(existsSync(join(dir, "docs", "index.html"))).toBe(true);
		expect(leftovers(work)).toEqual([]);
	}, 60_000);

	test("writes the application, the runtime it shares with the route chunks, and a chunk per page; every page loads the application as a module from its <head>", () => {
		const dir = join(work, "fresh");
		const scripts = readdirSync(join(dir, "assets")).filter((name) => /\.m?js$/.test(name));
		const app = scripts.filter((name) => /^app-[\w-]+\.js$/.test(name));
		const docChunks = scripts.filter((name) => name.startsWith("docs"));
		const postChunks = scripts.filter((name) => name.startsWith("blog-"));
		const homeChunk = scripts.filter((name) => /^home-[\w-]+\.js$/.test(name));
		const regionsChunk = scripts.filter((name) => /^regions-[\w-]+\.js$/.test(name));
		// One chunk for each documentation page llms.txt lists but those for agents alone, which have no page; and one for each post.
		const listed = readFileSync(join(dir, "llms.txt"), "utf8").match(/^- \[.*$/gm) ?? [];
		const pages = listed.filter((line) => line.includes("(https://ledgermath.com/docs/"));
		const posts = listed.filter((line) => line.includes("(https://ledgermath.com/blog/"));
		const forAgents = pages.filter((line) => line.includes("): (Markdown only) "));
		expect(forAgents.length).toBeGreaterThan(0);
		expect(posts.length).toBeGreaterThan(0);
		expect(pages.length + posts.length).toBe(listed.length);
		expect(app).toHaveLength(1);
		expect(docChunks).toHaveLength(pages.length - forAgents.length);
		expect(postChunks).toHaveLength(posts.length);
		expect(homeChunk).toHaveLength(1);
		expect(regionsChunk).toHaveLength(1);
		for (const page of ["index.html", join("regions", "index.html"), join("docs", "index.html"), join("docs", "glossary", "index.html"), join("blog", "index.html"), join("blog", "what-is-ledgermath", "index.html")]) {
			const html = readFileSync(join(dir, page), "utf8");
			const head = html.slice(0, html.indexOf("</head>"));
			expect(head).toContain(`<script type="module" src="/assets/${app[0]}"></script>`);
			// No other script file is loaded: the inline ones (the flags and the font, Solid's hydration bootstrap) have no src.
			expect(html.match(/<script[^>]*\ssrc=/g)).toHaveLength(1);
		}
		// Each lazy page asks for its own chunk ahead (hydration imports it), and no other page's.
		const glossary = readFileSync(join(dir, "docs", "glossary", "index.html"), "utf8");
		const preloaded = [...glossary.matchAll(/<link rel="modulepreload" href="\/assets\/(docs[^"]*)"/g)].map((match) => match[1]);
		expect(preloaded).toHaveLength(1);
		expect(preloaded[0]).toStartWith("docs-glossary-");
		expect(glossary).not.toContain(homeChunk[0]!);
		expect(glossary).not.toContain(regionsChunk[0]!);
	});

	test("writes each documentation page's Markdown beside it, llms.txt, and the comment for agents at the top of every page", () => {
		const dir = join(work, "fresh");
		// As written, and nothing of who wrote it.
		expect(readFileSync(join(dir, "docs", "glossary.md"), "utf8")).toBe(readFileSync(join(SITE, "content", "docs", "glossary.md"), "utf8"));
		expect(readFileSync(join(dir, "docs", "glossary", "index.html"), "utf8")).not.toContain("doc-authorship");
		expect(existsSync(join(dir, "docs", "what-is-ledgermath.md"))).toBe(false);
		expect(existsSync(join(dir, "docs", "what-is-ledgermath"))).toBe(false);
		// Pages for agents alone: their Markdown, listed in llms.txt, and no HTML page.
		expect(readFileSync(join(dir, "docs", "from-a-question-to-a-number.md"), "utf8")).toStartWith("# From a question to a number you can cite\n");
		expect(existsSync(join(dir, "docs", "from-a-question-to-a-number"))).toBe(false);
		expect(readFileSync(join(dir, "llms.txt"), "utf8")).toContain("(https://ledgermath.com/docs/from-a-question-to-a-number.md): (Markdown only) ");
		expect(readFileSync(join(dir, "docs", "feedback.md"), "utf8")).toStartWith("# Send feedback\n");
		expect(existsSync(join(dir, "docs", "feedback"))).toBe(false);
		expect(readFileSync(join(dir, "llms.txt"), "utf8")).toContain("- [Send feedback](https://ledgermath.com/docs/feedback.md): (Markdown only) ");
		// /docs/index.md lists them too, by their Markdown; /docs/ as the site shows it does not.
		expect(readFileSync(join(dir, "docs", "index.md"), "utf8")).toContain("](/docs/from-a-question-to-a-number.md): (Markdown only) ");
		expect(readFileSync(join(dir, "docs", "index.md"), "utf8")).toContain("- [Send feedback](/docs/feedback.md): (Markdown only) ");
		expect(readFileSync(join(dir, "docs", "index.html"), "utf8")).not.toContain("from-a-question-to-a-number");
		expect(readFileSync(join(dir, "docs", "index.html"), "utf8")).not.toContain("/docs/feedback");
		expect(readFileSync(join(dir, "docs", "index.md"), "utf8")).toStartWith("# ");
		expect(readFileSync(join(dir, "docs", "api", "index.md"), "utf8")).toStartWith("# The data API\n");
		expect(existsSync(join(dir, "docs", "benchmarks", "memory_read.md"))).toBe(true);
		const llms = readFileSync(join(dir, "llms.txt"), "utf8");
		expect(llms).toStartWith("# LedgerMath\n\n> ");
		expect(llms).toContain("(https://ledgermath.com/docs/glossary.md)");
		for (const page of ["index.html", join("docs", "methods", "index.html")]) {
			expect(readFileSync(join(dir, page), "utf8")).toStartWith("<!DOCTYPE html><!-- For agents: https://ledgermath.com/llms.txt ");
		}
		const methods = readFileSync(join(dir, "docs", "methods", "index.html"), "utf8");
		expect(methods).toContain('<link rel="alternate" type="text/markdown" href="/docs/methods.md"');
	});

	test("writes the blog: its index, each post's page and its Markdown, which is its source as written then who wrote it, and llms.txt lists each post last", () => {
		const dir = join(work, "fresh");
		const source = readFileSync(join(SITE, "content", "blog", "what-is-ledgermath.md"), "utf8");
		expect(readFileSync(join(dir, "blog", "what-is-ledgermath.md"), "utf8")).toBe(`${source}${source.endsWith("\n") ? "" : "\n"}\n---\n\nAuthorship: Written by hand, zero AI.\n`);
		const post = readFileSync(join(dir, "blog", "what-is-ledgermath", "index.html"), "utf8");
		expect(post).toContain('<html lang="en" data-serif="">');
		expect(post).toMatch(/<link rel="preload" href="\/assets\/GeistSerif-Regular-[\w-]+\.woff2" as="font" type="font\/woff2" crossorigin="anonymous">/);
		expect(post).toContain('<link rel="alternate" type="text/markdown" href="/blog/what-is-ledgermath.md"');
		expect(post).toContain('class="prose" data-face="serif" data-authorship="human"');
		expect(post).toContain('<p class="doc-authorship">Written by hand, zero AI</p>');
		expect(post).toContain('<a href="/blog/what-is-ledgermath.md" target="_self">View as Markdown</a>');
		const index = readFileSync(join(dir, "blog", "index.html"), "utf8");
		expect(index).toContain('<a class="post-open" href="/blog/what-is-ledgermath">What is LedgerMath</a>');
		expect(index).toContain('<time datetime="2026-12-04">4 December 2026</time>');
		// A page in Geist Mono neither preloads Geist Serif nor waits for it.
		const glossary = readFileSync(join(dir, "docs", "glossary", "index.html"), "utf8");
		expect(glossary).not.toContain("GeistSerif");
		expect(glossary).toContain('<html lang="en">');
		expect(readFileSync(join(dir, "llms.txt"), "utf8")).toMatch(/\n## Optional\n\n- \[What is LedgerMath\]\(https:\/\/ledgermath\.com\/blog\/what-is-ledgermath\.md\): LedgerMath is an inspired project of NapkinMath\. [^\n]*\n$/);
		// The header names the blog on every page.
		for (const page of ["index.html", join("docs", "glossary", "index.html")]) expect(readFileSync(join(dir, page), "utf8")).toContain('<a href="/blog">Blog</a>');
		expect(index).toMatch(/<a class="on" href="\/blog"[^>]*>Blog<\/a>/);
	});

	test("ships nothing of the Markdown parser, which runs at build time only", () => {
		const dir = join(work, "fresh", "assets");
		for (const script of readdirSync(dir).filter((name) => name.endsWith(".js"))) {
			expect({ script, parser: readFileSync(join(dir, script), "utf8").includes("github.com/markedjs/marked") }).toEqual({ script, parser: false });
		}
	});

	test("links the home page to /regions and /docs/, and keeps timetable Series out of the shared app chunk", () => {
		const dir = join(work, "fresh");
		const home = readFileSync(join(dir, "index.html"), "utf8");
		expect(home).toContain('href="/regions"');
		expect(home).toContain('href="/docs/"');
		const app = readdirSync(join(dir, "assets")).find((name) => name.startsWith("app-"))!;
		const homeChunk = readdirSync(join(dir, "assets")).find((name) => name.startsWith("home-"))!;
		const appCode = readFileSync(join(dir, "assets", app), "utf8");
		const homeCode = readFileSync(join(dir, "assets", homeChunk), "utf8");
		expect(appCode).not.toContain("https://api.ledgermath.com/v1/series/");
		expect(homeCode).toContain("https://api.ledgermath.com/v1/series/");
	});

	test("makes no drawers pack from a tree without the drawers' Series files: every drawer fetches from the API", () => {
		const assets = readdirSync(join(work, "fresh", "assets"));
		expect(assets.filter((name) => name.startsWith("drawers-"))).toEqual([]);
		const homeChunk = assets.find((name) => name.startsWith("home-"))!;
		expect(readFileSync(join(work, "fresh", "assets", homeChunk), "utf8")).not.toContain("/assets/drawers-");
	});

	test("writes the drawers pack from a tree with them: one static file, keyed by Series id, trimmed, that only / and /regions name, and no page loads or preloads", async () => {
		const tree = join(work, "trees", "with-series");
		cpSync(FIXTURE, tree, { recursive: true });
		const files = fixtureSeriesFiles();
		for (const f of files) {
			mkdirSync(dirname(join(tree, f.path)), { recursive: true });
			writeFileSync(join(tree, f.path), f.body);
		}
		const dir = join(work, "with-drawers");
		const result = await buildSite({ tree, out: dir, quiet: true });
		expect(result.drawers).toMatchObject({ series: files.length, wanted: files.length });
		const file = result.drawers!.file;
		expect(file).toMatch(/^assets\/drawers-[0-9a-f]{12}\.json$/);
		expect(result.files).toContain(file);
		const pack = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, { id: string; url: string; derivations: Record<string, { newest_points?: Record<string, unknown>[] }> }>;
		expect(Object.keys(pack)).toEqual(files.map((f) => f.id));
		for (const f of files) expect(pack[f.id]!.url).toBe(f.url);
		expect(pack[files[0]!.id]!.derivations.runs_v1!.newest_points![0]).not.toHaveProperty("samples");
		const assets = readdirSync(join(dir, "assets"));
		for (const chunk of ["home-", "regions-"]) expect(readFileSync(join(dir, "assets", assets.find((name) => name.startsWith(chunk))!), "utf8")).toContain(`/${file}`);
		const app = assets.find((name) => name.startsWith("app-"))!;
		expect(readFileSync(join(dir, "assets", app), "utf8")).not.toContain("drawers-");
		for (const page of ["index.html", join("regions", "index.html"), join("docs", "index.html")]) expect(readFileSync(join(dir, page), "utf8")).not.toContain("drawers-");
		expect(leftovers(work)).toEqual([]);
	}, 60_000);

	test("names the social-share image on ledgermath.com as its copy named for its content, /assets/og-<version>.png, in og:image, og:image:secure_url and twitter:image, and check-output agrees", () => {
		const dir = join(work, "fresh");
		const version = assetVersion(readFileSync(join(SITE, "public", "og.png")));
		const image = `https://ledgermath.com/assets/og-${version}.png`;
		// og.png stays at /og.png, for a link to it; the pages name the copy.
		expect(readFileSync(join(dir, "og.png"))).toEqual(readFileSync(join(SITE, "public", "og.png")));
		expect(readFileSync(join(dir, "assets", `og-${version}.png`))).toEqual(readFileSync(join(SITE, "public", "og.png")));
		expect(isHashedAsset(`assets/og-${version}.png`)).toBe(true);
		for (const page of ["index.html", join("regions", "index.html"), join("docs", "index.html")]) {
			const html = readFileSync(join(dir, page), "utf8");
			expect(html).toContain(`<meta property="og:image" content="${image}"`);
			expect(html).toContain(`<meta property="og:image:secure_url" content="${image}"`);
			expect(html).toContain(`<meta name="twitter:image" content="${image}"`);
			expect(html).not.toContain("/og.png");
		}
		expect(readFileSync(join(dir, "regions", "index.html"), "utf8")).toContain('<meta property="og:url" content="https://ledgermath.com/regions"');
		const share = (problems: string[]) => problems.filter((p) => p.includes("og.png") || p.includes("og:") || p.includes("twitter:image"));
		expect(share(checkOutput(dir).problems)).toEqual([]);
		// A new og.png with the same pages: check-output says each page still names the old image.
		const changed = join(work, "changed-og");
		cpSync(dir, changed, { recursive: true });
		writeFileSync(join(changed, "og.png"), Buffer.concat([readFileSync(join(dir, "og.png")), Buffer.from([0])]));
		const newer = assetVersion(readFileSync(join(changed, "og.png")));
		expect(newer).not.toBe(version);
		const stale = share(checkOutput(changed).problems);
		expect(stale).toContain(
			`index.html names its og:image "${image}", not https://ledgermath.com/assets/og-${newer}.png: the copy of og.png named for its content, on https://ledgermath.com, where the site is served, so that a crawler that kept an older image fetches this one`,
		);
		expect(stale).toContain(`the site lacks assets/og-${newer}.png, the social-share image its pages name (a copy of og.png)`);
	}, 60_000);

	test("writes sitemap.xml with every page's canonical address and the newest Run's day, copies robots.txt and the icons, names the icons on every page and the structured data on the home page alone; checkSeo agrees", () => {
		const dir = join(work, "fresh");
		const html = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".html"));
		const canonical = html.map((file) => /<link rel="canonical" href="([^"]+)"/.exec(readFileSync(join(dir, file), "utf8"))?.[1]);
		expect(canonical).not.toContain(undefined);
		const urls = [...(canonical as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		expect(new Set(urls).size).toBe(html.length);
		// The fixture tree's newest Run started at 2026-11-19T17:07:23.182448102Z.
		const sitemap = readFileSync(join(dir, SITEMAP_FILE), "utf8");
		expect(sitemap).toBe(sitemapXml(urls, "2026-11-19"));
		expect(sitemap).not.toContain(".md<");
		expect(sitemap).toContain("<loc>https://ledgermath.com/</loc>");
		expect(sitemap).toContain("<loc>https://ledgermath.com/regions</loc>");
		for (const file of ["robots.txt", "favicon.svg", "favicon.png", "apple-touch-icon.png", "favicon.ico"]) {
			expect([file, readFileSync(join(dir, file))]).toEqual([file, readFileSync(join(SITE, "public", file))]);
		}
		const home = readFileSync(join(dir, "index.html"), "utf8");
		for (const file of html) {
			const head = readFileSync(join(dir, file), "utf8").split("</head>")[0]!;
			expect([file, head]).toEqual([file, expect.stringContaining('<link rel="icon" href="/favicon.png" type="image/png" sizes="96x96"><link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">')]);
			expect([file, head.includes("data:image/png")]).toEqual([file, false]);
			if (file !== "index.html") expect([file, structuredData(head)]).toEqual([file, []]);
		}
		const [data, ...more] = structuredData(home.split("</head>")[0]!);
		expect(more).toEqual([]);
		expect(JSON.parse(data!)).toEqual(HOME_STRUCTURED_DATA);
		expect(checkSeo(dir)).toEqual([]);
	});

	test("built for a preview, names the page and the image on the preview's origin, and keeps the canonical link, llms.txt and the comment for agents on ledgermath.com", async () => {
		const preview = "https://pr-178.preview.ledgermath.com";
		const dir = join(work, "preview");
		const result = await buildSite({ tree: FIXTURE, out: dir, quiet: true, origin: preview });
		const version = assetVersion(readFileSync(join(SITE, "public", "og.png")));
		const image = `${preview}/assets/og-${version}.png`;
		expect(result.share).toEqual({ origin: preview, image });
		const home = readFileSync(join(dir, "index.html"), "utf8");
		expect(home).toContain(`<meta property="og:image" content="${image}"`);
		expect(home).toContain(`<meta property="og:image:secure_url" content="${image}"`);
		expect(home).toContain(`<meta name="twitter:image" content="${image}"`);
		expect(home).toContain(`<meta property="og:url" content="${preview}/"`);
		expect(home).toContain('<link rel="canonical" href="https://ledgermath.com/"');
		expect(home).toStartWith("<!DOCTYPE html><!-- For agents: https://ledgermath.com/llms.txt ");
		expect(readFileSync(join(dir, "llms.txt"), "utf8")).toBe(readFileSync(join(work, "fresh", "llms.txt"), "utf8"));
		expect(readFileSync(join(dir, "llms.txt"), "utf8")).not.toContain(preview);
		// The sitemap names ledgermath.com's addresses, as the canonical links do; the host keeps crawlers off a preview.
		expect(readFileSync(join(dir, SITEMAP_FILE), "utf8")).toBe(readFileSync(join(work, "fresh", SITEMAP_FILE), "utf8"));
		expect(readFileSync(join(dir, SITEMAP_FILE), "utf8")).not.toContain(preview);
		const share = (problems: string[]) => problems.filter((p) => p.includes("og.png") || p.includes("og:") || p.includes("twitter:image"));
		expect(share(checkOutput(dir, undefined, undefined, undefined, preview).problems)).toEqual([]);
		// Checked as production, every page's share tags are on another origin.
		expect(share(checkOutput(dir).problems)).toContain(
			`index.html names its og:image "${image}", not https://ledgermath.com/assets/og-${version}.png: the copy of og.png named for its content, on https://ledgermath.com, where the site is served, so that a crawler that kept an older image fetches this one`,
		);
		expect(leftovers(work)).toEqual([]);
	}, 60_000);

	test("refuses an origin that is not an https origin alone, before it writes anything", async () => {
		for (const origin of ["https://pr-1.preview.ledgermath.com/", "http://pr-1.preview.ledgermath.com", "pr-1.preview.ledgermath.com", "https://ledgermath.com/docs"]) {
			const dir = join(work, "bad-origin");
			await expect(buildSite({ tree: FIXTURE, out: dir, quiet: true, origin })).rejects.toThrow(`${SITE_ORIGIN_ENV} is ${JSON.stringify(origin)}, not an https origin alone`);
			expect(existsSync(dir)).toBe(false);
		}
	});

	test("the mark names nothing private: no path, no repository", () => {
		const mark = readFileSync(join(work, "fresh", BUILD_MARK), "utf8");
		expect(mark).not.toContain("/");
		expect(mark.toLowerCase()).not.toContain("github");
	});
});

describe("servedOrigin", () => {
	test("is ledgermath.com when LEDGERMATH_SITE_ORIGIN is unset or empty, and the variable's origin when set", () => {
		expect(servedOrigin({})).toBe("https://ledgermath.com");
		expect(servedOrigin({ [SITE_ORIGIN_ENV]: "" })).toBe("https://ledgermath.com");
		expect(servedOrigin({ [SITE_ORIGIN_ENV]: " https://pr-7.preview.ledgermath.com " })).toBe("https://pr-7.preview.ledgermath.com");
		expect(() => servedOrigin({ [SITE_ORIGIN_ENV]: "https://pr-7.preview.ledgermath.com/?x" })).toThrow("not an https origin alone");
	});

	test("the image's version is the first ten hex digits of its SHA-256, and changes with any byte", () => {
		expect(assetVersion(Buffer.from(""))).toBe("e3b0c44298");
		expect(assetVersion(Buffer.from("a"))).not.toBe(assetVersion(Buffer.from("b")));
	});
});
