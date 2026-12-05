/**
 * S3ApiStore's HEAD, PUT and listing, made again when they fail for a reason
 * that may pass (scripts/lib/api-upload.ts, requestMayPass): a connection a
 * server closes under the request, as S3's did under scripts/check-api-bucket.ts
 * on 2026-12-05 (run 47488401508: "ECONNRESET: The socket connection was
 * closed unexpectedly"), or S3's 500, 502, 503 or 504. The closed connections
 * here are real: a local server that ends each connection it is asked to,
 * so the errors are Bun's own, as in the workflow.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { treeObject } from "../infra/runs/api-bucket";
import { checkBucket, REQUEST_FIRST_PAUSE_MS, REQUEST_TRIES, requestMayPass, S3ApiStore, type S3ApiStoreOptions, type TreeFile } from "../scripts/lib/api-upload";
import { sha256Hex } from "../scripts/lib/sigv4";
import { S3Standin } from "./s3-standin";

const KEY_ID = "AKIAWORKFLOWEXAMPLE0";
const SECRET = "workflow-secret";
const BUCKET = "ledgermath-production-runs-apibucketbucket-abcdefgh";
const RUN = 44_844_744_565;

function treeFile(key: string, text: string): TreeFile {
	const bytes = new TextEncoder().encode(text);
	return { key, bytes, sha256: sha256Hex(bytes), ...treeObject(key) };
}
const SERIES = treeFile("v1/series/0123456789ab.json", '{"series":1}');
const LIST = treeFile("v1/series.json", '{"series":[]}');
const INDEX = treeFile("v1/index.json", '{"index":1}');
const FILES = [INDEX, LIST, SERIES];

/** A server that ends every connection as soon as a request arrives on it: Bun's fetch then throws its ECONNRESET, its S3 client ConnectionClosed. */
const closing = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end(), open: () => {} } });
const CLOSING = `http://127.0.0.1:${closing.port}`;
afterAll(() => closing.stop(true));

let standin: S3Standin;
beforeAll(() => {
	standin = new S3Standin();
	standin.start();
	standin.bucket(BUCKET, { writers: [KEY_ID] });
	standin.secrets.set(KEY_ID, SECRET);
});
afterAll(() => standin.stop());
afterEach(() => {
	standin.fault = undefined;
});

/** What a store logged, and options that record each line and wait not at all. */
function recorded(): { lines: string[]; pauses: number[]; options: S3ApiStoreOptions } {
	const lines: string[] = [];
	const pauses: number[] = [];
	return {
		lines,
		pauses,
		options: {
			log: (line) => lines.push(line),
			sleep: async (ms) => {
				pauses.push(ms);
			},
			random: () => 0.999_999,
		},
	};
}

/**
 * A fetch that sends the requests `reset` picks to the closing server, as the
 * same request (method, headers, body) to another address, and every other
 * to the stand-in.
 */
function resetting(reset: (method: string, key: string) => boolean): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
		if (reset(init?.method ?? "GET", key)) return fetch(`${CLOSING}${url.pathname}`, init);
		return fetch(url, init);
	}) as typeof fetch;
}

const store = (options: S3ApiStoreOptions = {}) =>
	new S3ApiStore(BUCKET, "us-east-2", { endpoint: standin.url, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "token" }), ...options });

const RESET_WORDS = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

