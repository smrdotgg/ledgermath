// deploy/upload-aws.ts against a stand-in for S3 (tests/s3-standin.ts) and one
// for CloudFront's CreateInvalidation, both on a local port: what a built site
// is staged as, the headers each object carries, the order it is written in,
// that only what changed is written, the hashed files kept for their days, a
// preview's prefix kept to itself, a stopped upload, and the command end to end.
// Run with `bun test` inside site/.

import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { PREVIEW_REQUEST_FUNCTION_CODE, SITE_REQUEST_FUNCTION_CODE } from "../../infra/site/site-functions";
import { IMMUTABLE_CACHE_CONTROL, PAGE_CACHE_CONTROL, PREVIEW_ASSET_CACHE_CONTROL, PREVIEW_EXPIRY_DAYS, PREVIEW_PAGE_CACHE_CONTROL } from "../../infra/site/site-hosting";
import { S3Standin } from "../../tests/s3-standin";
import { WINDOW_PACK, windowPackFile } from "../scripts/window-packs";
import {
	cacheControlOf,
	CloudFrontInvalidator,
	contentTypeOf,
	HASHED_ASSET,
	inParallel,
	type Invalidator,
	MARKDOWN_TYPE,
	MissingMarkdown,
	phaseOf,
	S3SiteStore,
	stageSite,
	UploadStopped,
	uploadSite,
} from "./upload-aws";

setDefaultTimeout(30_000);

const KEY_ID = "AKIASITEDEPLOYEXAMPL";
const SECRET = "site-deploy-secret";
const BUCKET = "ledgermath-production-site-sitebucketbucket-abcdefgh";
const DAY = 86_400_000;
const START = new Date("2026-12-01T00:00:00Z");

const scratch = mkdtempSync(join(tmpdir(), "upload-aws-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let made = 0;

/** A built site of FILES (path → text) in a fresh directory. */
function site(files: Record<string, string>): string {
	const dir = join(scratch, `${made++}-site`);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}

const BASE: Record<string, string> = {
	"index.html": "<!doctype html><title>Home</title><script src=/assets/index-AbCdEf12.js></script>",
	"assets/index-AbCdEf12.js": "console.log(1)",
	"assets/index-Zz9_-xYw.css": "body{}",
	"assets/Geist-0123456789ab.woff2": "font",
	"docs/index.html": "<!doctype html><title>Docs</title>",
	"docs/index.md": "# Docs",
	"docs/glossary/index.html": "<!doctype html><title>Glossary</title>",
	"docs/glossary.md": "# Glossary",
	"docs/for-agents.md": "# For agents only",
	"machines/c6i.8xlarge/index.html": "<!doctype html><title>c6i.8xlarge</title>",
	"runs/index.html": "<!doctype html><title>Run</title>",
	"llms.txt": "# LedgerMath",
	"favicon.svg": "<svg/>",
	".ledgermath-site-build": "mark",
};

let standin: S3Standin;
let clock: Date;
beforeEach(() => {
	standin = new S3Standin();
	standin.bucket(BUCKET, { writers: [KEY_ID] });
	standin.secrets.set(KEY_ID, SECRET);
	clock = START;
	standin.now = () => clock;
	standin.start();
});
afterEach(() => standin.stop());

function store(): S3SiteStore {
	return new S3SiteStore(BUCKET, "us-east-2", { endpoint: standin.url, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: "token" }), now: () => clock });
}

function objects(): Map<string, { contentType: string; cacheControl?: string; metadata?: Record<string, string>; writes: number; bytes: Uint8Array }> {
	return standin.buckets.get(BUCKET)?.objects as never;
}

class Recorded implements Invalidator {
	readonly calls: string[][] = [];
	async invalidate(paths: string[]): Promise<string> {
		this.calls.push(paths);
		return `I${this.calls.length}`;
	}
}

