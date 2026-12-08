/**
 * Checks the site as it is served under BASE, and fails unless each answer is 200 (or the status
 * the check names), without a redirect, of the media type it should be:
 *
 *  - the home page: HTML holding each of its fixed words (src/pages.text.ts) in its body outside
 *    any script or style, the same test `bun run check` makes of the built files (missingText in
 *    check-output.ts). So the page is up, is this site's, and reads with JavaScript off. The
 *    figures change with every tree, so they are not what it looks for. Under an https BASE, with
 *    Strict-Transport-Security of at least a year (HSTS_MIN_AGE);
 *  - the addresses a host most easily gets wrong (servingChecks): a documentation page with no
 *    .html in its address (/docs/glossary), a machine's page whose name holds a dot
 *    (/machines/c6i.8xlarge, a page, not a file), a Run's page, which one file serves for every
 *    Run (/runs/<id>), each HTML with the header's and footer's words; and an address with no page,
 *    which must answer 404, not 200 and not a redirect;
 *  - the documentation's first page as Markdown, /docs/index.md (text/markdown), starting with its
 *    title: the host serves the Markdown beside the page;
 *  - /docs/ as HTML holding the header's and footer's words and that Markdown's title and
 *    description: the page is the one rendered from it;
 *  - /docs/ asked for with Accept: text/markdown: the same Markdown, with Vary: Accept, so that no
 *    cache gives a reader the one for the other (infra/site/site-functions.ts);
 *  - /llms.txt, the index for agents, starting with the site's name;
 *  - /robots.txt naming the sitemap, /sitemap.xml (application/xml) listing the home page, and
 *    each icon of src/seo.ts and /favicon.ico, of its media type (seoChecks);
 *  - each page for agents alone that it lists (marked "(Markdown only)"): its Markdown, and its
 *    address without .md, each text/markdown starting with its title (site/deploy/upload-aws.ts).
 *
 * With --aws, that AWS serves it (awsChecks; issue #119): `/` answered through CloudFront (an
 * x-amz-cf-id header), www.<host> answered with a 308 to https://<host>/, and a hashed file of
 * assets/ that the home page names served immutable for a year. Production's alone: a pull
 * request's preview (https://pr-<number>.preview.ledgermath.com/) has no www name, and its hashed
 * files are not kept a year (infra/site/site-hosting.ts), so it is checked without --aws.
 *
 * .github/workflows/site.yml and the runs workflow's site job run it, with --aws, after each
 * production deploy, and site.yml without it after each preview.
 *
 *     bun scripts/check-live.ts [BASE] [--aws]     (BASE defaults to https://ledgermath.com/)
 *
 * A failed attempt is tried again, three attempts in all, ten seconds apart,
 * so a dropped connection, before the answer or while its body is read, does
 * not fail a deploy. Exit 0 when every check passes, 1 when one does not.
 */

import { documentTitle } from "../src/docs/sections";
import { HEADER_AND_FOOTER, HOME } from "../src/pages.text";
import { missingText } from "./check-output";
import { describeMarkdown, readLlmsTxt, SITE_ORIGIN } from "./docs";
import { HASHED_ASSET } from "../deploy/upload-aws";
import { addressOfMarkdown } from "./site-pages";
import { ROBOTS_FILE, SITEMAP_FILE, SITEMAP_URL } from "./sitemap";
import { ICONS, LEGACY_ICON } from "../src/seo";

export const SITE_URL = "https://ledgermath.com/";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * One thing to ask of the site: an address, the media type of the answer, and the words it must
 * hold (for HTML, in its body outside any script; for Markdown or text, anywhere), asked for with
 * Accept: text/markdown when `markdown` is set, which also wants Vary: Accept.
 */
export type LiveCheck = {
	url: string;
	/** The media type of the answer; null, any (an answer with no page, whose body the host writes). */
	type: "text/html" | "text/markdown" | "text/plain" | "application/xml" | "image/svg+xml" | "image/png" | "image/x-icon" | null;
	text: readonly string[];
	markdown?: boolean;
	/** The status wanted; 200 when absent. */
	status?: number;
	/** Wants Strict-Transport-Security with a max-age of at least HSTS_MIN_AGE. */
	hsts?: boolean;
	/** Headers the answer must carry, each holding every one of its words (none: present at all), in any case. */
	headers?: Readonly<Record<string, readonly string[]>>;
	/** The Location the answer must give, exactly. */
	location?: string;
};

/** A year, in seconds: the least max-age a Strict-Transport-Security header passes with. */
export const HSTS_MIN_AGE = 31_536_000;

