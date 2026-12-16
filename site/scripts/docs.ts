/**
 * The documentation, from Markdown to pages: run by the build (scripts/build.ts), never in the
 * browser. Every page has one source, a Markdown file, and the site serves both the HTML rendered
 * from it and the Markdown itself, so the two cannot differ (ADR-0037).
 *
 * The pages, by section (SECTIONS):
 *
 *  - /docs/: the contents of every section (contentsMarkdown), below site/content/docs/index.md
 *    when that file exists; then the hand-written pages START_ORDER names, in its order;
 *  - the API reference: the Markdown scripts/api-reference.ts writes from the schemas, built
 *    afresh at every build and never kept in the repository (docs/api/*.md), and the machines
 *    page it writes from schedule.json (docs/machines.md);
 *  - each benchmark the schedule runs: benchmarks/<name>/README.md, at /docs/benchmarks/<name>;
 *  - every other site/content/docs/**.md, at the address its path gives.
 *
 * A page src/docs/pages.ts names in FOR_AGENTS_ALONE is written for agents alone:
 * the build serves its Markdown, and llms.txt and /docs/index.md list it by its Markdown, MARKDOWN_ONLY
 * first in its description; but it has no HTML page, no route and no chunk, and neither the list of
 * pages nor /docs/ as the site shows it names it. A link to it from a page the site shows leads to
 * its Markdown.
 *
 * Each source keeps one contract (CONTRIBUTING.md; the tests of the generator and of the
 * benchmark pages hold theirs): GitHub-flavoured Markdown with no front matter and no image, no
 * HTML but <details> and <summary>, the first line `# Title` and the first block after it (after
 * any headings, `## Section`) a paragraph, the page's description. A source that breaks it fails the build, with the file and
 * the reason, as does every link with no target (checkLinks): a /docs/… address that is no page,
 * a #fragment that is no heading of its page, a file of the repository that is not there, or an
 * address outside the site the site does not link to (the API, the repository's files, and the
 * addresses src/pages.text.ts names in OUTSIDE_LINKS).
 *
 * Links are made into the site's own: /docs/… and https://ledgermath.com/docs/… become /docs/…
 * (the router's), a #fragment on the same page carries target="_self" (the browser's own jump), a
 * file of the repository, linked relatively from its README, becomes its address on GitHub (in the
 * served Markdown too, where the relative link would lead nowhere), and links to the API stay.
 * The build then holds each page's served Markdown to its HTML (servedProblems): its links, parsed
 * again, lead where the HTML's do, one for one, and its code is the source's, byte for byte, so a
 * link the rewriting misses or text it rewrites that is no link fails the build.
 * Headings get GitHub's anchors (headingSlug), which the generated pages link to.
 *
 * The blog (buildBlog) is made the same way, from site/content/blog/<name>.md, at /blog/<name>,
 * with the same contract, links and check of its served Markdown; it may link to any page of the
 * documentation. Unlike a documentation page, every post says who wrote it (src/blog/posts.ts,
 * AUTHORSHIP, as POST_FACTS declares for its source): its HTML shows it just below its title
 * (render, a tag of class doc-authorship after the <h1>), and its served Markdown ends with it,
 * after a rule.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { Marked, type Token, type Tokens } from "marked";
import { DOCS_ADDRESSES, isDocsAddress } from "../../scripts/lib/docs-addresses";
import { HEADLINE_CHOICES } from "../src/data/headline";
import { AUTHORSHIP, AUTHORSHIP_FACE, type Authorship, BLOG_CONTENT, BLOG_HOME, POST_FACTS, type PostFacts, type PostMeta } from "../src/blog/posts";
import { FOR_AGENTS_ALONE } from "../src/docs/pages";
import { docsTableUnsorted } from "../src/docs/tables";
import { type DocMeta, DOCS_HOME, documentTitle, SECTIONS, type SectionId } from "../src/docs/sections";
import { API_ORIGIN, HOME, OUTSIDE_LINKS, REPOSITORY_FILES } from "../src/pages.text";

export { BLOG_HOME, DOCS_HOME, SECTIONS, type SectionId };

/** The site's address: absolute links in the served Markdown and llms.txt are under it. */
export const SITE_ORIGIN = "https://ledgermath.com";

/** The hand-written pages of the first section, after /docs/, in this order. */
const START_ORDER = ["/docs/from-a-question-to-a-number", "/docs/feedback"];

/** The order of the last section's pages that are known; any other hand-written page follows them, by address. */
const REFERENCE_ORDER = ["/docs/machines", "/docs/methods", "/docs/prices", "/docs/glossary"];

/** Where the generated pages come from. */
const GENERATOR = "scripts/api-reference.ts";

/** The title and description of /docs/ while site/content/docs/index.md does not exist. */
export const CONTENTS_TITLE = "Documentation";
export const CONTENTS_DESCRIPTION =
	"Every page of LedgerMath's documentation, by section. Each is also served as plain Markdown, and `/llms.txt` lists them for agents, with the pages written for agents alone.";

/** What a post's served Markdown ends with, after a rule: who wrote it. */
export const authorshipLine = (authorship: Authorship): string => `Authorship: ${AUTHORSHIP[authorship]}.`;
/** What a post's served Markdown ends with: a rule, then who wrote it. */
export const authorshipTrailer = (authorship: Authorship): string => `\n---\n\n${authorshipLine(authorship)}\n`;
/** MARKDOWN with a line break at its end, if it has none. */
const lineEnded = (markdown: string): string => (markdown.endsWith("\n") ? markdown : `${markdown}\n`);
/**
 * MARKDOWN, ending with who wrote it: the Markdown as it is, every byte of its end kept (a line
 * break added if it has none), then authorshipTrailer.
 */
export const withAuthorship = (markdown: string, authorship: Authorship): string => `${lineEnded(markdown)}${authorshipTrailer(authorship)}`;

/**
 * Who wrote the post whose served Markdown is MARKDOWN, as its end says, or null when it does not
 * end with that: the line is read as the Markdown is, a paragraph of its own after a rule, both at
 * the top level, so a line swallowed by what comes before it (a fenced block left open, say) is none.
 */
export function authorshipOf(markdown: string): Authorship | null {
	const blocks = (lexer.lexer(markdown) as Token[]).filter((token) => token.type !== "space");
	const [rule, last] = blocks.slice(-2);
	if (rule?.type !== "hr" || last?.type !== "paragraph") return null;
	const level = (Object.keys(AUTHORSHIP) as Authorship[]).find((each) => (last as Tokens.Paragraph).text === authorshipLine(each));
	return level !== undefined && markdown.endsWith(authorshipTrailer(level)) ? level : null;
}

/** What llms.txt says first in the description of a page written for agents alone, which the site serves as Markdown only; and /docs/index.md, which lists it too. */
export const MARKDOWN_ONLY = "(Markdown only)";
/** The heading the contents take on /docs/ below site/content/docs/index.md, once it exists. */
export const CONTENTS_HEADING = "All pages";

/** One page's or post's source, before it is rendered: what reading it and its links needs. */
type MarkdownSource = {
	address: string;
	/** Where it comes from, for messages: a file of the repository, or what generated it. */
	source: string;
	/** The directory of the repository its relative links are read from, or null for a generated page. */
	directory: string | null;
	markdown: string;
	/** Whether it is for agents alone (src/docs/pages.ts): never a post. */
	aiOnly: boolean;
};

