/**
 * The site's sitemap.xml (the Sitemaps protocol, https://www.sitemaps.org/protocol.html), which
 * scripts/build.ts writes and scripts/check-output.ts (checkSeo) reads back, and public/robots.txt
 * names.
 *
 * It lists every page the build renders by its canonical address on ledgermath.com, the address
 * its <link rel="canonical"> names (src/app.tsx), once each, sorted by code unit so that two
 * builds of the same pages write the same file. No Markdown, no file that is not a page, no 404:
 * only pages. Each <url> carries the day of the tree's newest Run as its <lastmod>, the day the
 * figures last changed, or none when the tree has no Run: never a day nobody measured. A preview
 * writes the same file: its addresses are ledgermath.com's, as its canonical links are, and its
 * host tells crawlers not to index it (X-Robots-Tag, infra/site/site-functions.ts).
 */

import { SITE_ORIGIN } from "../src/pages.text";

/** Where the sitemap is in the built site, and its address. */
export const SITEMAP_FILE = "sitemap.xml";
export const SITEMAP_URL = `${SITE_ORIGIN}/${SITEMAP_FILE}`;
/** The robots.txt the site has (public/robots.txt), which names the sitemap. */
export const ROBOTS_FILE = "robots.txt";

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const URLSET = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">';
/** The protocol's limit on one file's addresses. */
export const SITEMAP_LIMIT = 50_000;

/** TEXT with XML's five special characters escaped, as the protocol asks of a <loc>. */
export function escapeXml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}

const unescapeXml = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[name]!);

/** The canonical addresses of the pages at PATHS (each an address, starting with /), once each, sorted by code unit. */
export function sitemapUrls(paths: readonly string[]): string[] {
	for (const path of paths) if (!path.startsWith("/")) throw new Error(`${JSON.stringify(path)} is not a page's address: it does not start with /`);
	return [...new Set(paths.map((path) => `${SITE_ORIGIN}${path}`))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The day (YYYY-MM-DD, UTC) of the tree's newest Run, from its index's newest_run_started_at (an RFC 3339 time); null when there is none or it is no time. */
export function lastmodOf(newestRunStartedAt: string | null | undefined): string | null {
	if (!newestRunStartedAt || !/^\d{4}-\d{2}-\d{2}T/.test(newestRunStartedAt)) return null;
	const time = Date.parse(newestRunStartedAt.replace(/(\.\d{3})\d+/, "$1"));
	return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

/** Whether a page's content updates with new Runs (and therefore carries <lastmod> from newest_run_started_at). Static docs/blog/math/runs pages omit <lastmod>. */
export function isDataDrivenUrl(url: string): boolean {
	const path = url.startsWith(SITE_ORIGIN) ? url.slice(SITE_ORIGIN.length) : url;
	if (path === "/" || path === "/regions" || path === "/compare" || path === "/machines" || path === "/findings") return true;
	return path.startsWith("/op/") || path.startsWith("/compare/") || path.startsWith("/machines/");
}

/** The sitemap of URLS (as sitemapUrls gives them), emitting LASTMOD (when non-null) only on data-driven pages whose content updates with new Runs. */
export function sitemapXml(urls: readonly string[], lastmod: string | null): string {
	if (urls.length > SITEMAP_LIMIT) throw new Error(`${urls.length} pages: more than a sitemap may list (${SITEMAP_LIMIT})`);
	if (lastmod !== null && !/^\d{4}-\d{2}-\d{2}$/.test(lastmod)) throw new Error(`${JSON.stringify(lastmod)} is not a day (YYYY-MM-DD)`);
	const entry = (url: string) => {
		const date = lastmod !== null && isDataDrivenUrl(url) ? `<lastmod>${lastmod}</lastmod>` : "";
		return `<url><loc>${escapeXml(url)}</loc>${date}</url>`;
	};
	return [XML_DECLARATION, URLSET, ...urls.map(entry), "</urlset>", ""].join("\n");
}

/**
 * A sitemap read back: its addresses and their <lastmod> (null when none), in its order; or the
 * problem with it, when it is not, line for line, the shape sitemapXml writes.
 */
export function readSitemap(xml: string): { urls: { loc: string; lastmod: string | null }[] } | { problem: string } {
	const lines = xml.split("\n");
	if (lines[0] !== XML_DECLARATION) return { problem: `does not start with ${XML_DECLARATION}` };
	if (lines[1] !== URLSET) return { problem: `does not open ${URLSET} on its second line` };
	if (lines.at(-1) !== "" || lines.at(-2) !== "</urlset>") return { problem: "does not end with </urlset> and a newline" };
	const urls: { loc: string; lastmod: string | null }[] = [];
	for (const line of lines.slice(2, -2)) {
		const m = /^<url><loc>([^<]*)<\/loc>(?:<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>)?<\/url>$/.exec(line);
		if (!m) return { problem: `holds ${JSON.stringify(line)}, not <url><loc>…</loc>, with a <lastmod> of YYYY-MM-DD or none, </url>` };
		if (/&(?!(amp|lt|gt|quot|apos);)/.test(m[1]!)) return { problem: `holds an & that is not escaped: ${JSON.stringify(m[1])}` };
		urls.push({ loc: unescapeXml(m[1]!), lastmod: m[2] ?? null });
	}
	return { urls };
}