/** What is wrong with a Strict-Transport-Security header's VALUE (null, none sent); null when it passes. */
export function hstsProblem(value: string | null): string | null {
	if (value === null) return "answered without Strict-Transport-Security";
	const age = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?\s*(?:;|$)/i.exec(value)?.[1];
	if (age === undefined) return `answered with Strict-Transport-Security ${JSON.stringify(value)}, which has no max-age`;
	if (Number(age) < HSTS_MIN_AGE) return `answered with Strict-Transport-Security ${JSON.stringify(value)}, a max-age under a year (${HSTS_MIN_AGE})`;
	return null;
}

/** What is wrong with the answer to CHECK, once; empty when it passes. */
export async function checkLiveOnce(check: LiveCheck, get: Fetch = fetch): Promise<string[]> {
	const { url, type: wanted, text: texts } = check;
	const where = check.markdown ? `${url} (Accept: text/markdown)` : url;
	let response: Response;
	try {
		response = await get(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(20_000), headers: check.markdown ? { accept: "text/markdown" } : {} });
	} catch (error) {
		return [`${where}: ${error instanceof Error ? error.message : String(error)}`];
	}
	const status = check.status ?? 200;
	if (response.status !== status || (check.location !== undefined && response.headers.get("location") !== check.location)) {
		const location = response.headers.get("location");
		await response.arrayBuffer().catch(() => undefined);
		return [`${where} answered ${response.status}${location ? ` (Location: ${location})` : ""}, not ${status}${check.location === undefined ? "" : ` (Location: ${check.location})`}`];
	}
	const type = response.headers.get("content-type") ?? "";
	// The media type is what comes before any `;` parameter, and is case-insensitive.
	if (wanted !== null && type.split(";", 1)[0]!.trim().toLowerCase() !== wanted) {
		return [`${where} answered with Content-Type ${JSON.stringify(type)}, not ${wanted}`];
	}
	const problems: string[] = [];
	const hsts = check.hsts ? hstsProblem(response.headers.get("strict-transport-security")) : null;
	if (hsts !== null) problems.push(`${where} ${hsts}`);
	for (const [name, words] of Object.entries(check.headers ?? {})) {
		const value = response.headers.get(name);
		if (value === null) problems.push(`${where} answered without ${name}`);
		else for (const word of words) if (!value.toLowerCase().includes(word.toLowerCase())) problems.push(`${where} answered with ${name} ${JSON.stringify(value)}, without ${JSON.stringify(word)}`);
	}
	if (check.markdown && !(response.headers.get("vary") ?? "").split(",").some((name) => name.trim().toLowerCase() === "accept")) {
		problems.push(`${where} answered without Vary: Accept, so a cache could give it to a reader who asked for HTML`);
	}
	let body: string;
	try {
		body = await response.text();
	} catch (error) {
		return [`${where}: reading the body: ${error instanceof Error ? error.message : String(error)}`];
	}
	if (wanted === "text/html") problems.push(...missingText(body, texts).map((text) => `${where} does not hold, in its body outside any script: ${JSON.stringify(text)}`));
	else problems.push(...texts.filter((text) => !body.includes(text)).map((text) => `${where} does not hold ${JSON.stringify(text)}`));
	return problems;
}

/** checkLiveOnce, up to ATTEMPTS times, WAIT ms apart; the last attempt's problems, or none. */
export async function checkLive(check: LiveCheck, { attempts = 3, wait = 10_000, get = fetch as Fetch } = {}): Promise<string[]> {
	let problems: string[] = [];
	for (let attempt = 1; attempt <= attempts; attempt++) {
		problems = await checkLiveOnce(check, get);
		if (problems.length === 0) return [];
		if (attempt < attempts) {
			console.error(`attempt ${attempt} of ${attempts}: ${problems.join("; ")}`);
			await Bun.sleep(wait);
		}
	}
	return problems;
}

/** BASE with a trailing slash. */
const rooted = (base: string) => (base.endsWith("/") ? base : `${base}/`);

/** The home page's check under BASE; under https, wanting Strict-Transport-Security. */
export const homeCheck = (base: string): LiveCheck => ({ url: rooted(base), type: "text/html", text: HOME.text, ...(rooted(base).startsWith("https:") ? { hsts: true } : {}) });