describe("a request that may pass", () => {
	beforeEach(async () => {
		for (const file of FILES) await store().put(file, RUN);
	});

	test("is four tries at most, after pauses of up to 250, 500 and 1,000 ms", () => {
		expect([REQUEST_TRIES, REQUEST_FIRST_PAUSE_MS]).toEqual([4, 250]);
	});

	test("is a connection reset, refused or closed, as Bun and Node name it, and not a TypeError that names no connection", async () => {
		const reset = await fetch(`${CLOSING}/x`).catch((error: unknown) => error);
		expect(reset).toBeInstanceOf(TypeError);
		expect((reset as { code?: string }).code).toBe("ECONNRESET");
		expect(requestMayPass(reset)).toBe(true);
		const closed = await new Bun.S3Client({ bucket: BUCKET, region: "us-east-2", endpoint: CLOSING, accessKeyId: KEY_ID, secretAccessKey: SECRET }).list().catch((error: unknown) => error);
		expect((closed as { code?: string }).code).toBe("ConnectionClosed");
		expect(requestMayPass(closed)).toBe(true);
		// Node's fetch: a TypeError("fetch failed") whose cause carries the code.
		expect(requestMayPass(new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }))).toBe(true);
		expect(requestMayPass(new TypeError("Invalid URL"))).toBe(false);
		expect(requestMayPass(Object.assign(new Error("Access Denied"), { code: "AccessDenied" }))).toBe(false);
	});

	test("a HEAD whose connection is closed under it is made again, and answers", async () => {
		let resets = 1;
		const { lines, pauses, options } = recorded();
		const stored = await store({ ...options, fetcher: resetting((method, key) => method === "HEAD" && key === SERIES.key && resets-- > 0) }).head(SERIES.key);
		expect(stored?.sha256).toBe(SERIES.sha256);
		expect(lines).toEqual([`HEAD s3://${BUCKET}/${SERIES.key}: ${RESET_WORDS}; try 2 of 4 in 250 ms`]);
		expect(pauses).toEqual([250]);
	});

	test("a HEAD that S3 answers 503, 500, 502, then 200, is made four times and answers; the pauses double", async () => {
		// An answer to a HEAD has no body, so no code: its status alone is said.
		const answers = [new Response(null, { status: 503 }), new Response(null, { status: 500 }), new Response(null, { status: 502 })];
		standin.fault = (request) => (request.method === "HEAD" && request.key === SERIES.key ? answers.shift() : undefined);
		const { lines, pauses, options } = recorded();
		expect((await store(options).head(SERIES.key))?.sha256).toBe(SERIES.sha256);
		expect(lines).toEqual([
			`HEAD s3://${BUCKET}/${SERIES.key}: answered 503; try 2 of 4 in 250 ms`,
			`HEAD s3://${BUCKET}/${SERIES.key}: answered 500; try 3 of 4 in 500 ms`,
			`HEAD s3://${BUCKET}/${SERIES.key}: answered 502; try 4 of 4 in 1000 ms`,
		]);
		expect(pauses).toEqual([250, 500, 1000]);
	});

	test("a HEAD S3 answers 503 every time fails as before, with S3's status, after four tries", async () => {
		let heads = 0;
		standin.fault = (request) => (request.method === "HEAD" && request.key === SERIES.key && ++heads > 0 ? new Response(null, { status: 503 }) : undefined);
		const { lines, options } = recorded();
		await expect(store(options).head(SERIES.key)).rejects.toThrow(`HEAD s3://${BUCKET}/${SERIES.key} answered 503`);
		expect(heads).toBe(4);
		expect(lines.length).toBe(3);
	});

	test("an answer about the request itself (403) is final at once: one try, its words as before", async () => {
		let heads = 0;
		standin.fault = (request) => (request.method === "HEAD" && ++heads > 0 ? new Response(null, { status: 403 }) : undefined);
		const { lines, options } = recorded();
		await expect(store(options).head(SERIES.key)).rejects.toThrow(`HEAD s3://${BUCKET}/${SERIES.key} answered 403 (the role may not read it`);
		expect(heads).toBe(1);
		expect(lines).toEqual([]);
	});

	test("a TypeError that names no connection is final at once", async () => {
		let calls = 0;
		const { lines, options } = recorded();
		const failing = (async () => {
			calls++;
			throw new TypeError("Invalid header value");
		}) as unknown as typeof fetch;
		await expect(store({ ...options, fetcher: failing }).head(SERIES.key)).rejects.toThrow("Invalid header value");
		expect(calls).toBe(1);
		expect(lines).toEqual([]);
	});

	test("a PUT whose connection is closed, then answered 503, is made again and writes the file once, as it is", async () => {
		const file = treeFile("v1/series/aaaaaaaaaaaa.json", '{"series":2}');
		let resets = 1;
		let slowDowns = 1;
		standin.fault = (request) => (request.method === "PUT" && request.key === file.key && slowDowns-- > 0 ? new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 }) : undefined);
		const { lines, options } = recorded();
		await store({ ...options, fetcher: resetting((method, key) => method === "PUT" && key === file.key && resets-- > 0) }).put(file, RUN);
		expect(lines).toEqual([
			`PUT s3://${BUCKET}/${file.key}: ${RESET_WORDS}; try 2 of 4 in 250 ms`,
			`PUT s3://${BUCKET}/${file.key}: answered 503 SlowDown; try 3 of 4 in 500 ms`,
		]);
		const stored = await store().head(file.key);
		expect(stored).toEqual({ size: file.bytes.length, sha256: file.sha256, contentType: file.contentType, cacheControl: file.cacheControl, run: RUN });
	});

	test("a listing S3 answers 503 SlowDown, then 500 with no body, is made again and lists every key", async () => {
		const answers = [new Response("<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>", { status: 503 }), new Response(null, { status: 500 })];
		standin.fault = (request) => (request.method === "GET" && request.key === "" ? answers.shift() : undefined);
		const { lines, options } = recorded();
		expect((await store(options).list("")).filter((key) => FILES.some((file) => file.key === key))).toEqual(FILES.map((file) => file.key));
		expect(lines).toEqual([
			`LIST s3://${BUCKET}/: SlowDown: Please reduce your request rate.; try 2 of 4 in 250 ms`,
			`LIST s3://${BUCKET}/: UnknownError: an unexpected error has occurred; try 3 of 4 in 500 ms`,
		]);
	});

	test("a listing whose every connection is closed fails after four tries, naming the listing and what the last met", async () => {
		const { lines, options } = recorded();
		const unreachable = new S3ApiStore(BUCKET, "us-east-2", { ...options, endpoint: CLOSING, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET }) });
		await expect(unreachable.list("")).rejects.toThrow(`LIST s3://${BUCKET}/: ConnectionClosed: an unexpected error has occurred (the last of 4 tries)`);
		expect(lines.length).toBe(3);
	});
});

