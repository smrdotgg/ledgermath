// The cases scripts/check-output.ts was written for, each as a tiny built
// site made in a temporary directory. Run with `bun test` inside site/.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HOME_STRUCTURED_DATA, jsonLd } from "../src/seo";
import { bodyText, checkDocs, checkOutput, checkSeo } from "./check-output";
import { assetVersion } from "./share";
import { blogPages } from "./site-pages";
import { sitemapUrls, sitemapXml } from "./sitemap";

const TEXT = ["LedgerMath", "The site is on its way."];
const PAGES = [{ file: "index.html", text: TEXT }];
const BODY = '<main><h1 id="top">LedgerMath</h1><p>The site is on its way.</p></main>';
const PIXEL =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes FILES (path -> contents) into a new directory and returns it. */
function site(files: Record<string, string | Uint8Array>): string {
	const dir = mkdtempSync(join(tmpdir(), "check-output-"));
	made.push(dir);
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), contents);
	}
	return dir;
}

function page(head: string, body = BODY): string {
	return `<!DOCTYPE html><html lang="en"><head><title>LedgerMath</title>${head}</head><body>${body}</body></html>`;
}

const check = (files: Record<string, string>, pages = PAGES, outside: readonly string[] = []) => checkOutput(site(files), pages, outside).problems;

const PRODUCTION = "https://ledgermath.com";
const PREVIEW = "https://pr-178.preview.ledgermath.com";

/** A page's social-share tags as the build writes them, served at ORIGIN, for an og.png holding IMAGE. */
function shareTags(origin: string, image: string): string {
	const url = `${origin}/assets/og-${assetVersion(Buffer.from(image))}.png`;
	return `<meta property="og:url" content="${origin}/"><meta property="og:image" content="${url}"><meta property="og:image:secure_url" content="${url}"><meta name="twitter:image" content="${url}">`;
}

/** og.png holding IMAGE, and the copy of it named for its content that the build writes. */
function ogFiles(image: string): Record<string, string> {
	return { "og.png": image, [`assets/og-${assetVersion(Buffer.from(image))}.png`]: image };
}

/** What check-output says of a social-share image tag that names GIVEN, not WANT. */
function wrong(tag: string, given: string, want: string, origin: string): string {
	return `index.html names its ${tag} ${JSON.stringify(given)}, not ${want}: the copy of og.png named for its content, on ${origin}, where the site is served, so that a crawler that kept an older image fetches this one`;
}

