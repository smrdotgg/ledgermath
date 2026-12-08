/**
 * Checks a built site:
 *
 *  - each page exists and holds each of its fixed words in its body, outside any script or style
 *    (so it reads with JavaScript off, which proves the prerender): the pages of src/pages.text.ts,
 *    the operation pages (op/<benchmark>/index.html, src/pages.text.ts's opPage), the showdowns
 *    (compare/index.html and compare/<slug>/index.html, src/pages.text.ts's COMPARE_PAGES), the machine pages
 *    (machines/index.html and machines/<type>/index.html, src/pages.text.ts's MACHINES and machinePage), the findings
 *    (findings/index.html, FINDINGS), the scratchpad (math/index.html, MATH), the Run inspector
 *    (runs/index.html, src/pages.text.ts's RUNS; a link to a Run's address, /runs/<id>, goes to it, as the host serves it), and the documentation's, read back from the site's llms.txt (scripts/site-pages.ts), whose
 *    fixed words are the header's and footer's, their title and their description;
 *  - the documentation hangs together (checkDocs): llms.txt lists every documentation page and
 *    nothing else, each by its Markdown, which the site has beside the page and whose title is the
 *    page's, and each page names that Markdown in its <head>;
 *  - no HTML, CSS or JavaScript file in DIR refers to a file DIR lacks, or loads anything from
 *    another origin;
 *  - the social-share tags (scripts/share.ts, socialProblems): a page that has any names all of
 *    og:image, og:image:secure_url and twitter:image, each exactly <ORIGIN>/assets/og-<VERSION>.png,
 *    ORIGIN the origin the site will be served at (LEDGERMATH_SITE_ORIGIN, else
 *    https://ledgermath.com) and VERSION og.png's content's version, so that a crawler that kept
 *    an older image fetches the new one; that file is in the site, a copy of og.png; and og:url
 *    names a page on ORIGIN. A social-share image is named, not loaded: it weighs nothing in a
 *    first load;
 *  - every link a reader follows (href on <a> and <area>) goes inside the built site, to a file
 *    it has (and, with a fragment, to an id that file has); or under the data API
 *    (https://api.ledgermath.com/); or under the repository's files on GitHub (REPOSITORY_FILES:
 *    …/blob/main/ and …/tree/main/), to a file or directory the repository has; or is, character
 *    for character, one of the links out that src/pages.text.ts names (OUTSIDE_LINKS): nowhere
 *    else, so no link is dead and none leaves the site unnamed;
 *  - every link inside the site that is not a page change carries a target with a value (or
 *    download, or rel="external"), which is what the router reads to leave a link to the browser
 *    (src/app.tsx, ADR-0036; target="" leaves it to the router): a link to a file that is
 *    not a page (third-party-notices.txt, a page's Markdown), and a link to a place on its own
 *    page (#numbers on index.html, /#numbers there too). Without it the router would take the file
 *    for a page, and take the browser's in-page jump, which moves the keyboard focus, for a page
 *    change;
 *  - the weights, text files weighed gzipped at level 9 as a host sends them, others as they are:
 *    each page, with everything its first load brings (stylesheets, fonts, images, the application's
 *    script and what it imports, and the chunk of a documentation page's body, which its <head>
 *    asks for), under BUDGET_BYTES; the JavaScript of the application (its script and what that
 *    imports, every page alike) under SCRIPT_BUDGET_BYTES; each documentation page's chunk under
 *    CHUNK_BUDGET_BYTES; and every chunk the application may load ahead (each import() of it,
 *    with what that imports), together, under AHEAD_BUDGET_BYTES;
 *  - the drawers pack (scripts/drawers-pack.ts), when the site has one: the one assets/drawers-*.json,
 *    named by the scripts that fetch it (/assets/drawers-<hash>.json) and by no page, so that no first
 *    load brings it; under DRAWERS_BUDGET_BYTES compressed. A script that names a pack the site
 *    lacks, or a pack no script names, is a problem;
 *  - what the site tells crawlers and browsers' tabs (checkSeo): robots.txt lets every crawler in
 *    and names the sitemap; sitemap.xml (scripts/sitemap.ts) lists, sorted, once each, exactly the
 *    addresses the pages' canonical links name, each with a day or no <lastmod>; every page names
 *    the icons of src/seo.ts (ICONS) and no other, each file in the site at the size it says, and
 *    favicon.ico is there with 16 and 32 pixel images; each <script type="application/ld+json">
 *    parses, is schema.org's, has no < left unescaped, and names only files the site has, the data
 *    API and src/seo.ts's STRUCTURED_DATA_LINKS_OUT; the home page's describes the WebSite, the
 *    Organization and the Dataset;
 *  - the window packs (scripts/window-packs.ts): each assets/window-<window>-<page>-<hash>.json a
 *    page's figures in a window other than the one the build rendered, named by the scripts of the
 *    pages that fetch it when the reader picks that window (/assets/window-…json) and by no page, so
 *    that no first load brings one; each under WINDOW_PACK_BUDGET_BYTES compressed. A script that
 *    names a pack the site lacks, or a pack no script names, is a problem.
 *
 *     bun scripts/check-output.ts [DIR]     (DIR defaults to dist/client)
 *
 * Give it the LEDGERMATH_SITE_ORIGIN the build was given, if any.
 *
 * References read:
 * - HTML: src, href, srcset, imagesrcset, poster and xlink:href on any element
 *   (comments skipped); url() in <style> blocks and style attributes; the
 *   JavaScript rules below in inline <script> blocks. A <link> whose rel is
 *   alternate, describedby or apple-touch-icon names a file the site must have,
 *   which no browser loads with the page, so it is not weighed; a rel="icon" is
 *   weighed, each of them, as both fonts are.
 * - CSS: url() and @import.
 * - JavaScript: import, export ... from, and import() of a quoted path (a
 *   template literal with nothing in it to fill counts as quoted).
 * A path starting with / is resolved against DIR, any other against the
 * referring file's directory; a query or fragment is dropped and %-escapes are
 * decoded. Fragment-only loads and data:, about:, mailto: and tel: URLs are
 * self-contained and skipped as loads; as links, a fragment must name an id of
 * its page and any other scheme is outside the site.
 *
 * Not read: other file types (SVG, JSON, web manifests), image-set() with bare
 * strings, URLs JavaScript builds at run time, and whether the HTML renders as
 * it reads (text inside a <template>, say, passes).
 *
 * Exit 0 when there is no problem, 1 when there is, 2 when LEDGERMATH_SITE_ORIGIN is not an https origin.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { RUN_PAGE, RUN_PAGE_ADDRESS } from "../../infra/site/site-functions";
import { API_ORIGIN, COMPARE_PAGES, FINDINGS, MATH, OG_IMAGE_PATH, OUTSIDE_LINKS, PAGES, REPOSITORY_FILES, RUNS } from "../src/pages.text";
import { ICONS, LEGACY_ICON, STRUCTURED_DATA_LINKS_OUT } from "../src/seo";
import { authorshipOf, BLOG_SECTION, pageFile, readLlmsTxt, SITE_ORIGIN } from "./docs";
import { assetVersion, ogImagePath, ogImageUrl, servedOrigin } from "./share";
import { readSitemap, ROBOTS_FILE, SITEMAP_FILE, SITEMAP_LIMIT, SITEMAP_URL } from "./sitemap";
import { blogPages, docsPages, LLMS_TXT, machinePages, opPages } from "./site-pages";
import { WINDOW_PACK } from "./window-packs";

export { API_ORIGIN };

export type Weight = { file: string; bytes: number; script: number };
export type Result = {
	problems: string[];
	checked: number;
	weights: Weight[];
	application: number;
	chunks: { file: string; bytes: number }[];
	ahead: number;
	drawers: { file: string; raw: number; bytes: number } | null;
	/** The window packs: how many, their weight together (raw and compressed), and the heaviest's. */
	windowPacks?: { count: number; raw: number; bytes: number; largest: { file: string; bytes: number } | null };
	socialImage?: string | null;
};

