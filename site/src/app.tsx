// The site as one Solid application: the same component the build renders each page with
// (src/entry-server.tsx) and the browser hydrates (src/entry-client.tsx). Solid Router
// (@solidjs/router 2) does the navigation: a click on a link to another page of the site renders
// that page here, with no request, from what the application already holds; with JavaScript off
// the same link is an ordinary link to a complete page (ADR-0036).
//
// What the home page shows is in the application's one script: its components, and the figures,
// which are compiled in at build time (__PAGE_DATA__, src/data's pageData, the JSON every page was
// rendered from). The documentation's pages are routes of the same application, each page's body
// (its HTML, rendered from its Markdown at build time) a lazy() component in a chunk of its own
// (virtual:ledgermath-docs, ADR-0037), and so is each blog post's (/blog/<name>; the index, /blog,
// is in the application's script). So are `/`, `/regions`, each operation page (/op/<benchmark>),
// the showdowns (/compare, /compare/<slug>), the machine pages (/machines, /machines/<type>), the
// findings (/findings), the scratchpad (/math) and the Run inspector (/runs, /runs/<id>), each its figures in its own chunk
// (virtual:ledgermath-pages). The router loads those chunks ahead: every link's on the
// page once it has loaded and the browser is idle (eagerPreload, which a reader who asks to save
// data, or is on a 2g connection, is spared), and a link's at once when the pointer rests on it,
// it takes the focus or a touch starts on it (intentPreload). So a click finds the next page
// already held, and fetches nothing. A chunk not yet loaded when its link is clicked is fetched
// then, and the page on screen stays until it has come; one that cannot be fetched sends the click
// to the browser, which loads the page whole (Layout's useBeforeLeave).
//
// What a page shows after a click is the build the tab loaded, figures included, until the reader
// loads a page again.
//
// The router leaves some links to the browser: those to another origin, with a target, with
// download, or clicked with a modifier key or another button than the first. The site gives
// target="_self" to its links that are not page changes (a place on the same page, a file that
// is not a page), and `bun run check` holds every such link to it (scripts/check-output.ts).
//
// A link the router would take a click of changes the page when the mouse button goes down on it,
// not at the click (src/press.ts, which Layout listens with).
import { createRouter, eagerPreload, intentPreload, useBeforeLeave, useLocation, useNavigate, useRouteMatches } from "@solidjs/router";
import { createEffect, onCleanup, onSettled, untrack } from "solid-js";
import { isServer, type JSX, useHead } from "@solidjs/web";
import { BLOG_POSTS, DOC_BODIES, DOC_PAGES, LOADED } from "virtual:ledgermath-docs";
import { MACHINE_TYPES, OP_BENCHMARKS, PAGE_BODIES, PAGE_LOADED } from "virtual:ledgermath-pages";
import BlogIndex from "./blog/Index";
import type { PostMeta } from "./blog/posts";
import BlogShell from "./blog/Shell";
import type { PageData } from "./data";
import DocsShell from "./docs/Page";
import type { DocMeta } from "./docs/sections";
import { BLOG, COMPARE_PAGES, FINDINGS, HOME, machinePage, MACHINES, MATH, opPage, PAGES, REGIONS, RUNS, SITE_ORIGIN, type SitePage } from "./pages.text";
import { listenForPresses } from "./press";
import { HOME_STRUCTURED_DATA, jsonLd } from "./seo";
import { SHARE_ORIGIN } from "./share";
import { syncWindow } from "./windows";

/** What the pages render: scripts/build.ts compiles it in (Vite's `define`) from the tree the site is built from. */
declare const __PAGE_DATA__: PageData;
const data: PageData = __PAGE_DATA__;

/**
 * A page's route component: its body, the lazy() component of its own chunk, given the figures.
 * It carries the body's preload(), which is what Solid Router calls to load a route's chunk ahead of
 * its click (eagerPreload, intentPreload: a matched route's `component.preload`). Without it, a
 * wrapper around the body hides the chunk from the router, and every click on a link to the page
 * waits for its chunk to come (Layout's useBeforeLeave) where a documentation page's, whose route
 * component is its lazy() body itself, is already held.
 */
const withData = (Body: (typeof PAGE_BODIES)[string]) => Object.assign(() => <Body data={data} />, { preload: () => Body.preload() });