describe("passes", () => {
	test("a page with its text, its CSS and its script", () => {
		const result = checkOutput(
			site({
				"index.html": page(`<link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script>`),
				"assets/app.css": "body{background:url(./bg.png)}",
				"assets/bg.png": "",
				"assets/app.js": 'import "./chunk.js";',
				"assets/chunk.js": "",
			}),
			PAGES,
		);
		expect(result).toMatchObject({ problems: [], checked: 4 });
	});

	test("links inside the site, to a page, a file and an id, and links under the data API", () => {
		expect(
			check(
				{
					"index.html": page(
						"",
						`${BODY}<a href="/docs/">docs</a><a href="/notices.txt" target="_self">notices</a><a href="/#top" target="_self">top</a><a href="docs/#intro">intro</a><a href="https://api.ledgermath.com/v1/index.json" target="_blank" rel="noopener">API</a>`,
					),
					"docs/index.html": page("", `<main><h1 id="intro">Docs</h1><a href="../">home</a><a href="/#top">top</a></main>`),
					"notices.txt": "notices",
				},
				[...PAGES, { file: "docs/index.html", text: ["Docs"] }],
			),
		).toEqual([]);
	});

	test("weighs each page with what it loads, each file once, and gives the weights", () => {
		const result = checkOutput(
			site({
				"index.html": page(`<link rel="stylesheet" href="/a.css"><link rel="preload" href="/f.woff2" as="font">`),
				"a.css": "@font-face{src:url(/f.woff2)}",
				"f.woff2": "x".repeat(1000),
			}),
			PAGES,
		);
		expect(result.problems).toEqual([]);
		expect(result.weights).toHaveLength(1);
		// The font, not compressible as a binary file, counts as it is, once; the HTML and CSS gzipped.
		expect(result.weights[0]!.bytes).toBeGreaterThan(1000);
		expect(result.weights[0]!.bytes).toBeLessThan(1400);
		expect(result.weights[0]!.script).toBe(0);
	});

	test("weighs the JavaScript a page loads, and what that imports, apart", () => {
		const result = checkOutput(
			site({
				"index.html": page(`<script type="module" src="/app.js"></script>`),
				"app.js": `import "./part.js";${"let a=1;".repeat(50)}`,
				"part.js": "export const b = 2;",
			}),
			PAGES,
		);
		expect(result.problems).toEqual([]);
		expect(result.weights[0]!.script).toBeGreaterThan(40);
		expect(result.weights[0]!.script).toBeLessThan(result.weights[0]!.bytes);
	});

	test("links the router leaves to the browser: to a file that is not a page, and to a place on the same page, with target or download", () => {
		expect(
			check(
				{
					"index.html": page(
						"",
						`${BODY}<a href="/notices.txt" target="_self">notices</a><a href="/notices.txt" download>notices</a><a href="/notices.txt" download="">notices</a><a href="/notices.txt" rel="noopener external">notices</a><a href="#top" target="_self">top</a><a href="/#top" target="_self">top</a><a href="/docs/#intro">intro</a>`,
					),
					"docs/index.html": page("", `<main><h1 id="intro">Docs</h1><a href="/docs/#intro" target="_self">intro</a><a href="/#top">top</a></main>`),
					"notices.txt": "notices",
				},
				[...PAGES, { file: "docs/index.html", text: ["Docs"] }],
			),
		).toEqual([]);
	});

	test("canonical links and social preview image meta tags on ledgermath.com pass when their targets exist, without adding to first-load weight", () => {
		const image = "x".repeat(50_000);
		const result = checkOutput(site({ "index.html": page(`<link rel="canonical" href="https://ledgermath.com/">${shareTags(PRODUCTION, image)}`), ...ogFiles(image) }), PAGES);
		expect(result.problems).toEqual([]);
		expect(result.socialImage).toBe(`${PRODUCTION}/assets/og-${assetVersion(Buffer.from(image))}.png`);
		// Named, not loaded: neither og.png nor its copy weighs in the first load (BUDGET_BYTES).
		expect(result.weights[0]!.bytes).toBeLessThan(2_000);
	});

	test("on a preview, the social-share tags name the preview's origin, and the canonical link ledgermath.com", () => {
		const image = "the new image";
		const url = `${PREVIEW}/assets/og-${assetVersion(Buffer.from(image))}.png`;
		const dir = site({ "index.html": page(`<link rel="canonical" href="https://ledgermath.com/">${shareTags(PREVIEW, image)}`), ...ogFiles(image) });
		expect(checkOutput(dir, PAGES, [], undefined, PREVIEW).problems).toEqual([]);
		// Checked as production, the same site's share tags are on another origin: the bug a preview had.
		const want = `${PRODUCTION}/assets/og-${assetVersion(Buffer.from(image))}.png`;
		expect(checkOutput(dir, PAGES, []).problems).toEqual([
			`index.html names its og:url "${PREVIEW}/", not a page on https://ledgermath.com, where the site is served`,
			...["og:image", "og:image:secure_url", "twitter:image"].map((tag) => wrong(tag, url, want, PRODUCTION)),
		]);
	});

	test("a preview whose share tags still name ledgermath.com fails: a crawler would show production's image", () => {
		const image = "png";
		const url = `${PRODUCTION}/assets/og-${assetVersion(Buffer.from(image))}.png`;
		const want = `${PREVIEW}/assets/og-${assetVersion(Buffer.from(image))}.png`;
		expect(checkOutput(site({ "index.html": page(shareTags(PRODUCTION, image)), ...ogFiles(image) }), PAGES, [], undefined, PREVIEW).problems).toEqual([
			`index.html names its og:url "https://ledgermath.com/", not a page on ${PREVIEW}, where the site is served`,
			...["og:image", "og:image:secure_url", "twitter:image"].map((tag) => wrong(tag, url, want, PREVIEW)),
		]);
	});

	test("a social-share image named any way but exactly <origin>/assets/og-<og.png's version>.png fails, though a browser would find the file", () => {
		const image = "the new image";
		const now = assetVersion(Buffer.from(image));
		const before = assetVersion(Buffer.from("the old image"));
		expect(now).toMatch(/^[0-9a-f]{10}$/);
		expect(before).not.toBe(now);
		const want = `${PRODUCTION}/assets/og-${now}.png`;
		const files = { ...ogFiles(image), [`assets/og-${before}.png`]: "the old image" };
		for (const [label, given] of [
			["relative to the site", `/assets/og-${now}.png`],
			["relative to the page", `assets/og-${now}.png`],
			["with a fragment", `${want}#x`],
			["a bare fragment", "#"],
			["with a query", `${want}?v=${now}`],
			["og.png itself", `${PRODUCTION}/og.png`],
			["og.png with ?v=", `${PRODUCTION}/og.png?v=${now}`],
			["another file name", `${PRODUCTION}/assets/share-${now}.png`],
			["an older version", `${PRODUCTION}/assets/og-${before}.png`],
			["blank", ""],
			["spaces", "  "],
			["over http", `http://ledgermath.com/assets/og-${now}.png`],
			["on another origin", `https://example.com/assets/og-${now}.png`],
			["upper case", want.toUpperCase()],
		] as const) {
			const problems = check({ "index.html": page(shareTags(PRODUCTION, image).replace(`<meta name="twitter:image" content="${want}">`, `<meta name="twitter:image" content="${given}">`)), ...files });
			expect({ label, problems }).toEqual({ label, problems: [wrong("twitter:image", given, want, PRODUCTION)] });
		}
		// No content at all is blank.
		expect(check({ "index.html": page(shareTags(PRODUCTION, image).replace(`<meta property="og:image" content="${want}">`, `<meta property="og:image">`)), ...files })).toEqual([
			wrong("og:image", "", want, PRODUCTION),
		]);
	});

	test("a page with social-share tags names each image tag exactly once", () => {
		const image = "png";
		const want = `${PRODUCTION}/assets/og-${assetVersion(Buffer.from(image))}.png`;
		expect(check({ "index.html": page(shareTags(PRODUCTION, image).replace(`<meta property="og:image:secure_url" content="${want}">`, "")), ...ogFiles(image) })).toEqual([
			"index.html has 0 og:image:secure_url tags among its social-share tags, not 1",
		]);
		expect(check({ "index.html": page(`${shareTags(PRODUCTION, image)}<meta property="og:image" content="${want}">`), ...ogFiles(image) })).toEqual([
			"index.html has 2 og:image tags among its social-share tags, not 1",
		]);
		expect(check({ "index.html": page(`<meta property="og:url" content="${PRODUCTION}/">`), ...ogFiles(image) })).toEqual([
			"index.html has 0 og:image tags among its social-share tags, not 1",
			"index.html has 0 og:image:secure_url tags among its social-share tags, not 1",
			"index.html has 0 twitter:image tags among its social-share tags, not 1",
		]);
	});

	test("the social-share image's copy must be in the site, and be og.png's bytes; og.png must be there too", () => {
		const image = "png";
		const version = assetVersion(Buffer.from(image));
		expect(check({ "index.html": page(shareTags(PRODUCTION, image)), "og.png": image })).toEqual([`the site lacks assets/og-${version}.png, the social-share image its pages name (a copy of og.png)`]);
		expect(check({ "index.html": page(shareTags(PRODUCTION, image)), "og.png": image, [`assets/og-${version}.png`]: "other" })).toEqual([
			`assets/og-${version}.png is not a copy of og.png: its content's version is ${assetVersion(Buffer.from("other"))}`,
		]);
		const url = `${PRODUCTION}/assets/og-${version}.png`;
		expect(check({ "index.html": page(shareTags(PRODUCTION, image)), [`assets/og-${version}.png`]: image })).toEqual(
			["og:image", "og:image:secure_url", "twitter:image"].map((tag) => `index.html names its ${tag} "${url}", but the site lacks og.png, the social-share image`),
		);
	});

	test("missing or off-origin canonical links fail", () => {
		expect(
			check({
				"index.html": page(`<link rel="canonical" href="https://ledgermath.com/missing">`),
			}),
		).toEqual(["index.html refers to /missing, which the site lacks"]);
		expect(
			check({
				"index.html": page(`<link rel="canonical" href="https://example.com/">`),
			}),
		).toEqual(["index.html loads from another origin: https://example.com/"]);
	});

	test("a data: URL in srcset, src, a style attribute and a <style> block, and a fragment-only href", () => {
		expect(
			check({
				"index.html": page(
					`<style>body{background:url("${PIXEL}")}</style>`,
					`${BODY}<img src="${PIXEL}" srcset="${PIXEL} 1x, ${PIXEL} 2x" alt=""><div style="background-image:url('${PIXEL}')"></div><a href="#top" target="_self">top</a>`,
				),
			}),
		).toEqual([]);
	});

});