/** The repository's checkout, which a link to its files on GitHub must name a file of. */
const REPOSITORY = resolve(import.meta.dir, "..", "..");

/**
 * The most a page's first load may weigh, compressed as a host sends it: the page and everything
 * it loads to show itself and be taken over by the application. Measured in November 2026: about
 * 119 KB for the home page and up to 159 KB for a documentation page (its own chunk, the HTML of
 * its body again, among it), the check counting both fonts where a browser fetches one.
 * 222,576 bytes on 4 December 2026 (557 Series); raised to 500,000 for comfortable headroom as
 * operation pages grow. 504,131 bytes on 8 December 2026 (findings/index.html with 497 findings
 * across 650 Series of 2,102 published Series; next heaviest op/s3_throughput/index.html at
 * 388,563); raised to 1,000,000 for headroom across the v2 fleet and upcoming machines.
 */
export const BUDGET_BYTES = 1_000_000;
/**
 * The most JavaScript the application may be, compressed as a host sends it: its script and what
 * that imports, which every page loads alike, and which never holds up the first paint (a module
 * script runs once the HTML is parsed, and hydration waits for the paint). It holds Solid, its
 * router, the home page with its figures, and the documentation's layout with every page's
 * title and description; not the documentation's bodies, which are chunks of their own (below).
 * About 45,000 bytes before the documentation, 54,900 with it (November 2026), 58,866 on
 * 4 December 2026; raised to 90,000. 66,039 bytes on 8 December 2026; raised to 120,000 for
 * comfortable headroom.
 */
export const SCRIPT_BUDGET_BYTES = 120_000;
/**
 * The most one lazy page chunk may weigh, compressed. The largest, assets/regions-*.js, reached
 * 36,682 bytes on 4 December 2026; raised to 100,000 for comfortable headroom as region and
 * operation chunks grow. Reached 99,857 bytes on 8 December 2026 (assets/findings-page-*.js with
 * 497 findings across 650 Series of 2,102 published Series); raised to 250,000 for headroom
 * across the v2 fleet.
 */
export const CHUNK_BUDGET_BYTES = 250_000;
/**
 * The most the application may load ahead, every chunk together: what a reader's browser fetches
 * at most once a page has loaded (src/app.tsx's eagerPreload; it skips a reader who asks to save
 * data). 171,000 bytes for 28 docs pages in November 2026; 298,600 bytes in December 2026 for 38
 * docs pages (247,800) plus the lazy home, regions and Inspector chunks (50,800). 411,500 bytes on
 * 3 December 2026 with the 24 operation pages (/op/<benchmark>): each its own chunk of its Series
 * (650 to 20,400 bytes; http_get's 250 Series and s3_throughput's 240 the largest) and one chunk of
 * their component (11,300). A browser never fetches all of them: the router loads a chunk ahead only
 * for a link on the page, and only drawers and the operation pages themselves link to these.
 * 446,300 bytes on 3 December 2026 with the showdowns (/compare and its four pages: 2,300 to 7,000
 * bytes each, and their component), which left too little room for a day's new Series: raised to
 * 470,000. 448,500 bytes the same day once merged with the drawers pack's pages, the working sets'
 * badges and the charts' notes: raised to 490,000, for the room a day's new Series takes.
 * 470,100 bytes on 3 December 2026 with /findings (454,100 without it): its chunk of 94 findings'
 * cards, 15,200 bytes, which grows with the findings, not with time. 485,300 bytes the same day
 * with the machine pages instead (/machines and a profile for each of 8 machine types: 1,700 to
 * 4,800 bytes each, and their component). 507,700 bytes with both, merged the same day: raised to
 * 550,000. 518,200 bytes on 3 December 2026 with /math (507,700 without it): its chunk of the
 * catalog and the scratchpad, 9,900 bytes, and a chunk of the figure helpers it shares with the
 * other pages, which grows with neither the Series nor time. 523,500 bytes the same day with the
 * Run inspector instead (/runs: its chunk and the newest Run of each benchmark, about 15,800
 * bytes): raised to 565,000. 534,100 bytes on 3 December 2026 with both merged (93 chunks):
 * raised to 575,000, about 40,000 bytes of room for the Series a day adds. 574,673 bytes on
 * 3 December 2026 on the live tree once /regions' views (#148) and the histograms' range (#149)
 * were merged: raised to 600,000. 588,114 bytes on 3 December 2026 once the six newly scheduled
 * timetable rows landed (551 Series): raised to 650,000. 608,796 bytes across 97 chunks on
 * 4 December 2026 (557 Series); raised to 1,500,000 so normal data growth stops tripping deploys.
 * 1,006,375 bytes across 115 chunks on 8 December 2026 (2,102 Series, 497 findings); raised to
 * 2,500,000 for headroom across the expanded v2 fleet and upcoming machines.
 */
export const AHEAD_BUDGET_BYTES = 2_500_000;
/**
 * The most the drawers pack may weigh, compressed: what `/` and `/regions` fetch once they have
 * loaded, for every drawer at once. 237,700 bytes (1,446,000 raw) for 382 Series on 3 December
 * 2026, mostly the pools' histograms and the newest Runs' links; it grows with the cells of the
 * timetable and of the region matrices, not with time (each Method keeps its newest 12 Runs).
 * 406,009 bytes on 3 December 2026 once the six newly scheduled timetable rows landed across the
 * live Series: raised to 500,000. 507,598 bytes (3,197,382 raw) for 557 Series on 4 December 2026
 * once the aged S3 and m6id EBS Series populated; raised to 1,500,000. 1,254,622 bytes
 * (18,886,341 raw) for 744 drawer Series on 8 December 2026 (2,102 Series total); raised to
 * 2,500,000 for headroom across the expanded v2 fleet and upcoming machines.
 */
export const DRAWERS_BUDGET_BYTES = 2_500_000;
/**
 * The most one window pack may weigh, compressed: what a page fetches when the reader picks
 * another window. Largest reached 51,693 bytes on 8 December 2026
 * (assets/window-365d-op-s3_throughput-*.json across 208 packs, 1,910,647 bytes compressed /
 * 12,873,705 raw together); raised from 100,000 to 200,000 for headroom.
 */
export const WINDOW_PACK_BUDGET_BYTES = 200_000;
/** The drawers pack's place, as the scripts that fetch it name it. */
const DRAWERS_PACK = /\/(assets\/drawers-[0-9a-f]{12}\.json)\b/g;

/**
 * A reference found in a file; `link` when a reader follows it rather than the page loading it,
 * and `browser` when the link carries what makes the router leave it to the browser; `ahead` when
 * it is an import() the application makes later, if at all; `named` when the file is named but
 * never loaded (a <link rel="alternate">).
 */
type Reference = { url: string; link: boolean; browser?: boolean; newTab?: boolean; ahead?: boolean; named?: boolean; selfOrigin?: boolean };

const SELF_CONTAINED = /^(data|about|mailto|tel):/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const REFERENCE_ATTRIBUTES = new Set(["src", "href", "poster", "xlink:href"]);
const SRCSET_ATTRIBUTES = new Set(["srcset", "imagesrcset"]);
const LINK_ELEMENTS = new Set(["a", "area"]);
const TEXT_FILES = /\.(html|css|js|mjs|json|svg|txt|xml)$/i;