/** Each benchmark's operation page (/op/<benchmark>), its body the lazy() component of its own chunk. */
export const OP_PAGES: readonly SitePage[] = OP_BENCHMARKS.map(opPage);

/** The machine directory and each machine type's profile (/machines/<instance type>), each its body the lazy() component of its own chunk. */
export const MACHINE_PAGES: readonly SitePage[] = [MACHINES, ...MACHINE_TYPES.map(machinePage)];

/** A page's route: its address, and its file, which the host serves at its own address too (/docs/index.html). */
const route = (page: SitePage, component: () => JSX.Element) => ({ path: [page.path, `/${page.file}`], component, info: { page } });

/** What Layout knows of a documentation page, as of any other: its address, its <title> and description, and its Markdown. */
export const docSitePage = (meta: DocMeta): SitePage => ({
	path: meta.address,
	file: meta.file,
	title: meta.documentTitle,
	description: meta.description,
	text: [],
	markdown: meta.markdown,
});

/** A documentation page's route, under /docs: its address and its file's (/glossary, /glossary/index.html), its body the lazy() component of its chunk. */
const docRoute = (meta: DocMeta) => ({
	path: [meta.address.slice("/docs".length), `/${meta.file.slice("docs/".length)}`],
	component: DOC_BODIES[meta.address]!,
	info: { page: docSitePage(meta) },
});

/** What Layout knows of a post, as of any other page: its address, its <title> and description, and its Markdown. */
export const postSitePage = (meta: PostMeta): SitePage => ({
	path: meta.address,
	file: meta.file,
	title: meta.documentTitle,
	description: meta.description,
	text: [],
	markdown: meta.markdown,
});

/** A post's route, under /blog: its address and its file's (/what-is-ledgermath, /what-is-ledgermath/index.html), its body the lazy() component of its chunk. */
const postRoute = (meta: PostMeta) => ({
	path: [meta.address.slice(BLOG.path.length), `/${meta.file.slice(BLOG.path.length)}`],
	component: DOC_BODIES[meta.address]!,
	info: { page: postSitePage(meta) },
});

export const Router = createRouter({
	routes: [
		...[HOME, REGIONS, ...OP_PAGES, ...COMPARE_PAGES, ...MACHINE_PAGES, FINDINGS, MATH].map((page) => route(page, withData(PAGE_BODIES[page.path]!))),
		// The Run inspector: one route, and one page the host serves for every Run (runs/index.html,
		// infra/site/site-functions.ts), so that a Run's address hydrates the page the build rendered
		// (src/runs/Page.tsx reads the Run's ID from the address once it has).
		{ path: [RUNS.path, `/${RUNS.file}`, `${RUNS.path}/:runId`], component: withData(PAGE_BODIES[RUNS.path]!), info: { page: RUNS } },
		// The documentation: one layout, the header, the navigation and the footer, which stays while
		// the reader goes from page to page, around each page's body.
		{ path: "/docs", component: (props: { children?: JSX.Element }) => <DocsShell data={data}>{props.children}</DocsShell>, children: DOC_PAGES.map(docRoute) },
		// The blog: one layout, the header and the footer (and, on a post, where it is), around the
		// index (/blog, its list of posts in the application's script) or a post's body (a chunk).
		{
			path: BLOG.path,
			component: (props: { children?: JSX.Element }) => <BlogShell data={data}>{props.children}</BlogShell>,
			children: [{ path: ["/", "/index.html"], component: BlogIndex, info: { page: BLOG } }, ...BLOG_POSTS.map(postRoute)],
		},
	],
	// Each link's chunk, ahead of its click: see the comment at the top.
	preloadLinks: [eagerPreload({ all: true }), intentPreload()],
	// Back and forward restore the scroll position as the browser does for any page: a page here
	// renders in the same task as its address changes, so the browser's own restoration finds it.
	// The router's (on by default) saves a position only from a scroll event, so going back to a
	// page the reader never scrolled left it where the page after it was (ADR-0036).
	scrollRestoration: false,
});

/** The lazy() component for PAGE, if its route loads a chunk of its own. */
const lazyBodyOf = (page: SitePage | undefined) => (page?.markdown ? DOC_BODIES[page.path] : page ? PAGE_BODIES[page.path] : undefined);

/**
 * Whether the page the browser opened can be taken over whole (src/entry-client.tsx): once its
 * route's chunk has loaded; false if it cannot be, and the page is then left as the static page it is.
 */