describe("what a built site is staged as", () => {
	test("HASHED_ASSET takes every file of assets/ named for its content, the drawers pack, the window packs and the social-share image among them, and nothing else; each is immutable for a year, and written before the pages", () => {
		expect(IMMUTABLE_CACHE_CONTROL).toBe("public, max-age=31536000, immutable");
		const hashed = new RegExp(HASHED_ASSET);
		for (const path of [`/${windowPackFile("365d", "home", "{}")}`, `/${windowPackFile("all", "op-hash_sha256", "[]")}`, "/assets/drawers-0123456789ab.json", "/assets/app-BrRYM0eU.js", "/assets/docs-api-series-list-Cp_3-g9G.js", "/assets/docs-benchmarks-disk_read_io_uring--ZTWrLnR.js", "/assets/GeistMono-Variable-BoRIzn25.woff2", "/assets/app-Dk3s9_aZ.css", "/assets/og-0123456789.png"]) {
			expect([path, hashed.test(path)]).toEqual([path, true]);
			expect([path, cacheControlOf(path.slice(1))]).toEqual([path, IMMUTABLE_CACHE_CONTROL]);
			expect([path, phaseOf(path.slice(1))]).toEqual([path, 0]);
		}
		// A window pack's name, as the build makes it, is one the check finds it by (scripts/check-output.ts).
		for (const file of [windowPackFile("365d", "home", "{}"), windowPackFile("all", "op-hash_sha256", "[]")]) expect([...`"/${file}"`.matchAll(WINDOW_PACK)].map((m) => m[1])).toEqual([file]);
		for (const path of ["/", "/index.html", "/llms.txt", "/assets/app.js", "/assets/drawers.json", "/assets/drawers-abc.json", "/third-party-notices.txt", "/docs/glossary.md", "/assets/sub/app-BrRYM0eU.js", "/x/assets/app-BrRYM0eU.js", "/og.png", "/assets/og.png", "/assets/og-0123.png"]) {
			expect([path, hashed.test(path)]).toEqual([path, false]);
		}
	});

	test("Content-Type, Cache-Control and phase by key", () => {
		expect(contentTypeOf("index.html")).toBe("text/html; charset=utf-8");
		expect(contentTypeOf("docs/glossary.md")).toBe(MARKDOWN_TYPE);
		expect(contentTypeOf("assets/x-AbCdEf12.js")).toBe("text/javascript; charset=utf-8");
		expect(contentTypeOf("assets/Geist-0123456789ab.woff2")).toBe("font/woff2");
		expect(contentTypeOf("site.webmanifest")).toBe("application/manifest+json");
		expect(contentTypeOf("favicon.ico")).toBe("image/x-icon");
		expect(contentTypeOf("README")).toBe("application/octet-stream");
		expect(contentTypeOf("machines/c6i.8xlarge/index.html")).toBe("text/html; charset=utf-8");

		expect(cacheControlOf("assets/index-AbCdEf12.js")).toBe(IMMUTABLE_CACHE_CONTROL);
		expect(cacheControlOf("assets/Geist-0123456789ab.woff2")).toBe(IMMUTABLE_CACHE_CONTROL);
		expect(cacheControlOf("assets/logo.svg")).toBe(PAGE_CACHE_CONTROL);
		expect(cacheControlOf("assets/short-abc.js")).toBe(PAGE_CACHE_CONTROL);
		expect(cacheControlOf("index.html")).toBe(PAGE_CACHE_CONTROL);
		expect(cacheControlOf("llms.txt")).toBe(PAGE_CACHE_CONTROL);

		expect(phaseOf("assets/logo.svg")).toBe(0);
		expect(phaseOf("llms.txt")).toBe(1);
		expect(phaseOf("404.html")).toBe(1);
		expect(phaseOf("docs/glossary/index.md")).toBe(1);
		expect(phaseOf("index.html")).toBe(2);
	});

	test("robots.txt, sitemap.xml and the icons: each under its own name, with its own Content-Type, revalidated, written before the pages", () => {
		const files = {
			...BASE,
			"robots.txt": "User-agent: *\nAllow: /\n",
			"sitemap.xml": '<?xml version="1.0" encoding="UTF-8"?>\n',
			"favicon.png": "png",
			"apple-touch-icon.png": "png",
			"favicon.ico": "ico",
		};
		const byKey = new Map(stageSite(site(files)).map((file) => [file.key, file]));
		const wanted: Record<string, string> = {
			"robots.txt": "text/plain; charset=utf-8",
			"sitemap.xml": "application/xml; charset=utf-8",
			"favicon.svg": "image/svg+xml; charset=utf-8",
			"favicon.png": "image/png",
			"apple-touch-icon.png": "image/png",
			"favicon.ico": "image/x-icon",
		};
		for (const [key, type] of Object.entries(wanted)) {
			const file = byKey.get(key);
			expect([key, file?.contentType, file?.cacheControl, file?.phase, file?.staged]).toEqual([key, type, PAGE_CACHE_CONTROL, 1, undefined]);
			expect([key, contentTypeOf(key), cacheControlOf(key, true)]).toEqual([key, type, PREVIEW_PAGE_CACHE_CONTROL]);
		}
	});

	test("every file but the build's mark, a 404 page, docs Markdown at <page>/index.md, an agents-only page at its address", () => {
		const staged = stageSite(site(BASE));
		const byKey = new Map(staged.map((file) => [file.key, file]));
		expect(byKey.has(".ledgermath-site-build")).toBe(false);
		expect(byKey.get("404.html")?.contentType).toBe("text/html; charset=utf-8");
		expect(new TextDecoder().decode(byKey.get("404.html")?.bytes)).toContain("Not found");
		// docs/index.md is already where the request function looks.
		expect(byKey.get("docs/index.md")?.staged).toBeUndefined();
		const glossary = byKey.get("docs/glossary/index.md");
		expect(new TextDecoder().decode(glossary?.bytes)).toBe("# Glossary");
		expect(glossary?.contentType).toBe(MARKDOWN_TYPE);
		expect(byKey.has("docs/glossary.md")).toBe(true);
		for (const key of ["docs/for-agents.md", "docs/for-agents/index.md", "docs/for-agents/index.html"]) {
			expect(byKey.get(key)?.contentType).toBe(MARKDOWN_TYPE);
			expect(new TextDecoder().decode(byKey.get(key)?.bytes)).toBe("# For agents only");
		}
		expect(byKey.get("docs/for-agents/index.html")?.phase).toBe(2);
		// Sorted by phase, then key.
		const phases = staged.map((file) => file.phase);
		expect(phases).toEqual([...phases].sort());
		for (const file of staged) expect(file.sha256).toBe(createHash("sha256").update(file.bytes).digest("hex"));
	});

	test("a build's own 404.html is kept", () => {
		const staged = stageSite(site({ ...BASE, "404.html": "<!doctype html>ours" }));
		expect(new TextDecoder().decode(staged.find((file) => file.key === "404.html")?.bytes)).toBe("<!doctype html>ours");
	});

	test("an agents-only page written as <page>/index.md gets its address's index.html", () => {
		const staged = new Map(stageSite(site({ ...BASE, "docs/raw/index.md": "# Raw" })).map((file) => [file.key, file]));
		expect(staged.get("docs/raw/index.html")?.contentType).toBe(MARKDOWN_TYPE);
		expect(staged.has("docs/raw.md")).toBe(false);
	});

	test("a documentation page with no Markdown stops the upload before anything is written", () => {
		const dir = site({ ...BASE, "docs/orphan/index.html": "<!doctype html>" });
		expect(() => stageSite(dir)).toThrow(MissingMarkdown);
		expect(() => stageSite(dir)).toThrow("docs/orphan/index.html");
	});

	test("every page's address, as a browser and as an agent asks for it, reaches through the request function a key staged with the type it wants", () => {
		const staged = stageSite(site(BASE));
		const types = new Map(staged.map((file) => [file.key, file.contentType]));
		const handler = (code: string) => new Function(`${code}\nreturn handler;`)() as (event: unknown) => { uri?: string; statusCode?: number };
		const functions = { "ledgermath.com": [handler(SITE_REQUEST_FUNCTION_CODE), ""], "pr-42.preview.ledgermath.com": [handler(PREVIEW_REQUEST_FUNCTION_CODE), "pr-42/"] } as const;
		const browser = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
		const reached = (host: keyof typeof functions, uri: string, accept: string) => {
			const [request, prefix] = functions[host];
			const answer = request({ version: "1.0", context: { eventType: "viewer-request" }, viewer: { ip: "192.0.2.1" }, request: { method: "GET", uri, querystring: {}, headers: { host: { value: host }, accept: { value: accept } }, cookies: {} } });
			return answer.statusCode === undefined && answer.uri?.startsWith(`/${prefix}`) ? types.get(answer.uri.slice(1 + prefix.length)) : `answered ${answer.statusCode}`;
		};
		let asked = 0;
		for (const file of staged.filter((each) => each.key.endsWith("index.html"))) {
			const address = `/${file.key.slice(0, -"index.html".length)}`;
			for (const host of Object.keys(functions) as Array<keyof typeof functions>) {
				for (const uri of new Set([address, address === "/" ? "/" : address.slice(0, -1)])) {
					expect(`${uri} ${reached(host, uri, browser)}`).toBe(`${uri} ${file.contentType}`);
					if (uri.startsWith("/docs")) expect(`${uri} ${reached(host, uri, "text/markdown")}`).toBe(`${uri} ${MARKDOWN_TYPE}`);
					asked++;
				}
			}
		}
		expect(reached("ledgermath.com", "/runs/01a23888-9a92-7b99-89f3-1daeb662c2e5", browser)).toBe("text/html; charset=utf-8");
		expect(reached("ledgermath.com", "/docs/for-agents", browser)).toBe(MARKDOWN_TYPE);
		expect(asked).toBeGreaterThan(20);
	});

	test("no index.html: not a built site", () => {
		expect(() => stageSite(site({ "llms.txt": "x" }))).toThrow("build the site first");
	});
});