function files(at: string): string[] {
	return readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
		const path = join(at, entry.name);
		return entry.isDirectory() ? files(path) : [path];
	});
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decodes the character references an attribute value or text is likely to hold. */
export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
		if (name[0] === "#") {
			const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
}

/** The URLs of a srcset, as the HTML standard splits it: a URL may hold commas (a data: URL does), descriptors may not. */
function srcsetUrls(value: string): string[] {
	const urls: string[] = [];
	let at = 0;
	while (at < value.length) {
		while (at < value.length && /[\s,]/.test(value[at] ?? "")) at++;
		if (at >= value.length) break;
		let end = at;
		while (end < value.length && !/\s/.test(value[end] ?? "")) end++;
		let url = value.slice(at, end);
		at = end;
		if (url.endsWith(",")) {
			url = url.replace(/,+$/, "");
		} else {
			let depth = 0;
			while (at < value.length && (value[at] !== "," || depth > 0)) {
				if (value[at] === "(") depth++;
				else if (value[at] === ")") depth = Math.max(0, depth - 1);
				at++;
			}
		}
		if (url) urls.push(url);
	}
	return urls;
}

function all(text: string, pattern: RegExp): string[] {
	return [...text.matchAll(pattern)].map((match) => match.slice(1).find((group) => group !== undefined) ?? "");
}

function cssReferences(css: string): string[] {
	const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
	return [
		...all(text, /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi),
		...all(text, /@import\s+(?:"([^"]*)"|'([^']*)')/gi),
	];
}

/** A script's references: its static imports, and each import() of a quoted path (`ahead`). */
function jsReferences(js: string): Reference[] {
	return [
		...all(js, /\bimport\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`$\\]+)`)\s*\)/g).map((url) => ({ url, link: false, ahead: true })),
		...all(js, /\b(?:import|export)\b[^"';`]*?\bfrom\s*(?:"([^"]+)"|'([^']+)')/g).map((url) => ({ url, link: false })),
		...all(js, /\bimport\s*(?:"([^"]+)"|'([^']+)')/g).map((url) => ({ url, link: false })),
	];
}

/** Each tag of HTML outside comments, scripts and styles, with its element and attributes; and the references in its scripts and styles. */
function htmlTags(html: string): { tags: { element: string; attributes: [string, string][] }[]; inline: Reference[] } {
	const inline: Reference[] = [];
	let text = html.replace(/<!--[\s\S]*?-->/g, "");
	text = text.replace(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi, (_, attributes: string, body: string) => {
		inline.push(...jsReferences(body));
		return `<script${attributes}>`;
	});
	text = text.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_, body: string) => {
		inline.push(...cssReferences(body).map((url) => ({ url, link: false })));
		return "";
	});
	const tags = [...text.matchAll(/<([a-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)].map((tag) => ({
		element: (tag[1] ?? "").toLowerCase(),
		attributes: [...(tag[2] ?? "").matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)].map(
			(attribute): [string, string] => [(attribute[1] ?? "").toLowerCase(), decodeEntities(attribute[2] ?? attribute[3] ?? attribute[4] ?? "")],
		),
	}));
	return { tags, inline };
}

function htmlReferences(html: string): Reference[] {
	const { tags, inline } = htmlTags(html);
	const found: Reference[] = [...inline];
	for (const { element, attributes } of tags) {
		// As the router reads an anchor: a target with a value (target="" is none), download, or rel="external".
		const browser = attributes.some(
			([name, value]) => (name === "target" && value !== "") || name === "download" || (name === "rel" && value.split(/\s+/).includes("external")),
		);
		const newTab =
			attributes.some(([name, value]) => name === "target" && value === "_blank") &&
			attributes.some(([name, value]) => name === "rel" && value.split(/\s+/).includes("noopener"));
		// A page's Markdown, the llms.txt that covers it, or its canonical address: named for agents or crawlers, loaded by no browser.
		// And the apple-touch-icon, which iOS fetches only when a reader adds the site to the home screen.
		const canonical = element === "link" && attributes.some(([name, value]) => name === "rel" && value.split(/\s+/).includes("canonical"));
		const named =
			canonical ||
			(element === "link" &&
				attributes.some(([name, value]) => name === "rel" && value.split(/\s+/).some((rel) => rel === "alternate" || rel === "describedby" || rel === "apple-touch-icon")));
		for (const [name, value] of attributes) {
			if (REFERENCE_ATTRIBUTES.has(name)) {
				found.push(name === "href" && LINK_ELEMENTS.has(element) ? { url: value, link: true, browser, newTab } : { url: value, link: false, named, selfOrigin: canonical });
			} else if (SRCSET_ATTRIBUTES.has(name)) found.push(...srcsetUrls(value).map((url) => ({ url, link: false })));
			else if (name === "style") found.push(...cssReferences(value).map((url) => ({ url, link: false })));
		}
	}
	return found;
}

/** The social-share image tags, as a page names each: <meta property="og:image" content=…>, and so on. */
const SOCIAL_IMAGES = [
	["property", "og:image"],
	["property", "og:image:secure_url"],
	["name", "twitter:image"],
] as const;

/** Each social-share tag of an HTML page (og:url, and SOCIAL_IMAGES), with what it names: "" for no content. */
function socialTags(html: string): { tag: string; content: string }[] {
	const found: { tag: string; content: string }[] = [];
	for (const { element, attributes } of htmlTags(html).tags) {
		if (element !== "meta") continue;
		const tag = [["property", "og:url"] as const, ...SOCIAL_IMAGES].find(([key, value]) => attributes.some(([name, given]) => name === key && given === value))?.[1];
		if (tag) found.push({ tag, content: attributes.find(([name]) => name === "content")?.[1] ?? "" });
	}
	return found;
}

/**
 * What is wrong with the social-share tags of the HTML page NAME holds, in the site at DIR served
 * at ORIGIN: none when it has none. A page that has any names every SOCIAL_IMAGES tag, each exactly
 * IMAGE (ORIGIN/assets/og-<og.png's version>.png; null when the site has no og.png), and an og:url
 * on ORIGIN. Exact, not resolved: a crawler takes the address as it is, so a relative address, a
 * fragment, a query or another name is a problem, though a browser would find the file.
 */
export function socialProblems(name: string, html: string, origin: string, image: string | null): string[] {
	const tags = socialTags(html);
	if (tags.length === 0) return [];
	const problems: string[] = [];
	for (const { tag, content } of tags) {
		if (tag === "og:url") {
			if (!content.startsWith(`${origin}/`)) problems.push(`${name} names its og:url ${JSON.stringify(content)}, not a page on ${origin}, where the site is served`);
		} else if (image === null) {
			problems.push(`${name} names its ${tag} ${JSON.stringify(content)}, but the site lacks og.png, the social-share image`);
		} else if (content !== image) {
			problems.push(
				`${name} names its ${tag} ${JSON.stringify(content)}, not ${image}: the copy of og.png named for its content, on ${origin}, where the site is served, so that a crawler that kept an older image fetches this one`,
			);
		}
	}
	for (const [, tag] of SOCIAL_IMAGES) {
		const count = tags.filter((found) => found.tag === tag).length;
		if (count !== 1) problems.push(`${name} has ${count} ${tag} tags among its social-share tags, not 1`);
	}
	return problems;
}

/** The ids an HTML page's elements carry: what a link's fragment may name. */
export function htmlIds(html: string): Set<string> {
	const ids = new Set<string>();
	for (const { attributes } of htmlTags(html).tags) for (const [name, value] of attributes) if (name === "id") ids.add(value);
	return ids;
}