describe("links out of the site", () => {
	const NAMED = "https://github.com/sirupsen/napkin-math";

	test("a link that is exactly one the pages name passes when it opens in a new tab", () => {
		expect(check({ "index.html": page("", `${BODY}<a href="${NAMED}" target="_blank" rel="noopener">Napkin Math</a>`) }, PAGES, [NAMED])).toEqual([]);
	});

	test("a link outside the site without target=\"_blank\" and rel=\"noopener\" fails", () => {
		expect(
			check(
				{
					"index.html": page(
						"",
						`${BODY}<a href="${NAMED}">no attrs</a><a href="${NAMED}" target="_blank">no rel</a><a href="${NAMED}" rel="noopener">no target</a><a href="https://api.ledgermath.com/v1/index.json" target="_self" rel="noopener">self</a>`,
					),
				},
				PAGES,
				[NAMED],
			),
		).toEqual([
			`index.html links outside the site without target="_blank" and rel="noopener": ${NAMED}`,
			`index.html links outside the site without target="_blank" and rel="noopener": ${NAMED}`,
			`index.html links outside the site without target="_blank" and rel="noopener": ${NAMED}`,
			'index.html links outside the site without target="_blank" and rel="noopener": https://api.ledgermath.com/v1/index.json',
		]);
	});

	test("any other address fails, of the same site too: a page under it, its owner, the same with a slash, a query or another scheme", () => {
		const others = [`${NAMED}/issues`, "https://github.com/sirupsen", `${NAMED}/`, `${NAMED}?tab=readme`, NAMED.replace("https:", "http:"), "https://github.com/smrdotgg/ledgermath"];
		expect(check({ "index.html": page("", BODY + others.map((href) => `<a href="${href}" target="_blank" rel="noopener">x</a>`).join("")) }, PAGES, [NAMED])).toEqual(
			others.map((href) => `index.html links outside the site, the data API and the repository's files: ${href}`),
		);
	});

	test("the site's own list names the repository, Napkin Math's repository, what \"What is LedgerMath\" links to, and the feedback endpoint, and nothing else", async () => {
		const { BEN_DICKEN, FEEDBACK_URL, GEMINI_NEON, MAINTAINER_ON_X, NAPKIN_MATH, NEON_POST, NEXT_LEVEL_TALK, OUTSIDE_LINKS, REPOSITORY_URL, RUNS_REPOSITORY_URL, SAM_LAMBERT, SIMON_ESKILDSEN, SST, T3_CODE } = await import("../src/pages.text");
		expect(OUTSIDE_LINKS).toEqual([REPOSITORY_URL, NAPKIN_MATH, NEXT_LEVEL_TALK, RUNS_REPOSITORY_URL, MAINTAINER_ON_X, SAM_LAMBERT, BEN_DICKEN, SST, T3_CODE, GEMINI_NEON, NEON_POST, SIMON_ESKILDSEN, FEEDBACK_URL]);
		expect(REPOSITORY_URL).toBe("https://github.com/smrdotgg/ledgermath");
		expect(NAPKIN_MATH).toBe(NAMED);
		expect(FEEDBACK_URL).toBe("https://feedback.ledgermath.com/");
		expect([NEXT_LEVEL_TALK, RUNS_REPOSITORY_URL, MAINTAINER_ON_X, SAM_LAMBERT, BEN_DICKEN, SST, T3_CODE, GEMINI_NEON, NEON_POST, SIMON_ESKILDSEN]).toEqual([
			"https://youtu.be/ucmZRn_Q6ks?t=425",
			"https://github.com/smrdotgg/ledgermath-runs",
			"https://x.com/smrdotgg",
			"https://samlambert.com/",
			"https://benjdd.com/",
			"https://sst.dev",
			"https://t3.codes",
			"https://aistudio.google.com/models/neon",
			"https://x.com/davegoldblatt/status/2128199193466724500",
			"https://sirupsen.com/",
		]);
	});

	test("a page may load nothing from an address it may link to", () => {
		expect(check({ "index.html": page(`<script src="${NAMED}"></script>`) }, PAGES, [NAMED])).toEqual([`index.html loads from another origin: ${NAMED}`]);
	});

	test("a file or directory of the repository on main passes when the checkout has it, and fails when it does not; nothing else of GitHub passes", () => {
		const repository = site({ "benchmarks/sort/sort.c": "int main(void) {}", "docs/dev-log.md": "# Log" });
		const files = "https://github.com/smrdotgg/ledgermath/blob/main/";
		const tree = "https://github.com/smrdotgg/ledgermath/tree/main/";
		const links = [`${files}benchmarks/sort/sort.c`, `${files}docs/dev-log.md#section-8`, `${tree}benchmarks/sort`, `${files}benchmarks/sort/gone.c`, `${files}../outside`, `${files}`, "https://github.com/smrdotgg/ledgermath/blob/other/docs/dev-log.md"];
		expect(checkOutput(site({ "index.html": page("", BODY + links.map((href) => `<a href="${href}" target="_blank" rel="noopener">x</a>`).join("")) }), PAGES, [], repository).problems).toEqual([
			`index.html links to ${files}benchmarks/sort/gone.c, a file the repository lacks`,
			`index.html links to ${files}../outside, a file the repository lacks`,
			`index.html links to ${files}, a file the repository lacks`,
			"index.html links outside the site, the data API and the repository's files: https://github.com/smrdotgg/ledgermath/blob/other/docs/dev-log.md",
		]);
	});
});

