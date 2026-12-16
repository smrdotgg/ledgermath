// scripts/docs.ts on a small repository made here: the pages it makes, their links, the contract
// it holds the Markdown to, /docs/'s contents, the blog's posts and llms.txt. Run with `bun test`
// inside site/.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DOCS_ADDRESSES } from "../../scripts/lib/docs-addresses";
import { AUTHORSHIP_FACE, type PostFacts } from "../src/blog/posts";
import { addressOf, authorshipOf, BLOG_SECTION, buildBlog, buildDocs, CONTENTS_HEADING, chunkName, DocsError, headingSlug, llmsTxt, markdownFile, pageFile, postAddressOf, readLlmsTxt, servedProblems, shownPages, type DocsPage, withAuthorship, writeDocsModules } from "./docs";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The API reference as the generator would write it, each page a title and a paragraph. */
const GENERATED = new Map(
	DOCS_ADDRESSES.filter((address) => address.startsWith("/docs/api/") || address === "/docs/machines").map((address) => [markdownFile(address), `# Page ${address}\n\nAbout ${address}.\n`]),
);

const SORT = [
	"# sort",
	"",
	"How fast one thread sorts keys.",
	"",
	"## What a figure means",
	"",
	"See [Methods](https://ledgermath.com/docs/methods), [the source](sort.c), [the log](../../docs/dev-log.md#step-4) and [the same log][log].",
	"",
	"| | Per request |",
	"|---|---|",
	"| New | 3 KB |",
	"",
	"| Key | What it is |",
	"|---|---|",
	"| `a` | one |",
	"",
	"| Key | What it is |",
	"|---|---|",
	"| `b` | two |",
	"",
	"## Notes",
	"",
	"## Notes",
	"",
	"Back to [the first notes](#notes) and [the second](#notes-1).",
	"",
	"[log]: ../../docs/dev-log.md",
	"",
].join("\n");

/** A repository: schedule.json naming sort, its README, the files it links, and the hand-written pages FILES. */
function repository(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "docs-repository-"));
	made.push(dir);
	const all: Record<string, string> = {
		"schedule.json": JSON.stringify({ benchmarks: [{ name: "sort" }] }),
		"benchmarks/sort/README.md": SORT,
		"benchmarks/sort/sort.c": "int main(void) { return 0; }\n",
		"docs/dev-log.md": "# Log\n",
		"site/content/docs/glossary.md": "# Glossary\n\nThe words.\n\n## Run\n\nOne execution. See [Methods](/docs/methods#which-runs) and [prices](/docs/prices).\n",
		"site/content/docs/methods.md": "# Methods\n\nHow the numbers are made.\n\n## Which Runs\n\nThe [glossary](/docs/glossary).\n",
		"site/content/docs/prices.md": "# Prices\n\nA day's prices.\n",
		"site/content/blog/what-is-ledgermath.md": "# What is LedgerMath\n\n## How it came to be\n\nA person's words, with [a link](https://x.com/smrdotgg), [the API](/docs/api/), [prices](https://ledgermath.com/docs/prices) and [the how-to](/docs/from-a-question-to-a-number#find-a-price).\n",
		"site/content/docs/from-a-question-to-a-number.md": "# From a question to a number\n\nFor agents. See [a price](#find-a-price).\n\n## Find a price\n\nIn [Prices](/docs/prices).\n",
		"site/content/docs/feedback.md": "# Send feedback\n\nSend feedback to `https://feedback.ledgermath.com/`.\n",
		...files,
	};
	for (const [file, text] of Object.entries(all)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}
	return dir;
}

/** The pages for agents alone of the repository above, as src/docs/pages.ts names them for the real one. */
const FROM = "site/content/docs/from-a-question-to-a-number.md";
const FEEDBACK = "site/content/docs/feedback.md";
const FOR_AGENTS: readonly string[] = [FROM, FEEDBACK];
/** Who wrote each post of the repository above, and when it was published, as src/blog/posts.ts declares it for the real one. */
const POSTS: Readonly<Record<string, PostFacts>> = { "site/content/blog/what-is-ledgermath.md": { authorship: "human", date: "2026-12-04" } };
/** The end of the served Markdown of a post written by hand. */
const BY_HAND = "\n---\n\nAuthorship: Written by hand, zero AI.\n";

/** buildDocs on DIR, with the API reference above and FOR_AGENTS. */
const build = (dir: string, generated: ReadonlyMap<string, string> = GENERATED, forAgents: readonly string[] = FOR_AGENTS) => buildDocs(dir, generated, forAgents);
/** buildBlog on DIR, after its documentation, with POSTS. */
const blog = (dir: string, posts: Readonly<Record<string, PostFacts>> = POSTS) => buildBlog(dir, build(dir), posts);

const pageAt = (pages: readonly DocsPage[], address: string) => pages.find((page) => page.address === address)!;
const problemsOf = (dir: string, forAgents: readonly string[] = FOR_AGENTS): string[] => {
	try {
		build(dir, GENERATED, forAgents);
		return [];
	} catch (error) {
		if (error instanceof DocsError) return [...error.problems];
		throw error;
	}
};

