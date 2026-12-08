// src/seo.ts and the files of public/ it names: the icons and the home page's structured data.
// Run with `bun test` inside site/.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { API_ORIGIN, HOME, REPOSITORY_URL } from "../src/pages.text";
import { DATA_API_INDEX, DATA_API_SERIES, DATA_LICENCE_URL, HOME_STRUCTURED_DATA, ICONS, jsonLd, LEGACY_ICON, PNG_ICON, STRUCTURED_DATA_LINKS_OUT } from "../src/seo";
import { icoSizes, pngSize, structuredData } from "./check-output";

const PUBLIC = join(import.meta.dir, "..", "public");
const read = (href: string) => readFileSync(join(PUBLIC, href.slice(1)));

describe("jsonLd", () => {
	test("JSON that no value can end the script with, read back the same", () => {
		const separators = String.fromCharCode(0x2028, 0x2029);
		const value = { a: "</script><script>alert(1)</script>", b: "<!-- x -->", c: "a & b > c", d: `line${separators}end`, e: 1.5, f: [true, null] };
		const text = jsonLd(value);
		expect(text).not.toMatch(/[<>&]/);
		expect(text).not.toContain(separators[0]);
		expect(text).not.toContain(separators[1]);
		expect(text).toContain("\\u003c/script\\u003e");
		expect(text).toContain("\\u2028");
		expect(JSON.parse(text)).toEqual(value);
		// What check-output reads as a page's structured data is that text again.
		expect(structuredData(`<head><script type="application/ld+json">${text}</script></head>`)).toEqual([text]);
	});
});

describe("the home page's structured data", () => {
	const graph = HOME_STRUCTURED_DATA["@graph"] as Record<string, unknown>[];
	const byType = (type: string) => graph.find((node) => node["@type"] === type)!;

	test("schema.org's WebSite, Organization and Dataset, each once", () => {
		expect(HOME_STRUCTURED_DATA["@context"]).toBe("https://schema.org");
		expect(graph.map((node) => node["@type"])).toEqual(["WebSite", "Organization", "Dataset"]);
	});

	test("the website and its publisher: ledgermath.com, its icon as the logo, the repository", () => {
		expect(byType("WebSite")).toMatchObject({ name: "LedgerMath", url: "https://ledgermath.com/", description: HOME.description });
		expect(byType("Organization")).toMatchObject({ name: "LedgerMath", url: "https://ledgermath.com/", logo: `https://ledgermath.com${PNG_ICON.href}`, sameAs: [REPOSITORY_URL] });
	});

	test("the data set: free, under the data's licence (CC BY 4.0), downloadable as JSON from the benchmark Series list", () => {
		const dataset = byType("Dataset");
		expect(dataset).toMatchObject({ name: "LedgerMath Cloud Benchmarks", url: "https://ledgermath.com/", license: DATA_LICENCE_URL, isAccessibleForFree: true });
		expect(dataset.sameAs).toBeUndefined();
		expect(DATA_LICENCE_URL).toBe("https://creativecommons.org/licenses/by/4.0/");
		expect(DATA_API_INDEX).toBe(`${API_ORIGIN}v1/index.json`);
		expect(DATA_API_SERIES).toBe(`${API_ORIGIN}v1/series.json`);
		expect(dataset.distribution).toEqual([{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: "https://api.ledgermath.com/v1/series.json" }]);
		// Google asks a Dataset's description for 50 to 5000 characters, and CC BY 4.0 covers benchmark results only (excluding AWS price-list records).
		expect((dataset.description as string).length).toBeGreaterThanOrEqual(50);
		expect((dataset.description as string).length).toBeLessThanOrEqual(5000);
		expect((dataset.description as string).toLowerCase()).not.toContain("on-demand");
	});

	test("the licence the data's README gives is the licence the structured data names", () => {
		const readme = readFileSync(join(import.meta.dir, "..", "..", "docs", "runs-repository", "README.md"), "utf8");
		expect(readme).toContain("(CC BY 4.0)");
		expect(readme).toContain(DATA_LICENCE_URL);
		expect(STRUCTURED_DATA_LINKS_OUT).toEqual([REPOSITORY_URL, DATA_LICENCE_URL]);
	});

	test("its text holds no word check-output reads as a script's import", () => {
		expect(jsonLd(HOME_STRUCTURED_DATA)).not.toMatch(/\b(import|export)\b/);
	});
});

describe("the icons of public/", () => {
	test("each page names the 96-pixel PNG (a multiple of 48, as Google asks), the scalable SVG after it, and a 180-pixel apple-touch-icon", () => {
		expect(ICONS).toEqual([
			{ rel: "icon", href: "/favicon.png", type: "image/png", sizes: "96x96" },
			{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
			{ rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
		]);
	});

	test("favicon.svg is the Lit Matrix: a black 64-unit tile with its edge in the site's --off grey, unlit dots in that grey, lit ones white", () => {
		const svg = read("/favicon.svg").toString("utf8");
		expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#000"/>');
		expect(svg).toContain('<rect x="0.75" y="0.75" width="62.5" height="62.5" rx="11.25" fill="none" stroke="#262626" stroke-width="1.5"/>');
		expect(svg).toContain('<g fill="#262626">');
		expect(svg).toContain('<g fill="#fff">');
		expect(svg.trimEnd()).toEndWith("</g></svg>");
		// Nothing but the tile, its edge and dots: no script, no text, no image from elsewhere.
		expect([...new Set([...svg.matchAll(/<([a-z]+)/g)].map((m) => m[1]))].sort()).toEqual(["circle", "g", "rect", "svg"]);
	});

	test("the PNGs are the sizes the pages say, and favicon.ico holds 16 and 32 pixel images", () => {
		for (const icon of ICONS.filter((i) => i.href.endsWith(".png"))) {
			const size = pngSize(read(icon.href));
			expect([icon.href, size && `${size.width}x${size.height}`]).toEqual([icon.href, icon.sizes!]);
		}
		expect(icoSizes(read(LEGACY_ICON))).toEqual([16, 32]);
	});

	test("pngSize and icoSizes refuse what is not a complete PNG or ICO (including truncated files)", () => {
		expect(pngSize(new TextEncoder().encode("<svg/>"))).toBeNull();
		expect(pngSize(read("/favicon.png").subarray(0, 24))).toBeNull();
		expect(icoSizes(new TextEncoder().encode("<svg/>"))).toBeNull();
		expect(icoSizes(new Uint8Array([0, 0, 1, 0, 0, 0]))).toBeNull();
		expect(icoSizes(read(LEGACY_ICON).subarray(0, 6 + 32))).toBeNull();
	});
});
