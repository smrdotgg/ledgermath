// scripts/fetch-tree.ts against a stand-in for the API that serves the fixture tree, no
// network. Run with `bun test` inside site/.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FINDINGS_URL, fixtureFindings } from "../fixtures/findings";
import { fixtureSeriesFiles } from "../fixtures/series-files";
import { readTree } from "../src/data/tree";
import { DRAWER_CONCURRENCY, drawerLines, fetchTree, INDEX_URL, retryAfterMs, THROTTLE_RETRIES } from "./fetch-tree";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "tree");
const BASE = "https://api.ledgermath.com/";
const PATHS = ["v1/index.json", "v1/series.json", "v1/prices/2026-11-19.json"];
type Files = Map<string, Uint8Array<ArrayBuffer> | string>;
/** The drawers' Series files of the fixture, which it does not hold: stand-ins (fixtures/series-files.ts). */
const DRAWERS = fixtureSeriesFiles();
const served = (): Files =>
	new Map<string, Uint8Array<ArrayBuffer> | string>([...PATHS.map((path) => [BASE + path, new Uint8Array(readFileSync(join(FIXTURE, path)))] as const), ...DRAWERS.map((f) => [f.url, f.body] as const)]);
const isDrawer = (url: string) => url.startsWith(`${BASE}v1/series/`);