describe("addresses", () => {
	test("a file's address, its HTML file, its Markdown and its chunk", () => {
		expect(addressOf("glossary.md")).toBe("/docs/glossary");
		expect(addressOf("index.md")).toBe("/docs/");
		expect(addressOf("guides/index.md")).toBe("/docs/guides/");
		expect(pageFile("/docs/glossary")).toBe("docs/glossary/index.html");
		expect(pageFile("/docs/api/")).toBe("docs/api/index.html");
		expect(markdownFile("/docs/glossary")).toBe("docs/glossary.md");
		expect(markdownFile("/docs/")).toBe("docs/index.md");
		expect(chunkName("/docs/api/series")).toBe("docs-api-series");
		expect(chunkName("/docs/")).toBe("docs");
	});

	test("a heading's anchor, as GitHub makes it", () => {
		expect(headingSlug("Shape stat")).toBe("shape-stat");
		expect(headingSlug("derivations.runs_v1.counted_runs")).toBe("derivationsruns_v1counted_runs");
		expect(headingSlug("What a figure does not show")).toBe("what-a-figure-does-not-show");
		expect(headingSlug("When `event` is \"started\"")).toBe("when-event-is-started");
	});
});

describe("buildDocs", () => {
	test("every page, in the navigation's order: /docs/'s contents, the start-here pages, the API reference, the benchmarks, then machines, Methods, prices, the glossary", () => {
		const pages = build(repository());
		expect(pages.map((page) => page.address)).toEqual([
			"/docs/",
			"/docs/from-a-question-to-a-number",
			"/docs/feedback",
			...DOCS_ADDRESSES.filter((address) => address.startsWith("/docs/api/")),
			"/docs/benchmarks/sort",
			"/docs/machines",
			"/docs/methods",
			"/docs/prices",
			"/docs/glossary",
		]);
		expect(pageAt(pages, "/docs/glossary")).toMatchObject({ title: "Glossary", description: "The words.", file: "docs/glossary/index.html", markdownFile: "docs/glossary.md", markdownAddress: "/docs/glossary.md", section: "reference" });
	});

	test("links become the site's own: the site's address dropped, a fragment on the page left to the browser, a file of the repository on GitHub, in the HTML and in the served Markdown", () => {
		const pages = build(repository());
		const sort = pageAt(pages, "/docs/benchmarks/sort");
		expect(sort.html).toContain('<a href="/docs/methods">Methods</a>');
		expect(sort.html).toContain('<a href="https://github.com/smrdotgg/ledgermath/blob/main/benchmarks/sort/sort.c" target="_blank" rel="noopener">the source</a>');
		expect(sort.html).toContain('<a href="https://github.com/smrdotgg/ledgermath/blob/main/docs/dev-log.md#step-4" target="_blank" rel="noopener">the log</a>');
		expect(sort.html).toContain('<a href="https://github.com/smrdotgg/ledgermath/blob/main/docs/dev-log.md" target="_blank" rel="noopener">the same log</a>');
		expect(sort.html).toContain('<a href="#notes" target="_self">the first notes</a>');
		expect(sort.html).toContain('<a href="#notes-1" target="_self">the second</a>');
		expect(sort.markdown).toContain("[the source](https://github.com/smrdotgg/ledgermath/blob/main/benchmarks/sort/sort.c)");
		expect(sort.markdown).toContain("[log]: https://github.com/smrdotgg/ledgermath/blob/main/docs/dev-log.md");
		expect(sort.markdown).toContain("[Methods](https://ledgermath.com/docs/methods)");
		expect(pageAt(pages, "/docs/glossary").html).toContain('<a href="/docs/methods#which-runs">Methods</a>');
		// A page with no relative link is served as it is written.
		expect(pageAt(pages, "/docs/glossary").markdown).toBe(`# Glossary\n\nThe words.\n\n## Run\n\nOne execution. See [Methods](/docs/methods#which-runs) and [prices](/docs/prices).\n`);
	});

	test("a link is rewritten where it is a link, never where code shows one: in a code span, a fenced block, a fenced block in a list, an indented block", () => {
		const code = [
			"# sort",
			"",
			"How fast one thread sorts keys, from [the source](sort.c).",
			"",
			"## What a figure means",
			"",
			"Write `[the source](sort.c)` to link it.",
			"",
			"```markdown",
			"See [the source](sort.c).",
			"```",
			"",
			"- An item:",
			"",
			"  ~~~",
			"  [the source](sort.c)",
			"  ~~~",
			"",
			"      [the source](sort.c) indented",
			"",
			"And [the source](sort.c) once more.",
			"",
		].join("\n");
		const sort = pageAt(build(repository({ "benchmarks/sort/README.md": code })), "/docs/benchmarks/sort");
		const github = "https://github.com/smrdotgg/ledgermath/blob/main/benchmarks/sort/sort.c";
		expect(sort.markdown).toBe(code.replace("from [the source](sort.c).", `from [the source](${github}).`).replace("And [the source](sort.c)", `And [the source](${github})`));
		expect(sort.html.match(/<a href="https:\/\/github\.com[^"]*sort\.c" target="_blank" rel="noopener">the source<\/a>/g)).toHaveLength(2);
		expect(sort.html.match(/\[the source\]\(sort\.c\)/g)).toHaveLength(4);
	});

	/** A README with the forms the second review of #113 found: a fenced example in a block quote before the real link, a destination in angle brackets, a definition with spaces after its colon. */
	const FORMS = [
		"# sort",
		"",
		"How fast one thread sorts keys.",
		"",
		"> ```md",
		"> [the source](sort.c)",
		"> ```",
		"",
		"Then [the source](sort.c) after it, [in brackets](<sort.c>) and [by reference][spaced].",
		"",
		"[spaced]:    sort.c",
		"",
	].join("\n");
	const GITHUB_SORT = "https://github.com/smrdotgg/ledgermath/blob/main/benchmarks/sort/sort.c";

	test("those forms are rewritten where they are links: after a fenced example in a block quote, in angle brackets, in a definition with spaces after its colon", () => {
		const sort = pageAt(build(repository({ "benchmarks/sort/README.md": FORMS })), "/docs/benchmarks/sort");
		expect(sort.markdown).toBe(
			FORMS.replace("Then [the source](sort.c)", `Then [the source](${GITHUB_SORT})`)
				.replace("(<sort.c>)", `(<${GITHUB_SORT}>)`)
				.replace("[spaced]:    sort.c", `[spaced]:    ${GITHUB_SORT}`),
		);
		expect(sort.html.match(/<a href="https:\/\/github\.com[^"]*sort\.c" target="_blank" rel="noopener">/g)).toHaveLength(3);
	});

	test("the build holds a page's served Markdown to its HTML: a link the rewriting missed, or an example it rewrote, is named", () => {
		const pages = build(repository({ "benchmarks/sort/README.md": FORMS }));
		const sort = pageAt(pages, "/docs/benchmarks/sort");
		const served = (markdown: string) => servedProblems({ ...sort, markdown }, FORMS, pages);
		expect(served(sort.markdown)).toEqual([]);
		const missed = (n: number) => `${sort.source}: link ${n} leads to /docs/benchmarks/sort.c in its served Markdown and to ${GITHUB_SORT} in its HTML`;
		// The rewriting as it was: the example in the block quote rewritten, and the link after it not.
		expect(served(sort.markdown.replace("> [the source](sort.c)", `> [the source](${GITHUB_SORT})`).replace(`Then [the source](${GITHUB_SORT})`, "Then [the source](sort.c)"))).toEqual([
			missed(1),
			`${sort.source}: code span or block 1 is served as ${JSON.stringify(`\`\`\`md\n[the source](${GITHUB_SORT})\n\`\`\``)}, not as written, ${JSON.stringify("```md\n[the source](sort.c)\n```")}`,
		]);
		// The destination in angle brackets, and the definition's, left as written.
		expect(served(sort.markdown.replace(`(<${GITHUB_SORT}>)`, "(<sort.c>)"))).toEqual([missed(2)]);
		expect(served(sort.markdown.replace(`[spaced]:    ${GITHUB_SORT}`, "[spaced]:    sort.c"))).toEqual([missed(3)]);
		// A link gone.
		expect(served(sort.markdown.replace(`[in brackets](<${GITHUB_SORT}>)`, "in brackets"))).toContain(`${sort.source}: its served Markdown has 2 links and its HTML 3`);
	});

	test("a destination the rewriting cannot place (written with an escape) fails the build, naming the link", () => {
		const escaped = "# sort\n\nHow fast one thread sorts keys, from [the source](sort\\.c).\n";
		expect(problemsOf(repository({ "benchmarks/sort/README.md": escaped }))).toEqual([
			`benchmarks/sort/README.md: link 1 leads to /docs/benchmarks/sort.c in its served Markdown and to ${GITHUB_SORT} in its HTML`,
		]);
	});

	test("headings get GitHub's anchors, a repeated one numbered; tables scroll in a box named for them, a first column with no heading its rows' headings", () => {
		const sort = pageAt(build(repository()), "/docs/benchmarks/sort");
		expect(sort.ids).toEqual(["sort", "what-a-figure-means", "notes", "notes-1"]);
		expect(sort.html).toContain('<h2 id="notes-1">Notes</h2>');
		expect(sort.html).toContain('<div class="table" role="region" tabindex="0" aria-label="Table: Per request">');
		expect(sort.html).toContain('<th scope="row">New</th><td>3 KB</td>');
		expect(sort.html).toContain('aria-label="Table: Key, What it is"');
		expect(sort.html).toContain('aria-label="Table: Key, What it is (2)"');
	});

	test("/docs/ lists every other page by section until the start-here page exists, and follows that page once it does", () => {
		const contents = pageAt(build(repository()), "/docs/");
		expect(contents.title).toBe("Documentation");
		expect(contents.markdown).toContain("## Benchmarks\n\n- [sort](/docs/benchmarks/sort): How fast one thread sorts keys.");
		expect(contents.markdown).toContain("- [Glossary](/docs/glossary): The words.");
		// A description's links are left as their words there: a relative one would lead nowhere from /docs/.
		const linked = pageAt(build(repository({ "site/content/docs/prices.md": "# Prices\n\nA day's [prices](../../../benchmarks/sort/sort.c), `cut` by [rules](/docs/methods).\n" })), "/docs/");
		expect(linked.markdown).toContain("- [Prices](/docs/prices): A day's prices, `cut` by rules.");
		const start = pageAt(build(repository({ "site/content/docs/index.md": "# Start here\n\nWhat LedgerMath is.\n" })), "/docs/");
		expect(start).toMatchObject({ title: "Start here", description: "What LedgerMath is.", section: "start", source: "site/content/docs/index.md" });
		expect(start.markdown).toStartWith(`# Start here\n\nWhat LedgerMath is.\n\n## ${CONTENTS_HEADING}\n\n### Start here\n\n- [From a question to a number](/docs/from-a-question-to-a-number.md): (Markdown only)`);
		expect(start.markdown).toContain("\n### API reference\n");
	});

	test("llms.txt: the site's name, what LedgerMath is, then each section's pages, each its Markdown and its description", () => {
		const pages = build(repository());
		const text = llmsTxt(pages);
		expect(text).toStartWith("# LedgerMath\n\n> Open-source benchmarks, run on real cloud machines every day.");
		expect(text).toContain("\n## Benchmarks\n\n- [sort](https://ledgermath.com/docs/benchmarks/sort.md): How fast one thread sorts keys.\n");
		expect(text).toContain("- [Documentation](https://ledgermath.com/docs/index.md): Every page");
		expect(readLlmsTxt(text).map((link) => link.url)).toEqual(pages.map((page) => `https://ledgermath.com${page.markdownAddress}`));
		// A page for agents alone among them, marked so.
		expect(text).toContain("\n- [From a question to a number](https://ledgermath.com/docs/from-a-question-to-a-number.md): (Markdown only) For agents. See a price.\n");
		expect(text).toContain("\n- [Send feedback](https://ledgermath.com/docs/feedback.md): (Markdown only) Send feedback to https://feedback.ledgermath.com/.\n");
		// Every line of a page is the convention's own, `- [Title](url): description`, the mark in the description.
		for (const line of text.split("\n").filter((line) => line.startsWith("- "))) expect(line).toMatch(/^- \[[^\]]+\]\(https:\/\/ledgermath\.com\/docs\/[^)\s]+\.md\): \S/);
		expect(readLlmsTxt(text).filter((link) => link.markdownOnly).map((link) => link.url)).toEqual([
			"https://ledgermath.com/docs/from-a-question-to-a-number.md",
			"https://ledgermath.com/docs/feedback.md",
		]);
		// No heading but the title and the sections', as the convention has it.
		expect(text.split("\n").filter((line) => line.startsWith("#"))).toEqual(["# LedgerMath", "## Start here", "## API reference", "## Benchmarks", "## Machines, Methods, prices and the glossary"]);
	});

	test("llms.txt lists the blog's posts last, under the convention's Optional heading, each its Markdown and its description", () => {
		const dir = repository();
		const pages = build(dir);
		const text = llmsTxt(pages, buildBlog(dir, pages, POSTS));
		expect(text.split("\n").filter((line) => line.startsWith("#")).at(-1)).toBe(`## ${BLOG_SECTION}`);
		expect(text).toEndWith(`\n## Optional\n\n- [What is LedgerMath](https://ledgermath.com/blog/what-is-ledgermath.md): A person's words, with a link, the API, prices and the how-to.\n`);
		expect(readLlmsTxt(text).at(-1)).toEqual({ title: "What is LedgerMath", url: "https://ledgermath.com/blog/what-is-ledgermath.md", markdownOnly: false });
	});
});