describe("the upload", () => {
	test("each object with its headers and checksum, phases in order, one invalidation", async () => {
		const files = stageSite(site(BASE));
		const invalidator = new Recorded();
		const report = await uploadSite(store(), files, { invalidator, now: clock });
		const held = objects();
		expect([...held.keys()].sort()).toEqual(files.map((file) => file.key).sort());
		for (const file of files) {
			const object = held.get(file.key);
			expect(object?.contentType).toBe(file.contentType);
			expect(object?.cacheControl).toBe(file.cacheControl);
			expect(object?.metadata?.["x-amz-meta-sha256"]).toBe(file.sha256);
		}
		// Every PUT of a phase before any of the next.
		const puts = standin.requests.filter((request) => request.method === "PUT").map((request) => phaseOf(request.key));
		expect(puts).toEqual([...puts].sort());
		expect(report.phases.map((phase) => phase.written.length)).toEqual([0, 1, 2].map((phase) => files.filter((file) => file.phase === phase).length));
		expect(invalidator.calls).toEqual([["/*"]]);
		expect(report.invalidation).toBe("I1");
	});

	test("the same site again writes nothing and deletes nothing, and still makes its one invalidation", async () => {
		const files = stageSite(site(BASE));
		await uploadSite(store(), files, { now: clock });
		standin.requests.length = 0;
		const invalidator = new Recorded();
		const report = await uploadSite(store(), files, { invalidator, now: clock });
		expect(standin.requests.filter((request) => request.method !== "GET" && request.method !== "HEAD")).toEqual([]);
		expect(report.phases.every((phase) => phase.written.length === 0)).toBe(true);
		expect(report.deleted).toEqual([]);
		expect(invalidator.calls).toEqual([["/*"]]);
		expect(report.invalidation).toBe("I1");
	});

	test("an upload whose invalidation failed is finished by the next, which writes nothing and invalidates", async () => {
		const files = stageSite(site(BASE));
		let attempts = 0;
		const flaky: Invalidator = {
			invalidate: async () => {
				attempts++;
				if (attempts === 1) throw new Error("CreateInvalidation E1ABCDEF2GHIJK answered 503");
				return "I2";
			},
		};
		await expect(uploadSite(store(), files, { now: clock, invalidator: flaky })).rejects.toThrow("answered 503");
		// Every object was written; the edges still hold the old pages until an invalidation.
		expect(objects().size).toBe(files.length);
		const retry = await uploadSite(store(), files, { now: clock, invalidator: flaky });
		expect(retry.phases.every((phase) => phase.written.length === 0)).toBe(true);
		expect(retry.invalidation).toBe("I2");
		expect(attempts).toBe(2);
	});

	test("a changed page or changed headers are written again, and nothing else", async () => {
		await uploadSite(store(), stageSite(site(BASE)), { now: clock });
		const before = new Map([...objects()].map(([key, object]) => [key, object.writes]));
		const held = objects().get("llms.txt");
		if (held) held.cacheControl = "max-age=1";
		const report = await uploadSite(store(), stageSite(site({ ...BASE, "index.html": "<!doctype html>changed" })), { now: clock });
		expect(report.reasons.get("index.html")).toBe("changed");
		expect(report.reasons.get("llms.txt")).toBe("headers changed");
		for (const [key, object] of objects()) expect(object.writes).toBe((before.get(key) ?? 0) + (key === "index.html" || key === "llms.txt" ? 1 : 0));
	});

	test("what left the build: pages at once, hashed files marked and kept for their days", async () => {
		await uploadSite(store(), stageSite(site({ ...BASE, "old/index.html": "<!doctype html>old", "assets/old-OldHash1.js": "old()" })), { now: clock });
		const files = stageSite(site(BASE));
		const first = await uploadSite(store(), files, { now: clock, invalidator: new Recorded() });
		expect(first.deleted).toEqual(["old/index.html"]);
		expect(first.marked).toEqual(["assets/old-OldHash1.js"]);
		const mark = objects().get("assets/old-OldHash1.js")?.metadata?.["x-amz-meta-stale-since"];
		expect(mark).toBe(START.toISOString());
		// Its headers and bytes are what they were.
		expect(objects().get("assets/old-OldHash1.js")?.cacheControl).toBe(IMMUTABLE_CACHE_CONTROL);

		clock = new Date(START.getTime() + 6 * DAY);
		const kept = await uploadSite(store(), files, { now: clock, invalidator: new Recorded() });
		expect(kept.retained).toEqual(["assets/old-OldHash1.js"]);
		expect(kept.deleted).toEqual([]);
		expect(kept.invalidation).toBe("I1");

		clock = new Date(START.getTime() + 7 * DAY);
		const gone = await uploadSite(store(), files, { now: clock, invalidator: new Recorded() });
		expect(gone.deleted).toEqual(["assets/old-OldHash1.js"]);
		expect(objects().has("assets/old-OldHash1.js")).toBe(false);
		expect(gone.invalidation).toBe("I1");
	});

	test("a hashed file back in the build loses its mark", async () => {
		const withOld = { ...BASE, "assets/old-OldHash1.js": "old()" };
		await uploadSite(store(), stageSite(site(withOld)), { now: clock });
		await uploadSite(store(), stageSite(site(BASE)), { now: clock });
		const report = await uploadSite(store(), stageSite(site(withOld)), { now: clock });
		expect(report.reasons.get("assets/old-OldHash1.js")).toBe("back in the build");
		expect(objects().get("assets/old-OldHash1.js")?.metadata?.["x-amz-meta-stale-since"]).toBeUndefined();
	});

	test("--retain-assets-days 0 deletes a hashed file the upload after it was marked", async () => {
		await uploadSite(store(), stageSite(site({ ...BASE, "assets/old-OldHash1.js": "old()" })), { now: clock });
		const files = stageSite(site(BASE));
		expect((await uploadSite(store(), files, { now: clock, retainAssetsDays: 0 })).marked).toEqual(["assets/old-OldHash1.js"]);
		expect((await uploadSite(store(), files, { now: clock, retainAssetsDays: 0 })).deleted).toEqual(["assets/old-OldHash1.js"]);
	});

	test("a failed write stops in its phase: no later phase, nothing deleted, nothing invalidated; the next upload finishes", async () => {
		await uploadSite(store(), stageSite(site({ ...BASE, "old/index.html": "<!doctype html>old" })), { now: clock });
		const changed = { ...BASE, "assets/index-NewHash9.js": "new()", "llms.txt": "# changed", "index.html": "<!doctype html>new" };
		standin.fault = (request) => (request.method === "PUT" && request.key === "llms.txt" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : undefined);
		const invalidator = new Recorded();
		const files = stageSite(site(changed));
		const stopped = await uploadSite(store(), files, { now: clock, invalidator }).catch((error: unknown) => error);
		expect(stopped).toBeInstanceOf(UploadStopped);
		expect((stopped as UploadStopped).phase).toBe(1);
		expect((stopped as UploadStopped).message).toContain("llms.txt: PUT");
		expect((stopped as UploadStopped).message).toContain("403 AccessDenied");
		expect(objects().has("assets/index-NewHash9.js")).toBe(true);
		expect(new TextDecoder().decode(objects().get("index.html")?.bytes)).toBe(BASE["index.html"] as string);
		expect(objects().has("old/index.html")).toBe(true);
		expect(invalidator.calls).toEqual([]);

		standin.fault = undefined;
		const report = await uploadSite(store(), files, { now: clock, invalidator });
		expect(report.phases[0]?.written).toEqual([]);
		expect(report.phases[1]?.written).toEqual(["llms.txt"]);
		expect(report.deleted).toEqual(["old/index.html"]);
		expect(invalidator.calls).toEqual([["/*"]]);
	});

	test("S3's 5xx is tried again", async () => {
		let failures = 0;
		standin.fault = (request) => (request.method === "PUT" && request.key === "llms.txt" && failures++ === 0 ? new Response("slow down", { status: 503 }) : undefined);
		await uploadSite(store(), stageSite(site(BASE)), { now: clock });
		expect(objects().has("llms.txt")).toBe(true);
		expect(failures).toBe(2);
	});

	test("a dry run lists and compares and changes nothing", async () => {
		await uploadSite(store(), stageSite(site({ ...BASE, "old/index.html": "x", "assets/old-OldHash1.js": "old()" })), { now: clock });
		standin.requests.length = 0;
		const invalidator = new Recorded();
		const report = await uploadSite(store(), stageSite(site({ ...BASE, "index.html": "<!doctype html>new" })), { now: clock, dryRun: true, invalidator });
		expect(standin.requests.filter((request) => request.method === "PUT" || request.method === "DELETE")).toEqual([]);
		expect(report.phases[2]?.written).toEqual(["index.html"]);
		expect(report.deleted).toEqual(["old/index.html"]);
		expect(report.marked).toEqual(["assets/old-OldHash1.js"]);
		expect(invalidator.calls).toEqual([]);
	});

	test("listing pages through more objects than one page holds", async () => {
		const many: Record<string, string> = { ...BASE };
		for (let index = 0; index < 40; index++) many[`machines/m${index}.large/index.html`] = `<!doctype html>${index}`;
		await uploadSite(store(), stageSite(site(many)), { now: clock });
		expect((await store().list("")).length).toBe(objects().size);
		expect(objects().size).toBeGreaterThan(standin.pageSize * 5);
	});
});

