// What every page tells a browser's tab and a search engine about the site, besides its own title
// and description (src/app.tsx): the icons, and, on the home page, the structured data (JSON-LD)
// that says what LedgerMath is. Document.tsx renders both; scripts/check-output.ts (checkSeo)
// checks them in the built site.

import { API_ORIGIN, HOME, REPOSITORY_URL, SITE_ORIGIN } from "./pages.text";

/** An icon a page names: a <link> with this rel, href, type and sizes (each absent when not given). */
export type Icon = { rel: "icon" | "apple-touch-icon"; href: string; type?: string; sizes?: string };

/**
 * The icons every page names, the files of public/ (the Lit Matrix: "LM" lit on a dot-matrix
 * tile). A browser that reads SVG icons takes the SVG; one that does not, and Google Search, take
 * the PNG, 96 pixels square (a multiple of 48, as Google asks); iOS takes the apple-touch-icon
 * when a reader adds the site to the home screen. public/favicon.ico, named by no page, answers
 * the browsers and crawlers that ask for /favicon.ico whatever a page says.
 */
export const PNG_ICON: Icon = { rel: "icon", href: "/favicon.png", type: "image/png", sizes: "96x96" };
export const SVG_ICON: Icon = { rel: "icon", href: "/favicon.svg", type: "image/svg+xml", sizes: "any" };
export const APPLE_TOUCH_ICON: Icon = { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" };
export const ICONS: readonly Icon[] = [PNG_ICON, SVG_ICON, APPLE_TOUCH_ICON];

/** The file browsers and crawlers ask for whatever a page names, at the site's root. */
export const LEGACY_ICON = "/favicon.ico";

/** The licence of the benchmark data (the Runs and derived benchmark figures, excluding third-party AWS price-list records): CC BY 4.0, as the runs repository's README says. */
export const DATA_LICENCE_URL = "https://creativecommons.org/licenses/by/4.0/";

/** The data API's list of benchmark Series (the CC BY 4.0 benchmark dataset). */
export const DATA_API_SERIES = `${API_ORIGIN}v1/series.json`;
/** The data API's table of contents, from which every file of it is found. */
export const DATA_API_INDEX = `${API_ORIGIN}v1/index.json`;

/** The addresses outside the site that the structured data may name, besides the data API's (scripts/check-output.ts, checkSeo). */
export const STRUCTURED_DATA_LINKS_OUT: readonly string[] = [REPOSITORY_URL, DATA_LICENCE_URL];

const HOME_URL = `${SITE_ORIGIN}/`;
const ORGANIZATION = `${HOME_URL}#organization`;

/**
 * The home page's structured data: the website, who publishes it, and the data set it shows,
 * as schema.org's types WebSite, Organization and Dataset. Facts only, none of them a figure:
 * the figures change daily, and a search engine may keep this for weeks.
 */
export const HOME_STRUCTURED_DATA = {
	"@context": "https://schema.org",
	"@graph": [
		{
			"@type": "WebSite",
			"@id": `${HOME_URL}#website`,
			name: "LedgerMath",
			url: HOME_URL,
			description: HOME.description,
			inLanguage: "en",
			publisher: { "@id": ORGANIZATION },
		},
		{
			"@type": "Organization",
			"@id": ORGANIZATION,
			name: "LedgerMath",
			url: HOME_URL,
			logo: `${SITE_ORIGIN}${PNG_ICON.href}`,
			sameAs: [REPOSITORY_URL],
		},
		{
			"@type": "Dataset",
			"@id": `${HOME_URL}#dataset`,
			name: "LedgerMath Cloud Benchmarks",
			description:
				"Daily results of open-source benchmarks run on real AWS machines: CPU, operating system, NVMe, EBS, network, and S3 latency and throughput, plus EC2 Spot probes. Each figure links to the Runs behind it.",
			url: HOME_URL,
			license: DATA_LICENCE_URL,
			isAccessibleForFree: true,
			creator: { "@id": ORGANIZATION },
			publisher: { "@id": ORGANIZATION },
			keywords: ["cloud benchmarks", "AWS", "EC2", "S3", "EBS", "NVMe", "latency", "throughput"],
			distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: DATA_API_SERIES }],
		},
	],
};

/** The characters a JSON-LD script must not hold as they are: "<", ">", "&", and the line and paragraph separators, built from their codes. */
const SCRIPT_UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/**
 * DATA as the text of a <script type="application/ld+json">: JSON with each SCRIPT_UNSAFE
 * character written as a \u escape, so that no "</script>" or "<!--" in a value ends or changes
 * the script. JSON.parse reads the same value back.
 */
export function jsonLd(data: unknown): string {
	return JSON.stringify(data).replace(SCRIPT_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
