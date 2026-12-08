// The header and footer every page has, as design v9 draws them (src/home/Page.tsx). Their
// links come from the data module's `links`: the site's own pages and the API's addresses. The
// header names the site's pages (Numbers, Compare, Regions, Machines, Docs, Blog); the API and
// the scratchpad (Math) are the footer's, which every page has too.
//
// The router marks every link to the page on screen with aria-current="page" (and data-active),
// in the built HTML and after each click, so the header's "Docs" says it is the page on /docs/
// without a word here. A link that is not a page change carries target="_self", which tells the
// router to leave it to the browser (src/app.tsx; `bun run check` holds every such link to it).
import { useLocation } from "@solidjs/router";
import type { PageData } from "./data";
import { BLOG, REPOSITORY_URL } from "./pages.text";

export function navSection(pathname: string): "numbers" | "compare" | "regions" | "machines" | "docs" | "blog" | null {
	if (pathname === "/" || pathname.startsWith("/op/")) return "numbers";
	if (pathname === "/compare" || pathname.startsWith("/compare/")) return "compare";
	if (pathname === "/regions" || pathname.startsWith("/regions/")) return "regions";
	if (pathname === "/machines" || pathname.startsWith("/machines/")) return "machines";
	if (pathname === "/docs" || pathname.startsWith("/docs/")) return "docs";
	if (pathname === "/blog" || pathname.startsWith("/blog/")) return "blog";
	return null;
}

export function Header(props: { links: PageData["links"] }) {
	const location = useLocation();
	const on = (name: ReturnType<typeof navSection>) => (navSection(location.pathname) === name ? "on" : undefined);
	return (
		<header class="wrap">
			<a class="mark" href={props.links.home}>
				LedgerMath
			</a>
			<nav aria-label="Site">
				<a class={on("numbers")} href={props.links.numbers}>
					Numbers
				</a>
				<a class={on("compare")} href="/compare">
					Compare
				</a>
				<a class={on("regions")} href={props.links.regions}>
					Regions
				</a>
				<a class={on("machines")} href="/machines">
					Machines
				</a>
				<a class={on("docs")} href={props.links.docs}>
					Docs
				</a>
				<a class={on("blog")} href={BLOG.path}>
					Blog
				</a>
				<a href={REPOSITORY_URL} target="_blank" rel="noopener">
					GitHub
				</a>
			</nav>
		</header>
	);
}

// "Math" is the scratchpad (/math), every page's way to it. "Licences" is a text file, not a page: target="_self" leaves it to the browser too.
export function Footer(props: { links: PageData["links"] }) {
	return (
		<footer class="wrap">
			<a href={props.links.docs}>Docs</a>
			<a href={BLOG.path}>Blog</a>
			<a href="/math">Math</a>
			<a href={props.links.index} target="_blank" rel="noopener">
				API
			</a>
			<a href={props.links.prices} target="_blank" rel="noopener">
				Prices
			</a>
			<a href={props.links.licences} target="_self">
				Licences
			</a>
			<a href={REPOSITORY_URL} target="_blank" rel="noopener">
				GitHub
			</a>
		</footer>
	);
}
