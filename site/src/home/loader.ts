// The Series files a page's drawers read, held for the tab: from the site's drawers pack when the
// page has one (`/`, `/regions` and `/math`: assets/drawers-<hash>.json, scripts/build.ts), else from the
// data API, each once.
import { createEffect, createSignal } from "solid-js";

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
	// Files of the API fetched beside the pack, each while a drawer wants it (take): a Series' own file,
	// for the pooled histograms its pack entry leaves out (deferred), and the months of its Runs a
	// window needs beyond its newest points. Each is fetched once however many ask; one no drawer wants
	// any more is stopped on its way, and forgotten.
	const [extras, setExtras] = createSignal<Record<string, Load>>({});
	const uses = new Map<string, { takers: number; controller: AbortController | null }>();
	const forget = (url: string) =>
		setExtras((now) => {
			const { [url]: _, ...rest } = now;
			return rest;
		});
	const start = (url: string, use: { takers: number; controller: AbortController | null }) => {
		const controller = new AbortController();
		use.controller = controller;
		setExtras((now) => ({ ...now, [url]: { state: "loading" } }));
		get(url, { mode: "cors", credentials: "omit", priority: "high", signal: controller.signal } as RequestInit)
			.then((response) => {
				if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
				return response.json();
			})
			.then(
				(file: Loose) => {
					if (!controller.signal.aborted) setExtras((now) => ({ ...now, [url]: { state: "ok", file } }));
				},
				(error: unknown) => {
					if (!controller.signal.aborted) setExtras((now) => ({ ...now, [url]: { state: "error", message: error instanceof Error ? error.message : String(error) } }));
				},
			)
			.finally(() => {
				if (use.controller === controller) use.controller = null;
			});
	};
	/**
	 * Asks for the API file at URL beside the pack, once for the tab (asked again only after it
	 * failed), and returns how to say it is no longer wanted: once every taker has said so, a fetch
	 * still on its way is stopped and forgotten (what has come stays held).
	 */
	const take = (url: string): (() => void) => {
		let use = uses.get(url);
		if (!use) uses.set(url, (use = { takers: 0, controller: null }));
		use.takers++;
		if (extras()[url]?.state !== "ok" && !use.controller) start(url, use);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			use.takers--;
			if (use.takers <= 0 && use.controller) {
				use.controller.abort();
				use.controller = null;
				forget(url);
			}
		};
	};
	return { files, ensure, prefetch, warm, extras, take };
}

/** Whether FILE, from a drawers pack, leaves out its pooled histograms (src/data/drawers.ts, trimSeries): a drawer that draws one takes the Series' own file. */
export const histogramsDeferred = (file: Loose | null | undefined): boolean => Array.isArray(file?.deferred) && (file.deferred as unknown[]).includes("histograms");

/**
 * The file at URL with its histograms, as LOADER holds it: the Series' own file once taken
 * (extras), else the one held when it lacks none; null while neither is (or when there is none).
 */
export function wholeFile(loader: Pick<Loader, "files" | "extras">, url: string): Loose | null {
	const extra = loader.extras()[url];
	if (extra?.state === "ok") return extra.file;
	const held = loader.files()[url];
	return held?.state === "ok" && !histogramsDeferred(held.file) ? held.file : null;
}
export type Loader = ReturnType<typeof createLoader>;

/** What an effect holds of LOADER for its run (takeAll): `retry` asks again for those that failed; `release` lets go of every one. */
export type Takes = { retry: () => void; release: () => void };

/**
 * Takes each of URLS from LOADER (take), for one run of an effect that returns `release` as its
 * cleanup. `retry` takes again each of them that failed, a reader's retry, and holds it with the
 * rest, so that the drawer closing or turning to other files stops a retried fetch on its way as
 * it does the first. A file retried again lets go of its earlier retry once the new one is taken.
 * `release` lets go of every one a microtask later: after the effect's next run has taken its
 * own, so that a file wanted by both is not stopped and fetched again.
 */
export function takeAll(loader: Pick<Loader, "extras" | "take">, urls: readonly string[]): Takes {
	const firsts = urls.map((url) => loader.take(url));
	const retried = new Map<string, () => void>();
	let released = false;
	return {
		retry: () => {
			if (released) return;
			for (const url of urls) {
				if (loader.extras()[url]?.state !== "error") continue;
				const earlier = retried.get(url);
				retried.set(url, loader.take(url));
				earlier?.();
			}
		},
		release: () => {
			if (released) return;
			released = true;
			const all = [...firsts, ...retried.values()];
			retried.clear();
			queueMicrotask(() => all.forEach((release) => release()));
		},
	};
}

/**
 * Takes from LOADER, while the caller's owner lives, the Series' own file of each of URLS whose held
 * file leaves its pooled histograms out (histogramsDeferred): what a chart that draws them asks for.
 * One no longer in URLS is released (./loader.ts, take).
 */
export function takeHistograms(loader: Pick<Loader, "files" | "extras" | "take">, urls: () => readonly string[]): void {
	createEffect(
		() => {
			const files = loader.files();
			return urls()
				.filter((url) => {
					const l = files[url];
					return l?.state === "ok" && histogramsDeferred(l.file);
				})
				.join("\n");
		},
		(key) => takeAll(loader, key ? key.split("\n") : []).release,
	);
}

/**
 * H, a held Series file at URL, with its pooled histograms: the Series' own file in its place when H's
 * leaves them out, on its way or failed (said in H's state) until LOADER holds it.
 */
export function withHistograms<H extends { file: Loose | null; state: string; message?: string }>(loader: Pick<Loader, "extras">, url: string, h: H): H {
	if (h.state !== "ok" || !histogramsDeferred(h.file)) return h;
	const l = loader.extras()[url];
	if (l?.state === "ok") return { ...h, file: l.file };
	if (l?.state === "error") return { ...h, file: null, state: "error", message: l.message };
	return { ...h, file: null, state: "loading" };
}
