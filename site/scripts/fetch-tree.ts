/**
 * Fetches from the data API the files the site is built from, into a new directory laid out as
 * the API serves them: a tree for `bun run build --tree DIR`.
 *
 *     bun run fetch-tree DIR [--index URL] [--no-drawers]     (URL defaults to https://api.ledgermath.com/v1/index.json)
 *
 * It fetches the table of contents at URL, the one address it is given, and after that only the
 * addresses the table of contents gives for the files the site reads (treeFiles and findingsFile
 * in src/data/tree.ts): the Series list, the newest price file and, when the table of contents
 * links it, the list of findings (v1/findings.json, what /findings shows). It never builds an address,
 * and refuses a link that is not under the table of contents' own base. Every request has a
 * time limit (TIMEOUT_MS) and a size limit (LIMITS, by file), and follows no redirect. A file
 * that does not parse as JSON, does not say it is what it should be (the table of contents of
 * the API's version 1, `ledgermath.api.index/1`; the Series list, `ledgermath.api.series-list/1`;
 * a price file, `ledgermath.prices/1`; the list of findings, `ledgermath.api.findings/1`), or
 * lacks a part the site reads, is refused. Whatever is refused, nothing is written.
 *
 * The three files must be of one publication of the API (publicationMismatches in
 * src/data/tree.ts), and so must the list of findings (findingsMismatches): a fetch that overlaps an upload, or meets a cache that holds one file from
 * before another changed, can get a table of contents and a Series list of two publications,
 * and the page would show one's figures under the other's date. Then it fetches the whole set
 * again, up to ATTEMPTS times in all, RETRY_WAIT_MS apart, and fails, writing nothing, if the
 * files still disagree.
 *
 * DIR must not exist, or be empty: a tree is written whole or not at all, never mixed with an
 * older one. The files are written, byte for byte as served, once all three are fetched and
 * checked: into a directory beside DIR, which then takes DIR's name.
 *
 * Then the drawers' Series files (drawerFiles in src/data/drawers.ts): each Series file a drawer
 * of `/` or `/regions` opens, at the address its row in the Series list gives, at most
 * DRAWER_CONCURRENCY at a time (a few hundred files, well under the API's limit of requests per
 * reader), each checked to be that Series' file of the same publication (seriesFileProblem). They
 * are what the build trims into the site's drawers pack (scripts/build.ts); a drawer whose file is
 * not in the tree fetches it from the API when opened, as it did before, so a Series file that
 * cannot be had is left out and said, and does not stop the tree. --no-drawers leaves them all out.
 *
 * The API's firewall answers a reader that asks too much with 403 or 429. On either, over HTTPS,
 * every request of the reader waits (Retry-After, when the answer gives one, else THROTTLE_WAIT_MS,
 * doubled each time) and the file is asked for again, up to THROTTLE_RETRIES times, so that runs
 * back to back slow down rather than fail.
 *
 * The same reading, check, retry and writing serve another source: given `read`, fetchTree reads
 * each file through it instead of over HTTPS, by the file's place in the tree (its key), which
 * comes from the link the table of contents gives. The runs workflow's rebuild reads the API
 * bucket itself that way (scripts/read-api-tree.ts), not the edge, whose cache can be five
 * minutes behind.
 *
 * Exit 0 when the tree is written, 1 when it is not (with why), 2 on a bad command line.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { drawerFiles, publicationOf, seriesFileProblem } from "../src/data/drawers";
import { baseOf, findingsFile, findingsMismatches, INDEX_PATH, parseFindings, parseIndex, parsePrices, parseSeriesList, parseWindow, publicationMismatches, TreeError, treeFiles, TwoPublications, type WindowCatalog, windowFiles, windowMismatches, type WindowName } from "../src/data/tree";

export const INDEX_URL = "https://api.ledgermath.com/v1/index.json";
/** How long one request may take, answer and body together. */
export const TIMEOUT_MS = 30_000;
/**
 * The most bytes each file may hold, as served (decompressed). Ten times the ceilings the API's
 * own check holds its files to (scripts/lib/api-check.ts), so the API's check, not this, is
 * what a growing file meets first.
 */
