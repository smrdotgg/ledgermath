// The Series files a page's drawers read, held for the tab: from the site's drawers pack when the
// page has one (`/`, `/regions` and `/math`: assets/drawers-<hash>.json, scripts/build.ts), else from the
// data API, each once.
import { createSignal } from "solid-js";

type Loose = Record<string, any>;

export type Load = { state: "loading" } | { state: "ok"; file: Loose } | { state: "error"; message: string };

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** At most this many prefetches in flight while only background ("low") ones wait; hovered ("high") ones may use HIGH_LIMIT. */
const LOW_LIMIT = 6;
const HIGH_LIMIT = 10;

/** Each drawers pack this tab has asked for, by its address: its Series files by their address in the API. Shared by every page's loader. */
const packs = new Map<string, Promise<Map<string, Loose>>>();

/**
 * How long the drawers pack may take, its headers and its body, before the tab gives up on it and
 * every drawer fetches its file from the API: a pack that stalls must not leave a drawer loading.
 */
export const PACK_TIMEOUT_MS = 6_000;

/**
 * Whether ENTRY of a pack is a Series file a drawer can read: an object with its address and its
 * derivations, each Method's newest points (when it gives them) a list. One that is not is left
 * out, and its drawer fetches its file from the API.
 */
export function packEntryOk(entry: unknown): entry is Loose {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
	const file = entry as Loose;
	if (typeof file.url !== "string") return false;
	if (typeof file.derivations !== "object" || file.derivations === null || Array.isArray(file.derivations)) return false;
	for (const d of Object.values(file.derivations as Loose)) {
		if (d && typeof d === "object" && "newest_points" in d && !Array.isArray((d as Loose).newest_points)) return false;
	}
	return true;
}

/**
 * The drawers pack at URL, fetched once for the tab (same origin): its files by the address each
 * gives as its own (`url`), which is the address a drawer asks for, each that packEntryOk takes. One
 * that fails, or is not all in within TIMEOUT milliseconds, is empty, and forgotten, so that the
 * next page asks again.
 */
export function loadPack(url: string, get: Fetch = fetch, timeout: number = PACK_TIMEOUT_MS): Promise<Map<string, Loose>> {
	let pack = packs.get(url);
	if (!pack) {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		// The deadline covers the body too: abort ends a real fetch's read, and the race ends one that ignores it.
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new Error(`the drawers pack took over ${timeout} ms`));
			}, timeout);
		});
		const read = get(url, { credentials: "same-origin", signal: controller.signal }).then((response) => {
			if (!response.ok) throw new Error(`${response.status}`);
			return response.json() as Promise<Record<string, unknown>>;
		});
		pack = Promise.race([read, deadline])
			.then((json) => {
				const byUrl = new Map<string, Loose>();
				if (json && typeof json === "object" && !Array.isArray(json)) for (const file of Object.values(json)) if (packEntryOk(file)) byUrl.set(file.url, file);
				return byUrl;
			})
			.catch(() => {
				packs.delete(url);
				return new Map<string, Loose>();
			})
			.finally(() => clearTimeout(timer));
		read.catch(() => {}); // after the deadline, its failure is nobody's
		packs.set(url, pack);
	}
	return pack;
}

/**
 * Whether the reader asked to save data (Save-Data): then a page does not warm its pack on load,
 * and it comes only when a drawer is pointed at or opened.
 */
