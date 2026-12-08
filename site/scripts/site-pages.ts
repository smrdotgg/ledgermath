/**
 * The documentation's pages of a built site, read back from what the build wrote: llms.txt lists
 * each page by its Markdown, and the Markdown gives its title and description. The checks
 * (check-output.ts, check-browser.ts) know the documentation this way, from the site itself,
 * since the pages are made from Markdown at build time and are not listed in src/pages.text.ts.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { documentTitle } from "../src/docs/sections";
import { BLOG, HEADER_AND_FOOTER, machinePage, MACHINES, opPage, type SitePage } from "../src/pages.text";
import { describeMarkdown, pageFile, readLlmsTxt, SITE_ORIGIN } from "./docs";

/** The index of the documentation for agents, at the site's root. */
export const LLMS_TXT = "llms.txt";

/** A page's address from its Markdown file's: docs/glossary.md is /docs/glossary, docs/api/index.md /docs/api/. */
export const addressOfMarkdown = (file: string): string => (file.endsWith("/index.md") ? `/${file.slice(0, -"index.md".length)}` : `/${file.slice(0, -".md".length)}`);

/** A documentation page for agents alone, as llms.txt lists it (marked MARKDOWN_ONLY): its address, which has no HTML, and its Markdown's. */
export type MarkdownOnlyPage = { path: string; markdown: string };

/**
 * Each documentation page of the site in DIR that the site shows, in llms.txt's order, as
 * SitePage: its address, file, <title>, description, its fixed words (the header's and footer's,
 * its title and its description) and its Markdown's address; each page for agents alone that
 * llms.txt lists (marked MARKDOWN_ONLY), apart, with no HTML; and what is wrong with the listing.
 */
export function docsPages(dir: string): { pages: SitePage[]; markdownOnly: MarkdownOnlyPage[]; problems: string[] } {
	const problems: string[] = [];
	const llms = join(dir, LLMS_TXT);
	if (!existsSync(llms)) return { pages: [], markdownOnly: [], problems: [`${LLMS_TXT} is missing: the build writes it, with the documentation`] };
	const pages: SitePage[] = [];
	const markdownOnly: MarkdownOnlyPage[] = [];
	for (const { title: listed, url, markdownOnly: forAgents } of readLlmsTxt(readFileSync(llms, "utf8"))) {
		if (!url.startsWith(`${SITE_ORIGIN}/docs/`)) continue; // a blog post (blogPages), or checkDocs says so
		const markdown = url.slice(SITE_ORIGIN.length);
		const file = markdown.slice(1);
		if (!existsSync(join(dir, file))) {
			problems.push(`${LLMS_TXT} lists ${url}, and the site has no ${file}`);
			continue;
		}
		const described = describeMarkdown(readFileSync(join(dir, file), "utf8"), file);
		problems.push(...described.problems);
		if (described.title !== listed) problems.push(`${LLMS_TXT} calls ${file} ${JSON.stringify(listed)}, and its title is ${JSON.stringify(described.title)}`);
		const address = addressOfMarkdown(file);
		if (forAgents) {
			markdownOnly.push({ path: address, markdown });
			continue;
		}
		pages.push({
			path: address,
			file: pageFile(address),
			title: documentTitle(described.title),
			description: described.description,
			text: [...HEADER_AND_FOOTER, described.title, described.description],
			markdown,
		});
	}
	return { pages, markdownOnly, problems };
}

/**
 * The blog of the site in DIR: its index (blog/index.html, src/pages.text.ts's BLOG), whose fixed
 * words are its own and every post's title, and each post (blog/<name>/index.html), read back from
 * its Markdown beside it (blog/<name>.md) as a documentation page is: its fixed words the header's
 * and footer's, its title and its description. None when the site has no blog.
 */
export function blogPages(dir: string): SitePage[] {
	const root = join(dir, "blog");
	if (!existsSync(root)) return [];
	const posts: SitePage[] = readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => entry.name)
		.sort()
		.map((name) => {
			const file = `blog/${name}`;
			const described = describeMarkdown(readFileSync(join(dir, file), "utf8"), file);
			const address = addressOfMarkdown(file);
			return { path: address, file: pageFile(address), title: documentTitle(described.title), description: described.description, text: [...HEADER_AND_FOOTER, described.title, described.description], markdown: `/${file}` };
		});
	return [{ ...BLOG, text: [...BLOG.text, ...posts.map((post) => post.text.at(-2)!)] }, ...posts];
}

/**
 * The operation pages of the site in DIR (op/<benchmark>/index.html), by their benchmark's name:
 * the build makes one for each benchmark of the tree it read, so the checks know them from the
 * site itself, as they know the documentation's. scripts/check-figures.ts holds the set to the tree.
 */
export function opPages(dir: string): SitePage[] {
	const root = join(dir, "op");
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "index.html")))
		.map((entry) => opPage(entry.name))
		.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The machine pages of the site in DIR: the directory (machines/index.html) and each machine type's
 * profile (machines/<type>/index.html), read back from the site as the operation pages are: the build
 * makes one for each type the newest price file names, and scripts/check-figures.ts holds the set to
 * the tree. None when the site has no directory.
 */
export function machinePages(dir: string): SitePage[] {
	const root = join(dir, "machines");
	if (!existsSync(join(root, "index.html"))) return [];
	const types = readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "index.html")))
		.map((entry) => entry.name)
		.sort();
	return [MACHINES, ...types.map(machinePage)];
}