function references(path: string, text: string): Reference[] {
	switch (extname(path)) {
		case ".html":
			return htmlReferences(text);
		case ".css":
			return cssReferences(text).map((url) => ({ url, link: false }));
		case ".js":
		case ".mjs":
			return jsReferences(text);
		default:
			return [];
	}
}

/** The elements that sit inside a line of text, which a reader sees no space around: `code` in a sentence, a link. */
const INLINE = "a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|u|var";

/**
 * The text of an HTML page's body as a reader sees it with JavaScript off, near enough: every tag a
 * space, but those of an element inside a line of text (INLINE), which are nothing, so that
 * "(<code>getpid</code>, …" reads "(getpid, …".
 */
export function bodyText(html: string): string {
	return decodeEntities(
		html
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<head\b[\s\S]*?<\/head\s*>/i, " ")
			.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
			.replace(new RegExp(`</?(?:${INLINE})\\b[^>]*>`, "gi"), "")
			.replace(/<[^>]*>/g, " "),
	).replace(/\s+/g, " ");
}

/** The lines of TEXTS that HTML does not hold in its body outside any script or style; scripts/check-live.ts uses it too. */
export function missingText(html: string, texts: readonly string[]): string[] {
	const visible = bodyText(html);
	return texts.filter((text) => !visible.includes(text));
}

/** The file a reference names, resolved as the comment at the top says, or null when it names nothing (a bare query). */
function target(dir: string, from: string, reference: string): { file: string; fragment: string | null } | null {
	const [beforeFragment = "", ...rest] = reference.split("#");
	const fragment = rest.length > 0 ? rest.join("#") : null;
	const raw = beforeFragment.split("?")[0] ?? "";
	if (raw === "") return null;
	let bare = raw;
	try {
		bare = decodeURIComponent(raw);
	} catch {}
	// A Run's address is the Run inspector's page, as the host answers it (infra/site/site-functions.ts).
	const path = bare.startsWith("/") ? join(dir, new RegExp(RUN_PAGE_ADDRESS).test(bare) ? RUN_PAGE : bare) : resolve(dirname(from), bare);
	const file = existsSync(path) && statSync(path).isDirectory() ? join(path, "index.html") : path;
	return { file, fragment };
}

const gzipped = (bytes: Uint8Array) => Bun.gzipSync(new Uint8Array(bytes), { level: 9 }).byteLength;
const weightOf = (file: string) => {
	const content = readFileSync(file);
	return TEXT_FILES.test(file) ? gzipped(content) : content.byteLength;
};

/**
 * The files FROM loads (followed through stylesheets and scripts), each once: what a first load
 * brings (neither links, nor files only named, nor import()), or, with AHEAD, also what each
 * import() would bring.
 */
function loads(dir: string, from: string, ahead = false): string[] {
	const seen = new Set<string>();
	const visit = (file: string) => {
		if (seen.has(file) || !existsSync(file) || !file.startsWith(dir + sep)) return;
		seen.add(file);
		for (const reference of references(file, readFileSync(file, "utf8"))) {
			const url = reference.url.trim();
			if (reference.link || reference.named || (reference.ahead && !ahead)) continue;
			if (url === "" || url.startsWith("#") || SELF_CONTAINED.test(url) || SCHEME.test(url) || url.startsWith("//")) continue;
			const found = target(dir, file, url);
			if (found) visit(found.file);
		}
	};
	visit(from);
	return [...seen];
}

/** What PAGE's first load weighs, each file counted once; and of that, its JavaScript. */
function weigh(dir: string, page: string): { bytes: number; script: number } {
	let bytes = 0;
	let script = 0;
	for (const file of loads(dir, page)) {
		const weight = weightOf(file);
		bytes += weight;
		if (/\.m?js$/i.test(file)) script += weight;
	}
	return { bytes, script };
}