describe("what a page names without loading it, and what the application loads ahead", () => {
	test("a <link rel=alternate> or describedby must name a file the site has, and is not weighed", () => {
		const big = "x".repeat(50_000);
		const result = checkOutput(site({ "index.html": page(`<link rel="alternate" type="text/markdown" href="/index.md"><link rel="describedby" href="/llms.txt">`), "index.md": big, "llms.txt": big }), PAGES);
		expect(result.problems).toEqual([]);
		expect(result.weights[0]!.bytes).toBeLessThan(1_000);
		expect(check({ "index.html": page(`<link rel="alternate" type="text/markdown" href="/gone.md">`) })).toEqual(["index.html refers to /gone.md, which the site lacks"]);
	});

	test("an import() is a chunk loaded ahead: it must exist, is not in the first load, and is weighed apart, alone and together", () => {
		const files = {
			"index.html": page(`<script type="module" src="/app.js"></script>`),
			"app.js": 'import "./runtime.js"; const a = () => import(`./docs-a-AAAAAAAA.js`), b = () => import("./docs-b-BBBBBBBB.js");',
			"runtime.js": "export const r = 1;",
			"docs-a-AAAAAAAA.js": 'import { r } from "./runtime.js"; export default r;',
			"docs-b-BBBBBBBB.js": "export default 2;",
		};
		const result = checkOutput(site(files), PAGES);
		expect(result.problems).toEqual([]);
		expect(result.chunks.map((chunk) => chunk.file)).toEqual(["docs-a-AAAAAAAA.js", "docs-b-BBBBBBBB.js"]);
		expect(result.ahead).toBe(result.chunks[0]!.bytes + result.chunks[1]!.bytes);
		expect(result.application).toBe(result.weights[0]!.script);
		const { "docs-b-BBBBBBBB.js": _, ...without } = files;
		expect(check(without)).toEqual(["app.js refers to ./docs-b-BBBBBBBB.js, which the site lacks"]);
	});

	test("a chunk over its budget, and the chunks together over theirs", async () => {
		const { CHUNK_BUDGET_BYTES, AHEAD_BUDGET_BYTES } = await import("./check-output");
		const letters = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => String.fromCharCode(97 + (x % 26))).join("");
		// Random letters gzip to about three fifths of their length: c0 over a chunk's budget, the eight together over theirs.
		const size = (i: number) => (i === 0 ? CHUNK_BUDGET_BYTES * 2 : Math.ceil(AHEAD_BUDGET_BYTES / 4.5));
		const chunks = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`c${i}.js`, `export default "${letters(size(i))}";`]));
		const problems = check({ "index.html": page(`<script type="module" src="/app.js"></script>`), "app.js": Object.keys(chunks).map((file) => `import("./${file}");`).join(""), ...chunks });
		expect(problems.some((p) => p.startsWith("c0.js weighs") && p.endsWith(`over the budget of ${CHUNK_BUDGET_BYTES} for a chunk`))).toBe(true);
		expect(problems.at(-1)).toMatch(new RegExp(`^the application may load \\d+ bytes ahead, compressed \\(8 chunks\\): over the budget of ${AHEAD_BUDGET_BYTES}$`));
	});
});

describe("the drawers pack", () => {
	const PACK = "assets/drawers-0123456789ab.json";
	const base = (script: string) => ({ "index.html": page(`<script type="module" src="/app.js"></script>`), "app.js": 'const home = () => import("./home.js");', "home.js": script });

	test("named by a script that fetches it, and by no page: weighed alone, raw and compressed, and in no first load", () => {
		const result = checkOutput(site({ ...base(`fetch("/${PACK}")`), [PACK]: JSON.stringify({ a: { id: "a", url: "x" } }) }), PAGES);
		expect(result.problems).toEqual([]);
		expect(result.drawers).toMatchObject({ file: PACK, raw: 26 });
		expect(result.drawers!.bytes).toBeGreaterThan(0);
		expect(result.weights[0]!.bytes).toBe(checkOutput(site(base("")), PAGES).weights[0]!.bytes);
		expect(checkOutput(site(base("")), PAGES).drawers).toBeNull();
	});

	test("a script naming a pack the site lacks, a pack no script names, a page naming it, or two packs, fail", () => {
		expect(check(base(`fetch("/${PACK}")`))).toEqual([`a script names the drawers pack /${PACK}, which the site lacks`]);
		expect(check({ ...base(""), [PACK]: "{}" })).toEqual([`${PACK} is a drawers pack no script names`]);
		expect(check({ ...base(`fetch("/${PACK}")`), [PACK]: "{}", "index.html": page(`<script type="module" src="/app.js"></script>`, `${BODY}<a href="/${PACK}" target="_self">pack</a>`) })).toEqual([
			`index.html names the drawers pack ${PACK}: only the scripts that fetch it once the page has loaded may, so that no first load brings it`,
		]);
		const other = "assets/drawers-ba9876543210.json";
		expect(check({ ...base(`fetch("/${PACK}");fetch("/${other}")`), [PACK]: "{}", [other]: "{}" })).toEqual([`the site has 2 drawers packs (${PACK}, ${other}), not one`]);
	});

	test("over its budget", async () => {
		const { DRAWERS_BUDGET_BYTES } = await import("./check-output");
		const letters = Array.from(crypto.getRandomValues(new Uint8Array(DRAWERS_BUDGET_BYTES * 2)), (x) => String.fromCharCode(97 + (x % 26))).join("");
		const problems = check({ ...base(`fetch("/${PACK}")`), [PACK]: JSON.stringify({ a: letters }) });
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(new RegExp(`^${PACK} weighs \\d+ bytes, compressed: over the budget of ${DRAWERS_BUDGET_BYTES} for the drawers pack$`));
	});
});

