// src/home/loader.ts: the drawers' Series files, from the site's drawers pack when the page has one,
// else from the data API, each once. Against a stand-in fetch; no network. Run with `bun test` in site/.

import { beforeEach, describe, expect, test } from "bun:test";
import { createLoader, forgetPacks, histogramsDeferred, loadPack, packEntryOk, takeAll, wholeFile } from "./loader";

const PACK = "/assets/drawers-0123456789ab.json";
const API = "https://api.ledgermath.com/v1/series/";
const packed = (id: string) => ({ id, url: `${API}${id}.json`, derivations: { runs_v1: { counted_runs: 1 } } });
const PACKED = ["aaa", "bbb", "ccc"].map(packed);

/** A stand-in fetch: the pack at PACK (or STATUS), each API file as a whole file; every address asked recorded, answers held until released. */
function standin(options: { status?: number; hold?: boolean } = {}) {
	const asked: string[] = [];
	const waiting: (() => void)[] = [];
	const get = (url: string) => {
		asked.push(url);
		const answer = () =>
			url === PACK
				? options.status
					? new Response("no", { status: options.status })
					: Response.json(Object.fromEntries(PACKED.map((f) => [f.id, f])))
				: Response.json({ id: url.slice(API.length, -5), url, whole: true, derivations: {} });
		if (!options.hold) return Promise.resolve(answer());
		return new Promise<Response>((resolve) => waiting.push(() => resolve(answer())));
	};
	return { get, asked, release: () => waiting.splice(0).forEach((go) => go()), api: () => asked.filter((url) => url.startsWith(API)), packs: () => asked.filter((url) => url === PACK).length };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => forgetPacks());

