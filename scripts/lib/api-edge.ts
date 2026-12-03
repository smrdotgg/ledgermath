/**
 * Before the publish job uploads a tree: does the public edge serve every
 * kind of file the tree holds? The edge answers 404 to every key of no served
 * shape (infra/runs/public-blobs.ts, SERVED), and learns a new shape only from
 * a deploy of production-runs made by hand; the code of this checkout knows
 * the new shape already, so the build, the check and the tests all pass while
 * the deployed edge would refuse the files. A tree that linked them would send
 * readers to 404s. So, for each kind of file in the tree (TREE_KINDS), one
 * file of that kind (the first by path) is asked for at its public address,
 * and every schema (the edge serves schemas by a list of their names, so a
 * new schema is a shape of its own); and only the edge's own refusal stops
 * the upload: a 404 whose body begins
 * with the words the edge's functions answer with (EDGE_NOT_FOUND_OPENING),
 * which S3 never sends (it answers a missing key of a served shape with its
 * 403 AccessDenied, in XML).
 *
 * Any other answer lets the upload go on: 200; S3's 403 for a file not yet
 * written (the first publish of a kind); any other status; a 5xx; a timeout;
 * a network error. The public address being down, slow or unreachable from
 * GitHub's runner must never stop a publish: the bucket is what the job
 * writes, and the edge serves it whenever it is up.
 *
 * What it shows is narrow, by design: the edge it reached did not refuse one
 * address of each kind. It does not show that every address of a kind is
 * served (it asks one), that a redirect or an error is right, nor that every
 * edge location has the deploy: one question from one place reaches one
 * location, and a deploy reaches the others over some minutes. It catches the
 * one mistake that matters here, a tree uploaded before the deploy that
 * serves its kinds of file at all.
 *
 * And CORS: a page of the site, or of anyone, reads the tree and its
 * evidence from another origin, so every question carries Origin:
 * https://ledgermath.com (PROBE_ORIGIN), and Priority: u=1, i, as Chromium
 * sends with every fetch() (PROBE_HEADERS: CloudFront's managed CORS policy
 * left Access-Control-Allow-Origin off any request carrying it, which a
 * question with Origin alone never showed), and every answer that serves a file
 * (2xx, or 304) must carry Access-Control-Allow-Origin, * or that origin; one
 * that lacks it stops the upload too. Beside the tree's kinds, one Run file
 * (a point's evidence), one boot summary (a point's boot_summary) and one
 * blob (a group's binary, at the table of contents' blob_url_template) the
 * tree links under its own address are asked for, so that the four prefixes
 * the edge serves, v1/, runs/, boots/ and blobs/sha256/, are each seen
 * answering with it. An answer that serves nothing (S3's 403, a 404, a 5xx,
 * no answer) is not held to it: the edge being down still never stops a
 * publish.
 *
 * The public address is the tree's own: its table of contents' url, less
 * v1/index.json. Nothing is asked of a tree that is not served publicly: one
 * built for another host than the public API's (API_DOMAIN), or while the
 * public API's committed switch is not "on" (PUBLIC_API.state, which the
 * release gate holds to the state deployed); nor of a directory with no table
 * of contents giving its address, which the upload's own preflight refuses.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { TREE_KINDS } from "../../infra/runs/api-bucket";
import { API_DOMAIN, EDGE_NOT_FOUND_OPENING, isServedKey, PUBLIC_API, type PublicApiState } from "../../infra/runs/public-blobs";

/** How long one question to the edge may take, answer and body together. */
export const EDGE_TIMEOUT_MS = 10_000;
/** The origin every question says it comes from: the site's, the first page that reads the API from another origin. */
export const PROBE_ORIGIN = "https://ledgermath.com";
/**
 * The headers every question carries: a browser's fetch() from the site, as
 * Chromium makes it. Priority (RFC 9218) is on every Chromium fetch(), and is
 * not a CORS-safelisted header: CloudFront's managed CORS-and-SecurityHeadersPolicy
 * allows no request header, and left Access-Control-Allow-Origin off every
 * answer to a request carrying it until the tree had its own response function
 * (infra/runs/public-blobs.ts, TREE_RESPONSE_FUNCTION_CODE; 2026-12-03). A
 * question with Origin alone got the header, and so passed.
 */
export const PROBE_HEADERS: Readonly<Record<string, string>> = { accept: "application/json", origin: PROBE_ORIGIN, priority: "u=1, i" };
/** The most bytes of a 404's body read to tell the edge's refusal: its words are about 150 bytes. */
const BODY_BYTES = 4096;

export type EdgeVerdict =
	/** The edge's own 404: it does not serve this kind of file. */
	| "refused"
	/** Any answer that is not that: 200, S3's 403, another status. */
	| "answered"
	/** No answer to go by: a timeout, a network error, a 5xx. */
	| "unknown";