describe("the documentation says nothing of who wrote it; some pages are for agents alone", () => {
	test("no page's HTML says who wrote it, nor does its served Markdown end with it, and its article is set in the documentation's one face", () => {
		const dir = repository();
		const pages = build(dir);
		for (const page of pages) {
			expect({ address: page.address, tag: page.html.includes("doc-authorship"), end: authorshipOf(page.markdown) }).toEqual({ address: page.address, tag: false, end: null });
			expect(page.markdown).not.toContain("Authorship:");
			expect(page).not.toHaveProperty("authorship");
		}
		const modules = mkdtempSync(join(tmpdir(), "docs-faces-"));
		made.push(modules);
		writeDocsModules(pages, modules, modules);
		expect(readFileSync(join(modules, "pages", "docs-glossary.tsx"), "utf8")).toContain("<article class=\"prose\" innerHTML={html} />");
	});

	test("a page for agents alone: in llms.txt, served as Markdown, and nowhere on the site, its links from a page the site shows leading to its Markdown", () => {
		const pages = build(
			repository({ "site/content/docs/prices.md": "# Prices\n\nA day's prices. [How to use them](/docs/from-a-question-to-a-number#find-a-price), [from the start](https://ledgermath.com/docs/from-a-question-to-a-number).\n" }),
		);
		const agents = pageAt(pages, "/docs/from-a-question-to-a-number");
		expect(agents).toMatchObject({ aiOnly: true, section: "start", markdownAddress: "/docs/from-a-question-to-a-number.md" });
		// Its own links are as on any page.
		expect(agents.html).toContain('<a href="#find-a-price" target="_self">a price</a>');
		expect(agents.html).toContain('<a href="/docs/prices">Prices</a>');
		// From a page the site shows, a link to it goes to its Markdown, a file the browser loads itself.
		const prices = pageAt(pages, "/docs/prices");
		expect(prices.html).toContain('<a href="/docs/from-a-question-to-a-number.md#find-a-price" target="_self">How to use them</a>');
		expect(prices.html).toContain('<a href="/docs/from-a-question-to-a-number.md" target="_self">from the start</a>');
		// Not on /docs/ as the site shows it, nor among the pages the application has a route and a chunk
		// for; but /docs/index.md, the Markdown agents read, lists it in its section, by its Markdown, marked.
		const contents = pageAt(pages, "/docs/");
		expect(contents.html).not.toContain("from-a-question-to-a-number");
		expect(contents.html).not.toContain("feedback");
		expect(contents.html).toContain('<a href="/docs/glossary">Glossary</a>');
		expect(contents.markdown).toContain("## Start here\n\n- [From a question to a number](/docs/from-a-question-to-a-number.md): (Markdown only) For agents. See a price.\n- [Send feedback](/docs/feedback.md): (Markdown only) Send feedback to `https://feedback.ledgermath.com/`.\n");
		expect(shownPages(pages).map((page) => page.address)).toEqual(pages.map((page) => page.address).filter((address) => address !== "/docs/from-a-question-to-a-number" && address !== "/docs/feedback"));
		const dir = mkdtempSync(join(tmpdir(), "docs-modules-"));
		made.push(dir);
		const module = readFileSync(writeDocsModules(pages, dir, dir), "utf8");
		expect(module).not.toContain("from-a-question-to-a-number");
		expect(module).not.toContain("feedback");
		expect(module).not.toContain("authorship");
		expect(existsSync(join(dir, "pages", "docs-from-a-question-to-a-number.tsx"))).toBe(false);
		expect(existsSync(join(dir, "pages", "docs-feedback.tsx"))).toBe(false);
		// But llms.txt lists it, marked, in its section.
		expect(llmsTxt(pages)).toContain("## Start here\n\n- [Documentation](https://ledgermath.com/docs/index.md)");
		expect(llmsTxt(pages)).toContain("but for a page marked (Markdown only), which is written for agents and has no HTML.");
	});

});