/** A documentation page with no .html or slash in its address. */
export const GLOSSARY_PAGE = "docs/glossary";
/** A machine whose name holds a dot, so its address looks like a file's. */
export const DOTTED_MACHINE = "c6i.8xlarge";
/** A Run's page: one file serves every Run's address. */
export const RUN_ADDRESS = "runs/01a23888-9a92-7b99-89f3-1daeb662c2e5";
/** An address with no page. */
export const NO_PAGE = "this-page-does-not-exist-ledgermath-check";

/**
 * The checks of the addresses a host most easily gets wrong, under BASE: the glossary, a dotted
 * machine's page, a Run's page, each HTML with the header's and footer's words, and an address
 * with no page, which answers 404 with whatever body the host writes.
 */
export function servingChecks(base: string): LiveCheck[] {
	const at = (path: string) => new URL(path, rooted(base)).href;
	return [
		{ url: at(GLOSSARY_PAGE), type: "text/html", text: [...HEADER_AND_FOOTER, "Glossary"] },
		{ url: at(`machines/${DOTTED_MACHINE}`), type: "text/html", text: [...HEADER_AND_FOOTER, DOTTED_MACHINE] },
		{ url: at(RUN_ADDRESS), type: "text/html", text: [...HEADER_AND_FOOTER] },
		{ url: at(NO_PAGE), type: null, text: [], status: 404 },
	];
}

/** Whether BASE points at a PR preview host (*.preview.ledgermath.com), which must send X-Robots-Tag: noindex, nofollow. */
const isPreviewBase = (base: string): boolean => {
	try {
		return /(?:^|\.)preview\.ledgermath\.com$/i.test(new URL(rooted(base)).hostname);
	} catch {
		return false;
	}
};

/**
 * The checks of what the site tells crawlers and browsers' tabs, under BASE: robots.txt naming the
 * sitemap, the sitemap listing the home page on ledgermath.com, and each icon (src/seo.ts) of its
 * media type. A preview serves the same files, each with X-Robots-Tag: noindex, nofollow.
 */
export function seoChecks(base: string): LiveCheck[] {
	const at = (path: string) => new URL(path, rooted(base)).href;
	const type = (href: string): LiveCheck["type"] => (href.endsWith(".svg") ? "image/svg+xml" : href.endsWith(".png") ? "image/png" : "image/x-icon");
	const previewHeaders = isPreviewBase(base) ? { headers: { "x-robots-tag": ["noindex", "nofollow"] } } : {};
	return [
		{ url: at(ROBOTS_FILE), type: "text/plain", text: ["User-agent: *", `Sitemap: ${SITEMAP_URL}`], ...previewHeaders },
		{ url: at(SITEMAP_FILE), type: "application/xml", text: ['<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', `<loc>${SITE_URL}</loc>`], ...previewHeaders },
		...[...ICONS.map((icon) => icon.href), LEGACY_ICON].map(
			(href): LiveCheck => ({ url: at(href.slice(1)), type: type(href), text: href.endsWith(".svg") ? ["<svg"] : [], ...previewHeaders }),
		),
	];
}

/** The documentation's first page as Markdown, under BASE: /docs/index.md. */
export const docsMarkdownUrl = (base: string): string => new URL("docs/index.md", rooted(base)).href;

/**
 * The checks of the documentation under BASE, from MARKDOWN, /docs/index.md as served: the
 * Markdown again (it must start with its title), the page rendered from it, the page asked for as
 * Markdown, and llms.txt.
 */
export function docsChecks(base: string, markdown: string): LiveCheck[] {
	const { title, description } = describeMarkdown(markdown, docsMarkdownUrl(base));
	const docs = new URL("docs/", rooted(base)).href;
	const heading = `# ${title}\n`;
	return [
		{ url: docsMarkdownUrl(base), type: "text/markdown", text: [heading] },
		{ url: docs, type: "text/html", text: [...HEADER_AND_FOOTER, title, description] },
		{ url: docs, type: "text/markdown", text: [heading], markdown: true },
		{ url: new URL("llms.txt", rooted(base)).href, type: "text/plain", text: ["# LedgerMath\n", docsMarkdownUrl(SITE_URL)] },
	];
}