export interface EdgeAnswer {
	kind: string;
	path: string;
	url: string;
	verdict: EdgeVerdict;
	/** What came back, in words: the status, or why there was none. */
	detail: string;
	/**
	 * Whether an answer that serves a file (2xx, or 304) lets a page of another origin read it: Access-Control-Allow-Origin * or
	 * PROBE_ORIGIN ("allowed"), or neither ("missing"); "not checked" for any other answer.
	 */
	cors: "allowed" | "missing" | "not checked";
	/** The Access-Control-Allow-Origin it carried, or null. */
	allowOrigin: string | null;
}

export interface EdgeProbe {
	/** Whether the edge was asked at all; when not, why not. */
	asked: boolean;
	why?: string;
	answers: EdgeAnswer[];
	/** The kinds the edge refuses: the upload must not go on. */
	refused: EdgeAnswer[];
	/** The answers that served a file without Access-Control-Allow-Origin: the upload must not go on either. */
	corsMissing: EdgeAnswer[];
	/** The prefixes (v1/, runs/, boots/, blobs/sha256/) at least one answer served a file under, Access-Control-Allow-Origin given. */
	corsSeen: string[];
}

export interface EdgeOptions {
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	timeoutMs?: number;
	/** The public API's switch; defaults to the committed one. */
	state?: PublicApiState;
	/** Ask at this address instead of the tree's own (a stand-in for the edge, in tests); the tree must still be one the public API serves. */
	edge?: string;
}

/** Every file under directory, by its path from it with forward slashes, in path order. */
function listFiles(directory: string): string[] {
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The base a tree was built for, from its table of contents; a sentence saying why not when there is none to read. */
function baseOf(tree: string): string | { why: string } {
	const at = join(tree, "v1", "index.json");
	if (!existsSync(at)) return { why: `${tree} holds no v1/index.json, so no public address to ask` };
	let index: unknown;
	try {
		index = JSON.parse(readFileSync(at, "utf8"));
	} catch {
		return { why: `${tree}'s v1/index.json is not JSON, so no public address to ask` };
	}
	const url = typeof index === "object" && index !== null ? (index as { url?: unknown }).url : undefined;
	if (typeof url !== "string" || !url.endsWith("/v1/index.json") || !URL.canParse(url)) return { why: `${tree}'s v1/index.json gives no address of its own, so no public address to ask` };
	return url.slice(0, -"/v1/index.json".length);
}

/** At most `limit` bytes of a body, as text; what could be read when the body fails or ends early. */
async function opening(response: Response, limit: number): Promise<string> {
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < limit) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			total += value.byteLength;
		}
	} catch {
		// What was read is what there is.
	} finally {
		await reader.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(Math.min(total, limit));
	let at = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.length - at);
		bytes.set(part, at);
		at += part.length;
		if (at >= bytes.length) break;
	}
	return new TextDecoder().decode(bytes);
}

/** Whether a response is the edge's own refusal of an address of no served shape: a 404 whose body begins with its functions' words. */
export async function isEdgeRefusal(response: Response): Promise<boolean> {
	if (response.status !== 404) return false;
	return (await opening(response, BODY_BYTES)).startsWith(EDGE_NOT_FOUND_OPENING);
}

/** The prefixes the edge serves, each of which a probe is to see answering with Access-Control-Allow-Origin. */
export const CORS_PREFIXES = ["v1/", "runs/", "boots/", "blobs/sha256/"] as const;

const isJsonObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const readJson = (path: string): unknown => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
};

/**
 * One Run file, one boot summary and one blob the tree links under its own
 * base, each by its path from the base: the first point's evidence and the
 * first boot_summary that is not null, in the month files' path order, and the
 * blob of the first group's binary in the Series files' path order, at the
 * table of contents' blob_url_template. Only an address of a shape the edge
 * serves (isServedKey) is taken, so that a Run file of an id the edge was
 * never to serve is never asked for, and never stops a publish. Those it does
 * not link are left out.
 */
