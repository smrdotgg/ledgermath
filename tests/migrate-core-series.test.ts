/**
 * scripts/migrate-core-series.ts: the one-off emptying of the API bucket's v1/
 * for layout 3 (ADR-0038), against the S3 stand-in. It deletes only with
 * --apply; it refuses, deleting nothing, a bucket holding any key outside
 * v1/ (the Runs bucket's runs/, boots/ and blobs/ above all) and a bucket
 * whose table of contents already gives layout 3; its deletes are signed and
 * counted; it says what follows.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DELETES_AT_ONCE, INDEX_KEY, INVALIDATED_PATHS, KEYS_NAMED, layoutOf, main, migrate, nextSteps, Refused, S3MigrationStore } from "../scripts/migrate-core-series";
import { type StandinBucket, S3Standin } from "./s3-standin";

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "..");
const BUCKET = "ledgermath-production-runs-apibucket-abcdefgh";
const KEY_ID = "AKIAMIGRATE";
const SECRET = "migrate-secret";

/** A tree of layout 2 as the API bucket held it: the table of contents, the list, a Series file and its months, the schemas, a price file. */
function layout2Tree(bucket: string, standin: S3Standin, layout: number | null = 2, series = 3): void {
	standin.put(bucket, INDEX_KEY, JSON.stringify({ schema: "ledgermath.api.index/1", ...(layout === null ? {} : { layout }) }), "application/json");
	standin.put(bucket, "v1/series.json", "{}", "application/json");
	for (let i = 0; i < series; i++) {
		const id = `0cacb5fd6f${String(i).padStart(2, "0")}`;
		standin.put(bucket, `v1/series/${id}.json`, "{}", "application/json");
		standin.put(bucket, `v1/series/${id}/2026-11.json`, "{}", "application/json");
		standin.put(bucket, `v1/series/${id}/2026-12.json`, "{}", "application/json");
	}
	standin.put(bucket, "v1/benchmarks/memory_read.json", "{}", "application/json");
	standin.put(bucket, "v1/schemas/series.schema.json", "{}", "application/json");
	standin.put(bucket, "v1/prices/2026-11-26.json", "{}", "application/json");
}

let standin: S3Standin;
let bucket: StandinBucket;
const store = (): S3MigrationStore => new S3MigrationStore(BUCKET, "us-east-2", { endpoint: standin.url, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "token" }) });

beforeEach(() => {
	standin = new S3Standin();
	bucket = standin.bucket(BUCKET, { writers: [KEY_ID] });
	standin.secrets.set(KEY_ID, SECRET);
	standin.start();
});
afterEach(() => standin.stop());