describe("checkSeo: robots.txt, sitemap.xml, the icons and the structured data", () => {
	const ICON_LINKS =
		'<link rel="icon" href="/favicon.png" type="image/png" sizes="96x96"><link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">';
	const LD = `<script type="application/ld+json">${jsonLd(HOME_STRUCTURED_DATA)}</script>`;
	const ld = (value: unknown) => `<script type="application/ld+json">${typeof value === "string" ? value : JSON.stringify(value)}</script>`;
	/** A page as the build writes its <head>: its canonical link, the icons, and EXTRA. */
	const seoPage = (path: string, extra = "", icons = ICON_LINKS) => page(`<link rel="canonical" href="https://ledgermath.com${path}">${icons}${extra}`);
	const PUBLIC = join(import.meta.dir, "..", "public");
	const publicFile = (name: string) => new Uint8Array(readFileSync(join(PUBLIC, name)));
	const ROBOTS = "User-agent: *\nAllow: /\n\nSitemap: https://ledgermath.com/sitemap.xml\n";
	const SITE = {
		"index.html": seoPage("/", LD),
		"regions/index.html": seoPage("/regions"),
		"robots.txt": ROBOTS,
		"sitemap.xml": sitemapXml(sitemapUrls(["/", "/regions"]), "2026-11-19"),
		"favicon.svg": publicFile("favicon.svg"),
		"favicon.png": publicFile("favicon.png"),
		"apple-touch-icon.png": publicFile("apple-touch-icon.png"),
		"favicon.ico": publicFile("favicon.ico"),
	};
	/** checkSeo's problems with SITE as FILES change it (null: the file left out). */
	const seo = (files: Record<string, string | Uint8Array | null>) => {
		const all: Record<string, string | Uint8Array> = {};
		for (const [path, contents] of Object.entries({ ...SITE, ...files })) if (contents !== null) all[path] = contents;
		return checkSeo(site(all));
	};

	test("passes a site as the build writes it, and the other checks pass it too", () => {
		expect(seo({})).toEqual([]);
		const dir = site(SITE);
		expect(checkOutput(dir, [{ file: "index.html", text: TEXT }, { file: "regions/index.html", text: TEXT }]).problems).toEqual([]);
	});

	test("the icons a browser takes with the page are weighed; the apple-touch-icon, fetched only for the home screen, is not", () => {
		const weight = (files: Record<string, string | Uint8Array>) => checkOutput(site({ ...SITE, ...files }), PAGES).weights[0]!.bytes;
		const big = new Uint8Array(200_000).fill(7);
		expect(weight({ "apple-touch-icon.png": big })).toBe(weight({}));
		expect(weight({ "favicon.png": big })).toBe(weight({}) - publicFile("favicon.png").byteLength + big.byteLength);
	});

	test("a page without a canonical link (a 404 page) is not one of the pages, and the sitemap need not list it", () => {
		expect(seo({ "404.html": page("") })).toEqual([]);
	});

	test("robots.txt: missing, without the group for every crawler, shutting the site, or not naming the sitemap", () => {
		expect(seo({ "robots.txt": null })).toEqual(["robots.txt is missing (public/robots.txt): crawlers find no sitemap"]);
		expect(seo({ "robots.txt": "User-agent: Googlebot\nAllow: /\nSitemap: https://ledgermath.com/sitemap.xml\n" })).toEqual(['robots.txt has no "User-agent: *" group']);
		expect(seo({ "robots.txt": `${ROBOTS}User-agent: *\nDisallow: /\n` })).toEqual(["robots.txt disallows the whole site"]);
		expect(seo({ "robots.txt": "User-agent: *\nAllow: /\nSitemap: https://pr-1.preview.ledgermath.com/sitemap.xml\n" })).toEqual([
			'robots.txt does not name the sitemap: no "Sitemap: https://ledgermath.com/sitemap.xml" line',
		]);
	});

	test("sitemap.xml: missing, malformed, a page left out, an address no page names, off the origin, or out of order", () => {
		expect(seo({ "sitemap.xml": null })).toEqual(["sitemap.xml is missing: the build writes it (scripts/sitemap.ts)"]);
		expect(seo({ "sitemap.xml": "<urlset/>" })).toEqual(['sitemap.xml does not start with <?xml version="1.0" encoding="UTF-8"?>']);
		expect(seo({ "sitemap.xml": sitemapXml(sitemapUrls(["/"]), null) })).toEqual(["sitemap.xml does not list https://ledgermath.com/regions, regions/index.html's canonical address"]);
		expect(seo({ "sitemap.xml": sitemapXml(sitemapUrls(["/", "/regions", "/gone"]), null) })).toEqual(["sitemap.xml lists https://ledgermath.com/gone, which no page names as its canonical address"]);
		expect(seo({ "sitemap.xml": sitemapXml(["https://ledgermath.com/", "https://pr-1.preview.ledgermath.com/regions", "https://ledgermath.com/regions"], null) })).toEqual([
			"sitemap.xml lists https://ledgermath.com/regions after https://pr-1.preview.ledgermath.com/regions: not sorted, once each",
			"sitemap.xml lists https://pr-1.preview.ledgermath.com/regions, not an address on https://ledgermath.com",
		]);
		expect(seo({ "sitemap.xml": sitemapXml(["https://ledgermath.com/regions", "https://ledgermath.com/"], null) })).toEqual([
			"sitemap.xml lists https://ledgermath.com/ after https://ledgermath.com/regions: not sorted, once each",
		]);
		expect(seo({ "sitemap.xml": sitemapXml(["https://ledgermath.com/", "https://ledgermath.com/", "https://ledgermath.com/regions"], null) })).toEqual([
			"sitemap.xml lists https://ledgermath.com/ after https://ledgermath.com/: not sorted, once each",
		]);
	});

	test("two pages naming one canonical address, or a page naming two", () => {
		expect(seo({ "regions/index.html": seoPage("/") })).toEqual(
			expect.arrayContaining([expect.stringMatching(/^(index|regions\/index)\.html and (index|regions\/index)\.html both name https:\/\/ledgermath\.com\/ as their canonical address$/)]),
		);
		expect(seo({ "regions/index.html": seoPage("/regions", '<link rel="canonical" href="https://ledgermath.com/regions/">') })).toContain("regions/index.html has 2 canonical links, not 1");
	});

	test("the icons: a page naming another set, a file the site lacks or at another size, favicon.ico missing or without 16 and 32 pixels", () => {
		const fewer = '<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any">';
		expect(seo({ "regions/index.html": seoPage("/regions", "", fewer) })).toEqual([
			`regions/index.html names the icons ["icon","/favicon.svg","image/svg+xml","any"], not src/seo.ts's ICONS: ["apple-touch-icon","/apple-touch-icon.png",null,"180x180"], ["icon","/favicon.png","image/png","96x96"], ["icon","/favicon.svg","image/svg+xml","any"]`,
		]);
		expect(seo({ "regions/index.html": seoPage("/regions", '<link rel="icon" href="data:,">') })[0]).toStartWith("regions/index.html names the icons");
		// The home page's structured data names it as the logo, so that says so too.
		expect(seo({ "favicon.png": null })).toEqual(["index.html's structured data names https://ledgermath.com/favicon.png (logo), which the site lacks", "the site lacks /favicon.png, an icon every page names"]);
		expect(seo({ "favicon.png": publicFile("apple-touch-icon.png") })).toEqual(["/favicon.png is 180x180, not 96x96, as the pages say"]);
		expect(seo({ "apple-touch-icon.png": "not a png" })).toEqual(["/apple-touch-icon.png is not a PNG image"]);
		expect(seo({ "favicon.svg": "<html></html>" })).toEqual(["/favicon.svg is not an SVG image with its xmlns and viewBox"]);
		expect(seo({ "favicon.ico": null })).toEqual(["the site lacks /favicon.ico, which browsers and crawlers ask for whatever a page names"]);
		expect(seo({ "favicon.ico": publicFile("favicon.png") })).toEqual(["/favicon.ico is not an ICO file"]);
		// Build a valid 1-entry 48x48 BMP-payload ICO so the size check (not header truncation) fires.
		const dib48 = new Uint8Array(40);
		const dibView = new DataView(dib48.buffer);
		dibView.setUint32(0, 40, true);
		dibView.setInt32(4, 48, true);
		dibView.setInt32(8, 96, true);
		const only48 = new Uint8Array(6 + 16 + dib48.length);
		const icoView = new DataView(only48.buffer);
		icoView.setUint16(2, 1, true);
		icoView.setUint16(4, 1, true);
		only48[6] = 48;
		only48[7] = 48;
		icoView.setUint32(6 + 8, dib48.length, true);
		icoView.setUint32(6 + 12, 22, true);
		only48.set(dib48, 22);
		expect(seo({ "favicon.ico": only48 })).toEqual(["/favicon.ico holds images of 48 pixels, not 16 and 32"]);
	});

	test("the structured data: the home page's must describe the WebSite, the Organization and the Dataset, with exactly one block on / and none elsewhere", () => {
		expect(seo({ "index.html": seoPage("/") })).toEqual([
			"index.html has 0 structured data blocks (application/ld+json), not 1",
			"index.html has no structured data (application/ld+json) describing its WebSite, Organization, Dataset",
		]);
		expect(seo({ "index.html": seoPage("/", LD + LD) })).toEqual(["index.html has 2 structured data blocks (application/ld+json), not 1"]);
		expect(seo({ "index.html": seoPage("/", ld({ "@context": "https://schema.org", "@type": "WebSite", url: "https://ledgermath.com/" })) })).toEqual([
			"index.html has no structured data (application/ld+json) describing its Organization, Dataset",
		]);
		expect(seo({ "regions/index.html": seoPage("/regions", LD) })).toEqual([
			"regions/index.html has 1 structured data block(s) (application/ld+json); only index.html should carry one",
		]);
	});

	test("the structured data: one that does not parse, is not schema.org's, holds a < unescaped, or names an address the site lacks or does not allow", () => {
		const on = (extra: string) => seo({ "index.html": seoPage("/", extra) });
		expect(on(ld("{not json"))[0]).toStartWith("index.html has structured data (application/ld+json) that does not parse: ");
		expect(on(ld({ "@context": "http://schema.org", "@type": "WebPage" }))).toContain('index.html has structured data whose @context is not "https://schema.org"');
		expect(on(ld({ "@context": "https://schema.org", name: "a <b> c" }))).toContain(
			"index.html has a < in its structured data, which should be written \\u003c so that no </script> in a value can end the script",
		);
		expect(on(ld({ "@context": "https://schema.org", logo: "https://ledgermath.com/logo.png", url: "https://ledgermath.com/regions" }))).toContain(
			"index.html's structured data names https://ledgermath.com/logo.png (logo), which the site lacks",
		);
		expect(on(ld({ "@context": "https://schema.org", sameAs: ["https://github.com/smrdotgg/ledgermath", "https://example.com/"], license: "https://creativecommons.org/licenses/by/4.0/" }))).toContain(
			"index.html's structured data names https://example.com/ (sameAs): not the site, the data API, or one of src/seo.ts's STRUCTURED_DATA_LINKS_OUT",
		);
		// @id names a node, not a file: its fragment is never looked up.
		expect(
			on(
				ld({
					"@context": "https://schema.org",
					"@graph": [
						...HOME_STRUCTURED_DATA["@graph"],
						{ "@type": "Thing", "@id": "https://ledgermath.com/#nothing", contentUrl: "https://api.ledgermath.com/v1/anything.json" },
					],
				}),
			),
		).toEqual([]);
	});
});