export function evidenceLinked(tree: string, files: readonly string[], base: string): Array<{ kind: string; path: string }> {
	const under = (url: unknown): string | null => {
		if (typeof url !== "string" || !url.startsWith(`${base}/`)) return null;
		const path = url.slice(base.length + 1);
		return isServedKey(path) ? path : null;
	};
	let run: string | null = null;
	let boot: string | null = null;
	for (const file of files) {
		if (run !== null && boot !== null) break;
		if (!/^v1\/series\/[^/]+\/[^/]+\.json$/.test(file)) continue;
		const month = readJson(join(tree, ...file.split("/")));
		const blocks = isJsonObject(month) && isJsonObject(month.derivations) ? Object.values(month.derivations) : [];
		for (const block of blocks) {
			for (const point of isJsonObject(block) && Array.isArray(block.points) ? block.points.filter(isJsonObject) : []) {
				run ??= under(point.evidence);
				boot ??= under(point.boot_summary);
			}
		}
	}
	let blob: string | null = null;
	const index = readJson(join(tree, "v1", "index.json"));
	const template = isJsonObject(index) && isJsonObject(index.evidence) ? index.evidence.blob_url_template : undefined;
	if (typeof template === "string" && template.includes("{hex}")) {
		for (const file of files) {
			if (blob !== null) break;
			if (!/^v1\/series\/[^/]+\.json$/.test(file)) continue;
			const series = readJson(join(tree, ...file.split("/")));
			const blocks = isJsonObject(series) && isJsonObject(series.derivations) ? Object.values(series.derivations) : [];
			for (const block of blocks) {
				for (const group of isJsonObject(block) && Array.isArray(block.groups) ? block.groups.filter(isJsonObject) : []) {
					const binary = isJsonObject(group.facts) ? group.facts.binary : undefined;
					const hex = typeof binary === "string" ? /^sha256:([0-9a-f]{64})$/.exec(binary)?.[1] : undefined;
					if (hex !== undefined) blob ??= under(template.replace("{hex}", hex));
				}
			}
		}
	}
	return [
		...(run === null ? [] : [{ kind: "a Run file", path: run }]),
		...(boot === null ? [] : [{ kind: "a boot summary", path: boot }]),
		...(blob === null ? [] : [{ kind: "a blob", path: blob }]),
	];
}

/** Asks the edge for one file of each kind of file in the tree, and one of each kind of evidence it links, and says which kinds it refuses and which answers lack CORS (see the comment at the top). */
export async function probeEdge(tree: string, options: EdgeOptions = {}): Promise<EdgeProbe> {
	const none = (why: string): EdgeProbe => ({ asked: false, why, answers: [], refused: [], corsMissing: [], corsSeen: [] });
	const base = baseOf(tree);
	if (typeof base !== "string") return none(base.why);
	const state = options.state ?? PUBLIC_API.state;
	const host = new URL(base).host;
	if (state !== "on") return none(`the public API is not on (its switch is ${state}), so nothing of the tree is served publicly`);
	if (host !== API_DOMAIN.name || !base.startsWith("https://")) return none(`the tree was built for ${base}, not https://${API_DOMAIN.name}, so the public API does not serve it`);
	const ask = (options.edge ?? base).replace(/\/+$/, "");
	const get = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
	const timeout = options.timeoutMs ?? EDGE_TIMEOUT_MS;
	const files = listFiles(tree);
	// One file of each kind; but every schema, whose names the edge holds as a list, so that a new schema is a new shape of its own.
	const asked: Array<{ kind: string; path: string }> = [];
	for (const { kind, path: shape } of TREE_KINDS) {
		const ofKind = files.filter((file) => shape.test(file));
		for (const path of ofKind[0]?.startsWith("v1/schemas/") === true ? ofKind : ofKind.slice(0, 1)) asked.push({ kind, path });
	}
	// And one of each kind of evidence the tree links under its own address: the other three prefixes the edge serves.
	asked.push(...evidenceLinked(tree, files, base));
	const answers: EdgeAnswer[] = [];
	for (const { kind, path } of asked) {
		const url = `${ask}/${path}`;
		const signal = AbortSignal.timeout(timeout);
		let answer: EdgeAnswer;
		try {
			const response = await get(url, { method: "GET", redirect: "manual", signal, headers: { ...PROBE_HEADERS } });
			const allowOrigin = response.headers.get("access-control-allow-origin");
			const serves = (response.status >= 200 && response.status < 300) || response.status === 304;
			const cors = !serves ? "not checked" : allowOrigin === "*" || allowOrigin === PROBE_ORIGIN ? "allowed" : "missing";
			if (await isEdgeRefusal(response)) answer = { kind, path, url, verdict: "refused", detail: "404 from the edge itself: no served shape", cors, allowOrigin };
			else if (response.status >= 500) answer = { kind, path, url, verdict: "unknown", detail: `${response.status}: no answer to go by`, cors, allowOrigin };
			else answer = { kind, path, url, verdict: "answered", detail: String(response.status), cors, allowOrigin };
			await response.body?.cancel().catch(() => {});
		} catch (error) {
			answer = { kind, path, url, verdict: "unknown", detail: signal.aborted ? `no answer within ${timeout} ms` : `no answer: ${error instanceof Error ? error.message : String(error)}`, cors: "not checked", allowOrigin: null };
		}
		answers.push(answer);
	}
	const prefixOf = (path: string): string | undefined => CORS_PREFIXES.find((prefix) => path.startsWith(prefix));
	return {
		asked: true,
		answers,
		refused: answers.filter((answer) => answer.verdict === "refused"),
		corsMissing: answers.filter((answer) => answer.cors === "missing"),
		corsSeen: CORS_PREFIXES.filter((prefix) => answers.some((answer) => answer.cors === "allowed" && prefixOf(answer.path) === prefix)),
	};
}