describe("the migration of the API bucket to layout 3", () => {
	test("a dry run, the default, lists what it would delete and deletes nothing", async () => {
		layout2Tree(BUCKET, standin);
		const before = [...bucket.objects.keys()].sort();
		const lines: string[] = [];
		const result = await migrate(store(), { apply: false, log: (line) => lines.push(line) });
		expect([result.applied, result.deleted, result.layout, result.found]).toEqual([false, 0, 2, before]);
		expect([...bucket.objects.keys()].sort()).toEqual(before);
		expect(standin.requests.filter((request) => request.method === "DELETE")).toEqual([]);
		expect(lines.at(-1)).toContain(`dry run: would delete ${before.length} objects under v1/`);
		expect(lines.at(-1)).toContain("nothing was deleted. Add --apply to delete them.");
	});

	test("applied: every key under v1/ is deleted, each by one signed DELETE, counted, and v1/ is left empty", async () => {
		layout2Tree(BUCKET, standin, 2, 12);
		const before = [...bucket.objects.keys()].sort();
		standin.latencyMs = 5;
		const result = await migrate(store(), { apply: true });
		expect([result.applied, result.deleted, result.found.length]).toEqual([true, before.length, before.length]);
		expect(bucket.objects.size).toBe(0);
		const deletes = standin.requests.filter((request) => request.method === "DELETE");
		expect(deletes.map((request) => request.key).sort()).toEqual(before);
		// Each by the writer's key, its signature checked by the stand-in (a wrong one is refused 403); never more than DELETES_AT_ONCE at once.
		expect(new Set(deletes.map((request) => request.keyId))).toEqual(new Set([KEY_ID]));
		expect(standin.peakInFlight).toBeLessThanOrEqual(DELETES_AT_ONCE);
	});

	test("refuses, deleting nothing, a bucket that holds any key outside v1/: the Runs bucket's runs/, boots/ and blobs/, or anything else", async () => {
		for (const outside of ["runs/2026/11/30/01a2.json", "boots/2026/11/30/b.json", "blobs/sha256/abc", "index.html", "v2/index.json", "v1"]) {
			bucket.objects.clear();
			standin.requests.length = 0;
			layout2Tree(BUCKET, standin);
			standin.put(BUCKET, outside, "x");
			const before = [...bucket.objects.keys()].sort();
			for (const apply of [false, true]) {
				const refused = await migrate(store(), { apply }).catch((error: unknown) => error);
				expect(refused).toBeInstanceOf(Refused);
				expect([outside, (refused as Refused).keys]).toEqual([outside, [outside]]);
				expect((refused as Refused).message).toContain("it is not the API bucket, which holds v1/ and nothing else, and nothing was deleted");
			}
			expect([outside, [...bucket.objects.keys()].sort()]).toEqual([outside, before]);
			expect(standin.requests.filter((request) => request.method === "DELETE")).toEqual([]);
		}
	});

	test("refuses the Runs bucket, a bucket of Runs and no tree: nothing is deleted, and it says how many keys it would not touch", async () => {
		for (let i = 0; i < KEYS_NAMED + 5; i++) standin.put(BUCKET, `runs/2026/11/30/run-${String(i).padStart(3, "0")}.json`, "{}");
		standin.put(BUCKET, "blobs/sha256/0060de111e13e07b23bdcc90d41f07e9bc200c747bd45d8f6dc1c7098a3fa2a4", "x");
		const refused = (await migrate(store(), { apply: true }).catch((error: unknown) => error)) as Refused;
		expect(refused).toBeInstanceOf(Refused);
		expect(refused.message).toContain(`holds ${KEYS_NAMED + 6} keys outside v1/`);
		expect(refused.message).toContain(", and 6 more)");
		expect(bucket.objects.size).toBe(KEYS_NAMED + 6);
	});

	test("refuses a bucket whose table of contents already gives layout 3 or later: the new tree is published, and nothing is deleted", async () => {
		for (const layout of [3, 4]) {
			bucket.objects.clear();
			layout2Tree(BUCKET, standin, layout);
			const refused = (await migrate(store(), { apply: true }).catch((error: unknown) => error)) as Refused;
			expect(refused).toBeInstanceOf(Refused);
			expect(refused.message).toContain(`v1/index.json gives layout ${layout}: the bucket already holds a tree of layout 3 or later`);
			expect(bucket.objects.size).toBeGreaterThan(0);
		}
		// A tree written before layout was numbered, one whose table of contents is no JSON, one with none at all, and an empty bucket: migrated.
		for (const setUp of [() => layout2Tree(BUCKET, standin, null), () => (layout2Tree(BUCKET, standin), standin.put(BUCKET, INDEX_KEY, "not JSON")), () => (layout2Tree(BUCKET, standin), bucket.objects.delete(INDEX_KEY)), () => {}]) {
			bucket.objects.clear();
			setUp();
			const count = bucket.objects.size;
			const result = await migrate(store(), { apply: true });
			expect([result.deleted, bucket.objects.size]).toEqual([count, 0]);
		}
		expect(layoutOf(new TextEncoder().encode('{"layout":2}'))).toBe(2);
		expect(layoutOf(new TextEncoder().encode('{"layout":"3"}'))).toBeNull();
	});

	test("a delete S3 refuses stops it, once every delete started has ended, naming the key; run again, it deletes what is left", async () => {
		layout2Tree(BUCKET, standin);
		const total = bucket.objects.size;
		standin.fault = (request) => (request.method === "DELETE" && request.key === "v1/series.json" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : undefined);
		const stopped = (await migrate(store(), { apply: true }).catch((error: unknown) => error)) as Error;
		expect(stopped).toBeInstanceOf(Error);
		expect(stopped).not.toBeInstanceOf(Refused);
		expect(stopped.message).toContain("1 delete failed and 1 key remain under v1/ (v1/series.json)");
		expect(stopped.message).toContain("DELETE s3://ledgermath-production-runs-apibucket-abcdefgh/v1/series.json answered 403, AccessDenied");
		expect([...bucket.objects.keys()]).toEqual(["v1/series.json"]);
		standin.fault = undefined;
		const again = await migrate(store(), { apply: true });
		expect([again.deleted, bucket.objects.size, total]).toEqual([1, 0, total]);
	});

	test("a DELETE signed with another secret is refused by the stand-in, as S3 refuses it: the signature is checked", async () => {
		layout2Tree(BUCKET, standin);
		const wrong = new S3MigrationStore(BUCKET, "us-east-2", { endpoint: standin.url, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: "another secret" }) });
		const stopped = (await migrate(wrong, { apply: true }).catch((error: unknown) => error)) as Error;
		expect(stopped.message).toContain("answered 403, SignatureDoesNotMatch");
		expect(bucket.objects.size).toBeGreaterThan(0);
	});
});