export const LIMITS = { index: 1_000_000, seriesList: 20_000_000, prices: 10_000_000, series: 15_000_000, findings: 10_000_000, window: 20_000_000 } as const;
/** The size limits a reader is given; a Series file's is LIMITS.series when it gives none, the list of findings' LIMITS.findings, a window catalog's LIMITS.window. */
export type Limits = { index: number; seriesList: number; prices: number; series?: number; findings?: number; window?: number };
/** How many of the drawers' Series files are fetched at a time over HTTPS. */
export const DRAWER_CONCURRENCY = 12;
/** How many times a file answered 403 or 429 is asked for again, and the first wait before it (doubled each time). */
export const THROTTLE_RETRIES = 3;
export const THROTTLE_WAIT_MS = 2_000;
/** The longest a Retry-After makes a reader wait. */
const MAX_THROTTLE_WAIT_MS = 60_000;
/** How many times the whole set is fetched while its files are of two publications, and how long it waits between. */
export const ATTEMPTS = 3;
export const RETRY_WAIT_MS = 10_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Reads one file of the tree, at most LIMIT bytes, or throws saying why: the file's address
 * (`url`) and its place in the tree (`path`, v1/…, from that address by treePath), both from the
 * table of contents' links, never built.
 */
export type ReadFile = (file: { url: string; path: string }, limit: number) => Promise<Uint8Array>;

export type FetchOptions = {
	index?: string;
	get?: Fetch;
	/** Reads each file instead of fetching it over HTTPS from its address. */
	read?: ReadFile;
	timeoutMs?: number;
	limits?: Limits;
	attempts?: number;
	retryWaitMs?: number;
	/** Told of each attempt whose files were of two publications, before the next. */
	onMismatch?: (attempt: number, mismatches: string[]) => void;
	/** False: leave the drawers' Series files out of the tree. */
	drawers?: boolean;
	/** How many of the drawers' Series files are read at a time (DRAWER_CONCURRENCY by default). */
	drawerConcurrency?: number;
	/** How many times a file answered 403 or 429 is asked for again (THROTTLE_RETRIES), and the first wait (THROTTLE_WAIT_MS). */
	throttleRetries?: number;
	throttleWaitMs?: number;
	/** Told of each wait after a 403 or 429. */
	onThrottle?: (url: string, status: number, waitMs: number) => void;
	/** What a drawer's Series file that could not be had says of why; the error's message by default. */
	describe?: (error: unknown) => string;
};

/** The drawers' Series files: how many the pages open, and those left out of the tree, with why. */
export type DrawerFiles = { wanted: number; fetched: number; missing: { id: string; path: string; why: string }[]; skipped?: string };

export type FetchedTree = { dir: string; files: { path: string; url: string; bytes: number }[]; newestRunStartedAt: string | null; hasRecentRounds: boolean; drawers: DrawerFiles };

/** F of each of ITEMS, at most LIMIT at a time, in ITEMS' order. */
export async function inTurn<T, R>(items: readonly T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await f(items[i]!);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	return out;
}

/** An answer of 403 or 429: the API's firewall asking the reader to slow down. */
class Throttled extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** What its Retry-After asks, in ms, if it gives one a reader can read. */
		readonly retryAfterMs: number | null,
	) {
		super(message);
	}
}

/** A Retry-After header, in seconds or as a date, in ms from now; null when it gives neither. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
	const at = Date.parse(trimmed);
	return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** The body at URL, at most LIMIT bytes, within TIMEOUT ms; throws, saying why, on anything else. */