describe("a preview, under --prefix pr-<n>", () => {
	test("only its prefix is written, deleted and invalidated", async () => {
		standin.put(BUCKET, "404.html", "root 404");
		standin.put(BUCKET, "pr-12/index.html", "other preview");
		standin.put(BUCKET, "pr-1/stale/index.html", "stale");
		standin.put(BUCKET, "pr-1/assets/old-OldHash1.js", "old()");
		const invalidator = new Recorded();
		const report = await uploadSite(store(), stageSite(site(BASE)), { prefix: "pr-1", now: clock, invalidator });
		expect(objects().get("404.html")?.bytes).toEqual(new TextEncoder().encode("root 404"));
		expect(objects().has("pr-12/index.html")).toBe(true);
		expect(objects().has("pr-1/index.html")).toBe(true);
		expect(objects().has("pr-1/docs/glossary/index.md")).toBe(true);
		// A page that left the build goes at once; a hashed file is kept, as on the website.
		expect(report.deleted).toEqual(["pr-1/stale/index.html"]);
		expect(report.marked).toEqual(["pr-1/assets/old-OldHash1.js"]);
		expect(invalidator.calls).toEqual([["/pr-1/*"]]);
		expect(standin.requests.filter((request) => request.method === "PUT" || request.method === "DELETE").every((request) => request.key.startsWith("pr-1/"))).toBe(true);
	});

	test("a preview's files are kept at the edge briefly, well inside the bucket's 30 days", async () => {
		await uploadSite(store(), stageSite(site(BASE)), { prefix: "pr-5", now: clock });
		expect(objects().get("pr-5/index.html")?.cacheControl).toBe(PREVIEW_PAGE_CACHE_CONTROL);
		expect(objects().get("pr-5/docs/glossary/index.md")?.cacheControl).toBe(PREVIEW_PAGE_CACHE_CONTROL);
		expect(objects().get("pr-5/assets/index-AbCdEf12.js")?.cacheControl).toBe(PREVIEW_ASSET_CACHE_CONTROL);
		expect(objects().get("pr-5/assets/Geist-0123456789ab.woff2")?.cacheControl).toBe(PREVIEW_ASSET_CACHE_CONTROL);
		for (const value of [PREVIEW_PAGE_CACHE_CONTROL, PREVIEW_ASSET_CACHE_CONTROL]) {
			const seconds = Math.max(...[...value.matchAll(/max-age=(\d+)/g)].map((match) => Number(match[1])));
			expect(seconds).toBeLessThan((PREVIEW_EXPIRY_DAYS * DAY) / 1000 / 7);
		}
		// The same preview again: nothing to write, the headers being already the preview's.
		const again = await uploadSite(store(), stageSite(site(BASE)), { prefix: "pr-5", now: clock });
		expect(again.phases.every((phase) => phase.written.length === 0)).toBe(true);
	});

	test("a preview's superseded hashed file is kept --retain-assets-days, then deleted", async () => {
		await uploadSite(store(), stageSite(site({ ...BASE, "assets/old-OldHash1.js": "old()" })), { prefix: "pr-2", now: clock });
		const files = stageSite(site(BASE));
		expect((await uploadSite(store(), files, { prefix: "pr-2", now: clock })).marked).toEqual(["pr-2/assets/old-OldHash1.js"]);
		expect(objects().get("pr-2/assets/old-OldHash1.js")?.cacheControl).toBe(PREVIEW_ASSET_CACHE_CONTROL);
		clock = new Date(START.getTime() + 6 * DAY);
		expect((await uploadSite(store(), files, { prefix: "pr-2", now: clock })).retained).toEqual(["pr-2/assets/old-OldHash1.js"]);
		clock = new Date(START.getTime() + 7 * DAY);
		expect((await uploadSite(store(), files, { prefix: "pr-2", now: clock })).deleted).toEqual(["pr-2/assets/old-OldHash1.js"]);
		expect(objects().has("pr-2/assets/old-OldHash1.js")).toBe(false);
	});

	test("an unchanged file written more than 7 days ago is written again, ahead of the 30-day expiry", async () => {
		const files = stageSite(site(BASE));
		await uploadSite(store(), files, { prefix: "pr-3", now: clock });
		clock = new Date(START.getTime() + 3 * DAY);
		expect((await uploadSite(store(), files, { prefix: "pr-3", now: clock })).phases.every((phase) => phase.written.length === 0)).toBe(true);
		clock = new Date(START.getTime() + 8 * DAY);
		const report = await uploadSite(store(), files, { prefix: "pr-3", now: clock });
		expect(report.phases.flatMap((phase) => phase.written).length).toBe(files.length);
	});

	test("a prefix that is not pr-<number> is refused", async () => {
		for (const prefix of ["pr-0", "pr-01", "pr-", "../x", "pr-1/x", "main"]) {
			await expect(uploadSite(store(), stageSite(site(BASE)), { prefix })).rejects.toThrow("is not pr-<number>");
		}
	});
});

