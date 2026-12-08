// A link inside the site changes the page when the mouse button goes down on it, not when it comes
// back up: the click, which the router (Solid Router, src/app.tsx) would act on, comes a press's
// length later, 80 to 150 ms on a mouse. Layout (src/app.tsx) listens with listenForPresses.
//
// Only a press the router would act on a click of is taken, and taken through the router's own
// navigate, so that everything a click does is done the same (Layout's useBeforeLeave: a chunk not
// loaded yet loaded first, the browser loading a page whose chunk cannot be fetched; then the focus
// and the screen reader's words): the first button, no modifier key, not already handled (default
// prevented), on an <a href> to a page of this origin that a route renders, with no target (the site
// gives target="_self" to a link that is not a page change: a place on the same page, a file such as
// a page's Markdown), no download and no rel="external", and to another page than the one on screen
// (a link to a place on it, or to it again, is left to the click, which the router and Layout handle).
//
// Everything else is left as it was: another button (the middle one opens a new tab, the right one
// the menu), a modifier key (a new tab or window, a download), a press outside a link (text
// selection), and the keyboard (Enter on a link is a click with no press before it, detail 0).
//
// A press taken has its default prevented, so that it neither moves the focus to the link (which the
// new page takes away; Layout puts the focus where a page load would) nor starts dragging the link.
// The click that follows it (the same gesture: dispatched at the button's release, before the next
// task) is not acted on again: its default is prevented and it goes no further, so neither the
// router nor the browser follows the link a second time, and no handler on the page now on screen
// takes it for its own. A press with no click after it (released outside the window, say) is
// forgotten in the task after its release, and at the next press.
//
// Plain TypeScript, no JSX and no DOM type at run time: scripts and tests can import it.

/** What a link press needs of the page's address. */
export type Here = { href: string; origin: string; pathname: string; search: string };

/** What listenForPresses needs: the router's navigate, whether a route renders an address, and the page's address now. */
export type PressOptions = {
	navigate: (to: string, options: { resolve: false; replace: boolean; scroll: boolean; state?: unknown }) => void;
	routable: (pathname: string) => boolean;
	here: () => Here;
};

/** The part of an anchor read here: an HTML or SVG <a>. */
type Anchor = { nodeName: string; getAttribute(name: string): string | null; hasAttribute(name: string): boolean };

/** The part of a mouse event read here. */
type Press = {
	type: string;
	button: number;
	detail: number;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
	defaultPrevented: boolean;
	composedPath(): readonly unknown[];
	preventDefault(): void;
	stopImmediatePropagation(): void;
};

/** A press the router would act on a click of, as listenForPresses takes it. */
export type PressedLink = { to: string; replace: boolean; scroll: boolean; state?: unknown };

const INTERACTIVE_TAGS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

const nodeTag = (node: unknown): string | null =>
	typeof node === "object" && node !== null && typeof (node as Anchor).nodeName === "string" ? (node as Anchor).nodeName.toUpperCase() : null;

const isAnchor = (node: unknown): node is Anchor =>
	nodeTag(node) === "A" && typeof (node as Anchor).getAttribute === "function";

const canonicalPath = (pathname: string): string => {
	const stripped = pathname.endsWith("/index.html") ? pathname.slice(0, -"/index.html".length) || "/" : pathname;
	return stripped.length > 1 && stripped.endsWith("/") ? stripped.slice(0, -1) : stripped;
};

/**
 * Where EVENT, a mousedown, goes if the page should change at once, or null when it is left to the
 * click and the browser (see the comment at the top). HERE is the page's address; ROUTABLE whether a
 * route renders a path (one none does is left to the click, which Layout hands to the browser).
 */
export function pressedLink(event: Press, here: Here, routable: (pathname: string) => boolean): PressedLink | null {
	if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
	const path = event.composedPath();
	let anchor: Anchor | undefined;
	for (const node of path) {
		const tag = nodeTag(node);
		if (tag !== null && INTERACTIVE_TAGS.has(tag)) return null;
		if (isAnchor(node)) {
			anchor = node;
			break;
		}
	}
	if (!anchor) return null;
	const href = anchor.getAttribute("href") ?? anchor.getAttribute("xlink:href");
	if (href === null) return null;
	if ((anchor.getAttribute("target") ?? "") !== "" || anchor.hasAttribute("download")) return null;
	if ((anchor.getAttribute("rel") ?? "").split(/\s+/).includes("external")) return null;
	let url: URL;
	try {
		url = new URL(href, here.href);
	} catch {
		return null;
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== here.origin) return null;
	if (canonicalPath(url.pathname) === canonicalPath(here.pathname) && url.search === here.search) return null;
	if (!routable(url.pathname)) return null;
	const state = anchor.getAttribute("state");
	let parsed: unknown;
	if (state !== null) {
		try {
			parsed = JSON.parse(state);
		} catch {
			return null;
		}
	}
	return { to: `${url.pathname}${url.search}${url.hash}`, replace: anchor.hasAttribute("replace"), scroll: !anchor.hasAttribute("noscroll"), ...(state !== null ? { state: parsed } : {}) };
}

/** What listenForPresses listens on: the window. */
type Target = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * Changes the page at the press of a link (see the comment at the top), listening on TARGET, the
 * window: the press once every handler of the page has seen it (the bubbling phase at the window, so
 * that one that prevents its default keeps it), the click that follows before any (the capturing
 * phase). Returns what stops it.
 */
export function listenForPresses(target: Target, options: PressOptions): () => void {
	// A press taken whose click has not come yet.
	let taken = false;
	let forget: ReturnType<typeof setTimeout> | undefined;
	const press = (event: Press) => {
		taken = false;
		clearTimeout(forget);
		const link = pressedLink(event, options.here(), options.routable);
		if (!link) return;
		event.preventDefault();
		taken = true;
		const { to, ...rest } = link;
		options.navigate(to, { resolve: false, ...rest });
	};
	const click = (event: Press) => {
		// The keyboard's click (Enter, Space) has no press: never this gesture's.
		if (!taken || event.detail === 0) return;
		taken = false;
		event.preventDefault();
		event.stopImmediatePropagation();
	};
	const release = () => {
		if (!taken) return;
		clearTimeout(forget);
		forget = setTimeout(() => (taken = false), 0);
	};
	const listeners: [string, EventListener, boolean][] = [
		["mousedown", press as unknown as EventListener, false],
		["click", click as unknown as EventListener, true],
		["mouseup", release, true],
	];
	for (const [type, listener, capture] of listeners) target.addEventListener(type, listener, capture);
	return () => {
		clearTimeout(forget);
		for (const [type, listener, capture] of listeners) target.removeEventListener(type, listener, capture);
	};
}
