// The documentation's sections and what the application knows of each page. Plain TypeScript with
// no JSX, shared by the build (scripts/docs.ts, which renders the pages from Markdown) and the
// application (src/app.tsx and the navigation in ./Page.tsx, which the build hands each page's
// meta as a generated module: virtual:ledgermath-docs, see ./content.d.ts).

export type SectionId = "start" | "api" | "benchmarks" | "reference";

/** The sections, in order: of the navigation on every documentation page, of /docs/'s contents and of llms.txt. */
export const SECTIONS: readonly { id: SectionId; title: string }[] = [
	{ id: "start", title: "Start here" },
	{ id: "api", title: "API reference" },
	{ id: "benchmarks", title: "Benchmarks" },
	{ id: "reference", title: "Machines, Methods, prices and the glossary" },
];

/**
 * Who wrote a page, as the page says of itself, from least AI to most: a person alone; a person,
 * with AI used for formatting and other small things; a person with AI used significantly; AI
 * alone. Each page's is declared in ./pages.ts.
 */
export type Authorship = "human" | "ai-edited" | "ai-assisted" | "ai-written";

/** What each page says of who wrote it: on the page, just below its title, and at the end of its Markdown. */
export const AUTHORSHIP: Readonly<Record<Authorship, string>> = {
	human: "Written by hand, zero AI",
	"ai-edited": "Written by a person; AI helped with formatting and small edits",
	"ai-assisted": "Written with significant help from AI",
	"ai-written": "Written entirely by AI",
};

/**
 * The typeface a documentation page's body is set in (site.css, .prose[data-face]): Geist Serif
 * where a person wrote the words (with at most small AI edits), Geist Mono where AI wrote them or
 * helped significantly.
 */
export type DocFace = "serif" | "mono";
export const AUTHORSHIP_FACE: Readonly<Record<Authorship, DocFace>> = {
	human: "serif",
	"ai-edited": "serif",
	"ai-assisted": "mono",
	"ai-written": "mono",
};

/** What "Copy page" (src/docs/Page.tsx) is doing, one at a time: offered (the only state it can be clicked in), copying, and what the copy came to. */
export type CopyState = "offered" | "copying" | "copied" | "failed";
export const COPY_STATES: readonly CopyState[] = ["offered", "copying", "copied", "failed"];
/** The button's words in each state. */
export const COPY_LABELS: Readonly<Record<CopyState, string>> = { offered: "Copy page", copying: "Copying", copied: "Copied", failed: "Copy failed" };
/** How long "Copied" or "Copy failed" stays before the button offers itself again, in ms. */
export const COPY_SHOWN_FOR = 2000;

/** The documentation's first page. */
export const DOCS_HOME = "/docs/";

/** What the application holds of a documentation page; its body is a chunk of its own, loaded ahead (src/app.tsx). */
export type DocMeta = {
	/** Its address: /docs/glossary, /docs/api/. */
	address: string;
	/** Its HTML file in the built site, which the host serves at its own address too. */
	file: string;
	section: SectionId;
	/** The page's `# Title`, as text. */
	title: string;
	/** Its <title>. */
	documentTitle: string;
	/** Its first paragraph, as text: the description in <head>. */
	description: string;
	/** The address of its Markdown: /docs/glossary.md, /docs/index.md. */
	markdown: string;
	/** Who wrote it (AUTHORSHIP says it in words). */
	authorship: Authorship;
};

/** A documentation page's <title>. */
export const documentTitle = (title: string): string => `LedgerMath: ${title}`;
