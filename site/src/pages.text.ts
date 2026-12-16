// The site's pages that are not documentation: where each is built, its title, and its fixed
// words, the text it shows whatever the tree it is built from. `bun run check`
// (scripts/check-output.ts) fails unless each page's built HTML holds every one of its words in its
// body, outside any script, which shows the prerender ran and the page reads with JavaScript off;
// scripts/check-live.ts asks the same of the pages as served. Change these with the pages. The
// documentation's pages are made from Markdown at build time (scripts/docs.ts); their fixed words
// are the header's and footer's (HEADER_AND_FOOTER), their title and their description, read back
// from the built site (scripts/site-pages.ts).
//
// And where a link may leave the site: the data API (API_ORIGIN), the repository's files on GitHub
// (REPOSITORY_FILES), which the documentation links to, and the addresses OUTSIDE_LINKS names
// whole. The same check fails on a link anywhere else.
//
// And each page's feature flags (`flags`): parts it shows only when its address asks for them.
//
// Plain TypeScript with no JSX, so the scripts can import it without the build.

import { COMPARE_PATH, comparePath, SHOWDOWN_META } from "./data/showdowns";
import { FINDINGS_PATH, KIND_TABS } from "./data/findings";
import { MACHINES_PATH, machinePath, PROFILE_GROUPS } from "./data/machines";
import { opMeta, opPath } from "./data/ops";
import { SUBSYSTEMS, TIMETABLE_ROWS } from "./data/timetable";

export type SitePage = {
	/** The address the page is served at. */
	path: string;
	/** Its file in the built site. */
	file: string;
	title: string;
	/** Optional social-share title (og:title and twitter:title); defaults to `title`. */
	ogTitle?: string;
	description: string;
	/** Its fixed words. */
	text: readonly string[];
	/**
	 * Its feature flags. A flag is a part of the page that is in its HTML but not shown: with
	 * ?NAME in the page's address, Document.tsx's script sets data-NAME on <html>, and site.css
	 * shows the part. To show the part to everyone, remove the rule that hides it and the flag.
	 */
	flags?: readonly string[];
	/** A documentation page's Markdown, which the host serves at this address. */
	markdown?: string;
	/**
	 * Whether the page shows its figures in the reader's sliding window (src/windows.tsx): only such
	 * a page carries ?window= in its address, and the window switch.
	 */
	windowed?: true;
};

/**
 * The site's canonical origin, which canonical links name. The social-share tags name the origin
 * the build is served at instead, ledgermath.com or a pull request's preview (src/share.ts).
 */
export const SITE_ORIGIN = "https://ledgermath.com";

/**
 * The site's social-share preview image (1200x630 PNG in public/og.png). The pages name a copy the
 * build writes named for its content, /assets/og-<hash>.png (src/share.ts, scripts/share.ts), so
 * that a new image is a new URL to every crawler.
 */
export const OG_IMAGE_PATH = "/og.png";
export const OG_IMAGE_WIDTH = "1200";
export const OG_IMAGE_HEIGHT = "630";
export const OG_IMAGE_ALT =
	"LedgerMath: Daily Cloud Benchmarks — open-source benchmarks run on real cloud machines every day across CPU, OS, NVMe, EBS, Network, and S3 on AWS, beside a dot-matrix strip chart.";

/** The data API: a page may link to any address under it. */
export const API_ORIGIN = "https://api.ledgermath.com/";

/** The repository on GitHub. */
export const REPOSITORY_URL = "https://github.com/smrdotgg/ledgermath";

/**
 * A file or a directory of the repository, on main, as GitHub shows it: a documentation page links
 * the files it describes (a benchmark's README links its sources relatively, and the build makes
 * each such link one of these), and a page may link to any address under these two, of a file
 * the repository has.
 */
export const REPOSITORY_FILES: readonly string[] = [`${REPOSITORY_URL}/blob/main/`, `${REPOSITORY_URL}/tree/main/`];