describe("with a drawers pack", () => {
	test("warm fetches it once, same-origin, and holds every file it has: a drawer and a prefetch of them ask the API for nothing", async () => {
		const s = standin();
		const loader = createLoader(PACK, s.get);
		expect(s.asked).toEqual([]);
		await loader.warm();
		expect(s.asked).toEqual([PACK]);
		for (const f of PACKED) expect(loader.files()[f.url]).toEqual({ state: "ok", file: f });
		loader.prefetch(
			PACKED.map((f) => f.url),
			"high",
		);
		for (const f of PACKED) loader.ensure(f.url);
		// At once, with no loading in between.
		for (const f of PACKED) expect(loader.files()[f.url]).toEqual({ state: "ok", file: f });
		await loader.warm();
		await settle();
		expect(s.asked).toEqual([PACK]);
	});

	test("a drawer opened before the pack is in waits for it, then has its file from it, asking the API for nothing", async () => {
		const s = standin({ hold: true });
		const loader = createLoader(PACK, s.get);
		const url = PACKED[1]!.url;
		loader.prefetch([url, PACKED[0]!.url], "high");
		loader.ensure(url);
		void loader.warm();
		expect(loader.files()[url]).toEqual({ state: "loading" });
		expect(s.packs()).toBe(1);
		s.release();
		await loader.warm();
		await settle();
		expect(loader.files()[url]).toEqual({ state: "ok", file: PACKED[1]! });
		expect(s.api()).toEqual([]);
	});

	test("a file the pack lacks is fetched from the API once the pack is in, and not before", async () => {
		const s = standin({ hold: true });
		const loader = createLoader(PACK, s.get);
		const other = `${API}zzz.json`;
		const hovered = `${API}yyy.json`;
		loader.prefetch([hovered, PACKED[0]!.url], "high");
		loader.ensure(other);
		expect(s.api()).toEqual([]);
		s.release();
		await loader.warm();
		expect(s.api().sort()).toEqual([hovered, other].sort());
		s.release();
		await settle();
		await settle();
		expect(loader.files()[other]).toMatchObject({ state: "ok", file: { whole: true } });
		expect(loader.files()[PACKED[0]!.url]).toEqual({ state: "ok", file: PACKED[0]! });
	});

	test("when the pack cannot be had, every drawer fetches its file from the API", async () => {
		const s = standin({ status: 404 });
		const loader = createLoader(PACK, s.get);
		const url = PACKED[0]!.url;
		loader.ensure(url);
		await loader.warm();
		await settle();
		await settle();
		expect(s.api()).toEqual([url]);
		expect(loader.files()[url]).toMatchObject({ state: "ok", file: { whole: true } });
	});

	test("a pack that stalls, before its headers or in its body, times out: the drawer waiting on it fetches its file from the API", async () => {
		for (const stall of ["headers", "body"] as const) {
			forgetPacks();
			const asked: string[] = [];
			let signal: AbortSignal | undefined;
			const get = (url: string, init?: RequestInit) => {
				asked.push(url);
				if (url !== PACK) return Promise.resolve(Response.json({ id: "aaa", url, whole: true, derivations: {} }));
				signal = init?.signal ?? undefined;
				if (stall === "headers") return new Promise<Response>(() => {});
				return Promise.resolve(new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"aaa":')) })));
			};
			const loader = createLoader(PACK, get, { packTimeout: 20 });
			const url = PACKED[0]!.url;
			loader.ensure(url);
			expect(loader.files()[url]).toEqual({ state: "loading" });
			await loader.warm();
			await settle();
			await settle();
			expect(signal?.aborted, stall).toBe(true);
			expect(asked, stall).toEqual([PACK, url]);
			expect(loader.files()[url], stall).toMatchObject({ state: "ok", file: { whole: true } });
		}
	});

	test("a malformed entry of the pack is left out, and its drawer fetches its file from the API; the rest are held", async () => {
		const asked: string[] = [];
		const good = PACKED[0]!;
		const bad = {
			nul: null,
			text: "x",
			list: [good],
			nourl: { id: "n", derivations: {} },
			noderivations: { id: "d", url: `${API}ddd.json` },
			derivationsnull: { id: "e", url: `${API}eee.json`, derivations: null },
			points: { id: "p", url: `${API}ppp.json`, derivations: { runs_v1: { newest_points: { 0: {} } } } },
		};
		const get = (url: string) => {
			asked.push(url);
			return Promise.resolve(url === PACK ? Response.json({ aaa: good, ...bad }) : Response.json({ id: "x", url, whole: true, derivations: {} }));
		};
		const pack = await loadPack(PACK, get);
		expect([...pack.keys()]).toEqual([good.url]);
		forgetPacks();
		const loader = createLoader(PACK, get);
		await loader.warm();
		loader.ensure(`${API}ppp.json`);
		loader.ensure(good.url);
		await settle();
		await settle();
		expect(asked.filter((u) => u.startsWith(API))).toEqual([`${API}ppp.json`]);
		expect(loader.files()[`${API}ppp.json`]).toMatchObject({ state: "ok", file: { whole: true } });
		expect(loader.files()[good.url]).toEqual({ state: "ok", file: good });
	});

	test("packEntryOk takes a Series file's shape and nothing else", () => {
		expect(packEntryOk(PACKED[0])).toBe(true);
		expect(packEntryOk({ url: "u", derivations: { runs_v1: { newest_points: [] }, economics_v1: { ratios: {} } } })).toBe(true);
		for (const no of [null, undefined, 1, "s", [], { url: 1, derivations: {} }, { url: "u" }, { url: "u", derivations: [] }, { url: "u", derivations: { runs_v1: { newest_points: "x" } } }]) expect(packEntryOk(no)).toBe(false);
	});

	test("every page's loader shares the tab's one pack", async () => {
		const s = standin({ hold: true });
		const home = createLoader(PACK, s.get);
		const regions = createLoader(PACK, s.get);
		const both = Promise.all([home.warm(), regions.warm()]);
		s.release();
		await both;
		expect(s.packs()).toBe(1);
		expect(regions.files()[PACKED[2]!.url]).toEqual({ state: "ok", file: PACKED[2]! });
	});
});

describe("an operation page's loader (ifHeld)", () => {
	test("uses the pack when the tab has already asked for it", async () => {
		const s = standin();
		await createLoader(PACK, s.get).warm();
		const op = createLoader(PACK, s.get, { ifHeld: true });
		op.ensure(PACKED[0]!.url);
		await op.warm();
		expect(op.files()[PACKED[0]!.url]).toEqual({ state: "ok", file: PACKED[0]! });
		expect(s.packs()).toBe(1);
		expect(s.api()).toEqual([]);
	});

	test("never fetches the pack for itself: landed on directly, its files come from the API", async () => {
		const s = standin();
		const op = createLoader(PACK, s.get, { ifHeld: true });
		const url = PACKED[0]!.url;
		op.ensure(url);
		await op.warm();
		expect(s.packs()).toBe(0);
		expect(s.api()).toEqual([url]);
	});
});

describe("without a pack (a build from a tree without Series files)", () => {
	test("a drawer fetches its file from the API at once, and warm asks for nothing", async () => {
		const s = standin();
		const loader = createLoader(null, s.get);
		await loader.warm();
		expect(s.asked).toEqual([]);
		const url = `${API}aaa.json`;
		loader.ensure(url);
		expect(s.asked).toEqual([url]);
		expect(loader.files()[url]).toEqual({ state: "loading" });
		await settle();
		await settle();
		expect(loader.files()[url]).toMatchObject({ state: "ok", file: { whole: true } });
	});
});

describe("files taken beside the pack (take): a Series' own file, a month of its Runs", () => {
	test("each is fetched from the API once however many take it, and held", async () => {
		const s = standin();
		const loader = createLoader(null, s.get as never);
		const url = `${API}aaa.json`;
		const one = loader.take(url);
		const two = loader.take(url);
		await settle();
		expect(s.api()).toEqual([url]);
		expect(loader.extras()[url]).toMatchObject({ state: "ok", file: { whole: true } });
		one();
		two();
		loader.take(url)();
		await settle();
		expect(s.api()).toEqual([url]);
	});

	test("one no taker wants any more is stopped on its way and forgotten; taken again, it is fetched again", async () => {
		const signals: AbortSignal[] = [];
		const s = standin({ hold: true });
		const get = (url: string, init?: RequestInit) => {
			if (init?.signal) signals.push(init.signal);
			return s.get(url);
		};
		const loader = createLoader(null, get as never);
		const url = `${API}2026-11.json`;
		const release = loader.take(url);
		expect(loader.extras()[url]).toEqual({ state: "loading" });
		release();
		expect(signals[0]!.aborted).toBe(true);
		expect(loader.extras()[url]).toBeUndefined();
		s.release();
		await settle();
		expect(loader.extras()[url]).toBeUndefined();
		loader.take(url);
		s.release();
		await settle();
		expect(s.api()).toEqual([url, url]);
		expect(loader.extras()[url]?.state).toBe("ok");
	});

	test("a failure is said, and taking it again asks again", async () => {
		let fail = true;
		const asked: string[] = [];
		const get = (url: string) => {
			asked.push(url);
			return Promise.resolve(fail ? new Response("no", { status: 503 }) : Response.json({ url, derivations: {} }));
		};
		const loader = createLoader(null, get as never);
		const url = `${API}bbb.json`;
		loader.take(url);
		await settle();
		expect(loader.extras()[url]?.state).toBe("error");
		fail = false;
		loader.take(url);
		await settle();
		expect(loader.extras()[url]?.state).toBe("ok");
		expect(asked).toEqual([url, url]);
	});

	test("wholeFile is the Series' own file once taken, else the file held when it leaves no histogram out", async () => {
		const s = standin();
		const loader = createLoader(PACK, s.get as never);
		await loader.warm();
		const url = `${API}aaa.json`;
		expect(wholeFile(loader, url)).toMatchObject({ id: "aaa" });
		expect(histogramsDeferred({ deferred: ["histograms"] })).toBe(true);
		expect(histogramsDeferred({})).toBe(false);
		loader.take(url);
		await settle();
		expect(wholeFile(loader, url)).toMatchObject({ whole: true });
	});
});

describe("takeAll: what a drawer's effect holds for one run, retries too", () => {
	/** A stand-in fetch that fails each address until FAIL is false, then holds its answer until released; each request's signal kept. */
	function failing() {
		let fail = true;
		const signals = new Map<string, AbortSignal[]>();
		const waiting: (() => void)[] = [];
		const get = (url: string, init?: RequestInit) => {
			signals.set(url, [...(signals.get(url) ?? []), init!.signal!]);
			if (fail) return Promise.resolve(new Response("no", { status: 503 }));
			return new Promise<Response>((resolve) => waiting.push(() => resolve(Response.json({ url, derivations: {} }))));
		};
		return { get, signals, recover: () => (fail = false), answer: () => waiting.splice(0).forEach((go) => go()) };
	}
	const month = `${API}abc/2026-03.json`;
	const whole = `${API}abc.json`;

	test("the drawer closing after a retry stops both retried fetches, the month's and the histogram file's", async () => {
		const s = failing();
		const loader = createLoader(null, s.get as never);
		const months = takeAll(loader, [month]);
		const histograms = takeAll(loader, [whole]);
		await settle();
		expect(loader.extras()[month]?.state).toBe("error");
		expect(loader.extras()[whole]?.state).toBe("error");
		s.recover();
		months.retry();
		histograms.retry();
		expect(loader.extras()[month]).toEqual({ state: "loading" });
		expect(loader.extras()[whole]).toEqual({ state: "loading" });
		const retriedMonth = s.signals.get(month)![1]!;
		const retriedWhole = s.signals.get(whole)![1]!;
		// The effects' cleanup, as the drawer closes or turns to another Series.
		months.release();
		histograms.release();
		await settle();
		expect(retriedMonth.aborted).toBe(true);
		expect(retriedWhole.aborted).toBe(true);
		expect(loader.extras()[month]).toBeUndefined();
		expect(loader.extras()[whole]).toBeUndefined();
	});

	test("a retry asks again only for those that failed; a second retry lets go of the first, and the next run's take keeps a file wanted by both", async () => {
		const s = failing();
		const loader = createLoader(null, s.get as never);
		const first = takeAll(loader, [month]);
		await settle();
		s.recover();
		first.retry();
		first.retry(); // still loading: not asked again
		expect(s.signals.get(month)!.length).toBe(2);
		const next = takeAll(loader, [month]);
		first.release();
		await settle();
		expect(s.signals.get(month)![1]!.aborted).toBe(false);
		s.answer();
		await settle();
		expect(loader.extras()[month]?.state).toBe("ok");
		next.retry(); // held: nothing to retry
		expect(s.signals.get(month)!.length).toBe(2);
	});
});