describe("the blog", () => {
	test("each post at /blog/<name>, its HTML file, its Markdown beside it, its title and its description, the first paragraph after the title and its headings", () => {
		expect(postAddressOf("what-is-ledgermath.md")).toBe("/blog/what-is-ledgermath");
		expect(pageFile("/blog/what-is-ledgermath")).toBe("blog/what-is-ledgermath/index.html");
		expect(markdownFile("/blog/what-is-ledgermath")).toBe("blog/what-is-ledgermath.md");
		expect(chunkName("/blog/what-is-ledgermath")).toBe("blog-what-is-ledgermath");
		const [post, ...rest] = blog(repository());
		expect(rest).toEqual([]);
		expect(post).toMatchObject({
			address: "/blog/what-is-ledgermath",
			source: "site/content/blog/what-is-ledgermath.md",
			file: "blog/what-is-ledgermath/index.html",
			markdownFile: "blog/what-is-ledgermath.md",
			markdownAddress: "/blog/what-is-ledgermath.md",
			title: "What is LedgerMath",
			description: "A person's words, with a link, the API, prices and the how-to.",
			authorship: "human",
			date: "2026-12-04",
		});
	});

	test("a post says who wrote it just below its title, once, and its served Markdown is its source, every byte, then who wrote it after a rule", () => {
		const dir = repository();
		const [post] = blog(dir);
		expect(post!.html).toMatch(/^<h1[^>]*>What is LedgerMath<\/h1>\n<p class="doc-authorship">Written by hand, zero AI<\/p>\n<h2 id="how-it-came-to-be">/);
		expect(post!.html.split('class="doc-authorship"').length - 1).toBe(1);
		expect(post!.markdown).toBe(`${readFileSync(join(dir, "site/content/blog/what-is-ledgermath.md"), "utf8")}${BY_HAND}`);
		expect(authorshipOf(post!.markdown)).toBe("human");
		// Only the title is followed by who wrote it, not a heading quoted in the body.
		const quoted = blog(repository({ "site/content/blog/what-is-ledgermath.md": "# What is LedgerMath\n\nWords.\n\n> # Quoted heading\n>\n> Quoted words.\n" }))[0]!;
		expect(quoted.html).toMatch(/<blockquote>\n<h1[^>]*>Quoted heading<\/h1>\n<p>Quoted words.<\/p>/);
		expect(quoted.html.split('class="doc-authorship"').length - 1).toBe(1);
	});

	test("a post links to the documentation as a page of it does: a page for agents alone by its Markdown, the site's address dropped, a link out as it is", () => {
		const [post] = blog(repository());
		expect(post!.html).toContain('<a href="https://x.com/smrdotgg" target="_blank" rel="noopener">a link</a>');
		expect(post!.html).toContain('<a href="/docs/api/">the API</a>');
		expect(post!.html).toContain('<a href="/docs/prices">prices</a>');
		expect(post!.html).toContain('<a href="/docs/from-a-question-to-a-number.md#find-a-price" target="_self">the how-to</a>');
	});

	test("posts newest first; each post's article carries data-face and data-authorship: serif for human and ai-edited, mono for ai-assisted and ai-written", () => {
		expect(AUTHORSHIP_FACE).toEqual({ human: "serif", "ai-edited": "serif", "ai-assisted": "mono", "ai-written": "mono" });
		const dir = repository({
			"site/content/blog/edited.md": "# Edited\n\nOne.\n",
			"site/content/blog/assisted.md": "# Assisted\n\nTwo.\n",
			"site/content/blog/written.md": "# Written\n\nThree.\n",
		});
		const posts = blog(dir, {
			...POSTS,
			"site/content/blog/edited.md": { authorship: "ai-edited", date: "2026-12-05" },
			"site/content/blog/assisted.md": { authorship: "ai-assisted", date: "2026-12-06" },
			"site/content/blog/written.md": { authorship: "ai-written", date: "2026-12-06" },
		});
		expect(posts.map((post) => post.address)).toEqual(["/blog/assisted", "/blog/written", "/blog/edited", "/blog/what-is-ledgermath"]);
		const modules = mkdtempSync(join(tmpdir(), "blog-faces-"));
		made.push(modules);
		const module = readFileSync(writeDocsModules(build(dir), modules, modules, posts), "utf8");
		expect(module).toContain('export const BLOG_POSTS = [');
		expect(module).toContain('"authorship": "ai-edited"');
		expect(module).toContain('"date": "2026-12-04"');
		expect(module).toContain('"/blog/what-is-ledgermath": body("/blog/what-is-ledgermath"');
		for (const [slug, face, authorship] of [
			["blog-what-is-ledgermath", "serif", "human"],
			["blog-edited", "serif", "ai-edited"],
			["blog-assisted", "mono", "ai-assisted"],
			["blog-written", "mono", "ai-written"],
		] as const) {
			expect(readFileSync(join(modules, "pages", `${slug}.tsx`), "utf8")).toContain(`<article class="prose" data-face="${face}" data-authorship="${authorship}" innerHTML={html} />`);
		}
	});

	const blogProblems = (dir: string, posts: Readonly<Record<string, PostFacts>> = POSTS): string[] => {
		try {
			blog(dir, posts);
			return [];
		} catch (error) {
			if (error instanceof DocsError) return [...error.problems];
			throw error;
		}
	};

	test("it fails, naming the file and why: a post src/blog/posts.ts does not name, a name there that is no post, a date that is no day, a post in a directory, a link with no target, the contract broken", () => {
		expect(blogProblems(repository({ "site/content/blog/new.md": "# New\n\nWords.\n" }))).toEqual([
			"site/content/blog/new.md (/blog/new) is not in src/blog/posts.ts: say there who wrote it and when it was published",
		]);
		expect(blogProblems(repository(), { ...POSTS, "site/content/blog/gone.md": { authorship: "human", date: "2026-12-01" } })).toEqual(["src/blog/posts.ts names site/content/blog/gone.md, which is no post's source"]);
		expect(blogProblems(repository(), { "site/content/blog/what-is-ledgermath.md": { authorship: "human", date: "4 December" } })).toEqual([
			'src/blog/posts.ts gives site/content/blog/what-is-ledgermath.md the date "4 December", not a day (YYYY-MM-DD)',
		]);
		expect(blogProblems(repository({ "site/content/blog/drafts/one.md": "# One\n\nWords.\n" }))).toEqual([
			"site/content/blog/drafts/one.md: a post is a file directly in site/content/blog/, its name lower-case letters, digits and hyphens (the index, /blog, is the application's)",
		]);
		expect(blogProblems(repository({ "site/content/blog/what-is-ledgermath.md": "# What is LedgerMath\n\nSee [nothing](/docs/nothing) and [here](#nope).\n" }))).toEqual([
			"site/content/blog/what-is-ledgermath.md: a link with no target, /docs/nothing: no page of the site is at /docs/nothing",
			"site/content/blog/what-is-ledgermath.md: a link with no target, #nope: this page has no heading #nope",
		]);
		expect(blogProblems(repository({ "site/content/blog/what-is-ledgermath.md": "Words with no title.\n" }))).toContain("site/content/blog/what-is-ledgermath.md: its first line is not a title (`# Title`)");
		// A fenced block left open at the end would swallow who wrote the post.
		expect(blogProblems(repository({ "site/content/blog/what-is-ledgermath.md": "# What is LedgerMath\n\nWords.\n\n```bash\nmake\n" }))).toEqual([
			`site/content/blog/what-is-ledgermath.md: its served Markdown does not end with who wrote it, a paragraph of its own after a rule: ${JSON.stringify(BY_HAND)}`,
		]);
	});
});