/** Napkin Math, by Simon Eskildsen: the project LedgerMath began from, which the home page credits. */
export const NAPKIN_MATH = "https://github.com/sirupsen/napkin-math";

/** Simon Eskildsen asking for a project that takes Napkin Math to the next level: "What is LedgerMath" (/blog/what-is-ledgermath) links it. */
export const NEXT_LEVEL_TALK = "https://youtu.be/ucmZRn_Q6ks?t=425";

/** The repository the Runs are kept in, on GitHub (scripts/lib/runs-repository.ts): "What is LedgerMath" links it. */
export const RUNS_REPOSITORY_URL = "https://github.com/smrdotgg/ledgermath-runs";

/** The maintainer on X: "What is LedgerMath" links it. */
export const MAINTAINER_ON_X = "https://x.com/smrdotgg";

/** Sam Lambert, CEO of PlanetScale, who hosted that talk: "What is LedgerMath" links him. */
export const SAM_LAMBERT = "https://samlambert.com/";

/** Ben Dicken, who co-hosted that talk: "What is LedgerMath" links him. */
export const BEN_DICKEN = "https://benjdd.com/";

/** SST, which deploys LedgerMath: "What is LedgerMath" credits it. */
export const SST = "https://sst.dev";

/** T3 Code, which LedgerMath was built in: "What is LedgerMath" credits it. */
export const T3_CODE = "https://t3.codes";

/** Gemini Neon, a model that helped build LedgerMath: "What is LedgerMath" credits it. */
export const GEMINI_NEON = "https://aistudio.google.com/models/neon";

/** A post on X about using Neon: "What is LedgerMath" links it. */
export const NEON_POST = "https://x.com/davegoldblatt/status/2128199193466724500";

/** Simon Eskildsen, who built and maintains Napkin Math: "What is LedgerMath" links him. */
export const SIMON_ESKILDSEN = "https://sirupsen.com/";

/** The feedback endpoint for agents: the feedback documentation names it. */
export const FEEDBACK_URL = "https://feedback.ledgermath.com/";

/**
 * Every other address outside the site that a page may link to, each whole: a link anywhere else
 * than these, the data API and the repository's files, fails `bun run check`, and, in the
 * documentation, the build (scripts/docs.ts, linkOutAllowed).
 */
export const OUTSIDE_LINKS: readonly string[] = [
	REPOSITORY_URL,
	NAPKIN_MATH,
	NEXT_LEVEL_TALK,
	RUNS_REPOSITORY_URL,
	MAINTAINER_ON_X,
	SAM_LAMBERT,
	BEN_DICKEN,
	SST,
	T3_CODE,
	GEMINI_NEON,
	NEON_POST,
	SIMON_ESKILDSEN,
	FEEDBACK_URL,
];

/** The words of the header and footer every page has. */
export const HEADER_AND_FOOTER: readonly string[] = ["LedgerMath", "Numbers", "Compare", "Regions", "Machines", "Docs", "Blog", "GitHub", "Math", "API", "Prices", "Licences"];

export const HOME: SitePage = {
	path: "/",
	windowed: true,
	file: "index.html",
	title: "LedgerMath: Daily Cloud Benchmarks",
	ogTitle: "LedgerMath: Daily Cloud Benchmarks",
	description: "Open-source benchmarks, run on real cloud machines every day. Every number links to the Runs behind it.",
	text: [
		...HEADER_AND_FOOTER,
		'Agent ready. Tell it "use ledgermath.com"',
		"Daily",
		"Cloud Benchmarks",
		"Open-source benchmarks, run on real cloud machines every day.",
		"Inspired by Simon Eskildsen's Napkin Math",
		"Selected numbers",
		"Operation",
		"P50",
		"P99 (tail)",
		"Rate",
		"Unit cost",
		"Host",
		...SUBSYSTEMS.map((s) => s.title),
		...TIMETABLE_ROWS.map((row) => row.label),
		"LedgerMath began as a port of Simon Eskildsen's Napkin Math",
	],
	// napkin: the closing note under the table, with a napkin drawn beside it (home/napkin.tsx).
	flags: ["napkin"],
};