describe("inParallel", () => {
	test("after a failure starts nothing more, and throws only once every request already started has been answered", async () => {
		const events: string[] = [];
		const started: number[] = [];
		const work = async (item: number) => {
			started.push(item);
			if (item === 1) {
				await Bun.sleep(5);
				events.push("1 failed");
				throw new Error("PUT 1 answered 403");
			}
			await Bun.sleep(item === 0 ? 40 : 1);
			events.push(`${item} answered`);
		};
		const thrown = await inParallel([0, 1, 2, 3, 4, 5, 6, 7], 2, work).catch((error: unknown) => {
			events.push("thrown");
			return error;
		});
		expect((thrown as Error).message).toBe("PUT 1 answered 403");
		// 0 was in flight when 1 failed: it is answered before the throw; nothing after 1 was started.
		expect(started).toEqual([0, 1]);
		expect(events).toEqual(["1 failed", "0 answered", "thrown"]);
	});

	test("a delete refused mid-way: the upload throws with no request still in flight", async () => {
		const old: Record<string, string> = { ...BASE };
		for (let index = 0; index < 12; index++) old[`old/${index}/index.html`] = "<!doctype html>old";
		await uploadSite(store(), stageSite(site(old)), { now: clock });
		standin.latencyMs = 20;
		let answered = 0;
		standin.fault = (request) => {
			if (request.method !== "DELETE") return undefined;
			answered++;
			return request.key === "old/3/index.html" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : undefined;
		};
		const thrown = await uploadSite(store(), stageSite(site(BASE)), { now: clock, concurrency: 4 }).catch((error: unknown) => error);
		expect((thrown as Error).message).toContain("DELETE");
		const seen = standin.requests.filter((request) => request.method === "DELETE").length;
		await Bun.sleep(60);
		expect(standin.requests.filter((request) => request.method === "DELETE").length).toBe(seen);
		expect(answered).toBe(seen);
		expect(seen).toBeLessThan(12);
	});
});