describe("the end of the served Markdown, and who wrote a post", () => {
	test("read as Markdown reads it: a paragraph of its own after a rule, at the top level", () => {
		expect(authorshipOf("# T\n\nText.\n\n---\n\nAuthorship: Written entirely by AI.\n")).toBe("ai-written");
		expect(authorshipOf(withAuthorship("# T\n\nText.", "human"))).toBe("human");
		expect(authorshipOf("# T\n\nText.\n")).toBeNull();
		expect(authorshipOf("# T\n\nText.\n\n---\n\nAuthorship: Written by nobody.\n")).toBeNull();
		// Swallowed by a fenced block left open, it is code, not the line.
		expect(authorshipOf(withAuthorship("# T\n\nText.\n\n```\ncode\n", "ai-written"))).toBeNull();
		// Inside a block quote, it is not at the top level.
		expect(authorshipOf("# T\n\n> ---\n>\n> Authorship: Written entirely by AI.\n")).toBeNull();
	});

	test("every byte of the page's end is kept: a fenced block closed, then a blank line, at the end of a README", () => {
		const readme = "# sort\n\nHow fast one thread sorts keys.\n\n```bash\nmake -C benchmarks/sort\n```\n\n";
		const sort = pageAt(build(repository({ "benchmarks/sort/README.md": readme })), "/docs/benchmarks/sort");
		expect(sort.markdown).toBe(readme);
		// And one with no line break at its end gets one, the rest as written.
		const bare = "# sort\n\nHow fast one thread sorts keys.\n\n```bash\nmake\n```";
		expect(pageAt(build(repository({ "benchmarks/sort/README.md": bare })), "/docs/benchmarks/sort").markdown).toBe(`${bare}\n`);
		// And a post's, before who wrote it.
		expect(blog(repository({ "site/content/blog/what-is-ledgermath.md": `# What is LedgerMath\n\nWords.\n\n\`\`\`bash\nmake\n\`\`\`` }))[0]!.markdown).toBe(`# What is LedgerMath\n\nWords.\n\n\`\`\`bash\nmake\n\`\`\`\n${BY_HAND}`);
	});

	test("site/content/docs/index.md may link to a page for agents alone, then to another page: the contents' line for it is the one left out", () => {
		const index = "# Start here\n\nRead [the how-to](/docs/from-a-question-to-a-number#find-a-price), then [Prices](/docs/prices).\n";
		const pages = build(repository({ "site/content/docs/index.md": index }));
		const home = pageAt(pages, "/docs/");
		// The words' link leads to its Markdown in the HTML, and stays as written in the served Markdown.
		expect(home.html).toContain('<a href="/docs/from-a-question-to-a-number.md#find-a-price" target="_self">the how-to</a>');
		expect(home.markdown).toStartWith(index);
		expect(home.markdown).toContain("- [From a question to a number](/docs/from-a-question-to-a-number.md): (Markdown only) For agents. See a price.\n");
		expect(home.html).not.toContain("(Markdown only)");
		// Either link to the page gone is still caught: the words' as a difference, the contents' as missing.
		const source = home.markdown;
		const noWords = home.markdown.replace("[the how-to](/docs/from-a-question-to-a-number#find-a-price)", "the how-to");
		expect(servedProblems({ ...home, markdown: noWords }, source, pages, ["/docs/from-a-question-to-a-number", "/docs/feedback"])).toContain(
			"site/content/docs/index.md: link 1 leads to /docs/prices in its served Markdown and to /docs/from-a-question-to-a-number#find-a-price in its HTML",
		);
		const noLine = home.markdown.replace(/^- \[From a question.*\n/m, "");
		expect(servedProblems({ ...home, markdown: noLine }, source, pages, ["/docs/from-a-question-to-a-number", "/docs/feedback"])).toContain(
			"site/content/docs/index.md: its served Markdown does not list /docs/from-a-question-to-a-number, a page for agents alone",
		);
	});

	test("/docs/'s Markdown may list the pages for agents alone its HTML does not, and no other link: every other page's links stay one for one", () => {
		const pages = build(repository());
		const home = pageAt(pages, "/docs/");
		const contents = home.markdown;
		expect(servedProblems(home, contents, pages, ["/docs/from-a-question-to-a-number", "/docs/feedback"])).toEqual([]);
		// Without being told, the extra link is a difference like any other.
		expect(servedProblems(home, contents, pages).some((problem) => problem.includes("links and its HTML"))).toBe(true);
		// Told of a page it does not list, the build says so.
		const without = home.markdown.replace(/^- \[From a question.*\n/m, "");
		expect(servedProblems({ ...home, markdown: without }, contents.replace(/^- \[From a question.*\n/m, ""), pages, ["/docs/from-a-question-to-a-number", "/docs/feedback"])).toEqual([
			"/docs/'s contents, generated from the pages (scripts/docs.ts): its served Markdown does not list /docs/from-a-question-to-a-number, a page for agents alone",
		]);
	});
});

describe("buildDocs fails, naming the file and why", () => {
	test("a link to a page the site lacks, to a heading a page lacks, to a file the repository lacks, out of the site, or relative in a generated page", () => {
		const problems = problemsOf(
			repository({
				"site/content/docs/prices.md": "# Prices\n\nA day's prices. [Nothing](/docs/nothing), [no heading](/docs/methods#nowhere), [no file](missing.md), [elsewhere](https://example.com/), [here](#nope).\n",
			}),
		);
		expect(problems).toEqual([
			"site/content/docs/prices.md: a link with no target, /docs/nothing: no page of the site is at /docs/nothing",
			"site/content/docs/prices.md: a link with no target, /docs/methods#nowhere: /docs/methods has no heading #nowhere",
			"site/content/docs/prices.md: a link with no target, missing.md: the repository has no site/content/docs/missing.md",
			"site/content/docs/prices.md: a link with no target, https://example.com/: the site links outside itself only to https://api.ledgermath.com/, to the repository's files (https://github.com/smrdotgg/ledgermath/blob/main/, https://github.com/smrdotgg/ledgermath/tree/main/) and to the addresses src/pages.text.ts names in OUTSIDE_LINKS (https://github.com/smrdotgg/ledgermath, https://github.com/sirupsen/napkin-math, https://youtu.be/ucmZRn_Q6ks?t=425, https://github.com/smrdotgg/ledgermath-runs, https://x.com/smrdotgg, https://samlambert.com/, https://benjdd.com/, https://sst.dev, https://t3.codes, https://aistudio.google.com/models/neon, https://x.com/davegoldblatt/status/2128199193466724500, https://sirupsen.com/, https://feedback.ledgermath.com/)",
			"site/content/docs/prices.md: a link with no target, #nope: this page has no heading #nope",
		]);
	});

	test("Markdown that breaks the contract: front matter, no title, no description, an image, HTML but <details> and <summary>", () => {
		const problems = problemsOf(
			repository({
				"site/content/docs/prices.md": "---\ntitle: x\n---\n# Prices\n",
				"site/content/docs/methods.md": "# Methods\n\n## Straight to a heading\n\n- a list, not a paragraph\n\n![a chart](chart.png)\n\n<div>no</div>\n\n<details open>\n<summary>Fine</summary>\n\nFolded.\n\n</details>\n",
			}),
		);
		expect(problems).toContain("site/content/docs/prices.md: starts with front matter, which the documentation has none of");
		expect(problems).toContain("site/content/docs/prices.md: its first line is not a title (`# Title`)");
		expect(problems).toContain("site/content/docs/methods.md: the first block after the title and its headings is not a paragraph, the page's description");
		expect(problems).toContain('site/content/docs/methods.md: has an image ("chart.png"): the documentation has none');
		expect(problems).toContain('site/content/docs/methods.md: holds HTML other than <details> and <summary>: "<div>"');
		expect(problems.filter((problem) => /: "<\/?(details|summary)[^"]*"$/.test(problem))).toEqual([]);
	});

	test("a page the address list knows that is not there, a generated page it does not know, and two pages at one address", () => {
		const generated = new Map(GENERATED);
		generated.delete("docs/api/events.md");
		generated.set("docs/api/extra.md", "# Extra\n\nMore.\n");
		const dir = repository({ "site/content/docs/machines.md": "# Machines\n\nBy hand.\n" });
		let problems: string[] = [];
		try {
			build(dir, generated);
		} catch (error) {
			problems = [...(error as DocsError).problems];
		}
		expect(problems).toContain("scripts/api-reference.ts wrote docs/api/extra.md, whose address scripts/lib/docs-addresses.ts does not list");
		expect(problems).toContain("/docs/api/events is listed in scripts/lib/docs-addresses.ts, and no page is there");
		expect(problems).toContain("site/content/docs/machines.md and docs/machines.md, written by scripts/api-reference.ts are both at /docs/machines");
	});

	test("a hand-written page at an address the list does not know", () => {
		expect(problemsOf(repository({ "site/content/docs/guides.md": "# Guides\n\nHow to.\n" }))).toEqual([
			"site/content/docs/guides.md is at /docs/guides, which scripts/lib/docs-addresses.ts does not list: add it there",
		]);
	});

	test("a source src/docs/pages.ts names for agents alone that is no page's, and /docs/ for agents alone", () => {
		expect(problemsOf(repository(), [...FOR_AGENTS, "benchmarks/gone/README.md"])).toEqual(["src/docs/pages.ts names benchmarks/gone/README.md, which is no documentation page's source"]);
		expect(problemsOf(repository({ "site/content/docs/index.md": "# Start here\n\nFor agents.\n" }), [...FOR_AGENTS, "site/content/docs/index.md"])).toEqual([
			"site/content/docs/index.md: /docs/ is the documentation's first page, which the site shows: it cannot be for agents alone",
		]);
	});
});