export const REGIONS: SitePage = {
	path: "/regions",
	windowed: true,
	file: "regions/index.html",
	title: "Between Regions: LedgerMath",
	description: "S3 throughput, S3 latency and TCP round trips from each of seven AWS Regions to each of the seven.",
	text: [...HEADER_AND_FOOTER, "Between Regions", "Measure", "From", "To"],
};

/** The pages that are not documentation, which the build renders besides the documentation's and the operation pages, and whose figures `bun run check` holds to the tree (scripts/check-figures.ts). */
export const PAGES: readonly SitePage[] = [HOME, REGIONS];

/** The words every operation page has, whatever its benchmark. */
export const OP_TEXT: readonly string[] = ["← All benchmarks", "Compare", "Variant", "P50", "P99", "Runs", "Compared:", "What this measures", "What it does not measure", "Code & config", "Configuration", "Beat this hot path on GitHub ↗"];

/**
 * A benchmark's operation page (src/op/Page.tsx): every Series of it, side by side. The build makes
 * one for each benchmark the tree holds (scripts/op-pages.ts), so they are not listed in PAGES;
 * `bun run check` reads them back from the built site (scripts/site-pages.ts).
 */
export function opPage(benchmark: string): SitePage {
	const meta = opMeta(benchmark);
	return {
		path: opPath(benchmark),
		windowed: true,
		file: `op/${benchmark}/index.html`,
		title: `${meta.title} (${benchmark}): LedgerMath`,
		description: `Every Series of ${benchmark} side by side, across machine types and settings: percentiles, rates and unit costs, with the measured code.`,
		text: [...HEADER_AND_FOOTER, ...OP_TEXT, meta.title, benchmark],
	};
}

/** The showdowns' index (src/compare/Index.tsx): one card per showdown (src/data/showdowns.ts, src/data/compare.ts). */
export const COMPARE: SitePage = {
	path: COMPARE_PATH,
	windowed: true,
	file: "compare/index.html",
	title: "Compare: LedgerMath",
	description: "Showdowns: local NVMe against EBS, S3 requests side by side, loopback to cross-Region, and x86 against Graviton, every figure from the data.",
	text: [...HEADER_AND_FOOTER, "Compare", ...SHOWDOWN_META.map((s) => s.title)],
};

/** The words every showdown has, whatever it compares. */
export const SHOWDOWN_TEXT: readonly string[] = ["← All showdowns", "Setup", "Variant", "Machine", "Runs", "Code & config", "Configuration", "How it works"];

/** Each showdown's page (src/compare/Page.tsx), in SHOWDOWN_META's order. */
export const SHOWDOWN_PAGES: readonly SitePage[] = SHOWDOWN_META.map((show) => ({
	path: comparePath(show.slug),
	windowed: true,
	file: `compare/${show.slug}/index.html`,
	title: `${show.title}: LedgerMath`,
	description: show.lede,
	text: [...HEADER_AND_FOOTER, ...SHOWDOWN_TEXT, show.title],
}));

/** The index and every showdown: rendered by the build, their words and figures checked by `bun run check`. */
export const COMPARE_PAGES: readonly SitePage[] = [COMPARE, ...SHOWDOWN_PAGES];

/** The machine directory (src/machines/Index.tsx): one row per machine type the newest price file names (src/data/machines.ts). */
export const MACHINES: SitePage = {
	path: MACHINES_PATH,
	windowed: true,
	file: "machines/index.html",
	title: "Machines: LedgerMath",
	description: "Every machine type LedgerMath runs on: AWS's facts and On-Demand price, and its memory, local NVMe and S3 figures, every one from the data.",
	text: [...HEADER_AND_FOOTER, "Machines", "Arch", "Local NVMe", "Machine", "vCPU", "RAM", "Local disk", "$/hr", "Spot", "Memory", "NVMe", "S3"],
};

