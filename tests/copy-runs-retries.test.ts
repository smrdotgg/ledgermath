/**
 * Retries and bounded parallel fetching for scripts/copy-runs.ts and
 * scripts/lib/bucket.ts (retryingBucket):
 *
 *   - Transient S3/connection failures (ConnectionClosed, UnknownError /
 *     "an unexpected error has occurred", SlowDown, ECONNRESET, etc.) on GET
 *     and per-page LIST are retried with exponential backoff + jitter and
 *     client reset, logging sanitized diagnostics.
 *   - Permanent 4xx answers (AccessDenied, InvalidAccessKeyId, NoSuchKey) fail
 *     immediately without retrying.
 *   - Exhausted retries throw a clear error naming the operation, key/prefix,
 *     sanitized error (never URLs or credentials), and attempt count.
 *   - copyRuns fetches in bounded parallel while keeping added/problems in
 *     deterministic sorted key order, stopping cleanly on fatal errors, and
 *     never writing to disk before all fetches and checks succeed.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

import { copyRuns, CopyRefused } from "../scripts/copy-runs";
import { type Bucket, type BucketObject, type BucketPage, NO_READABLE_ANSWER, retryingBucket, S3Bucket } from "../scripts/lib/bucket";
import { S3Standin } from "./s3-standin";

setDefaultTimeout(120_000);

const ROOT = resolve(import.meta.dir, "..");
const SAMPLES = join(ROOT, "tests", "samples", "scheduled");

const scratch = mkdtempSync(join(tmpdir(), "copy-runs-retries-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let repoCounter = 0;
function makeRepository(): string {
	const repository = join(scratch, `repo-${repoCounter++}`);
	mkdirSync(repository, { recursive: true });
	execFileSync("git", ["init", "-q", repository]);
	writeFileSync(join(repository, "README.md"), "The Runs.\n");
	return repository;
}

function filesUnder(root: string, part: string): string[] {
	const directory = join(root, part);
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort();
}

const s3Error = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { name: "S3Error", code });
const CONNECTION_CLOSED = s3Error("ConnectionClosed", NO_READABLE_ANSWER);

function s3Answer(status: number, code: string, message: string): Response {
	return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${message}</Message></Error>`, {
		status,
		headers: { "content-type": "application/xml" },
	});
}

function recorded(): {
	sleeps: number[];
	lines: string[];
	options: { sleep: (ms: number) => Promise<void>; random: () => number; log: (line: string) => void };
} {
	const sleeps: number[] = [];
	const lines: string[] = [];
	return {
		sleeps,
		lines,
		options: {
			sleep: async (ms) => void sleeps.push(ms),
			random: () => 0.5,
			log: (line) => void lines.push(line),
		},
	};
}

function makeObjects(count: number, prefix = "runs/2026/12/10"): { objects: BucketObject[]; bodies: Map<string, Uint8Array> } {
	const objects: BucketObject[] = [];
	const bodies = new Map<string, Uint8Array>();
	for (let i = 0; i < count; i++) {
		const key = `${prefix}/run-${String(i).padStart(4, "0")}.json`;
		const bytes = new TextEncoder().encode(`{"run":${i}}\n`);
		bodies.set(key, bytes);
		objects.push({ key, size: bytes.length, etag: createHash("md5").update(bytes).digest("hex") });
	}
	return { objects, bodies };
}

describe("retryingBucket on get()", () => {
	const KEY = "runs/2026/12/10/019abcde-0000-7000-8000-000000000001.json";
	const BYTES = new TextEncoder().encode('{"ok":true}\n');

	test("retries transient ConnectionClosed, UnknownError, SlowDown, and ECONNRESET with backoff and client reset", async () => {
		const answers: Array<Uint8Array | Error> = [
			CONNECTION_CLOSED,
			s3Error("UnknownError", NO_READABLE_ANSWER),
			s3Error("SlowDown", "Please reduce your request rate."),
			new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }),
			BYTES,
		];
		let calls = 0;
		let resets = 0;
		const bucket: Bucket = {
			name: "s3://runs-test",
			list: async () => [],
			reset: () => void resets++,
			get: async () => {
				const answer = answers[calls++] as Uint8Array | Error;
				if (answer instanceof Error) throw answer;
				return answer;
			},
		};
		const { sleeps, lines, options } = recorded();
		const retrying = retryingBucket(bucket, options);
		expect(await retrying.get(KEY)).toEqual(BYTES);
		expect(calls).toBe(5);
		expect(resets).toBe(4);
		expect(retrying.retried()).toBe(4);
		expect(sleeps).toEqual([375, 750, 1500, 3000]);
		expect(lines).toEqual([
			`GET s3://runs-test/${KEY}: ConnectionClosed: an unexpected error has occurred; try 2 of 8 in 375 ms`,
			`GET s3://runs-test/${KEY}: UnknownError: an unexpected error has occurred; try 3 of 8 in 750 ms`,
			`GET s3://runs-test/${KEY}: SlowDown: Please reduce your request rate.; try 4 of 8 in 1500 ms`,
			`GET s3://runs-test/${KEY}: TypeError: fetch failed (ECONNRESET: read ECONNRESET); try 5 of 8 in 3000 ms`,
		]);
	});

	test("fails immediately without retrying permanent 4xx errors, even with generic words", async () => {
		for (const error of [
			s3Error("AccessDenied", "Access Denied"),
			s3Error("AccessDenied", NO_READABLE_ANSWER),
			s3Error("InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records."),
			s3Error("NoSuchKey", "The specified key does not exist."),
		]) {
			let calls = 0;
			let resets = 0;
			const bucket: Bucket = {
				name: "s3://runs-test",
				list: async () => [],
				reset: () => void resets++,
				get: async () => {
					calls++;
					throw error;
				},
			};
			const { sleeps, lines, options } = recorded();
			const retrying = retryingBucket(bucket, options);
			await expect(retrying.get(KEY)).rejects.toThrow(`GET s3://runs-test/${KEY}: ${error.code}:`);
			expect(calls).toBe(1);
			expect(resets).toBe(0);
			expect(sleeps).toEqual([]);
			expect(lines).toEqual([]);
			expect(retrying.retried()).toBe(0);
		}
	});

	test("returns null immediately for missing objects without retrying", async () => {
		let calls = 0;
		const bucket: Bucket = {
			name: "s3://runs-test",
			list: async () => [],
			get: async () => {
				calls++;
				return null;
			},
		};
		const { sleeps, options } = recorded();
		const retrying = retryingBucket(bucket, options);
		expect(await retrying.get(KEY)).toBeNull();
		expect(calls).toBe(1);
		expect(sleeps).toEqual([]);
		expect(retrying.retried()).toBe(0);
	});

	test("throws a clear sanitized error naming the operation, key, and tries when exhausted, never leaking URLs or credentials", async () => {
		let calls = 0;
		const leaky = s3Error(
			"ConnectionClosed",
			"closed on https://runs-test.s3.us-east-2.amazonaws.com/runs/a.json?X-Amz-Credential=AKIASECRETKEY&X-Amz-Signature=deadbeef",
		);
		const bucket: Bucket = {
			name: "s3://runs-test",
			list: async () => [],
			get: async () => {
				calls++;
				throw leaky;
			},
		};
		const { sleeps, lines, options } = recorded();
		const error = await retryingBucket(bucket, options)
			.get(KEY)
			.then(
				() => null,
				(caught: Error) => caught,
			);
		expect(calls).toBe(8);
		expect(sleeps).toEqual([375, 750, 1500, 3000, 6000, 6000, 6000]);
		expect(error?.message).toBe(`GET s3://runs-test/${KEY}: ConnectionClosed: closed on <url>, on each of 8 tries`);
		expect(error?.message).not.toContain("AKIASECRETKEY");
		expect(error?.message).not.toContain("deadbeef");
		expect(error?.message).not.toContain("https://");
		for (const line of lines) {
			expect(line).not.toContain("AKIASECRETKEY");
			expect(line).not.toContain("deadbeef");
			expect(line).toContain("<url>");
		}
	});
});

describe("retryingBucket on list()", () => {
	test("retries per page when listPage is available, without re-fetching earlier pages or duplicating objects", async () => {
		const { objects } = makeObjects(10);
		const pageChunks: BucketPage[] = [
			{ objects: objects.slice(0, 3), nextContinuationToken: "t1" },
			{ objects: objects.slice(3, 6), nextContinuationToken: "t2" },
			{ objects: objects.slice(6, 9), nextContinuationToken: "t3" },
			{ objects: objects.slice(9, 10), nextContinuationToken: undefined },
		];
		const tokenToIndex = new Map<string | undefined, number>([
			[undefined, 0],
			["t1", 1],
			["t2", 2],
			["t3", 3],
		]);
		const pageCalls = [0, 0, 0, 0];
		let resets = 0;
		const bucket: Bucket = {
			name: "s3://runs-paged",
			list: async () => {
				throw new Error("should use listPage");
			},
			listPage: async (_prefix, token) => {
				const idx = tokenToIndex.get(token) as number;
				pageCalls[idx] = (pageCalls[idx] ?? 0) + 1;
				if (idx === 2 && pageCalls[idx] === 1) throw CONNECTION_CLOSED;
				if (idx === 2 && pageCalls[idx] === 2) throw s3Error("SlowDown", "Please reduce your request rate.");
				return pageChunks[idx] as BucketPage;
			},
			reset: () => void resets++,
			get: async () => null,
		};
		const { sleeps, lines, options } = recorded();
		const retrying = retryingBucket(bucket, options);
		const listed = await retrying.list("runs/");
		expect(listed).toEqual(objects);
		// Pages 1, 2, and 4 were fetched once; only page 3 was retried twice.
		expect(pageCalls).toEqual([1, 1, 3, 1]);
		expect(resets).toBe(2);
		expect(retrying.retried()).toBe(2);
		expect(sleeps).toEqual([375, 750]);
		expect(lines).toEqual([
			"LIST s3://runs-paged/runs/ (page 3): ConnectionClosed: an unexpected error has occurred; try 2 of 8 in 375 ms",
			"LIST s3://runs-paged/runs/ (page 3): SlowDown: Please reduce your request rate.; try 3 of 8 in 750 ms",
		]);
	});

	test("retries list() cleanly for buckets without listPage, and fails immediately on AccessDenied", async () => {
		const { objects } = makeObjects(3);
		let calls = 0;
		const flaky: Bucket = {
			name: "s3://runs-unpaged",
			list: async () => {
				calls++;
				if (calls === 1) throw s3Error("UnknownError", NO_READABLE_ANSWER);
				return objects;
			},
			get: async () => null,
		};
		const { lines, options } = recorded();
		expect(await retryingBucket(flaky, options).list("runs/")).toEqual(objects);
		expect(calls).toBe(2);
		expect(lines).toEqual(["LIST s3://runs-unpaged/runs/: UnknownError: an unexpected error has occurred; try 2 of 8 in 375 ms"]);

		let deniedCalls = 0;
		const denied: Bucket = {
			name: "s3://runs-denied",
			list: async () => [],
			listPage: async () => {
				deniedCalls++;
				throw s3Error("AccessDenied", "Access Denied");
			},
			get: async () => null,
		};
		await expect(retryingBucket(denied, recorded().options).list("runs/")).rejects.toThrow(
			"LIST s3://runs-denied/runs/ (page 1): AccessDenied: Access Denied (not tried again: an answer about the request itself)",
		);
		expect(deniedCalls).toBe(1);
	});

	test("throws a clear error naming prefix and page when listPage retries are exhausted", async () => {
		const bucket: Bucket = {
			name: "s3://runs-paged",
			list: async () => [],
			listPage: async (_prefix, token) => {
				if (token === undefined) return { objects: [], nextContinuationToken: "page-2" };
				throw CONNECTION_CLOSED;
			},
			get: async () => null,
		};
		const { options } = recorded();
		await expect(retryingBucket(bucket, { ...options, tries: 3 }).list("runs/")).rejects.toThrow(
			"LIST s3://runs-paged/runs/ (page 2): ConnectionClosed: an unexpected error has occurred, on each of 3 tries",
		);
	});
});

describe("copyRuns bounded parallel fetching", () => {
	test("fetches up to concurrency objects in parallel, keeping added sorted regardless of completion order", async () => {
		const repository = makeRepository();
		const { objects, bodies } = makeObjects(24);
		let inFlight = 0;
		let peak = 0;
		const bucket: Bucket = {
			name: "s3://parallel",
			list: async (prefix) => (prefix === "runs/" ? objects : []),
			get: async (key) => {
				inFlight++;
				peak = Math.max(peak, inFlight);
				// Finish later keys faster than earlier keys to prove output ordering is independent of completion order.
				const index = Number(/run-(\d+)\.json$/.exec(key)?.[1] ?? 0);
				await Bun.sleep(Math.max(1, 25 - index));
				inFlight--;
				return bodies.get(key) ?? null;
			},
		};
		const result = await copyRuns(bucket, repository, { concurrency: 6 });
		expect(peak).toBe(6);
		expect(result.same).toBe(0);
		expect(result.added).toEqual(objects.map((o) => o.key));
		for (const object of objects) {
			expect(readFileSync(join(repository, object.key)).equals(bodies.get(object.key) as Uint8Array)).toBe(true);
		}
	});

	test("keeps CopyRefused problems deterministically sorted in key order and writes nothing on size/missing errors", async () => {
		const repository = makeRepository();
		const { objects, bodies } = makeObjects(12);
		const missing = new Set([objects[2]!.key, objects[9]!.key]);
		const truncated = new Set([objects[4]!.key, objects[7]!.key]);
		const bucket: Bucket = {
			name: "s3://problems",
			list: async (prefix) => (prefix === "runs/" ? objects : []),
			get: async (key) => {
				const index = Number(/run-(\d+)\.json$/.exec(key)?.[1] ?? 0);
				await Bun.sleep(15 - index);
				if (missing.has(key)) return null;
				const body = bodies.get(key) as Uint8Array;
				if (truncated.has(key)) return body.subarray(0, body.length - 1);
				return body;
			},
		};
		const refused = await copyRuns(bucket, repository, { concurrency: 4 }).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(CopyRefused);
		expect((refused as CopyRefused).problems).toEqual([
			`${objects[2]!.key}: listed, but gone when fetched`,
			`${objects[4]!.key}: fetched ${objects[4]!.size - 1} bytes, but the listing says ${objects[4]!.size}`,
			`${objects[7]!.key}: fetched ${objects[7]!.size - 1} bytes, but the listing says ${objects[7]!.size}`,
			`${objects[9]!.key}: listed, but gone when fetched`,
		]);
		expect(filesUnder(repository, "runs")).toEqual([]);
	});

	test("compares non-matching-ETag existing files in bounded parallel and keeps problems sorted without writing anything", async () => {
		const repository = makeRepository();
		const { objects, bodies } = makeObjects(10);
		const opaqueObjects = objects.map((object) => ({ ...object, etag: "e".repeat(32) }));
		await copyRuns(
			{
				name: "s3://seed",
				list: async (prefix) => (prefix === "runs/" ? objects : []),
				get: async (key) => bodies.get(key) ?? null,
			},
			repository,
		);
		// Corrupt two existing files with same size, and add one new object that must NOT be written.
		const extraKey = "runs/2026/12/10/run-9999.json";
		const extraBytes = new TextEncoder().encode('{"run":9999}\n');
		bodies.set(extraKey, extraBytes);
		for (const idx of [1, 7]) {
			const key = objects[idx]!.key;
			writeFileSync(join(repository, key), readFileSync(join(repository, key), "utf8").replace("run", "rUn"));
		}
		let inFlight = 0;
		let peak = 0;
		const kmsBucket: Bucket = {
			name: "s3://kms",
			list: async (prefix) => (prefix === "runs/" ? [...opaqueObjects, { key: extraKey, size: extraBytes.length, etag: "e".repeat(32) }] : []),
			get: async (key) => {
				inFlight++;
				peak = Math.max(peak, inFlight);
				const index = Number(/run-(\d+)\.json$/.exec(key)?.[1] ?? 0);
				await Bun.sleep(Math.max(1, 15 - (index % 10)));
				inFlight--;
				return bodies.get(key) ?? null;
			},
		};
		const refused = await copyRuns(kmsBucket, repository, { concurrency: 4 }).catch((error: unknown) => error);
		expect(peak).toBe(4);
		expect(refused).toBeInstanceOf(CopyRefused);
		expect((refused as CopyRefused).problems).toEqual([
			`${objects[1]!.key}: the repository's file differs from the bucket's`,
			`${objects[7]!.key}: the repository's file differs from the bucket's`,
		]);
		expect(existsSync(join(repository, extraKey))).toBe(false);
	});

	test("stops starting new fetches on a fatal error, waits for in-flight fetches to settle, and writes nothing to disk", async () => {
		const repository = makeRepository();
		const { objects, bodies } = makeObjects(40);
		const started: string[] = [];
		const pending = new Map<string, { resolve: (bytes: Uint8Array) => void; reject: (error: Error) => void }>();
		const bucket: Bucket = {
			name: "s3://fatal",
			list: async (prefix) => (prefix === "runs/" ? objects : []),
			get: (key) => {
				started.push(key);
				return new Promise((resolve, reject) => pending.set(key, { resolve, reject }));
			},
		};
		let settled = false;
		const run = copyRuns(bucket, repository, { concurrency: 4 }).then(
			() => null,
			(error: Error) => error,
		);
		void run.finally(() => {
			settled = true;
		});
		await Bun.sleep(0);
		expect(started).toEqual(objects.slice(0, 4).map((o) => o.key));
		// Reject one in-flight request with a fatal error.
		pending.get(objects[2]!.key)?.reject(new Error(`GET s3://fatal/${objects[2]!.key}: AccessDenied: Access Denied`));
		await Bun.sleep(0);
		// Must not settle while the other 3 requests are still in flight, and must not start any more.
		expect(settled).toBe(false);
		expect(started.length).toBe(4);
		for (const idx of [0, 1, 3]) pending.get(objects[idx]!.key)?.resolve(bodies.get(objects[idx]!.key) as Uint8Array);
		const error = await run;
		expect(error?.message).toContain("AccessDenied");
		expect(started.length).toBe(4);
		expect(filesUnder(repository, "runs")).toEqual([]);
	});
});

describe("Bun's S3Client + S3Bucket + retryingBucket against S3Standin and closing sockets", () => {
	const standin = new S3Standin();
	const READER = "AKIDCOPYRUNS";
	beforeAll(() => {
		standin.start();
		standin.pageSize = 3;
		standin.bucket("runs", { readers: [READER] });
		for (const part of ["runs", "boots"]) {
			for (const key of filesUnder(SAMPLES, part)) {
				standin.put("runs", key, readFileSync(join(SAMPLES, key)));
			}
		}
		// Add extra Run files so runs/ spans 4+ pages at pageSize=3.
		const extra = makeObjects(5, "runs/2026/12/10");
		for (const [key, bytes] of extra.bodies) standin.put("runs", key, bytes);
	});
	afterAll(() => standin.stop());

	test("recovers from transient 503/SlowDown faults on page 3 of listing and on GETs without re-fetching earlier pages", async () => {
		const repository = makeRepository();
		let runsListRequests = 0;
		const getSeen = new Map<string, number>();
		standin.fault = (request) => {
			if (request.method === "GET" && request.key === "") {
				runsListRequests++;
				// 13 runs objects at pageSize=3 -> 5 pages (requests 1, 2, 3, ...). Fail page 3 twice!
				if (runsListRequests === 3) return new Response(null, { status: 503 });
				if (runsListRequests === 4) return s3Answer(503, "SlowDown", "Please reduce your request rate.");
				return undefined;
			}
			if (request.method === "GET" && request.key.startsWith("runs/")) {
				const count = (getSeen.get(request.key) ?? 0) + 1;
				getSeen.set(request.key, count);
				if (count === 1) return new Response(null, { status: 503 });
				if (count === 2) return s3Answer(503, "SlowDown", "Please reduce your request rate.");
			}
			return undefined;
		};
		try {
			const s3 = new S3Bucket("runs", "us-east-2", {
				endpoint: standin.url,
				credentials: () => ({ accessKeyId: READER, secretAccessKey: "x" }),
			});
			const { lines, options } = recorded();
			const bucket = retryingBucket(s3, { ...options, sleep: async () => {} });
			const result = await copyRuns(bucket, repository, { concurrency: 6 });
			expect(result.added.length).toBe(14); // 8 sample runs + 5 extra runs + 1 sample boot
			expect(result.same).toBe(0);
			// 5 runs pages + 2 retries of page 3 + 1 boots page = 8 list calls total (proves pages 1 & 2 were NOT re-fetched).
			expect(runsListRequests).toBe(8);
			expect(lines.some((line) => line.startsWith("LIST s3://runs/runs/ (page 3): UnknownError: an unexpected error has occurred; try 2 of 8"))).toBe(true);
			expect(lines.some((line) => line.startsWith("LIST s3://runs/runs/ (page 3): SlowDown: Please reduce your request rate.; try 3 of 8"))).toBe(true);
			// Every copied file matches the standin byte for byte.
			for (const key of result.added) {
				const expected = standin.buckets.get("runs")?.objects.get(key)?.bytes as Uint8Array;
				expect(readFileSync(join(repository, key)).equals(expected)).toBe(true);
			}
		} finally {
			standin.fault = undefined;
		}
	});

	test("recovers from real ConnectionClosed on a socket closed before or mid-response", async () => {
		const KEY = "runs/2026/12/10/closed-socket.json";
		const BYTES = new TextEncoder().encode('{"closed":"recovered"}\n');
		let requests = 0;
		const server = Bun.listen<{ buffered: string }>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					socket.data = { buffered: "" };
				},
				data(socket, data) {
					socket.data.buffered += data.toString("latin1");
					if (!socket.data.buffered.includes("\r\n\r\n")) return;
					socket.data.buffered = "";
					requests++;
					if (requests <= 2) socket.end();
					else if (requests <= 4) socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${BYTES.length}\r\n\r\n${new TextDecoder().decode(BYTES.slice(0, 4))}`);
					else socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${BYTES.length}\r\n\r\n${new TextDecoder().decode(BYTES)}`);
				},
			},
		});
		try {
			const s3 = new S3Bucket("runs", "us-east-2", {
				endpoint: `http://127.0.0.1:${server.port}`,
				credentials: () => ({ accessKeyId: READER, secretAccessKey: "x" }),
			});
			const { lines, options } = recorded();
			const bucket = retryingBucket(s3, { ...options, sleep: async () => {} });
			expect(await bucket.get(KEY)).toEqual(BYTES);
			expect(requests).toBe(5);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line).toMatch(new RegExp(`^GET s3://runs/${KEY}: ConnectionClosed: an unexpected error has occurred; try \\d of 8 in \\d+ ms$`));
			}
		} finally {
			server.stop(true);
		}
	});

	test("scripts/copy-runs.ts --bucket CLI retries transient failures and fails immediately on AccessDenied", async () => {
		const repository = makeRepository();
		const seen = new Map<string, number>();
		standin.fault = (request) => {
			if (request.method !== "GET") return undefined;
			const tag = request.key === "" ? "LIST" : request.key;
			const count = (seen.get(tag) ?? 0) + 1;
			seen.set(tag, count);
			if (count === 1) return new Response(null, { status: 503 });
			return undefined;
		};
		const runCli = async (accessKeyId: string, repo: string): Promise<{ code: number; stdout: string; stderr: string }> => {
			const child = Bun.spawn(["bun", join(ROOT, "scripts", "copy-runs.ts"), "--bucket", "runs", repo], {
				cwd: ROOT,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					PATH: process.env.PATH ?? "",
					HOME: process.env.HOME ?? "",
					TMPDIR: tmpdir(),
					S3_ENDPOINT: standin.url,
					AWS_ACCESS_KEY_ID: accessKeyId,
					AWS_SECRET_ACCESS_KEY: "x",
				},
			});
			const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
			return { code, stdout, stderr };
		};
		try {
			const ok = await runCli(READER, repository);
			expect(ok.code).toBe(0);
			expect(ok.stdout).toContain("14 added, 0 already held and the same, from s3://runs");
			expect(ok.stdout).toContain("requests to s3://runs made again after a failure that may pass:");
			expect(ok.stderr).toContain("UnknownError: an unexpected error has occurred; try 2 of 8");

			standin.fault = undefined;
			const before = standin.requests.length;
			const denied = await runCli("AKIDWRONG", makeRepository());
			expect(denied.code).toBe(1);
			expect(denied.stderr).toContain("LIST s3://runs/runs/ (page 1): AccessDenied: Access Denied (not tried again: an answer about the request itself)");
			expect(denied.stderr).not.toContain("try 2 of 8");
			expect(standin.requests.slice(before).length).toBe(1);
		} finally {
			standin.fault = undefined;
		}
	});
});