async function fetchBytes(url: string, limit: number, timeout: number, get: Fetch): Promise<Uint8Array> {
	const signal = AbortSignal.timeout(timeout);
	let response: Response;
	try {
		response = await get(url, { redirect: "manual", cache: "no-store", signal, headers: { accept: "application/json" } });
	} catch (error) {
		throw new Error(`${url}: ${signal.aborted ? `no answer within ${timeout} ms` : error instanceof Error ? error.message : String(error)}`);
	}
	if (response.status !== 200) {
		const location = response.headers.get("location");
		const message = `${url} answered ${response.status}${location ? ` (Location: ${location})` : ""}, not 200`;
		await response.body?.cancel().catch(() => {});
		if (response.status === 403 || response.status === 429) throw new Throttled(message, response.status, retryAfterMs(response.headers.get("retry-after")));
		throw new Error(message);
	}
	const declared = Number(response.headers.get("content-length") ?? NaN);
	if (Number.isFinite(declared) && declared > limit && !response.headers.get("content-encoding")) {
		throw new Error(`${url} is ${declared} bytes, over the limit of ${limit}`);
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new Error(`${url} is over the limit of ${limit} bytes`);
			}
			chunks.push(value);
		}
	} catch (error) {
		if (error instanceof Error && error.message.includes("over the limit")) throw error;
		throw new Error(`${url}: reading the body: ${signal.aborted ? `not read within ${timeout} ms` : error instanceof Error ? error.message : String(error)}`);
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

function parseJson(bytes: Uint8Array, url: string): unknown {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new TreeError(url, "", `${url} is not UTF-8 text`);
	}
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new TreeError(url, "", `${url} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Fetches the tree the site reads into DIR; see the comment at the top. */
export async function fetchTree(dir: string, options: FetchOptions = {}): Promise<FetchedTree> {
	const out = resolve(dir);
	if (existsSync(out) && (!statSync(out).isDirectory() || readdirSync(out).length > 0)) {
		throw new Error(`${dir} exists and is not an empty directory: a tree is written into a new one`);
	}
	const get = options.get ?? fetch;
	const timeout = options.timeoutMs ?? TIMEOUT_MS;
	const limits = options.limits ?? LIMITS;
	const indexUrl = options.index ?? INDEX_URL;

	const attempts = Math.max(1, options.attempts ?? ATTEMPTS);
	const wait = options.retryWaitMs ?? RETRY_WAIT_MS;

	const retries = Math.max(0, options.throttleRetries ?? THROTTLE_RETRIES);
	const throttleWait = options.throttleWaitMs ?? THROTTLE_WAIT_MS;
	// Shared by every request: one 403 or 429 makes them all wait, not only the one that met it.
	let pausedUntil = 0;
	const paced = async (url: string, limit: number): Promise<Uint8Array> => {
		for (let attempt = 0; ; attempt++) {
			const pause = pausedUntil - Date.now();
			if (pause > 0) await Bun.sleep(pause);
			try {
				return await fetchBytes(url, limit, timeout, get);
			} catch (error) {
				if (!(error instanceof Throttled) || attempt >= retries) throw error;
				const waitMs = Math.min(MAX_THROTTLE_WAIT_MS, error.retryAfterMs ?? throttleWait * 2 ** attempt);
				pausedUntil = Math.max(pausedUntil, Date.now() + waitMs);
				options.onThrottle?.(url, error.status, waitMs);
			}
		}
	};
	const readFile: ReadFile = options.read ?? ((file, limit) => paced(file.url, limit));
	const describe = options.describe ?? ((error: unknown) => (error instanceof Error ? error.message : String(error)));

	/** The table of contents and the files it links, fetched and checked once, with what they disagree on. */
	const fetchSet = async () => {
		const indexBytes = await readFile({ url: indexUrl, path: INDEX_PATH }, limits.index);
		const index = parseIndex(parseJson(indexBytes, indexUrl), indexUrl);
		if (index.url !== indexUrl) throw new TreeError(indexUrl, "url", `${indexUrl} gives its own address as ${index.url}: fetch the table of contents from where it says it is`);
		const files: { path: string; url: string; bytes: Uint8Array }[] = [{ path: INDEX_PATH, url: indexUrl, bytes: indexBytes }];
		let list: ReturnType<typeof parseSeriesList> | null = null;
		let prices: ReturnType<typeof parsePrices> | null = null;
		for (const file of treeFiles(index, indexUrl)) {
			const bytes = await readFile(file, limits[file.kind]);
			const json = parseJson(bytes, file.url);
			if (file.kind === "seriesList") list = parseSeriesList(json, file.url);
			else prices = parsePrices(json, file.url);
			files.push({ path: file.path, url: file.url, bytes });
		}
		// The list of findings, when the table of contents links it: of the same publication too.
		const linked = findingsFile(index, indexUrl);
		let findings: ReturnType<typeof parseFindings> | null = null;
		if (linked) {
			const bytes = await readFile(linked, limits.findings ?? LIMITS.findings);
			findings = parseFindings(parseJson(bytes, linked.url), linked.url);
			files.push({ path: linked.path, url: linked.url, bytes });
		}
		// Sliding-window catalogs, when the table of contents links them: verify sha256 and publication consistency.
		const winMismatches: string[] = [];
		const windows: Partial<Record<WindowName, WindowCatalog>> = {};
		for (const wFile of windowFiles(index, indexUrl)) {
			const bytes = await readFile(wFile, limits.window ?? LIMITS.window);
			const actualSha = createHash("sha256").update(bytes).digest("hex");
			if (actualSha !== wFile.sha256) winMismatches.push(`window ${wFile.window}'s sha256: ${wFile.sha256} and ${actualSha}`);
			const catalog = parseWindow(parseJson(bytes, wFile.url), wFile.url);
			windows[wFile.window] = catalog;
			winMismatches.push(...windowMismatches(index, catalog));
			files.push({ path: wFile.path, url: wFile.url, bytes });
		}
		const mismatches = [...publicationMismatches(index, list!, prices!), ...(findings ? findingsMismatches(index, findings) : []), ...winMismatches];
		return { index, files, list: list!, prices: prices!, windows, mismatches };
	};

	let set = await fetchSet();
	for (let attempt = 1; set.mismatches.length > 0; attempt++) {
		if (attempt >= attempts) {
			throw new TwoPublications(`${indexUrl} and the files it links were of two publications of the API each of the ${attempts} times they were fetched`, set.mismatches);
		}
		options.onMismatch?.(attempt, set.mismatches);
		await Bun.sleep(wait);
		set = await fetchSet();
	}
	const { index, list, prices, windows } = set;
	const files = [...set.files];

	// The drawers' Series files, once the three files agree: see the comment at the top.
	const drawers: DrawerFiles = { wanted: 0, fetched: 0, missing: [] };
	if (options.drawers === false) drawers.skipped = "--no-drawers";
	else {
		let wanted: ReturnType<typeof drawerFiles> = [];
		try {
			const [seriesFile, pricesFile] = treeFiles(index, indexUrl);
			wanted = drawerFiles({ dir: out, base: baseOf(index.url, indexUrl), index, seriesList: list, prices, windows, paths: { index: INDEX_PATH, seriesList: seriesFile!.path, prices: pricesFile!.path } });
		} catch (error) {
			// The build says why it cannot use this tree; the tree is written without the drawers' files.
			drawers.skipped = `the pages' tables could not be made from the tree (${describe(error)})`;
		}
		drawers.wanted = wanted.length;
		const limit = limits.series ?? LIMITS.series;
		type Read = { path: string; url: string; bytes: Uint8Array } | { id: string; path: string; why: string };
		const read = await inTurn(wanted, options.drawerConcurrency ?? DRAWER_CONCURRENCY, async ({ row, url, path }): Promise<Read> => {
			try {
				const bytes = await readFile({ url, path }, limit);
				const problem = seriesFileProblem(parseJson(bytes, url), row, publicationOf(index));
				return problem ? { id: row.id, path, why: problem } : { path, url, bytes };
			} catch (error) {
				return { id: row.id, path, why: describe(error) };
			}
		});
		for (const r of read) {
			if ("bytes" in r) files.push(r);
			else drawers.missing.push(r);
		}
		drawers.fetched = wanted.length - drawers.missing.length;
	}

	const work = `${out}.fetching-${process.pid}`;
	rmSync(work, { recursive: true, force: true });
	try {
		for (const file of files) {
			mkdirSync(dirname(join(work, file.path)), { recursive: true });
			writeFileSync(join(work, file.path), file.bytes);
		}
		mkdirSync(dirname(out), { recursive: true });
		renameSync(work, out);
	} catch (error) {
		rmSync(work, { recursive: true, force: true });
		throw error;
	}
	return {
		dir: out,
		files: files.map((file) => ({ path: file.path, url: file.url, bytes: file.bytes.byteLength })),
		newestRunStartedAt: index.newest_run_started_at,
		hasRecentRounds: index.recent_rounds !== undefined,
		drawers,
	};
}