describe("checkDocs", () => {
	const DOC =(md: string) => page(`<link rel="alternate" type="text/markdown" href="${md}">`, `<main><h1 id="glossary">Glossary</h1><p>The words.</p></main>`);
	const LLMS = "# LedgerMath\n\n> Benchmarks.\n\n## Machines, Methods, prices and the glossary\n\n- [Glossary](https://ledgermath.com/docs/glossary.md): The words.\n";
	/** A page's Markdown as the build serves it: as written, saying nothing of who wrote it. */
	const MD = (text: string) => text;
	/** A post's Markdown as the build serves it: ending with who wrote it. */
	const BY = (text: string) => `${text}\n---\n\nAuthorship: Written by hand, zero AI.\n`;

	test("passes a site whose llms.txt lists each documentation page, by its Markdown, which each names in its <head>", () => {
		expect(checkDocs(site({ "index.html": page(""), "llms.txt": LLMS, "docs/glossary/index.html": DOC("/docs/glossary.md"), "docs/glossary.md": MD("# Glossary\n\nThe words.\n") }))).toEqual([]);
	});

	test("a page for agents alone, marked (Markdown only): its Markdown and no HTML page; and no page's Markdown says who wrote it", () => {
		const llms = `${LLMS}\n## Start here\n\n- [Documentation](https://ledgermath.com/docs/index.md): Every page.\n- [From a question](https://ledgermath.com/docs/from-a-question.md): (Markdown only) How to answer.\n`;
		const base = {
			"index.html": page(""),
			"llms.txt": llms,
			"docs/glossary/index.html": DOC("/docs/glossary.md"),
			"docs/glossary.md": MD("# Glossary\n\nThe words.\n"),
			"docs/index.md": MD("# Documentation\n\nEvery page.\n\n## Start here\n\n- [From a question](/docs/from-a-question.md): (Markdown only) How to answer.\n"),
		};
		expect(checkDocs(site({ ...base, "docs/from-a-question.md": MD("# From a question\n\nHow to answer.\n") }))).toEqual([]);
		expect(checkOutput(site({ ...base, "docs/from-a-question.md": MD("# From a question\n\nHow to answer.\n") })).problems.filter((p) => p.includes("from-a-question"))).toEqual([]);
		expect(
			checkDocs(
				site({
					...base,
					"docs/glossary.md": BY("# Glossary\n\nThe words.\n"),
					"docs/from-a-question.md": MD("# From a question\n\nHow to answer.\n"),
					"docs/from-a-question/index.html": DOC("/docs/from-a-question.md"),
				}),
			),
		).toEqual([
			"docs/from-a-question/index.html is a documentation page llms.txt does not list",
			"docs/from-a-question/index.html is a page of the site, and llms.txt lists /docs/from-a-question.md as for agents alone, with no HTML",
			'docs/glossary.md ends with who wrote it ("Authorship: …"): only a blog post says that, not the documentation',
		]);
	});

	test("every Markdown file under docs/, listed or not: llms.txt lists it, and /docs/index.md lists each page for agents alone", () => {
		const base = { "index.html": page(""), "docs/glossary/index.html": DOC("/docs/glossary.md"), "docs/glossary.md": MD("# Glossary\n\nThe words.\n") };
		// A page for agents alone taken out of llms.txt: still found.
		expect(checkDocs(site({ ...base, "llms.txt": LLMS, "docs/from-a-question.md": "# From a question\n\nHow to answer.\n" }))).toEqual(["docs/from-a-question.md is documentation Markdown llms.txt does not list"]);
		const llms = `${LLMS}\n## Start here\n\n- [From a question](https://ledgermath.com/docs/from-a-question.md): (Markdown only) How to answer.\n`;
		// /docs/index.md that leaves it out.
		expect(checkDocs(site({ ...base, "llms.txt": llms, "docs/from-a-question.md": MD("# From a question\n\nHow to answer.\n"), "docs/index.md": MD("# Documentation\n\nEvery page.\n") }))).toEqual([
			"docs/index.md is documentation Markdown llms.txt does not list",
			"docs/index.md does not list /docs/from-a-question.md, a page for agents alone that llms.txt lists",
		]);
	});

	test("the blog's posts: llms.txt lists each, last, under Optional, by its Markdown, which ends with who wrote it and which its page names in its <head>", () => {
		const POST = (md: string) => page(`<link rel="alternate" type="text/markdown" href="${md}">`, `<main><h1 id="hello">Hello</h1><p class="doc-authorship">Written by hand, zero AI</p><p>Words.</p></main>`);
		const listed = `${LLMS}\n## Optional\n\n- [Hello](https://ledgermath.com/blog/hello.md): Words.\n`;
		const base = { "index.html": page(""), "docs/glossary/index.html": DOC("/docs/glossary.md"), "docs/glossary.md": MD("# Glossary\n\nThe words.\n"), "blog/index.html": page("", "<main><h1>Blog</h1></main>"), "blog/hello/index.html": POST("/blog/hello.md") };
		expect(checkDocs(site({ ...base, "llms.txt": listed, "blog/hello.md": BY("# Hello\n\nWords.\n") }))).toEqual([]);
		// Not listed, and its Markdown says nothing of who wrote it.
		expect(checkDocs(site({ ...base, "llms.txt": LLMS, "blog/hello.md": "# Hello\n\nWords.\n" }))).toEqual([
			"blog/hello.md is a blog post's Markdown llms.txt does not list",
			'blog/hello.md does not end with who wrote it (a rule, then "Authorship: …" as a paragraph of its own, src/blog/posts.ts)',
		]);
		// Listed among the documentation, and its page names another Markdown.
		const among = "# LedgerMath\n\n> Benchmarks.\n\n## Machines, Methods, prices and the glossary\n\n- [Hello](https://ledgermath.com/blog/hello.md): Words.\n- [Glossary](https://ledgermath.com/docs/glossary.md): The words.\n";
		expect(checkDocs(site({ ...base, "llms.txt": among, "blog/hello.md": BY("# Hello\n\nWords.\n"), "blog/hello/index.html": POST("/blog/other.md") }))).toEqual([
			'llms.txt lists https://ledgermath.com/blog/hello.md, a blog post, outside its last section, "## Optional"',
			"blog/hello/index.html names /blog/other.md in its <head>, not its own, /blog/hello.md",
		]);
		// llms.txt may link to no other part of the site.
		expect(checkDocs(site({ ...base, "llms.txt": `${listed}- [Home](https://ledgermath.com/index.md): The home page.\n`, "blog/hello.md": BY("# Hello\n\nWords.\n") }))).toContain(
			"llms.txt links to https://ledgermath.com/index.md, not a documentation page's or a blog post's Markdown on https://ledgermath.com",
		);
		// checkOutput reads the index and the post back, each holding its words, the index every post's title.
		const pages = blogPages(site({ ...base, "llms.txt": listed, "blog/hello.md": BY("# Hello\n\nWords.\n") }));
		expect(pages.map((p) => [p.path, p.file, p.markdown])).toEqual([
			["/blog", "blog/index.html", undefined],
			["/blog/hello", "blog/hello/index.html", "/blog/hello.md"],
		]);
		expect(pages[0]!.text).toContain("Hello");
		expect(pages[1]!.text.slice(-2)).toEqual(["Hello", "Words."]);
	});

	test("fails without llms.txt, on a page it does not list, on Markdown the site lacks, and on a page that names another's Markdown", () => {
		expect(checkDocs(site({ "index.html": page("") }))).toEqual(["llms.txt is missing"]);
		expect(
			checkDocs(
				site({
					"index.html": page(""),
					"llms.txt": LLMS,
					"docs/glossary/index.html": DOC("/docs/methods.md"),
					"docs/glossary.md": MD("# Glossary\n\nThe words.\n"),
					"docs/methods/index.html": DOC("/docs/methods.md"),
				}),
			),
		).toEqual(["docs/methods/index.html is a documentation page llms.txt does not list", "docs/glossary/index.html names /docs/methods.md in its <head>, not its own, /docs/glossary.md"]);
	});

	test("the pages it reads back hold the header's and footer's words, the title and the description", () => {
		const dir = site({ "index.html": page(""), "llms.txt": LLMS, "docs/glossary/index.html": DOC("/docs/glossary.md"), "docs/glossary.md": "# Glossary\n\nThe `words`, *each* defined.\n" });
		const result = checkOutput(dir);
		expect(result.problems.filter((p) => p.startsWith("docs/glossary/index.html does not hold"))).toContain('docs/glossary/index.html does not hold, in its body outside any script: "The words, each defined."');
		expect(result.problems).toContain('docs/glossary/index.html does not hold, in its body outside any script: "Numbers"');
	});
});