/** Whether HREF, a link under the repository's files on GitHub, names a file or directory the checkout has. */
function inRepository(href: string, repository: string): boolean {
	const prefix = REPOSITORY_FILES.find((p) => href.startsWith(p));
	if (!prefix) return false;
	const path = href.slice(prefix.length).split(/[?#]/)[0] ?? "";
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		return false;
	}
	const file = resolve(repository, decoded);
	return decoded !== "" && file.startsWith(repository + sep) && !relative(repository, file).split(sep).includes(".git") && existsSync(file);
}

/**
 * Checks the built site in DIR against PAGES' words and the links out (OUTSIDE, and the
 * repository's files in REPOSITORY's checkout); see the comment at the top. PAGES are, by default,
 * src/pages.text.ts's and the documentation's (scripts/site-pages.ts).
 */
export function checkOutput(
	root: string,
	pages?: readonly { file: string; text: readonly string[] }[],
	outside: readonly string[] = OUTSIDE_LINKS,
	repository: string = REPOSITORY,
	/** The origin the site will be served at, which its social-share tags name (scripts/share.ts). */
	origin: string = SITE_ORIGIN,
): Result {
	const dir = resolve(root);
	const problems: string[] = [];
	const weights: Result["weights"] = [];
	const empty = { checked: 0, weights, application: 0, chunks: [], ahead: 0, drawers: null };
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return { problems: [`${root} is not a directory (run \`bun run build\` first)`], ...empty };
	if (pages === undefined) {
		const docs = docsPages(dir);
		problems.push(...docs.problems);
		pages = [...PAGES, ...opPages(dir), ...COMPARE_PAGES, ...machinePages(dir), FINDINGS, MATH, RUNS, ...docs.pages, ...blogPages(dir)];
	}

	let application = 0;
	const pageScripts = new Set<string>();
	for (const page of pages) {
		const path = join(dir, page.file);
		if (!existsSync(path)) {
			problems.push(`${page.file} is missing`);
			continue;
		}
		for (const text of missingText(readFileSync(path, "utf8"), page.text)) {
			problems.push(`${page.file} does not hold, in its body outside any script: ${JSON.stringify(text)}`);
		}
		const { bytes } = weigh(dir, path);
		// The application: the page's module scripts, and what they import, the same on every page.
		const html = readFileSync(path, "utf8");
		const entries = [...html.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/gi)].map((m) => target(dir, path, decodeEntities(m[1]!))?.file).filter((file): file is string => !!file);
		const app = [...new Set(entries.flatMap((entry) => loads(dir, entry)))];
		for (const file of app) pageScripts.add(file);
		const script = app.reduce((sum, file) => sum + weightOf(file), 0);
		application = Math.max(application, script);
		weights.push({ file: page.file, bytes, script });
		if (bytes >= BUDGET_BYTES) problems.push(`${page.file} weighs ${bytes} bytes with what it loads, compressed: over the budget of ${BUDGET_BYTES}`);
		if (script >= SCRIPT_BUDGET_BYTES) problems.push(`${page.file} loads ${script} bytes of JavaScript, compressed: over the budget of ${SCRIPT_BUDGET_BYTES}`);
	}

	// What the application may load ahead: each import() it makes, with what that imports.
	const scripts = [...pageScripts];
	const aheadFiles = new Set(scripts.flatMap((file) => loads(dir, file, true)).filter((file) => !pageScripts.has(file)));
	const chunks = [...aheadFiles].sort().map((file) => ({ file: relative(dir, file), bytes: weightOf(file) }));
	const ahead = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0);
	for (const chunk of chunks) if (chunk.bytes >= CHUNK_BUDGET_BYTES) problems.push(`${chunk.file} weighs ${chunk.bytes} bytes, compressed: over the budget of ${CHUNK_BUDGET_BYTES} for a chunk`);
	if (ahead >= AHEAD_BUDGET_BYTES) problems.push(`the application may load ${ahead} bytes ahead, compressed (${chunks.length} chunks): over the budget of ${AHEAD_BUDGET_BYTES}`);

	const ids = new Map<string, Set<string>>();
	const idsOf = (file: string) => {
		let found = ids.get(file);
		if (!found) ids.set(file, (found = htmlIds(readFileSync(file, "utf8"))));
		return found;
	};

	// The pages the router renders: a link to any other file of the site must carry target.
	const pageFiles = new Set(pages.map((page) => join(dir, page.file)));
	const IN_PAGE = "a place on its own page, without target: the router would take the browser's jump, which moves the keyboard focus to the place, for a page change; give it target=\"_self\"";
	const NOT_A_PAGE = "which is not one of the site's pages (src/pages.text.ts and the documentation's), without target: the router would take it for a page; give it target=\"_self\"";
	// The router decodes a fragment (decodeURIComponent) when it scrolls to it, and throws on one that does not decode.
	const UNDECODABLE = "whose fragment does not decode (a % not followed by two hex digits): the router would throw on it";
	const decoded = (text: string): string | null => {
		try {
			return decodeURIComponent(text);
		} catch {
			return null;
		}
	};

	let checked = 0;
	// The social-share image every page names: og.png's copy named for its content (scripts/share.ts).
	const og = join(dir, OG_IMAGE_PATH.slice(1));
	const ogVersion = existsSync(og) ? assetVersion(readFileSync(og)) : null;
	const ogImage = ogVersion === null ? null : ogImageUrl(origin, ogVersion);
	let socialNamed = false;
	for (const path of files(dir)) {
		const name = relative(dir, path);
		const text = readFileSync(path, "utf8");
		if (extname(path) === ".html") {
			const social = socialProblems(name, text, origin, ogImage);
			problems.push(...social);
			if (social.length > 0 || socialTags(text).length > 0) socialNamed = true;
		}
		for (const { url, link, browser, newTab, selfOrigin } of references(path, text)) {
			let reference = url.trim();
			if (reference === "") continue;
			if (link) {
				checked += 1;
				if (reference.startsWith("#")) {
					if (extname(path) !== ".html") continue;
					const id = decoded(reference.slice(1));
					if (id === null) problems.push(`${name} links to ${reference}, ${UNDECODABLE}`);
					else if (!idsOf(path).has(id)) problems.push(`${name} links to ${reference}, an id it lacks`);
					else if (!browser) problems.push(`${name} links to ${reference}, ${IN_PAGE}`);
					continue;
				}
				if (SCHEME.test(reference) || reference.startsWith("//")) {
					let allowed = true;
					if (REPOSITORY_FILES.some((prefix) => reference.startsWith(prefix))) {
						if (!inRepository(reference, repository)) {
							problems.push(`${name} links to ${reference}, a file the repository lacks`);
							allowed = false;
						}
					} else if (!reference.startsWith(API_ORIGIN) && !outside.includes(reference)) {
						problems.push(`${name} links outside the site, the data API and the repository's files: ${reference}`);
						allowed = false;
					}
					if (allowed && extname(path) === ".html" && !SELF_CONTAINED.test(reference) && !newTab) {
						problems.push(`${name} links outside the site without target="_blank" and rel="noopener": ${reference}`);
					}
					continue;
				}
				const found = target(dir, path, reference);
				if (!found) continue; // "?query": the page itself
				if (!found.file.startsWith(dir + sep)) problems.push(`${name} links outside the site: ${reference}`);
				else if (!existsSync(found.file)) problems.push(`${name} links to ${reference}, which the site lacks`);
				else if (found.fragment && decoded(found.fragment) === null) problems.push(`${name} links to ${reference}, ${UNDECODABLE}`);
				else if (found.fragment && extname(found.file) === ".html" && !idsOf(found.file).has(decoded(found.fragment)!)) {
					problems.push(`${name} links to ${reference}, whose page has no id ${JSON.stringify(found.fragment)}`);
				} else if (browser || extname(path) !== ".html") {
					// left to the browser, or a link in a file the router never renders
				} else if (!pageFiles.has(found.file)) problems.push(`${name} links to ${reference}, ${NOT_A_PAGE}`);
				else if (found.file === path && found.fragment) problems.push(`${name} links to ${reference}, ${IN_PAGE}`);
				continue;
			}
			if (reference.startsWith("#") || SELF_CONTAINED.test(reference)) continue;
			// A canonical link names the page on ledgermath.com.
			if (selfOrigin && reference.startsWith(`${SITE_ORIGIN}/`)) {
				reference = reference.slice(SITE_ORIGIN.length);
			}
			if (SCHEME.test(reference) || reference.startsWith("//")) {
				problems.push(`${name} loads from another origin: ${reference}`);
				continue;
			}
			const found = target(dir, path, reference);
			if (!found) continue; // "?query": the referring file itself
			checked += 1;
			if (!found.file.startsWith(dir + sep)) problems.push(`${name} refers outside the site: ${reference}`);
			else if (!existsSync(found.file)) problems.push(`${name} refers to ${reference}, which the site lacks`);
		}
	}
	// The file the pages' social-share tags name: in the site, and a copy of og.png.
	if (socialNamed && ogVersion !== null) {
		const copy = ogImagePath(ogVersion).slice(1);
		const at = join(dir, copy);
		if (!existsSync(at)) problems.push(`the site lacks ${copy}, the social-share image its pages name (a copy of og.png)`);
		else if (assetVersion(readFileSync(at)) !== ogVersion) problems.push(`${copy} is not a copy of og.png: its content's version is ${assetVersion(readFileSync(at))}`);
	}
	// The drawers pack: named by scripts only, and the one the site has.
	const packs = files(dir).map((file) => relative(dir, file).split(sep).join("/")).filter((file) => /^assets\/drawers-[^/]*\.json$/.test(file))
		.sort(); // never the order readdir happens to give
	const named = new Set<string>();
	for (const path of files(dir)) {
		const text = /\.(m?js|html|css)$/.test(path) ? readFileSync(path, "utf8") : "";
		for (const m of text.matchAll(DRAWERS_PACK)) {
			if (path.endsWith(".html")) problems.push(`${relative(dir, path)} names the drawers pack ${m[1]}: only the scripts that fetch it once the page has loaded may, so that no first load brings it`);
			else named.add(m[1]!);
		}
	}
	for (const file of [...named].sort()) if (!packs.includes(file)) problems.push(`a script names the drawers pack /${file}, which the site lacks`);
	for (const file of packs) if (!named.has(file)) problems.push(`${file} is a drawers pack no script names`);
	if (packs.length > 1) problems.push(`the site has ${packs.length} drawers packs (${packs.join(", ")}), not one`);
	let drawers: Result["drawers"] = null;
	if (packs.length > 0) {
		const file = join(dir, packs[0]!);
		drawers = { file: packs[0]!, raw: statSync(file).size, bytes: weightOf(file) };
		if (drawers.bytes >= DRAWERS_BUDGET_BYTES) problems.push(`${drawers.file} weighs ${drawers.bytes} bytes, compressed: over the budget of ${DRAWERS_BUDGET_BYTES} for the drawers pack`);
	}
	// The window packs: each named by scripts only, and each one named there.
	const windowFiles = files(dir).map((file) => relative(dir, file).split(sep).join("/")).filter((file) => /^assets\/window-[^/]*\.json$/.test(file)).sort();
	const windowNamed = new Set<string>();
	for (const path of files(dir)) {
		const text = /\.(m?js|html|css)$/.test(path) ? readFileSync(path, "utf8") : "";
		for (const m of text.matchAll(WINDOW_PACK)) {
			if (path.endsWith(".html")) problems.push(`${relative(dir, path)} names the window pack ${m[1]}: only the scripts that fetch it when the reader picks its window may, so that no first load brings it`);
			else windowNamed.add(m[1]!);
		}
	}
	for (const file of [...windowNamed].sort()) if (!windowFiles.includes(file)) problems.push(`a script names the window pack /${file}, which the site lacks`);
	const windowPacks = { count: 0, raw: 0, bytes: 0, largest: null as { file: string; bytes: number } | null };
	for (const file of windowFiles) {
		if (!windowNamed.has(file)) problems.push(`${file} is a window pack no script names`);
		const bytes = weightOf(join(dir, file));
		windowPacks.count += 1;
		windowPacks.raw += statSync(join(dir, file)).size;
		windowPacks.bytes += bytes;
		if (!windowPacks.largest || bytes > windowPacks.largest.bytes) windowPacks.largest = { file, bytes };
		if (bytes >= WINDOW_PACK_BUDGET_BYTES) problems.push(`${file} weighs ${bytes} bytes, compressed: over the budget of ${WINDOW_PACK_BUDGET_BYTES} for a window pack`);
	}
	return { problems, checked, weights, application, chunks, ahead, drawers, windowPacks, socialImage: ogImage };
}