describe("checkBucket, as scripts/check-api-bucket.ts runs it", () => {
	beforeAll(async () => {
		for (const file of FILES) await store().put(file, RUN);
	});

	test("recovers from a connection closed under one HEAD, as on 2026-12-05, and finds nothing wrong", async () => {
		let resets = 1;
		const { lines, options } = recorded();
		const checker = store({ ...options, fetcher: resetting((method, key) => method === "HEAD" && key === LIST.key && resets-- > 0) });
		const problems = await checkBucket(checker, FILES, { run: RUN });
		expect(problems.filter((problem) => FILES.some((file) => problem.includes(file.key)))).toEqual([]);
		expect(lines).toEqual([`HEAD s3://${BUCKET}/${LIST.key}: ${RESET_WORDS}; try 2 of 4 in 250 ms`]);
	});

	test("still fails, plainly, when every try of a HEAD has its connection closed: the request, Bun's words, and that it was the last of four", async () => {
		let resets = 0;
		const { lines, options } = recorded();
		const checker = store({
			...options,
			fetcher: resetting((method, key) => {
				const reset = method === "HEAD" && key === LIST.key;
				if (reset) resets++;
				return reset;
			}),
		});
		await expect(checkBucket(checker, FILES, { run: RUN })).rejects.toThrow(`HEAD s3://${BUCKET}/${LIST.key}: ${RESET_WORDS} (the last of 4 tries)`);
		expect(resets).toBe(4);
		expect(lines.map((line) => line.replace(/ in \d+ ms$/, ""))).toEqual([2, 3, 4].map((n) => `HEAD s3://${BUCKET}/${LIST.key}: ${RESET_WORDS}; try ${n} of 4`));
	});
});