export const savesData = (): boolean => typeof navigator !== "undefined" && (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

/** Forgets every pack the tab holds: for the tests. */
export const forgetPacks = () => packs.clear();

/**
 * The Series files this tab has fetched, each once. `ensure` is what a drawer asks for: fetched at
 * once, whatever is queued, its failure shown (and fetched again when asked again). `prefetch`
 * queues files a drawer may soon ask for, so that it finds them held: "high" ones (a row the
 * pointer or focus is on) ahead of "low" ones, never more than a few in flight. Nothing is fetched
 * from the data API on load or scroll: the API limits requests per reader. A prefetch that fails is
 * forgotten quietly, so that `ensure` fetches it again.
 *
 * Given PACK, the address of the site's drawers pack, `warm` (called once the page has loaded)
 * fetches it, one same-origin request, and every file it holds is held at once. Until it is in,
 * nothing goes to the API: a drawer asked for meanwhile waits for it, and only a file the pack does
 * not hold (or every file, if the pack fails) is then fetched from the API. `ensure` and `prefetch`
 * warm the pack themselves if asked first. With `ifHeld`, the pack is used only when the tab has
 * already asked for it; otherwise every file comes from the API, as without one. A pack not in
 * within PACK_TIMEOUT_MS (or `packTimeout`) counts as failed.
 */
export function createLoader(pack?: string | null, get: Fetch = fetch, options: { ifHeld?: boolean; packTimeout?: number } = {}) {
	// ifHeld (an operation page): the pack only if this tab has already asked for it (on / or
	// /regions); a page that does not show every drawer never fetches it for itself.
	if (options.ifHeld && pack && !packs.has(pack)) pack = null;
	const [files, setFiles] = createSignal<Record<string, Load>>({});
	const put = (url: string, load: Load) => setFiles((now) => ({ ...now, [url]: load }));
	const held = new Set<string>();
	const inFlight = new Set<string>();
	/** The URLs a drawer has asked for: only their failures are shown. */
	const wanted = new Set<string>();
	const high: string[] = [];
	const low: string[] = [];
	let active = 0;
	/** The pack, asked for; and whether it is in (or there is none). */
	let packing: Promise<void> | null = null;
	let packed = !pack;
	/** What a drawer asked for while the pack was on its way. */
	const waiting = new Set<string>();

	const fetchOne = (url: string, priority: "high" | "low") => {
		inFlight.add(url);
		active++;
		get(url, { mode: "cors", credentials: "omit", priority } as RequestInit)
			.then((response) => {
				if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
				return response.json();
			})
			.then(
				(file: Loose) => {
					held.add(url);
					put(url, { state: "ok", file });
				},
				(error: unknown) => {
					if (wanted.has(url)) put(url, { state: "error", message: error instanceof Error ? error.message : String(error) });
				},
			)
			.finally(() => {
				inFlight.delete(url);
				active--;
				pump();
			});
	};
	const pump = () => {
		if (!packed) return;
		while (high.length || low.length) {
			if (active >= (high.length ? HIGH_LIMIT : LOW_LIMIT)) return;
			const fromHigh = high.length > 0;
			const url = (fromHigh ? high : low).shift()!;
			if (!held.has(url) && !inFlight.has(url)) fetchOne(url, fromHigh ? "high" : "low");
		}
	};
	const warm = (): Promise<void> => {
		if (!pack) return Promise.resolve();
		packing ??= loadPack(pack, get, options.packTimeout).then((byUrl) => {
			const add: Record<string, Load> = {};
			for (const [url, file] of byUrl) {
				if (held.has(url)) continue;
				held.add(url);
				add[url] = { state: "ok", file };
			}
			packed = true;
			if (Object.keys(add).length > 0) setFiles((now) => ({ ...now, ...add }));
			for (const url of waiting) {
				unqueue(url);
				if (!held.has(url) && !inFlight.has(url)) fetchOne(url, "high");
			}
			waiting.clear();
			pump();
		});
		return packing;
	};
	const unqueue = (url: string) => {
		for (const q of [high, low]) {
			const i = q.indexOf(url);
			if (i >= 0) q.splice(i, 1);
		}
	};
	const ensure = (url: string) => {
		wanted.add(url);
		if (held.has(url)) return;
		unqueue(url);
		if (files()[url]?.state !== "loading") put(url, { state: "loading" });
		if (!packed) {
			waiting.add(url);
			void warm();
			return;
		}
		if (!inFlight.has(url)) fetchOne(url, "high");
	};
	const prefetch = (urls: readonly string[], priority: "high" | "low") => {
		const fresh = urls.filter((url, i) => urls.indexOf(url) === i && !held.has(url) && !inFlight.has(url));
		if (priority === "high") {
			fresh.forEach(unqueue);
			high.unshift(...fresh);
		} else {
			for (const url of fresh) if (!high.includes(url) && !low.includes(url)) low.push(url);
		}
		if (!packed) void warm();
		pump();
	};
	return { files, ensure, prefetch, warm };
}
export type Loader = ReturnType<typeof createLoader>;