describe("CloudFront's CreateInvalidation", () => {
	test("one signed POST of an InvalidationBatch; its Id", async () => {
		const seen: Array<{ url: string; authorization: string; body: string }> = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (request) => {
				seen.push({ url: new URL(request.url).pathname, authorization: request.headers.get("authorization") ?? "", body: await request.text() });
				return new Response('<?xml version="1.0"?><Invalidation><Id>I2J0EXAMPLE</Id><Status>InProgress</Status></Invalidation>', { status: 201 });
			},
		});
		try {
			const invalidator = new CloudFrontInvalidator("E1ABCDEF2GHIJK", { endpoint: `http://127.0.0.1:${server.port}`, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET }) });
			expect(await invalidator.invalidate(["/pr-7/*"])).toBe("I2J0EXAMPLE");
		} finally {
			server.stop(true);
		}
		expect(seen.length).toBe(1);
		expect(seen[0]?.url).toBe("/2020-05-31/distribution/E1ABCDEF2GHIJK/invalidation");
		expect(seen[0]?.authorization).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${KEY_ID}/\\d{8}/us-east-1/cloudfront/aws4_request, `));
		expect(seen[0]?.body).toContain("<Paths><Quantity>1</Quantity><Items><Path>/pr-7/*</Path></Items></Paths>");
		expect(seen[0]?.body).toContain("<CallerReference>ledgermath-upload-");
	});

	test("a refusal says why; an ID that is not one is refused before anything is sent", async () => {
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code><Message>no</Message></Error></ErrorResponse>", { status: 403 }) });
		try {
			const invalidator = new CloudFrontInvalidator("E1ABCDEF2GHIJK", { endpoint: `http://127.0.0.1:${server.port}`, credentials: () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET }) });
			await expect(invalidator.invalidate(["/*"])).rejects.toThrow("answered 403 AccessDenied: no");
		} finally {
			server.stop(true);
		}
		expect(() => new CloudFrontInvalidator("not an id")).toThrow("is not a CloudFront distribution ID");
	});
});