describe("the command line", () => {
	/** Runs the script as a process against the stand-in, with the writer's keys in its environment; awaited, so the stand-in, in this process, answers it. */
	const run = async (args: string[], env: Record<string, string> = {}) => {
		const summary = join(mkdtempSync(join(tmpdir(), "migrate-summary-")), "summary.md");
		const child = Bun.spawn(["bun", join(ROOT, "scripts", "migrate-core-series.ts"), ...args], {
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET, AWS_SESSION_TOKEN: "token", GITHUB_STEP_SUMMARY: summary, ...env },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		let written = "";
		try {
			written = readFileSync(summary, "utf8");
		} catch {}
		return { code, stdout, stderr, summary: written };
	};

	test("without --apply, deletes nothing and exits 0; with it, empties v1/ and says what follows: the new baseline, the invalidation, the layout to confirm", async () => {
		layout2Tree(BUCKET, standin);
		const count = bucket.objects.size;
		const dry = await run(["--bucket", BUCKET, "--endpoint", standin.url]);
		expect([dry.code, bucket.objects.size]).toEqual([0, count]);
		expect(dry.stdout).toContain(`dry run: would delete ${count} objects under v1/`);
		const applied = await run(["--bucket", BUCKET, "--endpoint", standin.url, "--apply"]);
		expect([applied.code, bucket.objects.size]).toEqual([0, 0]);
		expect(applied.stdout).toContain(`deleted ${count} of ${count} objects under v1/; 0 remain`);
		expect(applied.stdout).toContain("gh workflow run runs.yml --ref main -f new_baseline=true");
		expect(applied.stdout).toContain("aws cloudfront create-invalidation --distribution-id <DISTRIBUTION_ID> --paths '/v1/*'");
		expect(applied.stdout).toContain("curl -s https://api.ledgermath.com/v1/index.json | jq .layout     # 3");
		expect(applied.stdout).toContain("the Runs repository (smrdotgg/ledgermath-runs) and the Runs bucket (runs/, boots/, blobs/) need nothing");
		expect(applied.summary).toContain("The API bucket's migration to layout 3");
	});

	test("refused: exits 1, deletes nothing, and says why, in its error and the step's summary", async () => {
		layout2Tree(BUCKET, standin);
		standin.put(BUCKET, "runs/2026/11/30/x.json", "{}");
		const count = bucket.objects.size;
		const refused = await run(["--bucket", BUCKET, "--endpoint", standin.url, "--apply"]);
		expect([refused.code, bucket.objects.size]).toEqual([1, count]);
		expect(refused.stderr).toContain("refused: s3://ledgermath-production-runs-apibucket-abcdefgh holds 1 key outside v1/ (runs/2026/11/30/x.json)");
		expect(refused.summary).toContain("**Refused:**");
	});

	test("a bad command line exits 2 and touches no bucket: no bucket, an unknown option, a distribution that is no id", async () => {
		layout2Tree(BUCKET, standin);
		for (const args of [[], ["--apply"], ["--bucket", BUCKET, "--force"], ["--bucket", BUCKET, "--cloudfront-distribution", "e1x;rm"], ["--bucket", BUCKET, "extra"]]) {
			const done = await run([...args, "--endpoint", standin.url]);
			expect([args, done.code]).toEqual([args, 2]);
			expect(done.stderr).toContain("usage: bun scripts/migrate-core-series.ts --bucket NAME");
		}
		expect(standin.requests).toEqual([]);
	});

	test("with --cloudfront-distribution and --apply, invalidates /v1/* once v1/ is empty; never in a dry run, never when refused", async () => {
		const calls: Array<{ distribution: string; paths: readonly string[]; left: number }> = [];
		const invalidate = async (distribution: string, paths: readonly string[]) => {
			calls.push({ distribution, paths, left: bucket.objects.size });
			return "I2J0EXAMPLE";
		};
		const dependencies = { store: () => store(), invalidate };
		layout2Tree(BUCKET, standin);
		expect(await main(["--bucket", BUCKET, "--cloudfront-distribution", "E1EXAMPLE"], dependencies)).toBe(0);
		expect(calls).toEqual([]);
		expect(await main(["--bucket", BUCKET, "--cloudfront-distribution", "E1EXAMPLE", "--apply"], dependencies)).toBe(0);
		expect(calls).toEqual([{ distribution: "E1EXAMPLE", paths: INVALIDATED_PATHS, left: 0 }]);
		layout2Tree(BUCKET, standin, 3);
		expect(await main(["--bucket", BUCKET, "--cloudfront-distribution", "E1EXAMPLE", "--apply"], dependencies)).toBe(1);
		expect(calls.length).toBe(1);
		expect(nextSteps(BUCKET, "E1EXAMPLE")).toContain("       aws cloudfront create-invalidation --distribution-id E1EXAMPLE --paths '/v1/*'");
	});

	test("an invalidation that fails after v1/ is emptied exits 1, and still says the bucket is empty and how to publish layout 3", async () => {
		const out: string[] = [];
		const err: string[] = [];
		const [log, error] = [console.log, console.error];
		console.log = (line: unknown) => void out.push(String(line));
		console.error = (line: unknown) => void err.push(String(line));
		layout2Tree(BUCKET, standin);
		let code: number;
		try {
			code = await main(["--bucket", BUCKET, "--cloudfront-distribution", "E1EXAMPLE", "--apply"], {
				store: () => store(),
				invalidate: async () => {
					throw new Error("AccessDenied: not authorized to perform cloudfront:CreateInvalidation");
				},
			});
		} finally {
			console.log = log;
			console.error = error;
		}
		expect([code, bucket.objects.size]).toEqual([1, 0]);
		expect(err.join("\n")).toContain(
			`the invalidation of CloudFront distribution E1EXAMPLE failed: AccessDenied: not authorized to perform cloudfront:CreateInvalidation. v1/ of ${BUCKET} is already empty, so publish layout 3 now (step 2 below)`,
		);
		expect(out).toContain("       gh workflow run runs.yml --ref main -f new_baseline=true");
		expect(out).toContain(`  2. v1/ of ${BUCKET} is empty; publish layout 3 as a new baseline, which redeploys ledgermath.com when it succeeds:`);
		expect(out).toContain("       aws cloudfront create-invalidation --distribution-id E1EXAMPLE --paths '/v1/*'");
	});
});