export function landingBodyLoaded(): Promise<boolean> {
	const page = Router.match(window.location.pathname).at(-1)?.info?.page as SitePage | undefined;
	const body = lazyBodyOf(page);
	if (!body) return Promise.resolve(true);
	return body.preload().then(
		() => true,
		() => false,
	);
}

/** Every feature flag of every page (pages.text.ts). */
const FLAGS = [...new Set(PAGES.flatMap((page) => page.flags ?? []))];

/**
 * The element an address's #fragment names, as the browser finds it (the id as written, then
 * decoded), or null. An address is anyone's to write: a fragment that does not decode (/#%)
 * names no element, and must not stop the navigation it comes with.
 */
function named(hash: string): HTMLElement | null {
	const raw = hash.slice(1);
	if (!raw) return null;
	const found = document.getElementById(raw);
	if (found) return found;
	try {
		return document.getElementById(decodeURIComponent(raw));
	} catch {
		return null;
	}
}

/**
 * Around every page: what a page load would give and a page change inside the application does
 * not, by itself.
 */
function Layout(props: { children?: JSX.Element }) {
	const location = useLocation();
	const matches = useRouteMatches();
	const page = (): SitePage | undefined => matches().at(-1)?.route.info?.page;

	// The page's <title> and description, and a documentation page's Markdown (llms.txt's
	// convention: an alternate of type text/markdown): Solid's own head registry, which the build's
	// render writes into the HTML and which changes them in the browser with the page.
	useHead(() => {
		const p = page();
		if (!p) return [];
		// The canonical link names the page on ledgermath.com; og:url names it where this build is
		// served (a preview's own address on a preview), as the image does (src/share.ts).
		const url = `${SITE_ORIGIN}${p.path}`;
		const socialTitle = p.ogTitle ?? p.title;
		return [
			{ tag: "title", props: { children: p.title } },
			{ tag: "meta", props: { name: "description", content: p.description } },
			{ tag: "link", props: { rel: "canonical", href: url } },
			{ tag: "meta", props: { property: "og:url", content: `${SHARE_ORIGIN}${p.path}` } },
			{ tag: "meta", props: { property: "og:title", content: socialTitle } },
			{ tag: "meta", props: { property: "og:description", content: p.description } },
			{ tag: "meta", props: { name: "twitter:title", content: socialTitle } },
			{ tag: "meta", props: { name: "twitter:description", content: p.description } },
			...(p.markdown ? [{ tag: "link" as const, props: { rel: "alternate", type: "text/markdown", href: p.markdown } }] : []),
			...(p.path === HOME.path ? [{ tag: "script" as const, key: "json-ld", props: { type: "application/ld+json", children: jsonLd(HOME_STRUCTURED_DATA) } }] : []),
		];
	});

	// When the application has taken the page over (the mark scripts/check-browser.ts and
	// measure-navigation.ts wait for): once the first render has settled, which, on a documentation
	// page, is after its body's chunk has loaded (src/entry-client.tsx). And data-hydrated on <html>,
	// outside the body the build wrote, which shows "Copy page" (site.css): offered only now that its
	// handler is there.
	onSettled(() => {
		performance.mark("hydrated");
		document.documentElement.dataset.hydrated = "";
		// The window the address names, if any, once the page the build rendered (in the default window) is the application's.
		syncWindow(window.location.search, data.windows, !!untrack(page)?.windowed);
	});
	// After a page change: the tab's window goes with the reader, and an address that names one picks it (src/windows.tsx).
	createEffect(
		() => location.pathname + location.search,
		() => syncWindow(window.location.search, data.windows, !!untrack(page)?.windowed),
		{ defer: true },
	);

	// The page's feature flags (pages.text.ts), as the inline script in Document.tsx sets them on a
	// page load: data-NAME on <html> when the page has the flag and its address asks for it.
	createEffect(
		() => [page()?.flags ?? [], location.search] as const,
		([flags, search]) => {
			const query = new URLSearchParams(search);
			for (const flag of FLAGS) {
				if (flags.includes(flag) && query.has(flag)) document.documentElement.dataset[flag] = "";
				else delete document.documentElement.dataset[flag];
			}
		},
	);

	// After a page change, the keyboard focus starts again where a page load would start it: at the
	// element the address's #fragment names, else at the top of the page; and a screen reader is
	// told the new page's title, which a page load would read out. (Solid Router has no answer of
	// its own for this; this is SvelteKit's.) A change of the fragment alone is left as the browser
	// leaves it when it makes one (its own jump, for a link with target="_self", moves the focus;
	// back and forward between such entries do not); one made by the router is seen before it
	// happens, below.
	let announcer!: HTMLParagraphElement;
	const arrive = (hash: string = location.hash) => {
		announcer.textContent = page()?.title ?? "";
		const place = named(hash) || document.body;
		// Made focusable for the call when it is not (a heading, the body), as the browser treats a
		// fragment's target: the body gives it back at once, any other element when the focus leaves.
		const lent = !place.hasAttribute("tabindex") && place.tabIndex < 0;
		if (lent) place.tabIndex = -1;
		place.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
		if (lent && place === document.body) place.removeAttribute("tabindex");
		else if (lent) place.addEventListener("blur", () => place.removeAttribute("tabindex"), { once: true });
	};
	createEffect(() => location.pathname + location.search, () => arrive(), { defer: true });

	// The page the application took over has its chunk loaded: hydration imported it.
	const landed = untrack(page);
	if (landed && !isServer) {
		if (landed.markdown) LOADED.add(landed.path);
		else if (PAGE_BODIES[landed.path]) PAGE_LOADED.add(landed.path);
	}

	// A link changes the page when the mouse button goes down on it, through the router's navigate,
	// so that what follows (useBeforeLeave below, arrive) is a click's (src/press.ts).
	if (!isServer) {
		const navigate = useNavigate();
		onCleanup(
			listenForPresses(window, {
				navigate: (to, options) => navigate(to, options),
				routable: (pathname) => Router.match(pathname).length > 0,
				here: () => window.location,
			}),
		);
	}

	// Each navigation the router is asked for, counted: one held for its page's body goes on only if
	// none has been asked for since and the address is still the one it was asked from.
	let asked = 0;

	useBeforeLeave((e) => {
		const ask = ++asked;
		if (typeof e.to !== "string") return;
		const matched = Router.match(e.to);
		// An address no route knows (a link that should have had target="_self", say) goes to the
		// browser, which loads whatever the host has there, instead of an empty page here.
		if (matched.length === 0) {
			e.preventDefault();
			window.location.assign(e.to);
			return;
		}
		// A page whose chunk this tab has not loaded yet (the router loads them ahead,
		// so only a click that came first, or a reader who asked to save data, meets one): it is
		// loaded first, the page on screen staying as it is, and the click then goes on; if it cannot
		// be loaded (a deploy since this tab opened has replaced it, or the network is down), the
		// browser loads the page whole, rather than the router stopping on the failed import. Either
		// only while it is still the reader's latest wish: a click or a step back or forward made
		// meanwhile has superseded it, and the page it went to stays.
		const target = matched.at(-1)?.info?.page as SitePage | undefined;
		const body = lazyBodyOf(target);
		const already = target ? (target.markdown ? LOADED.has(target.path) : PAGE_LOADED.has(target.path)) : true;
		if (target && body && !already) {
			e.preventDefault();
			const to = e.to;
			const from = window.location.href;
			const current = () => ask === asked && window.location.href === from;
			body.preload().then(
				() => current() && e.retry(true),
				() => current() && window.location.assign(to),
			);
			return;
		}
		const here = location.pathname + location.search;
		const cut = e.to.indexOf("#");
		const [path, hash] = cut < 0 ? [e.to, ""] : [e.to.slice(0, cut), e.to.slice(cut)];
		if (path !== here) return;
		if (hash === location.hash) {
			// A link to the address on screen, which the router leaves as it is: a document
			// navigation would load the page again, at its top (or its #fragment), with the focus there.
			const place = named(hash);
			if (place) place.scrollIntoView();
			else window.scrollTo(0, 0);
		}
		// The same page at another fragment, or at none (LedgerMath on /#numbers): the router scrolls
		// there, and the focus goes with it, where a document navigation would put it.
		arrive(hash);
	});

	return (
		<>
			{props.children}
			<p class="announcer" aria-live="polite" ref={announcer} />
		</>
	);
}

/** The application: on the server, rendered for URL; in the browser, at the browser's address. */
export function App(props: { url?: string }) {
	return <Router url={props.url}>{(route) => <Layout>{route.children}</Layout>}</Router>;
}