/**
 * The documentation hangs together: llms.txt lists every documentation page (each docs/…/index.html
 * of DIR) and nothing else, each by its Markdown, at the site's address; the site has that Markdown,
 * which starts with the page's title; and the page names it in <head> (a link rel="alternate" of
 * type text/markdown), as a host that answers Accept: text/markdown needs: a page without its
 * Markdown would answer such a request with 404 (infra/site/site-functions.ts; site/deploy/upload-aws.ts
 * refuses such a site). A page for agents
 * alone, which llms.txt marks "(Markdown only)", has its Markdown and no HTML; no page of the site
 * links to its address (checkOutput: a link to a file the site does not have), nor names it in the
 * list of pages; /docs/index.md lists it, by its Markdown. Every Markdown file under docs/ is listed
 * in llms.txt and says nothing of who wrote it (the documentation does not). The blog's posts too:
 * llms.txt lists each (under its last heading, BLOG_SECTION) by its Markdown, which the site has
 * beside the post (blog/<name>.md) and which ends with who wrote it, a paragraph of its own after a
 * rule; and each post names that Markdown in its <head>. One line per problem.
 */
export function checkDocs(root: string): string[] {
	const dir = resolve(root);
	const problems: string[] = [];
	const llms = join(dir, LLMS_TXT);
	if (!existsSync(llms)) return [`${LLMS_TXT} is missing`];
	const listed = readLlmsTxt(readFileSync(llms, "utf8"));
	if (listed.length === 0) problems.push(`${LLMS_TXT} lists no page`);
	const { pages, markdownOnly } = docsPages(dir);
	const htmlFiles = files(dir).map((file) => relative(dir, file).split(sep).join("/")).filter((file) => /^docs\/(.+\/)?index\.html$/.test(file));
	const known = new Set(pages.map((page) => page.file));
	for (const file of htmlFiles) if (!known.has(file)) problems.push(`${file} is a documentation page ${LLMS_TXT} does not list`);
	for (const { url } of listed) if (!/^\/(docs|blog)\//.test(url.slice(SITE_ORIGIN.length)) || !url.startsWith(`${SITE_ORIGIN}/`) || !url.endsWith(".md")) problems.push(`${LLMS_TXT} links to ${url}, not a documentation page's or a blog post's Markdown on ${SITE_ORIGIN}`);
	for (const page of markdownOnly) {
		const file = pageFile(page.path);
		if (existsSync(join(dir, file))) problems.push(`${file} is a page of the site, and ${LLMS_TXT} lists ${page.markdown} as for agents alone, with no HTML`);
	}
	// Every Markdown file of the documentation and the blog, listed or not: llms.txt lists it; a post's ends with who wrote it, a documentation page's does not.
	const listedFiles = new Set(listed.filter(({ url }) => url.startsWith(`${SITE_ORIGIN}/`)).map(({ url }) => url.slice(SITE_ORIGIN.length + 1)));
	const markdownFiles = files(dir)
		.map((file) => relative(dir, file).split(sep).join("/"))
		.filter((file) => /^(docs|blog)\/.+\.md$/.test(file))
		.sort();
	for (const file of markdownFiles) {
		const post = file.startsWith("blog/");
		if (!listedFiles.has(file)) problems.push(`${file} is ${post ? "a blog post's" : "documentation"} Markdown ${LLMS_TXT} does not list`);
		const rawMarkdown = readFileSync(join(dir, file), "utf8");
		const authorship = authorshipOf(rawMarkdown);
		if (post && authorship === null) problems.push(`${file} does not end with who wrote it (a rule, then "Authorship: …" as a paragraph of its own, src/blog/posts.ts)`);
		if (!post && (authorship !== null || authorshipOf(`${rawMarkdown.trimEnd()}\n`) !== null || /(?:^|\n)Authorship:\s/i.test(rawMarkdown))) {
			problems.push(`${file} ends with who wrote it ("Authorship: …"): only a blog post says that, not the documentation`);
		}
	}
	// The blog's posts: under llms.txt's last heading, and each named in the <head> of its page below.
	const text = readFileSync(llms, "utf8");
	const optional = text.lastIndexOf(`\n## ${BLOG_SECTION}\n`);
	for (const { url } of listed) {
		if (!url.startsWith(`${SITE_ORIGIN}/blog/`)) continue;
		if (optional < 0 || text.indexOf(`(${url})`) < optional) problems.push(`${LLMS_TXT} lists ${url}, a blog post, outside its last section, "## ${BLOG_SECTION}"`);
	}
	// /docs/index.md, the Markdown agents read of /docs/, lists each page for agents alone by its Markdown.
	const home = join(dir, "docs", "index.md");
	if (existsSync(home) && markdownOnly.length > 0) {
		const linked = new Set(readLlmsTxt(readFileSync(home, "utf8")).map(({ url }) => url));
		for (const page of markdownOnly) if (!linked.has(page.markdown)) problems.push(`docs/index.md does not list ${page.markdown}, a page for agents alone that ${LLMS_TXT} lists`);
	}
	for (const page of [...pages, ...blogPages(dir).filter((post) => post.markdown)]) {
		const markdown = page.markdown!;
		const html = join(dir, page.file);
		if (!existsSync(html)) continue; // checkOutput says it is missing
		const head = readFileSync(html, "utf8").split(/<\/head>/i)[0] ?? "";
		const alternate = [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]).find((tag) => /\brel="alternate"/.test(tag) && /\btype="text\/markdown"/.test(tag));
		const href = alternate ? decodeEntities(/\bhref="([^"]*)"/.exec(alternate)?.[1] ?? "") : null;
		if (href !== markdown) problems.push(`${page.file} names ${href === null ? "no Markdown" : href} in its <head>, not its own, ${markdown}`);
	}
	return problems;
}