/** The first hashed file of assets/ (HASHED_ASSET, as the upload marks immutable) that HTML names, as a path; null when it names none. */
export function hashedAssetOf(html: string): string | null {
	const pattern = new RegExp(HASHED_ASSET);
	for (const [, path] of html.matchAll(/(?:src|href)=["']?(\/assets\/[^"'\s>]+)/g)) if (pattern.test(path as string)) return path as string;
	return null;
}

/**
 * The checks that AWS serves the site under BASE (--aws), from HOME, the home page's HTML as
 * served: `/` through CloudFront, www.<host> redirected to the apex, and a hashed file the home
 * page names immutable for a year. Throws when the home page names no hashed file.
 */
export function awsChecks(base: string, home: string): LiveCheck[] {
	const root = new URL(rooted(base));
	const www = new URL(root.href);
	www.hostname = `www.${root.hostname}`;
	const asset = hashedAssetOf(home);
	if (asset === null) throw new Error(`${root.href} names no hashed file of assets/ (${HASHED_ASSET}), so its caching cannot be checked`);
	return [
		{ url: root.href, type: "text/html", text: [], headers: { "x-amz-cf-id": [] } },
		{ url: www.href, type: null, text: [], status: 308, location: root.href },
		{ url: new URL(asset.slice(1), root).href, type: null, text: [], headers: { "cache-control": ["immutable", "max-age=31536000"], "x-amz-cf-id": [] } },
	];
}

/**
 * The checks of each page for agents alone that LLMS (llms.txt as served) lists, under BASE: its
 * Markdown, and its address without .md, each Markdown starting with its title.
 */
export function markdownOnlyChecks(base: string, llms: string): LiveCheck[] {
	return readLlmsTxt(llms)
		.filter((page) => page.markdownOnly && page.url.startsWith(`${SITE_ORIGIN}/`))
		.flatMap((page) => {
			const markdown = page.url.slice(SITE_ORIGIN.length + 1);
			const heading = [`# ${page.title}\n`];
			return [
				{ url: new URL(markdown, rooted(base)).href, type: "text/markdown", text: heading },
				{ url: new URL(addressOfMarkdown(markdown).slice(1), rooted(base)).href, type: "text/markdown", text: heading },
			] satisfies LiveCheck[];
		});
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const aws = args.includes("--aws");
	const base = args.find((arg) => !arg.startsWith("--")) ?? SITE_URL;
	let failed = false;
	const run = async (check: LiveCheck) => {
		const problems = await checkLive(check);
		if (problems.length > 0) {
			failed = true;
			for (const problem of problems) console.error(problem);
		} else {
			console.log(`${check.url}${check.markdown ? " (Accept: text/markdown)" : ""}: ${check.status ?? 200}, ${check.type ?? "any type"}, holding all ${check.text.length} of its words${check.hsts ? ", with Strict-Transport-Security" : ""}`);
		}
	};
	await run(homeCheck(base));
	for (const check of servingChecks(base)) await run(check);
	for (const check of seoChecks(base)) await run(check);
	if (aws) {
		// Its hashed file is read from the home page as served.
		let home: string | null = null;
		for (let attempt = 1; attempt <= 3 && home === null; attempt++) {
			home = await fetch(rooted(base), { cache: "no-store", signal: AbortSignal.timeout(20_000) })
				.then((response) => (response.ok ? response.text() : null))
				.catch(() => null);
			if (home === null && attempt < 3) await Bun.sleep(10_000);
		}
		if (home === null) {
			failed = true;
			console.error(`${rooted(base)} could not be read, so whether AWS serves it was not checked`);
		} else {
			try {
				for (const check of awsChecks(base, home)) await run(check);
			} catch (error) {
				failed = true;
				console.error(error instanceof Error ? error.message : String(error));
			}
		}
	}
	// /docs/'s words come from its Markdown as served, which is checked first.
	let markdown: string | null = null;
	for (let attempt = 1; attempt <= 3 && markdown === null; attempt++) {
		markdown = await fetch(docsMarkdownUrl(base), { cache: "no-store", signal: AbortSignal.timeout(20_000) })
			.then((response) => (response.ok ? response.text() : null))
			.catch(() => null);
		if (markdown === null && attempt < 3) await Bun.sleep(10_000);
	}
	if (markdown === null) {
		failed = true;
		console.error(`${docsMarkdownUrl(base)} could not be read, so /docs/ was not checked`);
	} else {
		for (const check of docsChecks(base, markdown)) await run(check);
		console.log(`/docs/ is ${JSON.stringify(documentTitle(describeMarkdown(markdown).title))}`);
	}
	// The pages for agents alone, as llms.txt (checked above) lists them.
	const llms = await fetch(new URL("llms.txt", rooted(base)).href, { cache: "no-store", signal: AbortSignal.timeout(20_000) })
		.then((response) => (response.ok ? response.text() : null))
		.catch(() => null);
	if (llms !== null) for (const check of markdownOnlyChecks(base, llms)) await run(check);
	if (failed) process.exit(1);
}
