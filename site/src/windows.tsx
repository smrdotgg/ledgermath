// The sliding window the reader reads the site in (src/data/windows.ts), in the browser: one for
// the whole tab, kept as the reader goes from page to page, and written in the address of a page
// that shows figures in it (SitePage.windowed) as ?window=<window> (absent for the default window),
// so that an address names what it shows. A page that does not (/math, the documentation, the Run
// inspector) never carries it.
//
// Every page that shows figures was rendered in the default window, and its chunk holds that
// window's figures (scripts/window-packs.ts). When the reader picks another, the page fetches that
// window's pack for itself (same origin, once for the tab) and renders again from it (Windowed);
// until it has come, the page stays as it is and the switch says it is loading. A pack that cannot
// be fetched leaves the page in the window it shows, and the switch says so. What the switch says is
// of the page's own pack, by its address, never another page's.
//
// A page rendered again in another window keeps what the reader opened in it (kept): the drawer,
// the machine, the Group.
//
// The flags beside a P50 (Flags) are the page's data's, made at build time for each window.
import { createContext, createSignal, For, Show, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { type Flag, type Shown, type SiteWindow, shownIn, WINDOW_LABELS, type WindowInfo, windowOfValue, windowTitle } from "./data/windows";

/** The window the reader picked, for the tab; null until they pick one (or an address names one): the page's default. */
const [picked, setPicked] = createSignal<SiteWindow | null>(null);

/** The window the pages show: the reader's, else the default the build rendered. */
export const windowOf = (info: WindowInfo | null | undefined): SiteWindow => {
	const w = picked();
	return info && w && info.available.includes(w) ? w : (info?.default ?? "all");
};

/** The address ADDRESS with ?window= saying W (removed for the default window). */
export function withWindow(address: string, w: SiteWindow, info: WindowInfo): string {
	const url = new URL(address, "https://ledgermath.invalid");
	if (w === info.default) url.searchParams.delete("window");
	else url.searchParams.set("window", w);
	return `${url.pathname}${url.search}${url.hash}`;
}

/** Whether the page on screen shows its figures in the window (SitePage.windowed): only its address carries ?window=. */
let windowedPage = true;

/** Writes the window in the browser's address in place (no new history entry, no navigation), on a page that shows figures in it. */
function writeAddress(w: SiteWindow, info: WindowInfo) {
	if (typeof window === "undefined" || !windowedPage) return;
	const next = withWindow(`${location.pathname}${location.search}${location.hash}`, w, info);
	if (next !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, "", next);
}

/** Picks window W for the tab, and says it in the address. */
export function pickWindow(w: SiteWindow, info: WindowInfo) {
	setFailed((now) => now.filter((u) => !u.includes(`/window-${w}-`)));
	setPicked(w);
	writeAddress(w, info);
}

/**
 * Keeps the tab's window and the address in step after a page change (src/app.tsx's Layout), on a
 * page that shows figures in it (WINDOWED): an address that names a window picks it; one that names
 * none is given the tab's. A page that does not is left as its address is, and the tab's window
 * stays the tab's. An address that names a window other than the default and a #fragment has the
 * fragment reached once the element it names is on the page (reachFragment): it may be of that
 * window alone (a finding's card on /findings), rendered only once the window's figures are in.
 */
export function syncWindow(search: string, info: WindowInfo, windowed = true) {
	windowedPage = windowed;
	stopFragment?.();
	if (!windowed) return;
	const named = windowOfValue(new URLSearchParams(search).get("window"), info);
	if (named) {
		setPicked(named);
		setFailed([]);
		if (named !== info.default && typeof location !== "undefined" && location.hash.length > 1) reachFragment(location.hash);
	} else if (picked() && picked() !== info.default) writeAddress(picked()!, info);
}

// ---------------------------------------------------------------- a #fragment of another window

/** Stops watching for a fragment's element, when one is watched. */
let stopFragment: (() => void) | null = null;
/** How long a fragment's element is waited for: its window's pack, fetched. */
const FRAGMENT_WAIT_MS = 15_000;

/** Scrolls to PLACE and gives it the focus, as the browser does a fragment's target (src/app.tsx's arrive). */
function reach(place: HTMLElement) {
	place.scrollIntoView();
	const lent = !place.hasAttribute("tabindex") && place.tabIndex < 0;
	if (lent) place.tabIndex = -1;
	place.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
	if (lent) place.addEventListener("blur", () => place.removeAttribute("tabindex"), { once: true });
}

/**
 * Reaches HASH's element once it is on the page and is not the one there now (a page rendered again
 * in the window replaces it): watched until it comes, for FRAGMENT_WAIT_MS at most, and given up
 * as soon as the reader scrolls, clicks or types, or goes to another page.
 */
function reachFragment(hash: string) {
	if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
	let id: string;
	try {
		id = decodeURIComponent(hash.slice(1));
	} catch {
		return;
	}
	const initial = document.getElementById(id);
	const observer = new MutationObserver(() => {
		const el = document.getElementById(id);
		if (el && el !== initial) {
			stop();
			reach(el);
		}
	});
	const timer = setTimeout(() => stop(), FRAGMENT_WAIT_MS);
	const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
	const stop = () => {
		observer.disconnect();
		clearTimeout(timer);
		for (const e of events) window.removeEventListener(e, stop, true);
		if (stopFragment === stop) stopFragment = null;
	};
	for (const e of events) window.addEventListener(e, stop, { capture: true, passive: true });
	observer.observe(document.body, { childList: true, subtree: true });
	stopFragment = stop;
}

// ---------------------------------------------------------------- the packs

/** Packs this tab has asked for, by address; those held; those on their way; those that failed (asked again when picked again). */
const asked = new Set<string>();
const [held, setHeld] = createSignal<Record<string, unknown>>({});
const [inflight, setInflight] = createSignal<readonly string[]>([]);
const [failed, setFailed] = createSignal<readonly string[]>([]);

function loadPack(url: string) {
	if (asked.has(url)) return;
	asked.add(url);
	setInflight((now) => [...now, url]);
	setFailed((now) => now.filter((u) => u !== url));
	const done = () => setInflight((now) => now.filter((u) => u !== url));
	fetch(url, { credentials: "same-origin" })
		.then((response) => {
			if (!response.ok) throw new Error(String(response.status));
			return response.json();
		})
		.then(
			(value) => {
				setHeld((h) => ({ ...h, [url]: value }));
				done();
			},
			() => {
				asked.delete(url);
				setFailed((now) => [...now, url]);
				done();
			},
		);
}

/** Whether the pack at URL is on its way, or failed: what the switch says. "ok" for no pack (the default window, a page without packs). */
const packState = (url: string | undefined): "ok" | "loading" | "failed" => (!url ? "ok" : inflight().includes(url) ? "loading" : failed().includes(url) ? "failed" : "ok");

/** What a Windowed page shares with what it renders: its packs (the switch's state is theirs), and what it keeps across windows. */
type Scope = { info: WindowInfo; packs: Record<string, string>; kept: Map<string, unknown> };
const ScopeContext = createContext<Scope | null>(null);

/**
 * What a page keeps while it is rendered again in another window (Windowed), by KEY: made once by
 * MAKE, and the same thing every render after, until the reader leaves the page. Outside Windowed,
 * MAKE's own every time.
 */
export function kept<T>(key: string, make: () => T): T {
	const scope = useContext(ScopeContext);
	if (!scope) return make();
	if (!scope.kept.has(key)) scope.kept.set(key, make());
	return scope.kept.get(key) as T;
}

/** How to forget what kept holds by KEY (a drawer closed starts afresh when opened again); taken while rendering, used whenever. */
export function forgetKept(): (key: string) => void {
	const scope = useContext(ScopeContext);
	return (key) => void scope?.kept.delete(key);
}

/**
 * A page's figures in the reader's window: BAKED (the default window's, in the page's chunk) or the
 * pack of the window picked, once fetched; until then the page stays in the window it last showed
 * (shownIn, src/data/windows.ts). The page is rendered again, whole, when its figures change,
 * keeping what kept holds. CHILDREN is given the window the figures are of too, which is the
 * reader's only once its pack is in.
 */
export function Windowed<T>(props: { info: WindowInfo; baked: T; packs: Record<string, string>; children: (value: T, shown: SiteWindow) => JSX.Element }) {
	const scope: Scope = { info: props.info, packs: props.packs, kept: new Map() };
	let last: Shown<T> = { value: props.baked, window: props.info.default };
	const shown = (): Shown<T> => {
		const next = shownIn(props.info, windowOf(props.info), props.packs, held(), props.baked, last);
		const url = next.load;
		if (url && !asked.has(url) && !failed().includes(url)) queueMicrotask(() => loadPack(url));
		return (last = next.shown);
	};
	return (
		<ScopeContext value={scope}>
			<Show when={shown()} keyed>
				{(s: Shown<T>) => props.children(s.value, s.window)}
			</Show>
		</ScopeContext>
	);
}

/** The window switch: every window the tree gives, the one shown pressed. None when the tree gives one window alone. */
export function WindowSwitch(props: { info: WindowInfo | null | undefined; class?: string }) {
	const scope = useContext(ScopeContext);
	const info = () => props.info;
	/** The state of this page's own pack of the window shown (none for a page without packs). */
	const state = () => (info() ? packState(scope?.packs[windowOf(info())]) : "ok");
	const title = (w: SiteWindow) => windowTitle(info()!, w);
	return (
		<Show when={info() && info()!.available.length > 1}>
			<div class={`win${props.class ? ` ${props.class}` : ""}`} data-state={state()}>
				<span class="win-name control-name" id="win-name">
					Window
				</span>
				<div class="seg" role="group" aria-labelledby="win-name" aria-busy={state() === "loading" ? "true" : "false"}>
					<For each={info()!.available}>
						{(w) => (
							<button type="button" aria-pressed={windowOf(info()) === w ? "true" : "false"} title={title(w)} onClick={() => pickWindow(w, info()!)}>
								{WINDOW_LABELS[w].short}
							</button>
						)}
					</For>
				</div>
				<Show when={state() !== "ok"}>
					<span class="win-state" role="status">
						{state() === "loading" ? "loading…" : "could not load"}
					</span>
				</Show>
			</div>
		</Show>
	);
}

/**
 * Where a flag of a finding leads, off the home page: its card on /findings, in the window W the
 * flag was shown in (?window=, absent for INFO's default), where the card is.
 */
export const findingHref = (id: string, w?: SiteWindow, info?: WindowInfo | null) => (w && info ? withWindow(`/findings#f-${id}`, w, info) : `/findings#f-${id}`);

/**
 * A P50's flags (src/data/windows.ts), beside the figure. ON, when given, makes each a button (the
 * home page's: it opens the row's drawer at the flag's Group or finding, CONTROLS, open when
 * EXPANDED); otherwise a flag of a finding is a link to its card on /findings, in the window shown
 * (INFO, else the Windowed page's), and a flag of Groups says them in its title. CONTEXT names what the figure is of (the
 * operation, the machine), which each flag's accessible name says after its own words.
 */
export function Flags(props: { flags?: Flag[]; sid: string; on?: (flag: Flag) => void; info?: WindowInfo | null; context?: string; controls?: string; expanded?: boolean }) {
	const scope = useContext(ScopeContext);
	/** The site's windows: given, else the Windowed page's. */
	const info = () => props.info ?? scope?.info ?? null;
	const named = (f: Flag, what: string) => (props.context ? `${f.t}, ${props.context}: ${what}` : undefined);
	return (
		<Show when={props.flags && props.flags.length > 0}>
			<span class="flags" data-s={props.sid}>
				<For each={props.flags}>
					{(f) =>
						props.on ? (
							<button
								type="button"
								class={`flag flag-${f.k}`}
								title={f.h}
								aria-label={named(f, f.g ? `open the drawer at group ${f.g}` : "open the drawer")}
								aria-controls={props.controls}
								aria-expanded={props.controls ? (props.expanded ? "true" : "false") : undefined}
								onClick={(e) => {
									e.stopPropagation();
									props.on!(f);
								}}
							>
								{f.t}
							</button>
						) : f.f ? (
							<a class={`flag flag-${f.k}`} href={findingHref(f.f, info() ? windowOf(info()) : undefined, info())} title={f.h} aria-label={named(f, "its finding")}>
								{f.t}
							</a>
						) : (
							<span class={`flag flag-${f.k}`} tabindex="0" title={f.h} aria-label={named(f, "Runs of more than one setup")}>
								{f.t}
							</span>
						)
					}
				</For>
			</span>
		</Show>
	);
}
