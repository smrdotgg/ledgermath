// The server entry the build renders the site with (scripts/build.ts): each page, the application
// (src/app.tsx) at the page's address inside its Document, rendered once to static HTML with
// Solid's server renderer. The HTML is the whole page, and it reads the same with JavaScript off;
// in the browser the application hydrates it (src/entry-client.tsx) and does the navigation from
// then on. What the pages show is compiled into this bundle as into the browser's (pageData, and
// the documentation's pages, virtual:ledgermath-docs).
//
// A documentation page's body is a lazy() component (src/app.tsx). Every one is loaded before
// any page is rendered, so the render is the plain synchronous one; and the render is given the
// browser's build manifest (virtual:solid-manifest, from Solid's Vite plugin), so that it names in
// the page the chunk its body is in: a modulepreload in <head>, and the module hydration imports
// before it takes the page over.
import { renderToString } from "@solidjs/web";
import manifest from "virtual:solid-manifest";
import { BLOG_POSTS, DOC_BODIES, DOC_PAGES } from "virtual:ledgermath-docs";
import { PAGE_BODIES } from "virtual:ledgermath-pages";
import { App, docSitePage, MACHINE_PAGES, OP_PAGES, postSitePage } from "./app";
import { AUTHORSHIP_FACE } from "./blog/posts";
import Document from "./Document";
import { BLOG, COMPARE_PAGES, FINDINGS, MATH, PAGES, RUNS, type SitePage } from "./pages.text";

/** Each page's HTML: the pages of PAGES, the operation pages, the showdowns, the machine pages, the findings, the scratchpad, the Run inspector, the documentation's, in its navigation's order, then the blog's index and its posts. */
export type RenderedSite = { page: SitePage; html: string }[];

/** The posts set in Geist Serif, by address: their pages (and the index, which shows them) fetch the face from the start. */
const SERIF = new Set(BLOG_POSTS.filter((post) => AUTHORSHIP_FACE[post.authorship] === "serif").map((post) => post.address));

export async function render(): Promise<RenderedSite> {
	await Promise.all([...Object.values(PAGE_BODIES), ...Object.values(DOC_BODIES)].map((body) => body.preload()));
	return [...PAGES, ...OP_PAGES, ...COMPARE_PAGES, ...MACHINE_PAGES, FINDINGS, MATH, RUNS, ...DOC_PAGES.map(docSitePage), BLOG, ...BLOG_POSTS.map(postSitePage)].map((page) => ({
		page,
		html: renderToString(
			() => (
				<Document flags={page.flags} runAddress={page === RUNS} serif={SERIF.has(page.path) || (page === BLOG && SERIF.size > 0)}>
					<App url={page.path} />
				</Document>
			),
			{ manifest },
		),
	}));
}
