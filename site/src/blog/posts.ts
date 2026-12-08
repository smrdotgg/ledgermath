// The blog's posts: who wrote each, the day it was published, and what the application knows of
// each. Plain TypeScript with no JSX, shared by the build (scripts/docs.ts, buildBlog, which renders
// each post from its Markdown in site/content/blog/) and the application (src/app.tsx and
// ./Shell.tsx, which the build hands each post's meta as a generated module:
// virtual:ledgermath-docs, see ../docs/content.d.ts).
//
// The documentation says nothing of who wrote it and is set in Geist Mono throughout; a post says
// who wrote it, just below its title, and its typeface follows from that (AUTHORSHIP_FACE).

/**
 * Who wrote a post, as the post says of itself, from least AI to most: a person alone; a person,
 * with AI used for formatting and other small things; a person with AI used significantly; AI
 * alone. Each post's is declared in POST_FACTS.
 */
export type Authorship = "human" | "ai-edited" | "ai-assisted" | "ai-written";

/** What each post says of who wrote it: on the page, just below its title, and at the end of its Markdown. */
export const AUTHORSHIP: Readonly<Record<Authorship, string>> = {
	human: "Written by hand, zero AI",
	"ai-edited": "Written by a person; AI helped with formatting and small edits",
	"ai-assisted": "Written with significant help from AI",
	"ai-written": "Written entirely by AI",
};

/**
 * The typeface a post's body is set in (site.css, .prose[data-face]): Geist Serif where a person
 * wrote the words (with at most small AI edits), Geist Mono where AI wrote them or helped
 * significantly.
 */
export type PostFace = "serif" | "mono";
export const AUTHORSHIP_FACE: Readonly<Record<Authorship, PostFace>> = {
	human: "serif",
	"ai-edited": "serif",
	"ai-assisted": "mono",
	"ai-written": "mono",
};

export type PostFacts = {
	/** Who wrote it, shown on the page and at the end of its Markdown (AUTHORSHIP). */
	authorship: Authorship;
	/** The day it was published, YYYY-MM-DD. */
	date: string;
};

/**
 * Every post's source, and its facts. The build fails on a post this list does not name and on a
 * name here that is no post's source, so a post added later is added here too.
 */
export const POST_FACTS: Readonly<Record<string, PostFacts>> = {
	"site/content/blog/what-is-ledgermath.md": { authorship: "human", date: "2026-12-04" },
};

/** Where the posts' Markdown is, in the repository. */
export const BLOG_CONTENT = "site/content/blog";

/** The blog's index, which lists every post. */
export const BLOG_HOME = "/blog";

/** What the application holds of a post; its body is a chunk of its own, loaded ahead (src/app.tsx). */
export type PostMeta = {
	/** Its address: /blog/what-is-ledgermath. */
	address: string;
	/** Its HTML file in the built site, which the host serves at its own address too. */
	file: string;
	/** The post's `# Title`, as text. */
	title: string;
	/** Its <title>. */
	documentTitle: string;
	/** Its first paragraph, as text: the description in <head>, and its summary on the index. */
	description: string;
	/** The address of its Markdown: /blog/what-is-ledgermath.md. */
	markdown: string;
	/** Who wrote it (AUTHORSHIP says it in words). */
	authorship: Authorship;
	/** The day it was published, YYYY-MM-DD. */
	date: string;
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A post's day as the pages say it: 4 December 2026. The same on the server and in every browser, whatever its locale. */
export function postDate(date: string): string {
	const [year, month, day] = date.split("-").map(Number);
	return `${day} ${MONTHS[(month ?? 1) - 1]} ${year}`;
}