const work = mkdtempSync(join(tmpdir(), "site-fetch-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(work, `tree-${++n}`);

/** A stand-in fetch serving FILES (address -> bytes), recording each address asked for. */
function api(files: Files = served(), asked: string[] = []) {
	return async (url: string, init: RequestInit) => {
		asked.push(url);
		expect(init.redirect).toBe("manual");
		expect(init.signal).toBeInstanceOf(AbortSignal);
		const body = files.get(url);
		if (body === undefined) return new Response("Not found", { status: 404 });
		return new Response(body, { headers: { "content-type": "application/json" } });
	};
}

/** The fixture's table of contents, changed by CHANGE. */
function index(change: (json: Record<string, any>) => void): string {
	const json = JSON.parse(readFileSync(join(FIXTURE, "v1", "index.json"), "utf8"));
	change(json);
	return JSON.stringify(json);
}

describe("fetchTree writes", () => {
	test("the three files the site reads, then the drawers' Series files, at their places, byte for byte, asking only for the addresses the table of contents and the Series list give", async () => {
		const asked: string[] = [];
		const dir = fresh();
		const tree = await fetchTree(dir, { get: api(served(), asked) });
		expect(DRAWERS.length).toBeGreaterThan(40);
		expect(asked.slice(0, 3)).toEqual([INDEX_URL, `${BASE}v1/series.json`, `${BASE}v1/prices/2026-11-19.json`]);
		// Each drawer's file once, and nothing else: the order is theirs, give or take what is in flight.
		expect(asked.slice(3).sort()).toEqual(DRAWERS.map((f) => f.url).sort());
		for (const path of PATHS) expect(readFileSync(join(dir, path)).equals(readFileSync(join(FIXTURE, path)))).toBe(true);
		for (const f of DRAWERS) expect(readFileSync(join(dir, f.path), "utf8")).toBe(f.body);
		expect(tree.files.map((f) => f.path)).toEqual([...PATHS, ...DRAWERS.map((f) => f.path)]);
		expect(tree.drawers).toEqual({ wanted: DRAWERS.length, fetched: DRAWERS.length, missing: [] });
		expect(tree.newestRunStartedAt).toBe("2026-11-19T17:07:23.182448102Z");
		expect(tree.hasRecentRounds).toBe(true);
		expect(readTree(dir).seriesList.series.length).toBe(187);
	});

	test("into an empty directory that exists", async () => {
		const dir = fresh();
		mkdirSync(dir);
		await fetchTree(dir, { get: api() });
		expect(existsSync(join(dir, "v1", "index.json"))).toBe(true);
	});

	test("the price file the table of contents calls newest, wherever it says it is", async () => {
		const files = served();
		files.set(INDEX_URL, index((json) => (json.prices.newest.url = `${BASE}v1/prices/elsewhere.json`)));
		files.set(`${BASE}v1/prices/elsewhere.json`, new Uint8Array(readFileSync(join(FIXTURE, "v1", "prices", "2026-11-19.json"))));
		const dir = fresh();
		await fetchTree(dir, { get: api(files) });
		expect(existsSync(join(dir, "v1", "prices", "elsewhere.json"))).toBe(true);
	});
});

describe("files of two publications", () => {
	/** The verifier's case: a newer table of contents (2026-11-24) beside the 2026-11-19 Series list, both of 187 Series. */
	const newerIndex = () => index((json) => (json.newest_run_started_at = "2026-11-24T22:36:16.314088296Z"));

	test("fetches the whole set again, and writes the set once its files agree", async () => {
		let round = 0;
		const asked: string[] = [];
		const mismatches: string[][] = [];
		const get = async (url: string, init: RequestInit) => {
			if (url === INDEX_URL) round += 1;
			const files = served();
			if (round === 1) files.set(INDEX_URL, newerIndex());
			return api(files, asked)(url, init);
		};
		const dir = fresh();
		await fetchTree(dir, { get, retryWaitMs: 0, onMismatch: (_, m) => mismatches.push(m) });
		// The drawers' files once, after the set agrees.
		expect(asked.filter((url) => !isDrawer(url))).toHaveLength(6);
		expect(asked.slice(6).sort()).toEqual(DRAWERS.map((f) => f.url).sort());
		expect(mismatches).toEqual([[`the newest Run's start, in the table of contents and in the Series list: "2026-11-24T22:36:16.314088296Z" and "2026-11-19T17:07:23.182448102Z"`]]);
		expect(readFileSync(join(dir, "v1", "index.json")).equals(readFileSync(join(FIXTURE, "v1", "index.json")))).toBe(true);
	});

	test("fails, writing nothing, when they still disagree after the last attempt", async () => {
		const files = served();
		files.set(INDEX_URL, newerIndex());
		const asked: string[] = [];
		const dir = fresh();
		await expect(fetchTree(dir, { get: api(files, asked), attempts: 3, retryWaitMs: 0 })).rejects.toThrow(
			`${INDEX_URL} and the files it links were of two publications of the API each of the 3 times they were fetched: the newest Run's start`,
		);
		expect(asked).toHaveLength(9);
		expect(asked.some(isDrawer)).toBe(false);
		expect(existsSync(dir)).toBe(false);
	});

	/** The cutover's case: a table of contents and a Series list of one publication, written in two layouts. */
	const LAYOUT_2 = join(import.meta.dir, "..", "fixtures", "tree-layout-2");
	const layout2List = () => new Uint8Array(readFileSync(join(LAYOUT_2, "v1", "series.json")));
	const layout2Index = () => index((json) => (json.layout = 2));

	for (const [what, mixed, mismatch] of [
		["a layout-3 table of contents beside a cached layout-2 Series list", (files: Files) => files.set(`${BASE}v1/series.json`, layout2List()), "3 and before layout 3"],
		["a layout-2 table of contents beside a layout-3 Series list", (files: Files) => files.set(INDEX_URL, layout2Index()), "2 and layout 3"],
	] as const) {
		test(`fetches the whole set again on ${what}, and writes the set once both agree`, async () => {
			let round = 0;
			const mismatches: string[][] = [];
			const get = async (url: string, init: RequestInit) => {
				if (url === INDEX_URL) round += 1;
				const files = served();
				if (round === 1) mixed(files);
				return api(files)(url, init);
			};
			const dir = fresh();
			await fetchTree(dir, { get, retryWaitMs: 0, onMismatch: (_, m) => mismatches.push(m) });
			expect(round).toBe(2);
			expect(mismatches).toEqual([[`the layout, in the table of contents and as the Series list's rows are written: ${mismatch}`]]);
			expect(readTree(dir).seriesList.fromLayout2).toBeUndefined();
		});

		test(`fails, writing nothing, on ${what} that stays`, async () => {
			const files = served();
			mixed(files);
			const dir = fresh();
			await expect(fetchTree(dir, { get: api(files), attempts: 2, retryWaitMs: 0 })).rejects.toThrow(`each of the 2 times they were fetched: the layout`);
			expect(existsSync(dir)).toBe(false);
		});
	}

	test("takes a layout-2 table of contents and Series list together", async () => {
		const files = served();
		files.set(INDEX_URL, layout2Index());
		files.set(`${BASE}v1/series.json`, layout2List());
		const dir = fresh();
		await fetchTree(dir, { get: api(files) });
		expect(readTree(dir).seriesList.fromLayout2).toBe(true);
	});

	test("waits between attempts", async () => {
		const files = served();
		files.set(INDEX_URL, newerIndex());
		const started = performance.now();
		await expect(fetchTree(fresh(), { get: api(files), attempts: 2, retryWaitMs: 200 })).rejects.toThrow("two publications");
		expect(performance.now() - started).toBeGreaterThanOrEqual(190);
	});
});

describe("the list of findings", () => {
	/** The files served with a table of contents that links v1/findings.json, and the list itself, each as CHANGE leaves it. */
	const withFindings = (change: (index: Record<string, any>, file: Record<string, any>) => void = () => {}): Files => {
		const files = served();
		const { file, entry } = fixtureFindings();
		const list = structuredClone(file) as unknown as Record<string, any>;
		let json: Record<string, any> = {};
		files.set(INDEX_URL, index((j) => ((j.findings = entry), (json = j))));
		change(json, list);
		files.set(INDEX_URL, JSON.stringify(json));
		files.set(FINDINGS_URL, JSON.stringify(list));
		return files;
	};

	test("is fetched, after the Series list and the price file, from the address the table of contents gives, and written byte for byte", async () => {
		const asked: string[] = [];
		const files = withFindings();
		const dir = fresh();
		const tree = await fetchTree(dir, { get: api(files, asked) });
		expect(asked.slice(0, 4)).toEqual([INDEX_URL, `${BASE}v1/series.json`, `${BASE}v1/prices/2026-11-19.json`, FINDINGS_URL]);
		expect(tree.files.map((f) => f.path).slice(0, 4)).toEqual([...PATHS, "v1/findings.json"]);
		expect(readFileSync(join(dir, "v1", "findings.json"), "utf8")).toBe(files.get(FINDINGS_URL) as string);
		const read = readTree(dir);
		expect(read.findingsPath).toBe("v1/findings.json");
		expect(read.findings?.count).toBe(5);
	});

	test("is not asked for when the table of contents links none", async () => {
		const asked: string[] = [];
		await fetchTree(fresh(), { get: api(served(), asked), drawers: false });
		expect(asked.some((url) => url.endsWith("/findings.json"))).toBe(false);
	});

	test("of another publication is fetched again with the set, and the set is written once they agree", async () => {
		let round = 0;
		const mismatches: string[][] = [];
		const get = async (url: string, init: RequestInit) => {
			if (url === INDEX_URL) round += 1;
			const files = withFindings(round === 1 ? (_, file) => ((file.count = 4), file.findings.pop(), (file.by_kind.code_or_kernel_shift = 1), (file.by_severity.info = 1)) : undefined);
			return api(files)(url, init);
		};
		const dir = fresh();
		await fetchTree(dir, { get, retryWaitMs: 0, drawers: false, onMismatch: (_, m) => mismatches.push(m) });
		expect(mismatches).toEqual([["the count of findings, in the table of contents and in the list of findings (listed and left out): 5 and 4"]]);
		expect(readTree(dir).findings?.count).toBe(5);
	});

	test("that cannot be had, or is not a list of findings, writes nothing", async () => {
		const gone = withFindings();
		gone.delete(FINDINGS_URL);
		const dir = fresh();
		await expect(fetchTree(dir, { get: api(gone), drawers: false })).rejects.toThrow(`${FINDINGS_URL} answered 404`);
		expect(existsSync(dir)).toBe(false);
		await expect(fetchTree(dir, { get: api(withFindings((_, file) => (file.schema = "ledgermath.api.findings/99"))), drawers: false })).rejects.toThrow(`${FINDINGS_URL}: schema is "ledgermath.api.findings/99"`);
		expect(existsSync(dir)).toBe(false);
		const outside = withFindings((index) => (index.findings.url = "https://elsewhere.example/v1/findings.json"));
		await expect(fetchTree(dir, { get: api(outside), drawers: false })).rejects.toThrow("findings.url");
		expect(existsSync(dir)).toBe(false);
	});
});

describe("the drawers' Series files", () => {
	test("are fetched at most DRAWER_CONCURRENCY at a time", async () => {
		let now = 0;
		let most = 0;
		const get = async (url: string, init: RequestInit) => {
			now++;
			most = Math.max(most, now);
			await Bun.sleep(isDrawer(url) ? 2 : 0);
			now--;
			return api()(url, init);
		};
		const tree = await fetchTree(fresh(), { get });
		expect(tree.drawers.fetched).toBe(DRAWERS.length);
		expect(most).toBe(Math.min(DRAWER_CONCURRENCY, DRAWERS.length));
		most = 0;
		await fetchTree(fresh(), { get, drawerConcurrency: 1 });
		expect(most).toBe(1);
	});

	test("one that cannot be had, or is not its Series' file of this publication, is left out and said; the tree is written", async () => {
		const files = served();
		const [gone, notJson, other, later, elsewhere] = DRAWERS;
		files.delete(gone!.url);
		files.set(notJson!.url, "<html>an error page</html>");
		files.set(other!.url, JSON.stringify({ ...JSON.parse(other!.body), id: "someoneelse" }));
		files.set(later!.url, JSON.stringify({ ...JSON.parse(later!.body), runs: 1_000_000 }));
		files.set(elsewhere!.url, JSON.stringify({ ...JSON.parse(elsewhere!.body), schema: "ledgermath.api.series/2" }));
		const dir = fresh();
		const tree = await fetchTree(dir, { get: api(files) });
		expect(tree.drawers.fetched).toBe(DRAWERS.length - 5);
		expect(tree.drawers.missing.map((m) => [m.id, m.path])).toEqual([gone, notJson, other, later, elsewhere].map((f) => [f!.id, f!.path]));
		expect(tree.drawers.missing.map((m) => m.why)).toEqual([
			`${gone!.url} answered 404, not 200`,
			expect.stringContaining(`${notJson!.url} is not JSON`),
			"its id is not the Series list's",
			"its count of Runs is not the Series list's: it is of another publication",
			"its schema is not ledgermath.api.series/1",
		]);
		for (const f of [gone, notJson, other, later, elsewhere]) expect(existsSync(join(dir, f!.path))).toBe(false);
		expect(existsSync(join(dir, DRAWERS[5]!.path))).toBe(true);
		expect(readTree(dir).seriesList.series.length).toBe(187);
		expect(drawerLines(tree.drawers)[0]).toBe(`${DRAWERS.length - 5} of the ${DRAWERS.length} Series files the drawers of / and /regions open, for the site's drawers pack`);
		expect(drawerLines(tree.drawers)[1]).toBe(`left out ${gone!.path} (Series ${gone!.id}): ${gone!.url} answered 404, not 200; its drawer will fetch it from the API`);
	});

	test("one over its size limit is left out", async () => {
		const tree = await fetchTree(fresh(), { get: api(), limits: { index: 1_000_000, seriesList: 10_000_000, prices: 1_000_000, series: 10 } });
		expect(tree.drawers.fetched).toBe(0);
		expect(tree.drawers.missing[0]!.why).toBe(`${DRAWERS[0]!.url} is over the limit of 10 bytes`);
	});

	test("are not asked for with drawers: false (--no-drawers)", async () => {
		const asked: string[] = [];
		const tree = await fetchTree(fresh(), { get: api(served(), asked), drawers: false });
		expect(asked).toHaveLength(3);
		expect(tree.drawers).toEqual({ wanted: 0, fetched: 0, missing: [], skipped: "--no-drawers" });
	});
});

describe("a 403 or 429 from the API's firewall", () => {
	/** A stand-in that answers STATUS to the first TIMES requests for URL, with HEADERS. */
	const throttling = (url: string, status: number, times: number, headers: Record<string, string> = {}, asked: string[] = []) => {
		let left = times;
		return async (u: string, init: RequestInit) => {
			if (u === url && left > 0) {
				left--;
				asked.push(u);
				return new Response("slow down", { status, headers });
			}
			return api(served(), asked)(u, init);
		};
	};

	test("makes the reader wait, longer each time, and ask again: the tree is written", async () => {
		for (const status of [403, 429]) {
			const waits: number[] = [];
			const asked: string[] = [];
			const url = `${BASE}v1/series.json`;
			const tree = await fetchTree(fresh(), { get: throttling(url, status, 2, {}, asked), throttleWaitMs: 5, onThrottle: (u, s, w) => waits.push(w) });
			expect(tree.drawers.fetched).toBe(DRAWERS.length);
			expect(asked.filter((u) => u === url)).toHaveLength(3);
			expect(waits).toEqual([5, 10]);
		}
	});

	test("waits what Retry-After asks", async () => {
		const waits: number[] = [];
		await fetchTree(fresh(), { get: throttling(DRAWERS[0]!.url, 429, 1, { "retry-after": "0" }), throttleWaitMs: 5_000, onThrottle: (u, s, w) => waits.push(w) });
		expect(waits).toEqual([0]);
		expect(retryAfterMs("7")).toBe(7_000);
		expect(retryAfterMs(new Date(Date.UTC(2026, 0, 1, 0, 0, 30)).toUTCString(), Date.UTC(2026, 0, 1))).toBe(30_000);
		expect(retryAfterMs("soon")).toBeNull();
		expect(retryAfterMs(null)).toBeNull();
	});

	test("that stays, past the last retry, is a file that cannot be had", async () => {
		const asked: string[] = [];
		const url = DRAWERS[0]!.url;
		const tree = await fetchTree(fresh(), { get: throttling(url, 403, 100, {}, asked), throttleWaitMs: 1 });
		expect(asked.filter((u) => u === url)).toHaveLength(THROTTLE_RETRIES + 1);
		expect(tree.drawers.missing.map((m) => m.why)).toEqual([`${url} answered 403, not 200`]);
		await expect(fetchTree(fresh(), { get: throttling(`${BASE}v1/series.json`, 429, 100), throttleWaitMs: 1, throttleRetries: 1 })).rejects.toThrow(`${BASE}v1/series.json answered 429, not 200`);
	});

	test("an answer of another status is not asked for again", async () => {
		const asked: string[] = [];
		const url = DRAWERS[0]!.url;
		await fetchTree(fresh(), { get: throttling(url, 500, 100, {}, asked), throttleWaitMs: 1 });
		expect(asked.filter((u) => u === url)).toHaveLength(1);
	});
});

describe("fetchTree refuses, and writes nothing", () => {
	async function refused(options: Parameters<typeof fetchTree>[1], message: string | RegExp, dir = fresh()) {
		await expect(fetchTree(dir, options)).rejects.toThrow(message);
		expect(existsSync(dir)).toBe(false);
	}

	test("an answer that is not 200", async () => {
		const files = served();
		files.delete(`${BASE}v1/series.json`);
		await refused({ get: api(files) }, `${BASE}v1/series.json answered 404, not 200`);
	});

	test("a redirect, which it does not follow", async () => {
		await refused({ get: async () => new Response("", { status: 301, headers: { location: "https://elsewhere.example/" } }) }, "answered 301 (Location: https://elsewhere.example/), not 200");
	});

	test("a file that is not JSON", async () => {
		const files = served();
		files.set(`${BASE}v1/series.json`, "<html>an error page</html>");
		await refused({ get: api(files) }, `${BASE}v1/series.json is not JSON`);
	});

	test("a table of contents that does not say it is version 1's", async () => {
		const files = served();
		files.set(INDEX_URL, index((json) => (json.schema = "ledgermath.api.index/2")));
		await refused({ get: api(files) }, 'schema is "ledgermath.api.index/2", not "ledgermath.api.index/1"');
		files.set(INDEX_URL, index((json) => delete json.schema));
		await refused({ get: api(files) }, "schema is undefined");
	});

	test("a Series list or price file that does not say what it is", async () => {
		const files = served();
		files.set(`${BASE}v1/series.json`, JSON.stringify({ ...JSON.parse(readFileSync(join(FIXTURE, "v1", "series.json"), "utf8")), schema: "something else" }));
		await refused({ get: api(files) }, 'schema is "something else", not "ledgermath.api.series-list/1"');
		const prices = served();
		prices.set(`${BASE}v1/prices/2026-11-19.json`, "{}");
		await refused({ get: api(prices) }, 'schema is undefined, not "ledgermath.prices/1"');
	});

	test("a link outside the table of contents' base, or a path that is not plain", async () => {
		const files = served();
		files.set(INDEX_URL, index((json) => (json.series.url = "https://elsewhere.example/v1/series.json")));
		await refused({ get: api(files) }, "which is not under the tree's base https://api.ledgermath.com/");
		files.set(INDEX_URL, index((json) => (json.prices.newest.url = `${BASE}v1/prices/../../etc/passwd.json`)));
		await refused({ get: api(files) }, "whose path is not a plain path to a JSON file under v1/");
	});

	test("a table of contents that gives another address as its own", async () => {
		const files = served();
		files.set(INDEX_URL, index((json) => (json.url = "https://mirror.example/v1/index.json")));
		await refused({ get: api(files) }, "gives its own address as https://mirror.example/v1/index.json");
	});

	test("a file over its size limit", async () => {
		await refused({ get: api(), limits: { index: 1_000_000, seriesList: 1_000, prices: 1_000_000 } }, `${BASE}v1/series.json is over the limit of 1000 bytes`);
	});

	test("an answer that does not come within the time limit", async () => {
		const never = (_: string, init: RequestInit) =>
			new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
		await refused({ get: never, timeoutMs: 50 }, "no answer within 50 ms");
	});

	test("a directory that already holds something", async () => {
		const dir = fresh();
		mkdirSync(dir);
		writeFileSync(join(dir, "old.json"), "{}");
		await expect(fetchTree(dir, { get: api() })).rejects.toThrow("exists and is not an empty directory");
		expect(existsSync(join(dir, "v1"))).toBe(false);
	});
});