/** What a reader says of the drawers' Series files it wrote, one line, then one per file left out. */
export function drawerLines(drawers: DrawerFiles): string[] {
	if (drawers.skipped) return [`the drawers' Series files were not read: ${drawers.skipped}; the drawers will fetch them from the API`];
	return [
		`${drawers.fetched} of the ${drawers.wanted} Series files the drawers of / and /regions open, for the site's drawers pack`,
		...drawers.missing.map((m) => `left out ${m.path} (Series ${m.id}): ${m.why}; its drawer will fetch it from the API`),
	];
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	let index: string | undefined;
	let drawers = true;
	const words: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--no-drawers") drawers = false;
		else if (arg === "--index") index = args[++i];
		else if (arg.startsWith("--index=")) index = arg.slice("--index=".length);
		else words.push(arg);
	}
	if (words.length !== 1 || (index !== undefined && !/^https:\/\//.test(index))) {
		console.error("usage: bun run fetch-tree DIR [--index https://…/v1/index.json] [--no-drawers]");
		process.exit(2);
	}
	try {
		const tree = await fetchTree(words[0]!, {
			index,
			drawers,
			onMismatch: (attempt, mismatches) => console.error(`attempt ${attempt}: the files are of two publications (${mismatches.join("; ")}); fetching them again`),
			onThrottle: (url, status, waitMs) => console.error(`${url} answered ${status}: waiting ${waitMs} ms before asking again`),
		});
		for (const file of tree.files) if (!file.path.startsWith("v1/series/")) console.log(`${file.path}  ${file.bytes.toLocaleString("en")} bytes  from ${file.url}`);
		for (const line of drawerLines(tree.drawers)) console.log(line);
		console.log(
			`wrote the tree to ${tree.dir}: newest Run ${tree.newestRunStartedAt}; ${tree.hasRecentRounds ? "the table of contents gives recent_rounds" : "the table of contents gives no recent_rounds, so the page will be built without \"Latest runs\""}`,
		);
	} catch (error) {
		console.error(`no tree written: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