describe("the command", () => {
	const SCRIPT = join(import.meta.dir, "upload-aws.ts");

	// Spawned, not spawnSync: the stand-in answers on this process's event loop.
	async function run(args: string[]) {
		const summary = join(scratch, `${made++}-summary.md`);
		writeFileSync(summary, "");
		const child = Bun.spawn(["bun", SCRIPT, ...args], {
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", AWS_ACCESS_KEY_ID: KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET, AWS_SESSION_TOKEN: "token", GITHUB_STEP_SUMMARY: summary },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { code, out, err, summary: readFileSync(summary, "utf8") };
	}

	test("uploads, then says it changed nothing; writes the step's summary", async () => {
		const dir = site(BASE);
		const first = await run(["--dir", dir, "--bucket", BUCKET, "--endpoint", standin.url]);
		expect(first.err).toBe("");
		expect(first.code).toBe(0);
		expect(first.out).toContain("phase 3, the pages:");
		expect(first.out).toContain("none (no --distribution)");
		expect(first.summary).toContain(`s3://${BUCKET}`);
		expect(objects().has("docs/glossary/index.md")).toBe(true);
		const second = await run(["--dir", dir, "--bucket", BUCKET, "--endpoint", standin.url, "--dry-run"]);
		expect(second.code).toBe(0);
		expect(second.out).toContain("phase 1, the hashed files under assets/: 0 to write");
		expect(second.out).toContain("dry run: nothing changed");
	});

	test("a bad prefix, a missing flag or a bad number: usage, exit 2", async () => {
		expect((await run(["--dir", "x"])).code).toBe(2);
		expect((await run(["--dir", "x", "--bucket", BUCKET, "--prefix", "main"])).code).toBe(2);
		expect((await run(["--dir", "x", "--bucket", BUCKET, "--retain-assets-days", "soon"])).code).toBe(2);
	});

	test("a stopped upload exits 1 and says so in the summary", async () => {
		standin.fault = (request) => (request.method === "PUT" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : undefined);
		const result = await run(["--dir", site(BASE), "--bucket", BUCKET, "--endpoint", standin.url]);
		expect(result.code).toBe(1);
		expect(result.err).toContain("the upload stopped in phase 1 of 3");
		expect(result.summary).toContain("**stopped** in phase 1");
	});
});