/** One documentation page's source, before it is rendered. */
export type DocsSource = MarkdownSource & { section: SectionId };

/** One page, rendered. */
export type DocsPage = {
	address: string;
	section: SectionId;
	source: string;
	/** Its HTML file in the built site: docs/glossary/index.html, docs/index.html. */
	file: string;
	/** Its Markdown file, and the address it is served at: docs/glossary.md, /docs/glossary.md; docs/index.md for /docs/. */
	markdownFile: string;
	markdownAddress: string;
	/** The `# Title`, as text. */
	title: string;
	/** The first paragraph, as text: the page's description. */
	description: string;
	/** The first paragraph as Markdown, on one line. */
	summary: string;
	/** The Markdown the site serves for the page. */
	markdown: string;
	/** The page's body, rendered from that Markdown. */
	html: string;
	/** The ids of its headings, in order. */
	ids: string[];
	/** Written for agents alone: its Markdown is served and llms.txt lists it, and the site shows it nowhere. */
	aiOnly: boolean;
};

/** The error the documentation's build fails with: every problem, one a line. */
export class DocsError extends Error {
	constructor(readonly problems: readonly string[]) {
		super(`the documentation does not build:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
	}
}

// ---------------------------------------------------------------- addresses

/** A page's HTML file: docs/glossary/index.html for /docs/glossary, docs/api/index.html for /docs/api/. */
export const pageFile = (address: string): string => (address.endsWith("/") ? `${address.slice(1)}index.html` : `${address.slice(1)}/index.html`);

/**
 * A page's Markdown file, as llms.txt's convention has it: the address with .md added, or, for an
 * address that ends in a slash (no file name), index.md in it. docs/glossary.md, docs/index.md.
 */
export const markdownFile = (address: string): string => (address.endsWith("/") ? `${address.slice(1)}index.md` : `${address.slice(1)}.md`);

/** The address a hand-written file is served at: site/content/docs/glossary.md is /docs/glossary, an index.md its directory's. */
export function addressOf(relativePath: string): string {
	const path = relativePath.split(sep).join("/").replace(/\.md$/, "");
	if (path === "index") return DOCS_HOME;
	if (path.endsWith("/index")) return `${DOCS_HOME}${path.slice(0, -"index".length)}`;
	return `${DOCS_HOME}${path}`;
}

// ---------------------------------------------------------------- text

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (text: string): string =>
	text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
		if (name[0] === "#") {
			const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
/** TEXT for HTML, in text or in a quoted attribute. */
export const escapeHtml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Inline tokens as the text a reader sees: code as it is, emphasis and links as their words, HTML left out. */
function plain(tokens: readonly Token[] | undefined): string {
	let out = "";
	for (const token of tokens ?? []) {
		switch (token.type) {
			case "text":
				out += token.tokens ? plain(token.tokens) : decode(token.text as string);
				break;
			case "escape":
			case "codespan":
				out += token.text;
				break;
			case "br":
				out += " ";
				break;
			case "html":
			case "image":
				break;
			default: {
				const other = token as Tokens.Generic;
				out += other.tokens ? plain(other.tokens) : decode(String(other.text ?? ""));
			}
		}
	}
	return out;
}

/**
 * A heading's anchor as GitHub makes it from its text: lower case, every character but letters,
 * marks, digits, spaces, - and _ dropped, each space a -. The same rule as the generator's
 * (scripts/lib/api-reference.ts, headingSlug), whose pages link to it.
 */
export function headingSlug(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N} _-]/gu, "")
		.replaceAll(" ", "-");
}

// ---------------------------------------------------------------- reading one page

/** Every token, depth first, the inline tokens of tables and lists included. */
function* allTokens(tokens: readonly Token[]): Generator<Token> {
	for (const token of tokens) {
		yield token;
		if (token.type === "table") {
			const table = token as Tokens.Table;
			for (const cell of [...table.header, ...table.rows.flat()]) yield* allTokens(cell.tokens);
		} else if (token.type === "list") {
			for (const item of (token as Tokens.List).items) yield* allTokens([item]);
		} else if ((token as Tokens.Generic).tokens) yield* allTokens((token as Tokens.Generic).tokens!);
	}
}

const HTML_TAG = /<!--[\s\S]*?-->|<\/?([A-Za-z][A-Za-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

type Lexed<S extends MarkdownSource = DocsSource> = {
	source: S;
	tokens: Token[];
	title: string;
	description: string;
	summary: string;
	/** Each heading token's id. */
	ids: Map<Token, string>;
	problems: string[];
};

const lexer = new Marked({ gfm: true });

/** Reads one source: its tokens, its title and description, its headings' ids, and what breaks the contract. */
function lex<S extends MarkdownSource>(source: S): Lexed<S> {
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${source.source}: ${what}`);
	const { markdown } = source;
	if (markdown.startsWith("---")) say("starts with front matter, which the documentation has none of");
	if (!/^# \S/.test(markdown)) say("its first line is not a title (`# Title`)");
	const tokens = lexer.lexer(markdown) as Token[];
	const blocks = tokens.filter((token) => token.type !== "space");
	const first = blocks[0];
	const title = first?.type === "heading" && (first as Tokens.Heading).depth === 1 ? plain((first as Tokens.Heading).tokens).trim() : "";
	// The first block after the title and any headings that follow it (a page may open on a `## Section`).
	const opening = blocks.slice(1).find((token) => token.type !== "heading" || (token as Tokens.Heading).depth === 1);
	let description = "";
	let summary = "";
	if (opening?.type === "paragraph") {
		const paragraph = opening as Tokens.Paragraph;
		description = plain(paragraph.tokens).replace(/\s+/g, " ").trim();
		// As Markdown, with each link left as its words: it is shown on other pages (/docs/'s
		// contents), where a link's target, a relative one above all, would not be this page's.
		let text = paragraph.text;
		for (const token of allTokens(paragraph.tokens)) if (token.type === "link") text = text.split(token.raw).join((token as Tokens.Link).text);
		summary = text.replace(/\s+/g, " ").trim();
	} else say("the first block after the title and its headings is not a paragraph, the page's description");
	if (blocks.filter((token) => token.type === "heading" && (token as Tokens.Heading).depth === 1).length > 1) say("has more than one title (`# …`)");

	const ids = new Map<Token, string>();
	const seen = new Map<string, number>();
	for (const token of allTokens(tokens)) {
		if (token.type === "heading") {
			// GitHub's anchors: a repeated one gets -1, -2, … in the order they come.
			const base = headingSlug(plain((token as Tokens.Heading).tokens));
			const count = seen.get(base) ?? 0;
			seen.set(base, count + 1);
			ids.set(token, count === 0 ? base : `${base}-${count}`);
		} else if (token.type === "image") {
			say(`has an image (${JSON.stringify((token as Tokens.Image).href)}): the documentation has none`);
		} else if (token.type === "html") {
			for (const match of (token as Tokens.HTML).text.matchAll(HTML_TAG)) {
				const name = match[1]?.toLowerCase();
				if (name === undefined) continue; // a comment
				if (name !== "details" && name !== "summary") say(`holds HTML other than <details> and <summary>: ${JSON.stringify(match[0])}`);
				else if ((match[2] ?? "").trim() !== "" && (match[2] ?? "").trim() !== "open") say(`gives <${name}> attributes: ${JSON.stringify(match[0])}`);
			}
		}
	}
	return { source, tokens, title, description, summary, ids, problems };
}

/** A page's title and description, read from its Markdown as the build reads them; and what breaks the contract, if anything. */
export function describeMarkdown(markdown: string, source = "the page"): { title: string; description: string; problems: string[] } {
	const { title, description, problems } = lex({ address: "", source, directory: null, markdown, aiOnly: false });
	return { title, description, problems };
}

// ---------------------------------------------------------------- links

/** What the site may link to outside itself: the API, the repository's files on GitHub, and each address OUTSIDE_LINKS names, whole. */
export function linkOutAllowed(href: string): boolean {
	return href.startsWith(API_ORIGIN) || REPOSITORY_FILES.some((prefix) => href.startsWith(prefix) && href.length > prefix.length) || OUTSIDE_LINKS.includes(href);
}

/** What a link's check needs of the page it leads to: its address, whether it is for agents alone, and its headings' ids. */
type Linkable = { source: { address: string; aiOnly: boolean }; ids: ReadonlyMap<unknown, string> };

/** The page an address inside the site names, with its fragment, or null: /docs/api, /docs/api/ and /docs/api/index.html all name /docs/api/. */
function pageAt(path: string, pages: ReadonlyMap<string, Linkable>): string | null {
	const bare = path.replace(/\/index\.html$/, "/");
	for (const candidate of [bare, bare.endsWith("/") ? bare.slice(0, -1) : `${bare}/`]) if (pages.has(candidate)) return candidate;
	return null;
}

type Rewritten = { href: string; target?: "_self" | "_blank"; rel?: string };

/**
 * Where a link of PAGE goes in the site, or the problem with it. HREF as written; REPOSITORY the
 * checkout the relative links are read from.
 */
function rewrite(href: string, page: Lexed<MarkdownSource>, pages: ReadonlyMap<string, Linkable>, repository: string): Rewritten | string {
	const ids = (address: string) => new Set(pages.get(address)!.ids.values());
	const hash = href.indexOf("#");
	const [before, fragment] = hash < 0 ? [href, null] : [href.slice(0, hash), href.slice(hash + 1)];
	const named = (address: string): string | null => {
		if (fragment === null || fragment === "") return null;
		let id: string;
		try {
			id = decodeURIComponent(fragment);
		} catch {
			return `${href}: its fragment does not decode`;
		}
		return ids(address).has(id) ? null : `${href}: ${address === page.source.address ? "this page" : address} has no heading #${id}`;
	};
	if (before === "") {
		const problem = named(page.source.address);
		return problem ?? { href, target: "_self" };
	}
	let path: string | null = null;
	if (before.startsWith(`${SITE_ORIGIN}/`)) path = before.slice(SITE_ORIGIN.length);
	else if (before.startsWith("/") && !before.startsWith("//")) path = before;
	if (path !== null) {
		if (/[?]/.test(path)) return `${href}: a link inside the site with a query`;
		const address = path === "/" ? "/" : pageAt(path, pages);
		if (address === null) return `${href}: no page of the site is at ${path}`;
		if (address === "/") return fragment === null ? { href: "/" } : `${href}: a link to a place on the home page`;
		const problem = named(address);
		if (problem) return problem;
		// A page for agents alone has no page of the site to go to: from a page the site shows, the
		// link leads to its Markdown, a file the browser loads itself.
		const there = pages.get(address)!.source;
		if (there.aiOnly && !page.source.aiOnly) return { href: `/${markdownFile(address)}${fragment === null ? "" : `#${fragment}`}`, target: "_self" };
		const to = `${address}${fragment === null ? "" : `#${fragment}`}`;
		return address === page.source.address && fragment !== null ? { href: to, target: "_self" } : { href: to };
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(before) || before.startsWith("//")) {
		return linkOutAllowed(href) ? { href, target: "_blank", rel: "noopener" } : `${href}: the site links outside itself only to ${API_ORIGIN}, to the repository's files (${REPOSITORY_FILES.join(", ")}) and to the addresses src/pages.text.ts names in OUTSIDE_LINKS (${OUTSIDE_LINKS.join(", ")})`;
	}
	// A relative link: a file or directory of the repository, from the source's own directory.
	if (page.source.directory === null) return `${href}: a relative link in a generated page`;
	let decoded: string;
	try {
		decoded = decodeURIComponent(before);
	} catch {
		return `${href}: does not decode`;
	}
	const target = resolve(repository, page.source.directory, decoded);
	const inside = relative(repository, target);
	if (inside === "" || inside.startsWith("..") || inside.split(sep).includes(".git")) return `${href}: not a file of the repository`;
	if (!existsSync(target)) return `${href}: the repository has no ${inside.split(sep).join("/")}`;
	const kind = statSync(target).isDirectory() ? REPOSITORY_FILES[1]! : REPOSITORY_FILES[0]!;
	return { href: `${kind}${inside.split(sep).map(encodeURIComponent).join("/")}${fragment === null ? "" : `#${fragment}`}`, target: "_blank", rel: "noopener" };
}

// ---------------------------------------------------------------- rendering

/** The text of a table's header, for the name of the box that scrolls it: its column headings, or its first column's when it has none. */
const tableWords = (table: Tokens.Table): string => {
	const heads = table.header.map((cell) => plain(cell.tokens).trim()).filter(Boolean);
	const words = (heads.length > 0 ? heads : table.rows.map((row) => plain(row[0]?.tokens).trim()).filter(Boolean)).join(", ");
	return words.length > 100 ? `${words.slice(0, 99)}…` : words;
};

/**
 * Renders PAGE's tokens to HTML, with its links rewritten (LINKS) and its headings' ids; and, for a
 * post (AUTHORSHIP given), just below its title (the one `# Title`, its first line), who wrote it,
 * where the eye goes after the title. In the body, so that it comes with the page: with JavaScript
 * off, and swapped with the body when the reader goes to another page.
 */
function render(page: Lexed<MarkdownSource>, links: ReadonlyMap<Token, Rewritten>, authorship: Authorship | null = null): string {
	const marked = new Marked({ gfm: true });
	const align = (value: Tokens.TableCell["align"]) => (value ? ` class="align-${value}"` : "");
	// Each table's box is a region a screen reader lists by name, so no two on a page share one.
	const named = new Map<string, number>();
	const tableName = (table: Tokens.Table) => {
		const words = tableWords(table);
		const count = (named.get(words) ?? 0) + 1;
		named.set(words, count);
		return `Table: ${words}${count > 1 ? ` (${count})` : ""}`;
	};
	// The page's title: its first block, a `# Title` (lex). Only it is followed by who wrote a post,
	// never a heading inside another block (a `> # Quoted heading`).
	const first = page.tokens.find((token) => token.type !== "space");
	const title = first?.type === "heading" && (first as Tokens.Heading).depth === 1 ? first : undefined;
	marked.use({
		renderer: {
			heading(token) {
				const id = page.ids.get(token as Token);
				const tag = authorship !== null && token === title ? `<p class="doc-authorship">${escapeHtml(AUTHORSHIP[authorship])}</p>\n` : "";
				return `<h${token.depth}${id ? ` id="${escapeHtml(id)}"` : ""}>${this.parser.parseInline(token.tokens)}</h${token.depth}>\n${tag}`;
			},
			link(token) {
				const to = links.get(token as Token) ?? { href: token.href };
				const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
				return `<a href="${escapeHtml(to.href)}"${to.target ? ` target="${to.target}"` : ""}${to.rel ? ` rel="${to.rel}"` : ""}${title}>${this.parser.parseInline(token.tokens)}</a>`;
			},
			code(token) {
				const lang = token.lang?.match(/^\S+/)?.[0];
				// Focusable, so that the keyboard can scroll a long line into view.
				return `<pre tabindex="0"><code${lang ? ` class="language-${escapeHtml(lang)}"` : ""}>${escapeHtml(token.text)}</code></pre>\n`;
			},
			table(token) {
				const cell = (c: Tokens.TableCell, tag: "th" | "td", scope = "") => `<${tag}${scope}${align(c.align)}>${this.parser.parseInline(c.tokens)}</${tag}>`;
				// A table whose header row starts with an empty cell names its rows by its first column
				// (row headers); one whose header row is empty throughout has no header row at all.
				const empty = token.header.map((c) => c.text.trim() === "");
				const rowHeads = empty[0] === true;
				// A table of figures that compares things sorts by any column (src/docs/tables.ts says which
				// do not, and why): each head a button holding its words and an arrow, as every sortable
				// table of the site has (src/tables/SortHead.tsx), which the documentation's shell
				// (src/docs/Page.tsx) answers. The rows load in the Markdown's order, no head saying it is sorted.
				const sorts = !empty.every(Boolean) && docsTableUnsorted(token.header.filter((c, i) => !(i === 0 && rowHeads)).map((c) => plain(c.tokens).trim()), token.rows.length) === null;
				const sortHead = (c: Tokens.TableCell, i: number) => {
					const end = c.align === "right";
					return `<th scope="col" data-sort="c${i}"${end ? ` class="align-right sorts-end"` : align(c.align)}><button type="button" class="sorter"><span class="sorter-label">${this.parser.parseInline(c.tokens)}</span><span class="sorter-arrow" aria-hidden="true">↑</span></button></th>`;
				};
				const head = empty.every(Boolean) ? "" : `<thead><tr>${token.header.map((c, i) => (i === 0 && rowHeads ? "<td></td>" : sorts ? sortHead(c, i) : cell(c, "th", ' scope="col"'))).join("")}</tr></thead>\n`;
				const body = token.rows.map((row) => `<tr>${row.map((c, i) => (i === 0 && rowHeads ? cell(c, "th", ' scope="row"') : cell(c, "td"))).join("")}</tr>`).join("\n");
				// A wide table scrolls inside its own box, which the keyboard can reach and a screen reader names.
				return `<div class="table" role="region" tabindex="0" aria-label="${escapeHtml(tableName(token))}"><table>\n${head}${body ? `<tbody>\n${body}\n</tbody>\n` : ""}</table></div>\n`;
			},
		},
	});
	return marked.parser(page.tokens as Parameters<typeof marked.parser>[0]);
}

/**
 * The Markdown the site serves for a page: its source, with each relative link to a file of the
 * repository made its address on GitHub, since from https://ledgermath.com it would lead nowhere.
 */
function servedMarkdown(page: Lexed<MarkdownSource>, links: ReadonlyMap<Token, Rewritten>): string {
	const source = page.source.markdown;
	if (page.source.directory === null) return source;
	const isRelative = (href: string) => !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("/") && !href.startsWith("#");
	// Each relative address as written, and where it goes: a reference definition's links share its address.
	const absolute = new Map<string, string>();
	for (const token of allTokens(page.tokens)) {
		const to = token.type === "link" ? links.get(token) : undefined;
		if (to && isRelative((token as Tokens.Link).href)) absolute.set((token as Tokens.Link).href, to.href);
	}
	if (absolute.size === 0) return source;
	// Each link is rewritten where it stands in the source, never text that only looks like one in
	// code: the tokens come in the source's order, so a cursor walks the source past each code span,
	// code block and link in turn, and a fenced block (which in a list the lexer holds de-indented,
	// unlike the source) is skipped whole.
	const fenced = fencedBlocks(source);
	const find = (raw: string, from: number): number => {
		let at = source.indexOf(raw, from);
		for (let block = fenced.find(([start, end]) => at >= start && at < end); at >= 0 && block; block = fenced.find(([start, end]) => at >= start && at < end)) at = source.indexOf(raw, block[1]);
		return at;
	};
	let out = "";
	let cursor = 0;
	for (const token of allTokens(page.tokens)) {
		if (token.type === "code" || token.type === "codespan") {
			const at = source.indexOf(token.raw, cursor);
			if (at >= 0) {
				out += source.slice(cursor, at + token.raw.length);
				cursor = at + token.raw.length;
			}
			continue;
		}
		if (token.type !== "link" && token.type !== "def") continue;
		const to = absolute.get((token as Tokens.Link).href);
		const at = find(token.raw, cursor);
		if (at < 0) continue;
		out += source.slice(cursor, at) + (to ? withDestination(token as Tokens.Link | Tokens.Def, to) : token.raw);
		cursor = at + token.raw.length;
	}
	return out + source.slice(cursor);
}

/**
 * A link's or a reference definition's raw text with its destination made TO: the destination as
 * written, bare or in <angle brackets>, after the label's "](" or "]:" and any white space (a
 * definition's may be on the next line). The raw text as it is when the destination is not written
 * as the token's href (an escape in it, say): the check of the served Markdown (servedProblems)
 * then fails the build, naming the link.
 */
function withDestination(token: Tokens.Link | Tokens.Def, to: string): string {
	const raw = token.raw;
	const opening = token.type === "link" ? `[${(token as Tokens.Link).text}](` : /^ {0,3}\[(?:\\.|[^\\\]])*\]:/.exec(raw)?.[0];
	if (!opening || !raw.startsWith(opening)) return raw;
	const rest = raw.slice(opening.length);
	const before = /^\s*<?/.exec(rest)![0].length;
	return rest.startsWith(token.href, before) ? raw.slice(0, opening.length + before) + to + rest.slice(before + token.href.length) : raw;
}

/**
 * Where SOURCE's fenced code blocks are, as [start, end) offsets: from a line opening with ``` or
 * ~~~ (indented or not, in a block quote or not) to the line that closes it, or, in a block quote,
 * to the first line that is not quoted.
 */
function fencedBlocks(source: string): [number, number][] {
	const blocks: [number, number][] = [];
	let open: { fence: string; start: number; quoted: boolean } | null = null;
	let at = 0;
	for (const line of source.split("\n")) {
		const end = at + line.length + 1;
		if (open?.quoted && !/^\s*>/.test(line)) {
			blocks.push([open.start, at]);
			open = null;
		}
		if (open === null) {
			const opening = /^((?:\s*>)*)\s*(`{3,}|~{3,})/.exec(line);
			if (opening) open = { fence: opening[2]!, start: at, quoted: opening[1] !== "" };
		} else if (new RegExp(`^(?:\\s*>)*\\s*${open.fence[0] === "`" ? "`" : "~"}{${open.fence.length},}\\s*$`).test(line)) {
			blocks.push([open.start, end]);
			open = null;
		}
		at = end;
	}
	if (open !== null) blocks.push([open.start, source.length]);
	return blocks;
}

/**
 * Where a page's served Markdown and its HTML disagree, one line each, so that a link the rewriting
 * of servedMarkdown misses, or text it rewrites that is no link (in an example), fails the build:
 * the links of the served Markdown, parsed again, must lead where the HTML's links lead, one for
 * one and in order, each read from the address it is served at (a page's forms, /docs/api,
 * /docs/api/, /docs/api/index.html and its Markdown, all name the page); and its code spans and
 * blocks must be those of SOURCE, the page's Markdown as written, byte for byte. A post's (one
 * with an authorship) is read without the line it ends with, who wrote the post (withAuthorship),
 * which it must end with as a paragraph of its own (authorshipOf). PAGES are every page of the
 * documentation (and, for a post, every post). FOR_AGENTS are the pages for
 * agents alone whose Markdown the served Markdown links to and the HTML does not, on purpose (on
 * /docs/, whose Markdown lists them): for each, the comparison leaves out the contents' line for it,
 * the last link written to its Markdown address (/docs/….md), as the contents write it after any
 * words of site/content/docs/index.md; a link those words make to the page, which can only be to
 * its address (the build has no page at a .md address), is compared as any other.
 */
export function servedProblems(
	page: Pick<DocsPage, "source" | "address" | "markdownAddress" | "markdown" | "html"> & { authorship?: Authorship },
	source: string,
	pages: readonly Pick<DocsPage, "address" | "markdownAddress">[],
	forAgents: readonly string[] = [],
): string[] {
	const forms = new Map<string, string>();
	for (const other of pages) {
		const bare = other.address.replace(/\/$/, "");
		for (const form of [bare, `${bare}/`, `${bare}/index.html`, other.markdownAddress]) forms.set(form, other.address);
	}
	const leadsTo = (href: string, from: string): string => {
		let url: URL;
		try {
			url = new URL(href, `${SITE_ORIGIN}${from}`);
		} catch {
			return `nowhere (${href})`;
		}
		return url.origin === SITE_ORIGIN ? `${forms.get(url.pathname) ?? url.pathname}${url.search}${url.hash}` : url.href;
	};
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${page.source}: ${what}`);
	const trailer = page.authorship === undefined ? "" : authorshipTrailer(page.authorship);
	if (page.authorship !== undefined && authorshipOf(page.markdown) !== page.authorship) say(`its served Markdown does not end with who wrote it, a paragraph of its own after a rule: ${JSON.stringify(trailer)}`);
	const reread = lexer.lexer(trailer !== "" && page.markdown.endsWith(trailer) ? page.markdown.slice(0, -trailer.length) : page.markdown) as Token[];
	const written = [...allTokens(reread)].filter((token) => token.type === "link").map((token) => (token as Tokens.Link).href);
	const listed = new Set<number>();
	for (const address of forAgents) {
		const markdown = pages.find((other) => other.address === address)?.markdownAddress ?? `/${markdownFile(address)}`;
		const at = written.lastIndexOf(markdown);
		if (at < 0 || listed.has(at)) say(`its served Markdown does not list ${address}, a page for agents alone`);
		else listed.add(at);
	}
	const inMarkdown = written.filter((_, i) => !listed.has(i)).map((href) => leadsTo(href, page.markdownAddress));
	const inHtml = [...page.html.matchAll(/<a href="([^"]*)"/g)].map((match) => leadsTo(decode(match[1]!), page.address));
	const nth = (i: number) => `link ${i + 1}`;
	if (inMarkdown.length !== inHtml.length) say(`its served Markdown has ${inMarkdown.length} links and its HTML ${inHtml.length}`);
	for (let i = 0; i < Math.min(inMarkdown.length, inHtml.length); i++) {
		if (inMarkdown[i] !== inHtml[i]) say(`${nth(i)} leads to ${inMarkdown[i]} in its served Markdown and to ${inHtml[i]} in its HTML`);
	}
	const code = (tokens: readonly Token[]) => [...allTokens(tokens)].filter((token) => token.type === "code" || token.type === "codespan").map((token) => token.raw);
	const asWritten = code(lexer.lexer(lineEnded(source)) as Token[]);
	const served = code(reread);
	if (asWritten.length !== served.length) say(`its served Markdown has ${served.length} code spans and blocks, its source ${asWritten.length}`);
	for (let i = 0; i < Math.min(asWritten.length, served.length); i++) {
		if (asWritten[i] !== served[i]) say(`code span or block ${i + 1} is served as ${JSON.stringify(served[i])}, not as written, ${JSON.stringify(asWritten[i])}`);
	}
	return problems;
}

// ---------------------------------------------------------------- the sources

/** Every *.md under DIR, as paths relative to it, sorted. */
function markdownFiles(dir: string, under = ""): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(join(dir, under), { withFileTypes: true })
		.flatMap((entry) => {
			const path = under ? `${under}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return markdownFiles(dir, path);
			return entry.name.endsWith(".md") ? [path] : [];
		})
		.sort();
}

/** The API reference's Markdown, written by scripts/api-reference.ts into a new directory under WORK: its files, by path (docs/api/index.md, …). */
export function generateApiReference(repository: string, work: string): Map<string, string> {
	const out = mkdtempSync(join(work, ".api-reference-"));
	const run = Bun.spawnSync([process.execPath, join(repository, "scripts", "api-reference.ts"), "--out", out], { cwd: repository, stdout: "pipe", stderr: "pipe", env: process.env });
	if (run.exitCode !== 0) {
		const said = `${run.stderr.toString()}${run.stdout.toString()}`.trim();
		const packages = /Cannot find (package|module)|ResolveMessage/.test(said) ? " (it needs the repository's packages: run `bun install --frozen-lockfile` at the repository's root)" : "";
		throw new DocsError([`scripts/api-reference.ts failed${packages}: ${said}`]);
	}
	const files = new Map<string, string>();
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else files.set(relative(out, path).split(sep).join("/"), readFileSync(path, "utf8"));
		}
	};
	walk(out);
	return files;
}

/** The benchmarks the schedule runs, in the home table's order, then any other by name. */
export function scheduledBenchmarks(repository: string): string[] {
	const schedule = JSON.parse(readFileSync(join(repository, "schedule.json"), "utf8")) as { benchmarks: { name: string }[] };
	const names = [...new Set(schedule.benchmarks.map((entry) => entry.name))];
	const order = HEADLINE_CHOICES.map((choice) => choice.benchmark);
	const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
	return names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Every page's source but /docs/'s contents, in the order of the navigation: REPOSITORY the
 * checkout, GENERATED the API reference's files (generateApiReference). Each page whose source
 * FOR_AGENTS (src/docs/pages.ts) names is for agents alone.
 */
export function docsSources(repository: string, generated: ReadonlyMap<string, string>, forAgents: readonly string[] = FOR_AGENTS_ALONE): { sources: DocsSource[]; start: DocsSource | null; problems: string[] } {
	const problems: string[] = [];
	const used = new Set<string>();
	/** SOURCE, for agents alone if ORIGIN is named so. */
	const withFacts = (origin: string, source: Omit<DocsSource, "aiOnly">): DocsSource => {
		used.add(origin);
		return { ...source, aiOnly: forAgents.includes(origin) };
	};
	const api: DocsSource[] = [];
	const reference: DocsSource[] = [];
	const known = new Set<string>(DOCS_ADDRESSES);
	for (const [file, markdown] of generated) {
		const match = /^docs\/(.+)\.md$/.exec(file);
		const address = match ? addressOf(match[1]!) : null;
		if (!address || !known.has(address)) {
			problems.push(`${GENERATOR} wrote ${file}, whose address scripts/lib/docs-addresses.ts does not list`);
			continue;
		}
		const section = address.startsWith("/docs/api/") ? "api" : "reference";
		const source = withFacts(GENERATOR, { address, section, source: `${file}, written by ${GENERATOR}`, directory: null, markdown });
		(section === "api" ? api : reference).push(source);
	}
	api.sort((a, b) => DOCS_ADDRESSES.indexOf(a.address as never) - DOCS_ADDRESSES.indexOf(b.address as never));

	const benchmarks: DocsSource[] = scheduledBenchmarks(repository).flatMap((name) => {
		const file = join("benchmarks", name, "README.md");
		const path = join(repository, file);
		if (!existsSync(path)) problems.push(`${file} is missing: every benchmark the schedule runs has a page`);
		const origin = file.split(sep).join("/");
		return [withFacts(origin, { address: `${DOCS_HOME}benchmarks/${name}`, section: "benchmarks", source: origin, directory: dirname(file), markdown: existsSync(path) ? readFileSync(path, "utf8") : `# ${name}\n` })];
	});

	const content = join(repository, "site", "content", "docs");
	let start: DocsSource | null = null;
	const starting: DocsSource[] = [];
	for (const path of markdownFiles(content)) {
		const address = addressOf(path);
		const file = posix.join("site/content/docs", path);
		const section = address === DOCS_HOME || START_ORDER.includes(address) ? "start" : "reference";
		const source = withFacts(file, { address, section, source: file, directory: dirname(file), markdown: readFileSync(join(content, path), "utf8") });
		if (address === DOCS_HOME) {
			if (source.aiOnly) problems.push(`${file}: /docs/ is the documentation's first page, which the site shows: it cannot be for agents alone`);
			start = source;
		} else (section === "start" ? starting : reference).push(source);
	}
	starting.sort((a, b) => START_ORDER.indexOf(a.address) - START_ORDER.indexOf(b.address));
	const rank = (address: string) => (REFERENCE_ORDER.includes(address) ? REFERENCE_ORDER.indexOf(address) : REFERENCE_ORDER.length);
	reference.sort((a, b) => rank(a.address) - rank(b.address) || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

	for (const origin of forAgents) if (!used.has(origin)) problems.push(`src/docs/pages.ts names ${origin}, which is no documentation page's source`);

	const sources = [...starting, ...api, ...benchmarks, ...reference];
	const at = new Map<string, string>();
	for (const source of start ? [start, ...sources] : sources) {
		const there = at.get(source.address);
		if (there) problems.push(`${source.source} and ${there} are both at ${source.address}`);
		at.set(source.address, source.source);
	}
	return { sources, start, problems };
}

/** One line of a list of pages, as llms.txt's convention has it: its title, linking to HREF, then its description, MARKDOWN_ONLY first for a page for agents alone. */
const listLine = (title: string, href: string, description: string, markdownOnly = false) => `- [${title.replace(/([\\[\]])/g, "\\$1")}](${href}): ${markdownOnly ? `${MARKDOWN_ONLY} ` : ""}${description}`;

/**
 * /docs/'s contents, as Markdown: every page the site shows but /docs/ itself, by section, each its
 * title linking to its page and its description (the first paragraph, as written). Under START
 * (site/content/docs/index.md) when there is one, under the heading CONTENTS_HEADING; otherwise a
 * page of its own, with CONTENTS_TITLE and CONTENTS_DESCRIPTION. FOR_AGENTS for /docs/index.md, the
 * Markdown agents read: each page for agents alone too, in its section, linking to its Markdown,
 * MARKDOWN_ONLY first in its description; the HTML page leaves them out, as the site shows them nowhere.
 */
export function contentsMarkdown(pages: readonly { address: string; section: SectionId; title: string; summary: string; aiOnly?: boolean }[], start: string | null, forAgents = false): string {
	const level = start === null ? "##" : "###";
	const blocks: string[] = start === null ? [`# ${CONTENTS_TITLE}`, CONTENTS_DESCRIPTION] : [start.trimEnd(), `## ${CONTENTS_HEADING}`];
	for (const section of SECTIONS) {
		const these = pages.filter((page) => page.section === section.id && page.address !== DOCS_HOME && (forAgents || !page.aiOnly));
		if (these.length === 0) continue;
		blocks.push(`${level} ${section.title}`, these.map((page) => (page.aiOnly ? listLine(page.title, `/${markdownFile(page.address)}`, page.summary, true) : listLine(page.title, page.address, page.summary))).join("\n"));
	}
	return `${blocks.join("\n\n")}\n`;
}

/**
 * llms.txt, as its convention has it (https://llmstxt.org): the site's name as the title, what
 * LedgerMath is as a quote (the home page's description), a line on where the numbers are, then
 * each section's pages, each a link to its Markdown with its description, a page for agents alone
 * among them, MARKDOWN_ONLY first in its description; then the blog's POSTS, under the convention's
 * "Optional" heading (BLOG_SECTION: what an agent may skip), each a link to its Markdown with its
 * description. An index of the pages, nothing of its own.
 */
export function llmsTxt(pages: readonly DocsPage[], posts: readonly BlogPost[] = []): string {
	const blocks = [
		"# LedgerMath",
		`> ${HOME.description}`,
		`The numbers are a data API of static JSON files, starting at ${API_ORIGIN}v1/index.json. Each page below is plain Markdown; the same page as HTML is at its address without \`.md\` (without \`index.md\` for an address that ends in a slash), but for a page marked ${MARKDOWN_ONLY}, which is written for agents and has no HTML.`,
	];
	for (const section of SECTIONS) {
		const these = pages.filter((page) => page.section === section.id);
		if (these.length === 0) continue;
		blocks.push(
			`## ${section.title}`,
			these.map((page) => listLine(page.title, `${SITE_ORIGIN}${page.markdownAddress}`, page.description, page.aiOnly)).join("\n"),
		);
	}
	if (posts.length > 0) blocks.push(`## ${BLOG_SECTION}`, posts.map((post) => listLine(post.title, `${SITE_ORIGIN}${post.markdownAddress}`, post.description)).join("\n"));
	return `${blocks.join("\n\n")}\n`;
}

/** llms.txt's heading for the blog's posts: the convention's section for what an agent may skip when it needs a shorter context. */
export const BLOG_SECTION = "Optional";

/** The pages llms.txt lists, as the checks read them back: each link's address and its title, and whether it is marked MARKDOWN_ONLY. */
export function readLlmsTxt(text: string): { title: string; url: string; markdownOnly: boolean }[] {
	return [...text.matchAll(/^- \[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\): ((?:\(Markdown only\) )?)/gm)].map((match) => ({ title: match[1]!.replace(/\\(.)/g, "$1"), url: match[2]!, markdownOnly: match[3] !== "" }));
}

// ---------------------------------------------------------------- the application's modules

/** What the application holds of PAGE (src/docs/sections.ts). */
export const docMeta = (page: DocsPage): DocMeta => ({
	address: page.address,
	file: page.file,
	section: page.section,
	title: page.title,
	documentTitle: documentTitle(page.title),
	description: page.description,
	markdown: page.markdownAddress,
});

/** What the application holds of POST (src/blog/posts.ts). */
export const postMeta = (post: BlogPost): PostMeta => ({
	address: post.address,
	file: post.file,
	title: post.title,
	documentTitle: documentTitle(post.title),
	description: post.description,
	markdown: post.markdownAddress,
	authorship: post.authorship,
	date: post.date,
});

/** The pages the site shows, each an HTML page with a route and a chunk: every page but those for agents alone. */
export const shownPages = (pages: readonly DocsPage[]): DocsPage[] => pages.filter((page) => !page.aiOnly);

/** The module that sorts a documentation page's tables, which a page's body imports when it has one. */
const SORT_TABLES = resolve(import.meta.dir, "..", "src", "docs", "sortTables.ts");

/** The name of a page's module and of its chunk: docs-api-series for /docs/api/series, docs for /docs/. */
export const chunkName = (address: string): string => address.replace(/^\/|\/$/g, "").replaceAll("/", "-");

/**
 * Writes the module the application imports as virtual:ledgermath-docs into DIR, and one module per
 * page beside it, of the pages the site shows (not those for agents alone, which it has no route
 * for), and of the blog's POSTS: DOC_PAGES, every such page's meta, in the navigation's order;
 * BLOG_POSTS, every post's meta, newest first; DOC_BODIES, each page's and post's body, a lazy()
 * component whose module holds its HTML, so that each is a chunk of its own, loaded when the router
 * preloads a link to it or navigates there (src/app.tsx); and LOADED, the pages and posts whose body
 * has loaded in this tab. A documentation page's article is set in Geist Mono (site.css, .prose); a
 * post's carries who wrote it (data-authorship) and the typeface that follows from it (data-face,
 * src/blog/posts.ts's AUTHORSHIP_FACE). Each lazy() is given its module's address under ROOT
 * (Vite's root), the key of the browser's build manifest that the server's render names the chunk
 * by, as Solid's Vite plugin would write it for a plain `lazy(() => import(…))`. Returns the
 * module's path.
 */
export function writeDocsModules(all: readonly DocsPage[], dir: string, root: string, posts: readonly BlogPost[] = []): string {
	const pages = shownPages(all);
	mkdirSync(join(dir, "pages"), { recursive: true });
	const modules = new Map<string, string>();
	const bodies: { address: string; source: string; html: string; attributes: string }[] = [
		...pages.map((page) => ({ address: page.address, source: page.source, html: page.html, attributes: "" })),
		...posts.map((post) => ({ address: post.address, source: post.source, html: post.html, attributes: ` data-face=${JSON.stringify(AUTHORSHIP_FACE[post.authorship])} data-authorship=${JSON.stringify(post.authorship)}` })),
	];
	for (const body of bodies) {
		const file = join(dir, "pages", `${chunkName(body.address)}.tsx`);
		modules.set(body.address, file);
		// The page's HTML, rendered from its Markdown: on the server inlined into the page, in the
		// browser set as the article's innerHTML, which hydration leaves as the server wrote it.
		// A page with a table that sorts (src/docs/tables.ts) answers its heads' clicks, from its own chunk.
		const sorts = body.html.includes(' data-sort="');
		const imports = sorts ? `import { sortDocsTable, wholeHead } from ${JSON.stringify(SORT_TABLES)};\n` : "";
		const handlers = sorts ? " onClick={sortDocsTable} onFocusIn={wholeHead}" : "";
		writeFileSync(file, `// ${body.address}, from ${body.source}. Written by site/scripts/docs.ts at build time.\n${imports}const html = ${JSON.stringify(body.html)};\n\nexport default function Body() {\n\treturn <article class="prose"${body.attributes} innerHTML={html}${handlers} />;\n}\n`);
	}
	const entry = join(dir, "docs.tsx");
	writeFileSync(
		entry,
		[
			"// The documentation's pages and the blog's posts, for the application (src/docs/content.d.ts). Written by site/scripts/docs.ts at build time.",
			'import { type Component, lazy } from "solid-js";',
			"",
			`export const DOC_PAGES = ${JSON.stringify(pages.map(docMeta), null, "\t")};`,
			"",
			`export const BLOG_POSTS = ${JSON.stringify(posts.map(postMeta), null, "\t")};`,
			"",
			"/** The pages and posts whose body has loaded in this tab: a chunk once loaded is never asked for again. */",
			"export const LOADED = new Set<string>();",
			"",
			"const body = (address: string, load: () => Promise<{ default: Component }>, moduleUrl: string) =>",
			"\tlazy(() => load().then((module) => (LOADED.add(address), module)), undefined, moduleUrl);",
			"",
			"export const DOC_BODIES = {",
			...bodies.map(({ address }) => {
				const file = modules.get(address)!;
				return `\t${JSON.stringify(address)}: body(${JSON.stringify(address)}, () => import(${JSON.stringify(`./${relative(dir, file).split(sep).join("/")}`)}), ${JSON.stringify(relative(root, file).split(sep).join("/"))}),`;
			}),
			"};",
			"",
		].join("\n"),
	);
	return entry;
}

// ---------------------------------------------------------------- the whole

/**
 * Every documentation page, rendered, in the navigation's order; or a DocsError naming every
 * problem. REPOSITORY is the checkout; GENERATED the API reference's files; FOR_AGENTS the sources
 * of the pages for agents alone (src/docs/pages.ts).
 */
export function buildDocs(repository: string, generated: ReadonlyMap<string, string>, forAgentsAlone: readonly string[] = FOR_AGENTS_ALONE): DocsPage[] {
	const { sources, start, problems } = docsSources(repository, generated, forAgentsAlone);
	// /docs/'s contents are made from the other pages' titles and descriptions, so those come first.
	const lexedOthers = sources.map(lex);
	const entries = lexedOthers.map((page) => ({ address: page.source.address, section: page.source.section, title: page.title, summary: page.summary, aiOnly: page.source.aiOnly }));
	const contents = contentsMarkdown(entries, start?.markdown ?? null);
	// /docs/index.md lists the pages for agents alone too, which /docs/ does not show.
	const contentsForAgents = contentsMarkdown(entries, start?.markdown ?? null, true);
	const forAgents = lexedOthers.filter((page) => page.source.aiOnly).map((page) => page.source.address);
	const forAgentsMarkdown = new Set(forAgents.map((address) => `/${markdownFile(address)}`));
	const home: DocsSource = start
		? { ...start, markdown: contents }
		: { address: DOCS_HOME, section: "start", source: "/docs/'s contents, generated from the pages (scripts/docs.ts)", directory: null, markdown: contents, aiOnly: false };
	const lexed = [lex(home), ...lexedOthers];
	for (const page of lexed) problems.push(...page.problems);
	const byAddress = new Map(lexed.map((page) => [page.source.address, page]));
	// The list the generated pages' links are held to (tests/api-reference.test.ts), held to the pages both ways.
	for (const address of DOCS_ADDRESSES) if (!byAddress.has(address)) problems.push(`${address} is listed in scripts/lib/docs-addresses.ts, and no page is there`);
	for (const page of lexed) if (!isDocsAddress(page.source.address)) problems.push(`${page.source.source} is at ${page.source.address}, which scripts/lib/docs-addresses.ts does not list: add it there`);

	/** The links of PAGE, rewritten (rewrite); a link with no target said. */
	const linksOf = (page: Lexed, say = true): Map<Token, Rewritten> => {
		const links = new Map<Token, Rewritten>();
		for (const token of allTokens(page.tokens)) {
			if (token.type !== "link") continue;
			const href = (token as Tokens.Link).href;
			// /docs/index.md's line for a page for agents alone links to its Markdown, as written.
			if (forAgentsMarkdown.has(href) && page.source.address === DOCS_HOME) {
				links.set(token, { href });
				continue;
			}
			const found = rewrite(href, page, byAddress, repository);
			if (typeof found === "string") {
				if (say) problems.push(`${page.source.source}: a link with no target, ${found}`);
			} else links.set(token, found);
		}
		return links;
	};
	// /docs/'s Markdown is the contents for agents (the same, and the pages for agents alone).
	const homeForAgents = lex({ ...home, markdown: contentsForAgents });

	const pages: DocsPage[] = [];
	for (const page of lexed) {
		const links = linksOf(page);
		const served = page === lexed[0] ? servedMarkdown(homeForAgents, linksOf(homeForAgents, false)) : servedMarkdown(page, links);
		pages.push({
			address: page.source.address,
			section: page.source.section,
			source: page.source.source,
			file: pageFile(page.source.address),
			markdownFile: markdownFile(page.source.address),
			markdownAddress: `/${markdownFile(page.source.address)}`,
			title: page.title,
			description: page.description,
			summary: page.summary,
			markdown: lineEnded(served),
			html: render(page, links),
			ids: [...page.ids.values()],
			aiOnly: page.source.aiOnly,
		});
	}
	for (const [i, page] of pages.entries()) problems.push(...(i === 0 ? servedProblems(page, contentsForAgents, pages, forAgents) : servedProblems(page, lexed[i]!.source.markdown, pages)));
	if (problems.length > 0) throw new DocsError(problems);
	return pages;
}

// ---------------------------------------------------------------- the blog

/** One post, rendered. */
export type BlogPost = {
	/** Its address: /blog/what-is-ledgermath. */
	address: string;
	/** Its Markdown file in the repository. */
	source: string;
	/** Its HTML file in the built site: blog/what-is-ledgermath/index.html. */
	file: string;
	/** Its Markdown file, and the address it is served at: blog/what-is-ledgermath.md, /blog/what-is-ledgermath.md. */
	markdownFile: string;
	markdownAddress: string;
	title: string;
	/** The first paragraph, as text: the post's description, and its summary on the blog's index. */
	description: string;
	/** The Markdown the site serves for the post: its source, ending with who wrote it. */
	markdown: string;
	/** The post's body, rendered from that Markdown, who wrote it just below its title. */
	html: string;
	ids: string[];
	/** Who wrote it, and when it was published (src/blog/posts.ts). */
	authorship: Authorship;
	date: string;
};

/** The address of a post's file under site/content/blog/: what-is-ledgermath.md is /blog/what-is-ledgermath. */
export const postAddressOf = (relativePath: string): string => `${BLOG_HOME}/${relativePath.split(sep).join("/").replace(/\.md$/, "")}`;

/** A post's name, the last part of its address, as the router and the host read it: lower-case letters, digits and hyphens. */
const POST_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Every post of the blog, rendered, newest first (then by address); or a DocsError naming every
 * problem. REPOSITORY is the checkout, whose site/content/blog/<name>.md are the posts; DOCS the
 * documentation's pages (buildDocs), which a post may link to; FACTS who wrote each post and when it
 * was published (src/blog/posts.ts), which must name every post and nothing else.
 */
export function buildBlog(repository: string, docs: readonly DocsPage[], facts: Readonly<Record<string, PostFacts>> = POST_FACTS): BlogPost[] {
	const problems: string[] = [];
	const content = join(repository, ...BLOG_CONTENT.split("/"));
	const sources: (MarkdownSource & PostFacts)[] = [];
	for (const path of markdownFiles(content)) {
		const file = posix.join(BLOG_CONTENT, path);
		const name = path.replace(/\.md$/, "");
		if (!POST_NAME.test(name)) {
			problems.push(`${file}: a post is a file directly in ${BLOG_CONTENT}/, its name lower-case letters, digits and hyphens (the index, /blog, is the application's)`);
			continue;
		}
		const found = facts[file];
		if (!found) {
			problems.push(`${file} (${postAddressOf(path)}) is not in src/blog/posts.ts: say there who wrote it and when it was published`);
			continue;
		}
		if (!/^\d{4}-\d{2}-\d{2}$/.test(found.date) || Number.isNaN(Date.parse(`${found.date}T00:00:00Z`))) problems.push(`src/blog/posts.ts gives ${file} the date ${JSON.stringify(found.date)}, not a day (YYYY-MM-DD)`);
		sources.push({ address: postAddressOf(path), source: file, directory: dirname(file), markdown: readFileSync(join(content, path), "utf8"), aiOnly: false, ...found });
	}
	for (const origin of Object.keys(facts)) if (!sources.some((source) => source.source === origin)) problems.push(`src/blog/posts.ts names ${origin}, which is no post's source`);
	sources.sort((a, b) => (a.date === b.date ? (a.address < b.address ? -1 : 1) : a.date < b.date ? 1 : -1));

	const lexed = sources.map(lex);
	for (const post of lexed) problems.push(...post.problems);
	// What a post may link to: every documentation page, every post, and the blog's index.
	const targets = new Map<string, Linkable>();
	for (const page of docs) targets.set(page.address, { source: { address: page.address, aiOnly: page.aiOnly }, ids: new Map(page.ids.map((id, i) => [i, id])) });
	targets.set(BLOG_HOME, { source: { address: BLOG_HOME, aiOnly: false }, ids: new Map() });
	for (const post of lexed) targets.set(post.source.address, post);

	const posts: BlogPost[] = lexed.map((post) => {
		const links = new Map<Token, Rewritten>();
		for (const token of allTokens(post.tokens)) {
			if (token.type !== "link") continue;
			const found = rewrite((token as Tokens.Link).href, post, targets, repository);
			if (typeof found === "string") problems.push(`${post.source.source}: a link with no target, ${found}`);
			else links.set(token, found);
		}
		const { address, source, authorship, date } = post.source;
		return {
			address,
			source,
			file: pageFile(address),
			markdownFile: markdownFile(address),
			markdownAddress: `/${markdownFile(address)}`,
			title: post.title,
			description: post.description,
			markdown: withAuthorship(servedMarkdown(post, links), authorship),
			html: render(post, links, authorship),
			ids: [...post.ids.values()],
			authorship,
			date,
		};
	});
	const forms = [...docs, ...posts];
	for (const [i, post] of posts.entries()) problems.push(...servedProblems(post, lexed[i]!.source.markdown, forms));
	if (problems.length > 0) throw new DocsError(problems);
	return posts;
}