/** The width and height a PNG gives, verified through its chunk sequence from IHDR to IEND; null when BYTES are not a complete PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
	const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (bytes.length < 33 || png.some((b, i) => bytes[i] !== b)) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 8;
	let width = 0;
	let height = 0;
	let sawIend = false;
	while (offset + 12 <= bytes.length) {
		const length = view.getUint32(offset);
		const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
		const next = offset + 12 + length;
		if (next > bytes.length) return null;
		if (offset === 8) {
			if (type !== "IHDR" || length !== 13) return null;
			width = view.getUint32(offset + 8);
			height = view.getUint32(offset + 12);
			if (width === 0 || height === 0) return null;
		} else if (type === "IEND") {
			if (length !== 0) return null;
			sawIend = true;
			offset = next;
			break;
		}
		offset = next;
	}
	return sawIend && offset === bytes.length ? { width, height } : null;
}

/** The sizes (square, in pixels) of the images an ICO file holds, with each entry's bounds and PNG/BMP header checked; null when BYTES are not a valid ICO. */
export function icoSizes(bytes: Uint8Array): number[] | null {
	if (bytes.length < 6) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const count = view.getUint16(4, true);
	const dirEnd = 6 + 16 * count;
	if (view.getUint16(0, true) !== 0 || view.getUint16(2, true) !== 1 || count === 0 || bytes.length < dirEnd) return null;
	const sizes: number[] = [];
	for (let i = 0; i < count; i++) {
		const entry = 6 + 16 * i;
		const width = bytes[entry]! || 256;
		const height = bytes[entry + 1]! || 256;
		if (width !== height) return null;
		const sizeInBytes = view.getUint32(entry + 8, true);
		const imageOffset = view.getUint32(entry + 12, true);
		if (sizeInBytes === 0 || imageOffset < dirEnd || imageOffset + sizeInBytes > bytes.length) return null;
		const payload = bytes.subarray(imageOffset, imageOffset + sizeInBytes);
		const asPng = pngSize(payload);
		if (asPng) {
			if (asPng.width !== width || asPng.height !== height) return null;
		} else {
			if (payload.length < 40) return null;
			const pView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
			const headerSize = pView.getUint32(0, true);
			const dibWidth = pView.getInt32(4, true);
			const dibHeight = pView.getInt32(8, true);
			if (headerSize < 40 || headerSize > payload.length || dibWidth !== width || Math.abs(dibHeight) !== height * 2) return null;
		}
		sizes.push(width);
	}
	return sizes.sort((a, b) => a - b);
}

/** The body of each <script type="application/ld+json"> of an HTML page, comments skipped. */
export function structuredData(html: string): string[] {
	return [...html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi)]
		.filter((m) => /\btype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json\b)/i.test(m[1] ?? ""))
		.map((m) => m[2] ?? "");
}

/** The types a JSON-LD value describes at its top or in its @graph. */
function structuredTypes(value: unknown): string[] {
	if (typeof value !== "object" || value === null) return [];
	const record = value as Record<string, unknown>;
	const own = typeof record["@type"] === "string" ? [record["@type"]] : Array.isArray(record["@type"]) ? record["@type"].filter((t): t is string => typeof t === "string") : [];
	return [...own, ...(Array.isArray(record["@graph"]) ? record["@graph"].flatMap(structuredTypes) : [])];
}

/** Each address a JSON-LD value names, with the key it is under; @id and @context, names rather than addresses, left out. */
function structuredUrls(value: unknown, key = ""): { key: string; url: string }[] {
	if (typeof value === "string") return key !== "@id" && key !== "@context" && /^[a-z][a-z0-9+.-]*:/i.test(value) ? [{ key, url: value }] : [];
	if (Array.isArray(value)) return value.flatMap((item) => structuredUrls(item, key));
	if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([k, v]) => structuredUrls(v, k));
	return [];
}

/** The types the home page's structured data must describe (src/seo.ts, HOME_STRUCTURED_DATA). */
export const HOME_STRUCTURED_TYPES = ["WebSite", "Organization", "Dataset"] as const;

/**
 * What the built site in DIR tells crawlers and browsers' tabs, checked: robots.txt, sitemap.xml
 * against the pages' canonical links, the icons, and the structured data; see the comment at the
 * top. One line per problem.
 */
