// scripts/sitemap.ts: the sitemap the build writes and check-output reads back. Run with `bun test` inside site/.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeXml, lastmodOf, readSitemap, ROBOTS_FILE, SITEMAP_LIMIT, SITEMAP_URL, sitemapUrls, sitemapXml } from "./sitemap";

describe("sitemapUrls", () => {
	test("each page's address on ledgermath.com, once each, sorted by code unit whatever the order given", () => {
		expect(sitemapUrls(["/regions", "/", "/docs/", "/compare/s3", "/compare", "/regions", "/docs/api/"])).toEqual([
			"https://ledgermath.com/",
			"https://ledgermath.com/compare",
			"https://ledgermath.com/compare/s3",
			"https://ledgermath.com/docs/",
			"https://ledgermath.com/docs/api/",
			"https://ledgermath.com/regions",
		]);
		// Code units, not the locale: "Z" before "a", "-" before "/".
		expect(sitemapUrls(["/a", "/Z", "/a/b", "/a-b"])).toEqual(["https://ledgermath.com/Z", "https://ledgermath.com/a", "https://ledgermath.com/a-b", "https://ledgermath.com/a/b"]);
	});

	test("refuses a path that is not an address", () => {
		expect(() => sitemapUrls(["regions"])).toThrow('"regions" is not a page\'s address');
	});
});

describe("lastmodOf", () => {
	test("the UTC day of the tree's newest Run, nanoseconds and offsets read", () => {
		expect(lastmodOf("2026-11-19T17:07:23.182448102Z")).toBe("2026-11-19");
		expect(lastmodOf("2026-11-19T23:30:00Z")).toBe("2026-11-19");
		expect(lastmodOf("2026-11-19T23:30:00-02:00")).toBe("2026-11-20");
		expect(lastmodOf("2026-12-01T00:00:00.5+00:00")).toBe("2026-12-01");
	});

	test("none when the tree has no Run, or its time is no time: never a made-up day", () => {
		expect(lastmodOf(null)).toBeNull();
		expect(lastmodOf(undefined)).toBeNull();
		expect(lastmodOf("")).toBeNull();
		expect(lastmodOf("yesterday")).toBeNull();
		expect(lastmodOf("2026-13-45T00:00:00Z")).toBeNull();
		expect(lastmodOf("2026-11-19")).toBeNull();
	});
});

describe("sitemapXml", () => {
	test("the protocol's document, one <url> a line, each with the day", () => {
		expect(sitemapXml(["https://ledgermath.com/", "https://ledgermath.com/regions"], "2026-11-19")).toBe(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
				"<url><loc>https://ledgermath.com/</loc><lastmod>2026-11-19</lastmod></url>",
				"<url><loc>https://ledgermath.com/regions</loc><lastmod>2026-11-19</lastmod></url>",
				"</urlset>",
				"",
			].join("\n"),
		);
	});

	test("no <lastmod> without a day; an empty urlset for no page", () => {
		expect(sitemapXml(["https://ledgermath.com/"], null)).toContain("<url><loc>https://ledgermath.com/</loc></url>\n");
		expect(sitemapXml([], null)).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>\n');
	});

	test("escapes XML's special characters in an address, and reads them back", () => {
		expect(escapeXml(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;f");
		const url = "https://ledgermath.com/x?a=1&b='2'";
		const xml = sitemapXml([url], null);
		expect(xml).toContain("<loc>https://ledgermath.com/x?a=1&amp;b=&apos;2&apos;</loc>");
		expect(readSitemap(xml)).toEqual({ urls: [{ loc: url, lastmod: null }] });
	});

	test("refuses a day that is not YYYY-MM-DD, and more addresses than the protocol allows", () => {
		expect(() => sitemapXml([], "2026-11-19T17:07:23Z")).toThrow("is not a day");
		expect(() => sitemapXml(Array.from({ length: SITEMAP_LIMIT + 1 }, (_, i) => `https://ledgermath.com/${i}`), null)).toThrow("more than a sitemap may list");
	});
});

describe("readSitemap", () => {
	test("reads back what sitemapXml writes, emitting <lastmod> only on data-driven pages", () => {
		const urls = sitemapUrls(["/", "/regions", "/docs/", "/blog", "/blog/what-is-ledgermath"]);
		expect(readSitemap(sitemapXml(urls, "2026-11-19"))).toEqual({
			urls: [
				{ loc: "https://ledgermath.com/", lastmod: "2026-11-19" },
				// The blog changes with its posts, not with the Runs: no day from the newest Run.
				{ loc: "https://ledgermath.com/blog", lastmod: null },
				{ loc: "https://ledgermath.com/blog/what-is-ledgermath", lastmod: null },
				{ loc: "https://ledgermath.com/docs/", lastmod: null },
				{ loc: "https://ledgermath.com/regions", lastmod: "2026-11-19" },
			],
		});
	});

	test("says what is wrong with anything else", () => {
		const good = sitemapXml(["https://ledgermath.com/"], "2026-11-19");
		const problem = (xml: string) => ("problem" in readSitemap(xml) ? (readSitemap(xml) as { problem: string }).problem : null);
		expect(problem(good.replace('<?xml version="1.0" encoding="UTF-8"?>\n', ""))).toStartWith("does not start with");
		expect(problem(good.replace("sitemaps.org/schemas/sitemap/0.9", "example.com"))).toStartWith("does not open");
		expect(problem(good.replace("</urlset>\n", "</urlset>"))).toStartWith("does not end with");
		expect(problem(good.replace("<lastmod>2026-11-19</lastmod>", "<lastmod>2026-11-19T00:00:00Z</lastmod>"))).toStartWith("holds ");
		expect(problem(good.replace("https://ledgermath.com/", "https://ledgermath.com/?a&b"))).toStartWith("holds an & that is not escaped");
	});
});

test("public/robots.txt lets every crawler in and names the sitemap", () => {
	expect(readFileSync(join(import.meta.dir, "..", "public", ROBOTS_FILE), "utf8")).toBe(`User-agent: *\nAllow: /\n\nSitemap: ${SITEMAP_URL}\n`);
	expect(SITEMAP_URL).toBe("https://ledgermath.com/sitemap.xml");
});