describe("bodyText", () => {
	test("no space for the tags of an element inside a line of text, a space for any other", () => {
		expect(bodyText("<body><p>(<code>getpid</code>, <a href=x><em>stat</em></a>)</p><p>Next</p></body>")).toBe(" (getpid, stat) Next ");
	});
});

describe("fails", () => {
	test("a link to another origin than the data API's, the source repository's above all", () => {
		expect(
			check({
				"index.html": page(
					"",
					`${BODY}<a href="https://github.com/smrdotgg/ledgermath">source</a><a href="https://ledgermath.com/docs/">docs</a><a href="//cdn.example.com/">cdn</a><a href="mailto:a@example.com">mail</a><a href="https://api.ledgermath.com.example.com/">lookalike</a>`,
				),
			}),
		).toEqual([
			"index.html links outside the site, the data API and the repository's files: https://github.com/smrdotgg/ledgermath",
			"index.html links outside the site, the data API and the repository's files: https://ledgermath.com/docs/",
			"index.html links outside the site, the data API and the repository's files: //cdn.example.com/",
			"index.html links outside the site, the data API and the repository's files: mailto:a@example.com",
			"index.html links outside the site, the data API and the repository's files: https://api.ledgermath.com.example.com/",
		]);
	});

	test("a link to a page or file the site lacks, or to an id its page lacks", () => {
		expect(
			check({
				"index.html": page("", `${BODY}<a href="/docs/">docs</a><a href="/docs/benchmarks/mutex">mutex</a><a href="#numbers">numbers</a><a href="/#numbers">numbers</a>`),
			}),
		).toEqual([
			"index.html links to /docs/, which the site lacks",
			"index.html links to /docs/benchmarks/mutex, which the site lacks",
			"index.html links to #numbers, an id it lacks",
			'index.html links to /#numbers, whose page has no id "numbers"',
		]);
	});

	test("a link inside the site that is not a page change and has no target: to a file that is not a page, to a place on its own page", () => {
		expect(
			check(
				{
					// target="" is no target to the router, which reads the property; so is rel="noopener".
					"index.html": page("", `${BODY}<a href="/notices.txt">notices</a><a href="#top" target="">top</a><a href="/#top" rel="noopener">top</a><a href="/old.html">old</a>`),
					"docs/index.html": page("", `<main><h1 id="intro">Docs</h1><a href="/docs/#intro">intro</a><a href="#intro">intro</a></main>`),
					"notices.txt": "notices",
					"old.html": page(""),
				},
				[...PAGES, { file: "docs/index.html", text: ["Docs"] }],
			)
				.map((problem) => problem.replace(/, without target.*/, ", without target"))
				.sort(),
		).toEqual(
			[
				`${join("docs", "index.html")} links to /docs/#intro, a place on its own page, without target`,
				`${join("docs", "index.html")} links to #intro, a place on its own page, without target`,
				"index.html links to /notices.txt, which is not one of the site's pages (src/pages.text.ts and the documentation's), without target",
				"index.html links to #top, a place on its own page, without target",
				"index.html links to /#top, a place on its own page, without target",
				"index.html links to /old.html, which is not one of the site's pages (src/pages.text.ts and the documentation's), without target",
			].sort(),
		);
	});

	test("a link whose fragment does not decode, which the router would throw on, is refused rather than read", () => {
		expect(
			check(
				{
					"index.html": page("", `${BODY}<a href="#%" target="_self">top</a><a href="/docs/#%zz">intro</a>`),
					"docs/index.html": page("", `<main><h1 id="intro">Docs</h1></main>`),
				},
				[...PAGES, { file: "docs/index.html", text: ["Docs"] }],
			).map((problem) => problem.replace(/ \(a % .*/, "")),
		).toEqual(["index.html links to #%, whose fragment does not decode", "index.html links to /docs/#%zz, whose fragment does not decode"]);
	});

	test("a page loading more JavaScript than its budget", async () => {
		const { SCRIPT_BUDGET_BYTES } = await import("./check-output");
		// Random letters gzip to about three quarters of their length: well over the budget.
		const letters = Array.from(crypto.getRandomValues(new Uint8Array(SCRIPT_BUDGET_BYTES * 2)), (n) => String.fromCharCode(97 + (n % 26))).join("");
		expect(check({ "index.html": page(`<script type="module" src="/app.js"></script>`), "app.js": `const s="${letters}";` })).toEqual([
			expect.stringMatching(new RegExp(`^index\\.html loads \\d+ bytes of JavaScript, compressed: over the budget of ${SCRIPT_BUDGET_BYTES}$`)),
		]);
	});

	test("a page of PAGES that is missing, or misses its words", () => {
		expect(check({ "index.html": page("") }, [...PAGES, { file: "docs/index.html", text: ["Docs"] }])).toEqual(["docs/index.html is missing"]);
	});

	test("a page heavier than the budget, with what it loads", async () => {
		const { BUDGET_BYTES } = await import("./check-output");
		// Random bytes in a binary file: counted as they are.
		const heavy = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString("latin1").repeat(Math.ceil(BUDGET_BYTES / 60_000) + 1);
		expect(check({ "index.html": page(`<link rel="preload" href="/f.woff2" as="font">`), "f.woff2": heavy })[0]).toMatch(
			new RegExp(`^index\\.html weighs \\d+ bytes with what it loads, compressed: over the budget of ${BUDGET_BYTES}$`),
		);
	});

	test("when the text is only inside a script", () => {
		expect(
			check({ "index.html": page(`<script>document.body.innerHTML="<h1>LedgerMath</h1><p>The site is on its way.</p>"</script>`, "") }),
		).toEqual([
			'index.html does not hold, in its body outside any script: "LedgerMath"',
			'index.html does not hold, in its body outside any script: "The site is on its way."',
		]);
	});

	test("when a CSS file is missing", () => {
		expect(check({ "index.html": page(`<link rel="stylesheet" href="/assets/app.css">`) })).toEqual([
			"index.html refers to /assets/app.css, which the site lacks",
		]);
	});

	test("when an import is missing", () => {
		expect(
			check({
				"index.html": page(`<script type="module" src="/assets/app.js"></script>`),
				"assets/app.js": 'import { a } from "./chunk.js"; import("./lazy.js");',
				"assets/chunk.js": "export const a = 1;",
			}),
		).toEqual([join("assets", "app.js") + " refers to ./lazy.js, which the site lacks"]);
	});

	test("when the page loads from another origin", () => {
		expect(check({ "index.html": page(`<script src="https://cdn.example.com/x.js"></script>`) })).toEqual([
			"index.html loads from another origin: https://cdn.example.com/x.js",
		]);
	});

	test("when there is no index.html", () => {
		expect(check({ "about.html": page("") })).toEqual(["index.html is missing"]);
	});

	test("when a <style> block or a style attribute refers to a missing file", () => {
		expect(
			check({
				"index.html": page(
					"<style>body{background-image:url(/missing.png)}</style>",
					`${BODY}<div style="background-image: url(&quot;/also-missing.png&quot;)"></div>`,
				),
			}),
		).toEqual([
			"index.html refers to /missing.png, which the site lacks",
			'index.html refers to /also-missing.png, which the site lacks',
		]);
	});

	test("when a srcset candidate beside a data: URL is missing", () => {
		expect(check({ "index.html": page("", `${BODY}<img src="${PIXEL}" srcset="${PIXEL} 1x, /big.png 2x" alt="">`) })).toEqual([
			"index.html refers to /big.png, which the site lacks",
		]);
	});
});