export function checkSeo(root: string): string[] {
	const dir = resolve(root);
	const problems: string[] = [];
	if (!existsSync(dir) || !statSync(dir).isDirectory()) return [`${root} is not a directory (run \`bun run build\` first)`];

	const robots = join(dir, ROBOTS_FILE);
	if (!existsSync(robots)) problems.push(`${ROBOTS_FILE} is missing (public/${ROBOTS_FILE}): crawlers find no sitemap`);
	else {
		const lines = readFileSync(robots, "utf8").split(/\r?\n/).map((line) => line.trim());
		if (!lines.includes("User-agent: *")) problems.push(`${ROBOTS_FILE} has no "User-agent: *" group`);
		if (lines.some((line) => /^disallow\s*:\s*\/\s*$/i.test(line))) problems.push(`${ROBOTS_FILE} disallows the whole site`);
		if (!lines.includes(`Sitemap: ${SITEMAP_URL}`)) problems.push(`${ROBOTS_FILE} does not name the sitemap: no "Sitemap: ${SITEMAP_URL}" line`);
	}

	const wantedIcons = ICONS.map((icon) => JSON.stringify([icon.rel, icon.href, icon.type ?? null, icon.sizes ?? null])).sort();
	const canonical = new Map<string, string>();
	let homeTypes: string[] | null = null;
	for (const path of files(dir).filter((file) => extname(file) === ".html")) {
		const name = relative(dir, path).split(sep).join("/");
		const html = readFileSync(path, "utf8");
		const head = html.split(/<\/head>/i)[0] ?? "";
		const links = htmlTags(head).tags.filter((tag) => tag.element === "link");
		const attribute = (tag: (typeof links)[number], key: string) => tag.attributes.find(([n]) => n === key)?.[1] ?? null;
		const rels = (tag: (typeof links)[number]) => (attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/);
		const href = links.filter((tag) => rels(tag).includes("canonical")).map((tag) => attribute(tag, "href") ?? "");
		// A page without a canonical link (a 404 page) is not one of the site's pages.
		if (href.length === 0) continue;
		if (href.length > 1) problems.push(`${name} has ${href.length} canonical links, not 1`);
		const other = canonical.get(href[0]!);
		if (other) problems.push(`${name} and ${other} both name ${href[0]} as their canonical address`);
		canonical.set(href[0]!, name);

		const icons = links
			.filter((tag) => rels(tag).some((rel) => rel === "icon" || rel === "apple-touch-icon" || rel === "shortcut"))
			.map((tag) => JSON.stringify([attribute(tag, "rel"), attribute(tag, "href"), attribute(tag, "type"), attribute(tag, "sizes")]))
			.sort();
		if (JSON.stringify(icons) !== JSON.stringify(wantedIcons)) problems.push(`${name} names the icons ${icons.join(", ") || "(none)"}, not src/seo.ts's ICONS: ${wantedIcons.join(", ")}`);

		const blocks = structuredData(html);
		if (name === "index.html" && blocks.length !== 1) {
			problems.push(`${name} has ${blocks.length} structured data blocks (application/ld+json), not 1`);
		} else if (name !== "index.html" && blocks.length > 0) {
			problems.push(`${name} has ${blocks.length} structured data block(s) (application/ld+json); only index.html should carry one`);
		}
		for (const text of blocks) {
			let value: unknown;
			try {
				value = JSON.parse(text);
			} catch (error) {
				problems.push(`${name} has structured data (application/ld+json) that does not parse: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			if (text.includes("<")) problems.push(`${name} has a < in its structured data, which should be written \\u003c so that no </script> in a value can end the script`);
			if ((value as Record<string, unknown> | null)?.["@context"] !== "https://schema.org") problems.push(`${name} has structured data whose @context is not "https://schema.org"`);
			for (const { key, url } of structuredUrls(value)) {
				if (url.startsWith(`${SITE_ORIGIN}/`)) {
					const found = target(dir, path, url.slice(SITE_ORIGIN.length));
					if (found && !existsSync(found.file)) problems.push(`${name}'s structured data names ${url} (${key}), which the site lacks`);
				} else if (!url.startsWith(API_ORIGIN) && !STRUCTURED_DATA_LINKS_OUT.includes(url)) {
					problems.push(`${name}'s structured data names ${url} (${key}): not the site, the data API, or one of src/seo.ts's STRUCTURED_DATA_LINKS_OUT`);
				}
			}
			if (name === "index.html") homeTypes = [...(homeTypes ?? []), ...structuredTypes(value)];
		}
	}
	if (existsSync(join(dir, "index.html"))) {
		const missing = HOME_STRUCTURED_TYPES.filter((type) => !(homeTypes ?? []).includes(type));
		if (missing.length > 0) problems.push(`index.html has no structured data (application/ld+json) describing its ${missing.join(", ")}`);
	}

	// The icons' files, at the sizes the pages say.
	for (const icon of ICONS) {
		const file = join(dir, icon.href.slice(1));
		if (!existsSync(file)) {
			problems.push(`the site lacks ${icon.href}, an icon every page names`);
			continue;
		}
		const bytes = readFileSync(file);
		if (icon.type === "image/svg+xml") {
			const svg = bytes.toString("utf8");
			if (!/^<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*\bviewBox="[^"]+"/.test(svg)) problems.push(`${icon.href} is not an SVG image with its xmlns and viewBox`);
		} else {
			const size = pngSize(bytes);
			if (!size) problems.push(`${icon.href} is not a PNG image`);
			else if (icon.sizes !== undefined && `${size.width}x${size.height}` !== icon.sizes) problems.push(`${icon.href} is ${size.width}x${size.height}, not ${icon.sizes}, as the pages say`);
		}
	}
	const legacy = join(dir, LEGACY_ICON.slice(1));
	if (!existsSync(legacy)) problems.push(`the site lacks ${LEGACY_ICON}, which browsers and crawlers ask for whatever a page names`);
	else {
		const sizes = icoSizes(readFileSync(legacy));
		if (!sizes) problems.push(`${LEGACY_ICON} is not an ICO file`);
		else if (!sizes.includes(16) || !sizes.includes(32)) problems.push(`${LEGACY_ICON} holds images of ${sizes.join(", ")} pixels, not 16 and 32`);
	}

	// The sitemap: exactly the pages' canonical addresses, sorted, once each.
	const sitemap = join(dir, SITEMAP_FILE);
	if (!existsSync(sitemap)) problems.push(`${SITEMAP_FILE} is missing: the build writes it (scripts/sitemap.ts)`);
	else {
		const read = readSitemap(readFileSync(sitemap, "utf8"));
		if ("problem" in read) problems.push(`${SITEMAP_FILE} ${read.problem}`);
		else {
			const locs = read.urls.map((url) => url.loc);
			if (locs.length > SITEMAP_LIMIT) problems.push(`${SITEMAP_FILE} lists ${locs.length} addresses, more than a sitemap may (${SITEMAP_LIMIT})`);
			for (let i = 1; i < locs.length; i++) if (!(locs[i - 1]! < locs[i]!)) problems.push(`${SITEMAP_FILE} lists ${locs[i]} after ${locs[i - 1]}: not sorted, once each`);
			for (const loc of locs) {
				if (!loc.startsWith(`${SITE_ORIGIN}/`)) problems.push(`${SITEMAP_FILE} lists ${loc}, not an address on ${SITE_ORIGIN}`);
				else if (!canonical.has(loc)) problems.push(`${SITEMAP_FILE} lists ${loc}, which no page names as its canonical address`);
			}
			const listed = new Set(locs);
			for (const [url, name] of [...canonical].sort(([a], [b]) => (a < b ? -1 : 1))) if (!listed.has(url)) problems.push(`${SITEMAP_FILE} does not list ${url}, ${name}'s canonical address`);
		}
	}
	return problems;
}

if (import.meta.main) {
	const root = process.argv[2] ?? join(import.meta.dir, "..", "dist", "client");
	const { pages, problems: listing } = docsPages(resolve(root));
	let origin: string;
	try {
		origin = servedOrigin();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
	const { problems: found, checked, weights, application, chunks, ahead, drawers, windowPacks, socialImage } = checkOutput(root, undefined, OUTSIDE_LINKS, REPOSITORY, origin);
	const problems = [...new Set([...listing, ...found, ...checkDocs(root), ...checkSeo(root)])];
	if (problems.length > 0) {
		for (const problem of problems) console.error(problem);
		if (problems.some((problem) => problem.includes("does not hold"))) {
			console.error("The home page's fixed words are listed in site/src/pages.text.ts; a documentation page's are its title and description, from its Markdown.");
		}
		process.exit(1);
	}
	const words = [...PAGES, ...opPages(resolve(root)), ...COMPARE_PAGES, ...machinePages(resolve(root)), FINDINGS, MATH, RUNS, ...pages, ...blogPages(resolve(root))].length;
	const heaviest = [...weights].sort((a, b) => b.bytes - a.bytes).slice(0, 3);
	const largest = [...chunks].sort((a, b) => b.bytes - a.bytes)[0];
	console.log(
		`${relative(process.cwd(), resolve(root)) || "."}: ${words} pages, each holding its fixed words, ${pages.length} of them documentation, each listed in ${LLMS_TXT} with its Markdown beside it and named in its <head>; ${checked} references and links, each to a file the site has, under ${API_ORIGIN}, to a file of the repository (${REPOSITORY_FILES.join(", ")}), or a link out that src/pages.text.ts names (${OUTSIDE_LINKS.join(", ")}), and each that is not a page change left to the browser (target); the social-share tags on ${origin}, the image ${socialImage ?? "(no og.png)"}; ${ROBOTS_FILE} naming ${SITEMAP_FILE}, which lists every page's canonical address; the icons; the structured data. Weights, compressed: first loads ${weights.map((w) => w.bytes).reduce((a, b) => Math.min(a, b), Infinity).toLocaleString("en")} to ${heaviest[0]?.bytes.toLocaleString("en")} bytes (heaviest ${heaviest.map((w) => `${w.file} ${w.bytes.toLocaleString("en")}`).join(", ")}; budget ${BUDGET_BYTES.toLocaleString("en")}); the application ${application.toLocaleString("en")} (budget ${SCRIPT_BUDGET_BYTES.toLocaleString("en")}); ${chunks.length} chunks loaded ahead, ${ahead.toLocaleString("en")} together (budget ${AHEAD_BUDGET_BYTES.toLocaleString("en")}), the largest ${largest ? `${largest.file} ${largest.bytes.toLocaleString("en")}` : "none"} (budget ${CHUNK_BUDGET_BYTES.toLocaleString("en")} each); ${drawers ? `the drawers pack ${drawers.file} ${drawers.bytes.toLocaleString("en")} (${drawers.raw.toLocaleString("en")} raw; budget ${DRAWERS_BUDGET_BYTES.toLocaleString("en")}), fetched once a page has loaded, by no first load` : "no drawers pack"}; ${windowPacks && windowPacks.count > 0 ? `${windowPacks.count} window packs, ${windowPacks.bytes.toLocaleString("en")} together (${windowPacks.raw.toLocaleString("en")} raw), the largest ${windowPacks.largest!.file} ${windowPacks.largest!.bytes.toLocaleString("en")} (budget ${WINDOW_PACK_BUDGET_BYTES.toLocaleString("en")} each), each fetched only when the reader picks its window` : "no window packs"}`,
	);
}