/**
 * The Run inspector (src/runs/Page.tsx): one page, which the host serves at /runs and at every
 * /runs/<Run ID> (infra/site/site-functions.ts); its words are the lookup's, which the build renders
 * (the page reads the address, and asks the data API for a Run, only in the browser).
 */
export const RUNS: SitePage = {
	path: "/runs",
	file: "runs/index.html",
	title: "Run inspector: LedgerMath",
	description: "Open any Run LedgerMath recorded: what ran, where, how it was built, the box's environment before and after, and every event it printed.",
	text: [...HEADER_AND_FOOTER, "Run inspector", "Paste a Run ID or Run JSON URL", "Inspect", "Recent Runs"],
};

/** The words every machine profile has, whatever its type. */
export const MACHINE_TEXT: readonly string[] = ["← All machines", "Architecture", "vCPU", "Memory", "Local disk", "On-Demand", "Spot", "Zones", "Series", ...PROFILE_GROUPS.map((g) => g.title)];

/**
 * A machine type's profile (src/machines/Page.tsx): every operation of the home timetable on it. The
 * build makes one for each type the newest price file names (scripts/machine-pages.ts), so they are
 * not listed in PAGES; `bun run check` reads them back from the built site (scripts/site-pages.ts).
 */
export function machinePage(type: string): SitePage {
	return {
		path: machinePath(type),
		windowed: true,
		file: `machines/${type}/index.html`,
		title: `${type}: LedgerMath`,
		description: `${type} on AWS: its facts and price, and every operation of the timetable measured on it, by subsystem, every figure from the data.`,
		text: [...HEADER_AND_FOOTER, ...MACHINE_TEXT, type],
	};
}

/**
 * The findings page (src/findings/Page.tsx): every finding Method findings v1 reads from the data,
 * one card each, filtered by kind, severity and benchmark (src/data/findings.ts). Its cards and
 * counts are held to the tree by `bun run check` (scripts/check-figures.ts, checkFindingsFigures).
 */
export const FINDINGS: SitePage = {
	path: FINDINGS_PATH,
	windowed: true,
	file: "findings/index.html",
	title: "Findings: LedgerMath",
	description: "Cloud drift, code and kernel shifts, multimodal hosts and best value: every finding Method findings v1 reads from the data, each by a fixed rule, with its figures and its Series.",
	text: [...HEADER_AND_FOOTER, "Findings", "How the rules work", "Kind", "Severity", "All", ...KIND_TABS.map((t) => t.tab), "high", "medium", "info"],
};

/**
 * The blog's index (src/blog/Index.tsx): every post, newest first, each its title, who wrote it, its
 * day and its first paragraph. The posts themselves are made from Markdown at build time
 * (scripts/docs.ts, buildBlog); `bun run check` reads them back from the built site
 * (scripts/site-pages.ts), their fixed words their title and their description, as a documentation
 * page's are.
 */
export const BLOG: SitePage = {
	path: "/blog",
	file: "blog/index.html",
	title: "Blog: LedgerMath",
	description: "Posts about LedgerMath: why it exists, how it is built, and what its numbers show. Each says who wrote it.",
	text: [...HEADER_AND_FOOTER, "Blog"],
};

/**
 * The scratchpad (src/math/Page.tsx): a reader's napkin math on live figures, linked from the
 * footer. Its catalog's figures are held to the tree, and its prerendered estimates to the
 * scratchpad's own arithmetic, by `bun run check` (scripts/check-figures.ts, checkMathFigures).
 */
export const MATH: SitePage = {
	path: "/math",
	file: "math/index.html",
	title: "Math: LedgerMath",
	description: "A napkin-math scratchpad: compose a request from live LedgerMath operations and see its rough latency and monthly AWS cost.",
	text: [...HEADER_AND_FOOTER, "Your scratchpad, not a published figure.", "Workload", "Sum of P50s", "Monthly AWS cost", "Operations"],
};
