// The sliding window the reader reads the site in (src/data/windows.ts), in the browser: one for
// the whole tab, kept as the reader goes from page to page, and written in the address as
// ?window=<window> (absent for the default window) so that an address names what it shows.
//
// Every page that shows figures was rendered in the default window, and its chunk holds that
// window's figures (scripts/window-packs.ts). When the reader picks another, the page fetches that
// window's pack for itself (same origin, once for the tab) and renders again from it (Windowed);
// until it has come, the page stays as it is and the switch says it is loading. A pack that cannot
// be fetched leaves the page in the window it shows, and the switch says so.
//
// The flags beside a P50 (Flags) are the page's data's, made at build time for each window.
import { createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { type Flag, type SiteWindow, WINDOW_LABELS, type WindowInfo, windowOfValue, windowTitle } from "./data/windows";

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

/** Writes the window in the browser's address in place (no new history entry, no navigation). */
function writeAddress(w: SiteWindow, info: WindowInfo) {
	if (typeof window === "undefined") return;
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
 * Keeps the tab's window and the address in step after a page change (src/app.tsx's Layout): an
 * address that names a window picks it; one that names none is given the tab's.
 */
export function syncWindow(search: string, info: WindowInfo) {
	const named = windowOfValue(new URLSearchParams(search).get("window"), info);
	if (named) {
		setPicked(named);
		setFailed([]);
	}
	else if (picked() && picked() !== info.default) writeAddress(picked()!, info);
}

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

/** Whether a pack of window W is on its way, or failed: what the switch says. */
const packState = (w: SiteWindow): "ok" | "loading" | "failed" =>
	inflight().some((u) => u.includes(`/window-${w}-`)) ? "loading" : failed().some((u) => u.includes(`/window-${w}-`)) ? "failed" : "ok";

/**
 * A page's figures in the reader's window: BAKED (the default window's, in the page's chunk) or the
 * pack of the window picked, once fetched; until then the page stays in the window it last showed.
 * The page is rendered again, whole, when its figures change.
 */
export function Windowed<T>(props: { info: WindowInfo; baked: T; packs: Record<string, string>; children: (value: T) => JSX.Element }) {
	let last: T = props.baked;
	const value = (): T => {
		const w = windowOf(props.info);
		const url = w === props.info.default ? undefined : props.packs[w];
		if (!url) return (last = props.baked);
		const got = held()[url];
		if (got !== undefined) return (last = got as T);
		if (!asked.has(url) && !failed().includes(url)) queueMicrotask(() => loadPack(url));
		return last;
	};
	return (
		<Show when={value()} keyed>
			{(v: T) => props.children(v)}
		</Show>
	);
}

/** The window switch: every window the tree gives, the one shown pressed. None when the tree gives one window alone. */
export function WindowSwitch(props: { info: WindowInfo | null | undefined; class?: string }) {
	const info = () => props.info;
	const state = () => (info() ? packState(windowOf(info())) : "ok");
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

/** Where a flag of a finding leads, off the home page: its card on /findings. */
export const findingHref = (id: string) => `/findings#f-${id}`;

/**
 * A P50's flags (src/data/windows.ts), beside the figure. ON, when given, makes each a button (the
 * home page's: it opens the row's drawer at the flag's Group or finding); otherwise a flag of a
 * finding is a link to its card on /findings, and a flag of Groups says them in its title.
 */
export function Flags(props: { flags?: Flag[]; sid: string; on?: (flag: Flag) => void }) {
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
								onClick={(e) => {
									e.stopPropagation();
									props.on!(f);
								}}
							>
								{f.t}
							</button>
						) : f.f ? (
							<a class={`flag flag-${f.k}`} href={findingHref(f.f)} title={f.h}>
								{f.t}
							</a>
						) : (
							<span class={`flag flag-${f.k}`} tabindex="0" title={f.h}>
								{f.t}
						</span>
						)
					}
				</For>
			</span>
		</Show>
	);
}
