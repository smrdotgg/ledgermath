/**
 * Uploads a built site to the website's bucket on AWS (infra/site/site-hosting.ts,
 * issue #119, step 4), and invalidates its distribution once:
 *
 *     bun site/deploy/upload-aws.ts --dir SITE_DIR --bucket BUCKET [--distribution ID] [--prefix pr-<n>]
 *         [--region us-east-2] [--retain-assets-days 7] [--dry-run] [--endpoint URL]
 *
 *   --dir DIR               the built site (site/dist/client, or the workflow's artifact `site`)
 *   --bucket NAME           the -site stage's bucket (its output website.bucket or previews.bucket)
 *   --distribution ID       the distribution to invalidate, once, at the end of every upload; none, no invalidation
 *   --prefix pr-<n>         a pull request's preview: every key under pr-<n>/, and only those listed,
 *                           written and deleted; the invalidation is /pr-<n>/*
 *   --region R              the bucket's Region (default us-east-2, every -site stage's)
 *   --retain-assets-days N  how long a hashed file stays after it left the build (default 7)
 *   --dry-run               list and compare, say what would change, change nothing
 *   --endpoint URL          a stand-in for S3, path-style; the tests use it
 *   --cloudfront-endpoint URL  a stand-in for CloudFront's API; the tests use it
 *
 * What it uploads (stageSite): every file of SITE_DIR but those whose name,
 * or a directory's on the way, starts with "." (the build's mark), and:
 *
 *   - 404.html, the page the distribution answers an address with no file
 *     with (infra/site/not-found-page.ts), when the build has none;
 *   - each documentation page's Markdown also at <page>/index.md
 *     (docs/glossary.md, again, as docs/glossary/index.md), the key the
 *     request function asks for when the Accept header asks for Markdown
 *     (infra/site/site-functions.ts); a page with no Markdown stops the
 *     upload before anything is written;
 *   - each page written for agents alone (Markdown under docs/ with no page,
 *     site/scripts/docs.ts) at <page>.md, <page>/index.md and
 *     <page>/index.html, all text/markdown, so that its address gives its
 *     Markdown whatever the Accept header says.
 *
 * Each object carries its Content-Type (contentTypeOf; "; charset=utf-8" on
 * text), its Cache-Control (cacheControlOf: a hashed file of assets/
 * immutable for a year, everything else revalidated by browsers and kept at
 * the edge until the invalidation; under --prefix, a hashed file a day and
 * everything else five minutes at the edge, well inside the bucket's 30
 * days), its SHA-256 in its metadata (x-amz-meta-sha256), which S3
 * checks as it writes (x-amz-checksum-sha256).
 *
 * In order, each phase whole before the next, so that the site is whole at
 * every moment an upload can stop at:
 *
 *   1. the hashed files under assets/, before any page names them;
 *   2. the Markdown, llms.txt, 404.html and every other file that is not a page;
 *   3. the pages (every .html but 404.html);
 *   4. what the build no longer has: a page or any other file deleted at
 *      once; a hashed file of assets/ marked when it first leaves the build
 *      (rewritten unchanged, with x-amz-meta-stale-since), and deleted only
 *      once --retain-assets-days have passed since, so that a page a cache or
 *      an open tab still holds finds its scripts (under --prefix too: the
 *      bucket's 30-day rule takes any it is not run again to delete);
 *   5. one invalidation, /* (or /pr-<n>/*), on every upload, changed or not,
 *      so that an upload whose invalidation failed is finished by the next.
 *
 * Only what changed is written: an object whose SHA-256, Content-Type and
 * Cache-Control are already the file's is left alone (one HEAD tells),
 * except, under --prefix, one last written more than PREVIEW_REFRESH_DAYS
 * ago, written again so that the previews' 30-day lifecycle rule never takes
 * a file of a preview still being updated. A failed write stops the upload in
 * its phase, once the phase's other writes have been answered: it starts no
 * later one, deletes nothing and invalidates nothing, and exits 1; the next
 * upload writes what is still missing. No request is still in flight when
 * any step fails (inParallel).
 *
 * Credentials come from the environment (AWS_ACCESS_KEY_ID,
 * AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN), as
 * aws-actions/configure-aws-credentials sets them. Writes what it did to the
 * step's summary ($GITHUB_STEP_SUMMARY) when there is one.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";

import { credentialsFromEnvironment, type Fetch, hasDotSegment, type S3Credentials } from "../../scripts/lib/s3-create";
import { amzDate, encodeUriPath, sha256Hex, signV4 } from "../../scripts/lib/sigv4";
import { NOT_FOUND_PAGE } from "../../infra/site/not-found-page";
import { IMMUTABLE_CACHE_CONTROL, NOT_FOUND_KEY, PAGE_CACHE_CONTROL, PREVIEW_ASSET_CACHE_CONTROL, PREVIEW_PAGE_CACHE_CONTROL } from "../../infra/site/site-hosting";
import { SITE_REGION } from "../../infra/site/stages";

/**
 * A file of assets/ named for its content: <name>-<hash>.<js|css|woff2|json|png>,
 * the bundler's hash (8 or more characters of base64url), the drawers
 * pack's (12 hex digits) or the social-share image's (assets/og-<10 hex
 * digits>.png, site/scripts/share.ts), over the address with its leading
 * slash; the expression the Vercel deploy used, so the move to AWS changed no
 * file's caching (ADR-0040), with png added for the social-share image. Its
 * runs are bounded, so it matches any address in a bounded time.
 */
export const HASHED_ASSET = "^/assets/[^/]{1,200}-[A-Za-z0-9_-]{8,64}\\.(?:js|css|woff2|json|png)$";
const HASHED = new RegExp(HASHED_ASSET);

export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
/** How often a preview's unchanged file is written again, against the bucket's 30-day expiry. */
export const PREVIEW_REFRESH_DAYS = 7;
export const DEFAULT_RETAIN_ASSETS_DAYS = 7;
/** The metadata that records when a hashed file left the build. */
export const STALE_SINCE_METADATA = "x-amz-meta-stale-since";
export const SHA256_METADATA = "x-amz-meta-sha256";

export const PHASES = ["the hashed files under assets/", "the Markdown and every other file that is not a page", "the pages"] as const;

const DAY_MS = 86_400_000;

const TYPES: Readonly<Record<string, string>> = {
	html: "text/html; charset=utf-8",
	md: MARKDOWN_TYPE,
	js: "text/javascript; charset=utf-8",
	css: "text/css; charset=utf-8",
	json: "application/json; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	svg: "image/svg+xml; charset=utf-8",
	xml: "application/xml; charset=utf-8",
	woff2: "font/woff2",
	png: "image/png",
	ico: "image/x-icon",
	webmanifest: "application/manifest+json",
};

/** The Content-Type a key is served with, from its extension; application/octet-stream for one not listed. */
export function contentTypeOf(key: string): string {
	const name = key.slice(key.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return (dot === -1 ? undefined : TYPES[name.slice(dot + 1)]) ?? "application/octet-stream";
}

export function isHashedAsset(key: string): boolean {
	return HASHED.test(`/${key}`);
}

/**
 * The Cache-Control a key is served with: a year and immutable for a hashed
 * file of assets/, revalidated for everything else; in a preview, whose
 * files the bucket deletes after 30 days, a day and five minutes at the edge.
 */
export function cacheControlOf(key: string, preview = false): string {
	if (preview) return isHashedAsset(key) ? PREVIEW_ASSET_CACHE_CONTROL : PREVIEW_PAGE_CACHE_CONTROL;
	return isHashedAsset(key) ? IMMUTABLE_CACHE_CONTROL : PAGE_CACHE_CONTROL;
}

/** The phase a key is written in: 0, assets/; 2, a page (any .html but 404.html); 1, anything else. */
export function phaseOf(key: string): number {
	if (key.startsWith("assets/")) return 0;
	if (key.endsWith(".html") && key !== NOT_FOUND_KEY) return 2;
	return 1;
}

export interface StagedFile {
	/** Its key in the bucket, without the prefix. */
	key: string;
	bytes: Uint8Array;
	/** Hex. */
	sha256: string;
	contentType: string;
	cacheControl: string;
	phase: number;
	/** Why it is there when the build did not write it under this key. */
	staged?: string;
}

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name.startsWith(".")) return [];
		const path = join(dir, entry.name);
		return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
	});
}

function staged(key: string, bytes: Uint8Array, contentType: string = contentTypeOf(key), why?: string): StagedFile {
	return {
		key,
		bytes,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		contentType,
		cacheControl: cacheControlOf(key),
		phase: phaseOf(key),
		...(why === undefined ? {} : { staged: why }),
	};
}

/** A documentation page with no Markdown, which would answer a request for Markdown with 404. */
export class MissingMarkdown extends Error {
	constructor(readonly pages: string[]) {
		super(`these documentation pages have no Markdown beside them, and would answer Accept: text/markdown with 404: ${pages.join(", ")}`);
		this.name = "MissingMarkdown";
	}
}

/**
 * Every object a built site is uploaded as, sorted by phase then key: its
 * files, and what the request function needs that the build does not write
 * (the header says what). Throws MissingMarkdown for a documentation page
 * without its Markdown, before anything is uploaded.
 */
export function stageSite(dir: string): StagedFile[] {
	if (!existsSync(join(dir, "index.html"))) throw new Error(`${join(dir, "index.html")} is missing: build the site first (bun run build in site/)`);
	const files = new Map<string, Uint8Array>();
	for (const path of walk(dir)) files.set(relative(dir, path).split(sep).join("/"), new Uint8Array(readFileSync(path)));
	const out = new Map<string, StagedFile>();
	for (const [key, bytes] of files) out.set(key, staged(key, bytes));
	const add = (key: string, bytes: Uint8Array, contentType: string, why: string) => {
		if (!out.has(key)) out.set(key, staged(key, bytes, contentType, why));
	};
	if (!files.has(NOT_FOUND_KEY)) add(NOT_FOUND_KEY, new TextEncoder().encode(NOT_FOUND_PAGE), contentTypeOf(NOT_FOUND_KEY), "the 404 page, which the build does not write");

	const missing: string[] = [];
	for (const key of [...files.keys()].sort()) {
		const page = /^(docs(?:\/.+)?)\/index\.html$/.exec(key)?.[1];
		if (page === undefined) continue;
		if (files.has(`${page}/index.md`)) continue;
		const beside = files.get(`${page}.md`);
		if (beside === undefined) missing.push(key);
		else add(`${page}/index.md`, beside, MARKDOWN_TYPE, `${page}.md, at the key the request function asks for Markdown`);
	}
	if (missing.length > 0) throw new MissingMarkdown(missing);

	for (const key of [...files.keys()].sort()) {
		const markdown = /^(docs(?:\/.+)?)\.md$/.exec(key)?.[1];
		if (markdown === undefined) continue;
		// docs/api/index.md is docs/api/'s, docs/glossary.md docs/glossary's.
		const page = markdown.endsWith("/index") ? markdown.slice(0, -"/index".length) : markdown;
		if (files.has(`${page}/index.html`)) continue;
		const bytes = files.get(key) as Uint8Array;
		const why = `${key}, a page for agents alone, at its address`;
		add(`${page}/index.md`, bytes, MARKDOWN_TYPE, why);
		out.set(`${page}/index.html`, staged(`${page}/index.html`, bytes, MARKDOWN_TYPE, why));
		if (!markdown.endsWith("/index")) add(`${page}.md`, bytes, MARKDOWN_TYPE, why);
	}
	return [...out.values()].sort((a, b) => a.phase - b.phase || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export interface ListedObject {
	key: string;
	lastModified: Date;
}

export interface HeadObject {
	sha256: string | null;
	contentType: string | null;
	cacheControl: string | null;
	lastModified: Date | null;
	staleSince: Date | null;
}

export interface PutHeaders {
	contentType: string;
	cacheControl: string;
	sha256: string;
	staleSince?: Date;
}

/** The bucket, as the upload uses it. Keys are full keys, the prefix included. */
export interface SiteStore {
	readonly name: string;
	list(prefix: string): Promise<ListedObject[]>;
	head(key: string): Promise<HeadObject | null>;
	get(key: string): Promise<Uint8Array>;
	put(key: string, bytes: Uint8Array, headers: PutHeaders): Promise<void>;
	delete(key: string): Promise<void>;
}

export interface Invalidator {
	/** Creates one invalidation of `paths`; its ID. */
	invalidate(paths: string[]): Promise<string>;
}

export interface UploadOptions {
	/** pr-<n>, or none. */
	prefix?: string;
	retainAssetsDays?: number;
	dryRun?: boolean;
	now?: Date;
	invalidator?: Invalidator | null;
	concurrency?: number;
}

export interface PhaseReport {
	phase: string;
	written: string[];
	unchanged: number;
}

export interface UploadReport {
	phases: PhaseReport[];
	/** Deleted (or, with dryRun, to delete). */
	deleted: string[];
	/** Hashed files that left the build, marked now. */
	marked: string[];
	/** Hashed files out of the build, kept until their days are up. */
	retained: string[];
	/** The invalidation's ID, or null when none was made. */
	invalidation: string | null;
	invalidationPaths: string[];
	/** Why each written file was written. */
	reasons: Map<string, string>;
}

/** The upload stopped in a phase: a write failed. Nothing later was started, nothing deleted or invalidated. */
export class UploadStopped extends Error {
	constructor(
		readonly phase: number,
		readonly before: PhaseReport[],
		readonly written: string[],
		readonly failed: Array<{ key: string; error: string }>,
	) {
		super(`the upload stopped in phase ${phase + 1} of ${PHASES.length}, ${PHASES[phase]}: ${failed.map((failure) => `${failure.key}: ${failure.error}`).join("; ")}`);
		this.name = "UploadStopped";
	}
}

/** A pull request's prefix: pr-<n>, n with no leading zero, as the previews' request function writes it. */
export const PREVIEW_PREFIX = /^pr-[1-9][0-9]*$/;

/**
 * Runs `work` on every item, at most `limit` at once. After a failure no
 * item is started; every one already started is waited for, and then the
 * first failure is thrown. So nothing is still in flight when it throws, and
 * the command never exits while a request it made is unanswered (as
 * inParallel in scripts/lib/api-upload.ts, which goes on with the rest).
 */
export async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const failures: unknown[] = [];
	const worker = async (): Promise<void> => {
		while (failures.length === 0 && next < items.length) {
			const item = items[next++] as T;
			try {
				await work(item);
			} catch (error) {
				failures.push(error);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	if (failures.length > 0) throw failures[0];
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The upload: the phases, the clean-up and the invalidation, as the header
 * says. Throws UploadStopped when a write fails, after the phase's other
 * writes have ended.
 */
export async function uploadSite(store: SiteStore, files: readonly StagedFile[], options: UploadOptions = {}): Promise<UploadReport> {
	const prefix = options.prefix ?? "";
	if (prefix !== "" && !PREVIEW_PREFIX.test(prefix)) throw new Error(`--prefix ${JSON.stringify(prefix)} is not pr-<number>`);
	const under = prefix === "" ? "" : `${prefix}/`;
	const now = options.now ?? new Date();
	const retainMs = (options.retainAssetsDays ?? DEFAULT_RETAIN_ASSETS_DAYS) * DAY_MS;
	const concurrency = options.concurrency ?? 8;
	if (prefix !== "") files = files.map((file) => ({ ...file, cacheControl: cacheControlOf(file.key, true) }));
	const listed = await store.list(under);
	const present = new Map(listed.map((object) => [object.key, object]));
	const reasons = new Map<string, string>();

	// Which files change, from one HEAD each of those the bucket holds.
	const toWrite = new Set<string>();
	await inParallel(files, 16, async (file) => {
		const key = `${under}${file.key}`;
		if (!present.has(key)) {
			toWrite.add(file.key);
			reasons.set(file.key, "new");
			return;
		}
		const head = await store.head(key);
		const why =
			head === null
				? "new"
				: head.sha256 !== file.sha256
					? "changed"
					: head.contentType !== file.contentType || head.cacheControl !== file.cacheControl
						? "headers changed"
						: head.staleSince !== null
							? "back in the build"
							: prefix !== "" && head.lastModified !== null && now.getTime() - head.lastModified.getTime() > PREVIEW_REFRESH_DAYS * DAY_MS
								? `written more than ${PREVIEW_REFRESH_DAYS} days ago, again before the previews' expiry`
								: null;
		if (why !== null) {
			toWrite.add(file.key);
			reasons.set(file.key, why);
		}
	});

	const phases: PhaseReport[] = [];
	for (let phase = 0; phase < PHASES.length; phase++) {
		const mine = files.filter((file) => file.phase === phase);
		const changing = mine.filter((file) => toWrite.has(file.key));
		const report: PhaseReport = { phase: PHASES[phase] as string, written: [], unchanged: mine.length - changing.length };
		if (options.dryRun) {
			report.written.push(...changing.map((file) => file.key));
			phases.push(report);
			continue;
		}
		const failed: Array<{ key: string; error: string }> = [];
		await inParallel(changing, concurrency, async (file) => {
			try {
				await store.put(`${under}${file.key}`, file.bytes, { contentType: file.contentType, cacheControl: file.cacheControl, sha256: file.sha256 });
				report.written.push(file.key);
			} catch (error) {
				failed.push({ key: file.key, error: message(error) });
			}
		});
		report.written.sort();
		if (failed.length > 0) throw new UploadStopped(phase, phases, report.written, failed);
		phases.push(report);
	}

	// What the build no longer has.
	const building = new Set(files.map((file) => `${under}${file.key}`));
	const stale = listed.filter((object) => !building.has(object.key)).map((object) => object.key);
	const deleted: string[] = [];
	const marked: string[] = [];
	const retained: string[] = [];
	const doomed: string[] = [];
	await inParallel(stale, 16, async (key) => {
		// Judged by its key under the prefix: pr-1/assets/x-<hash>.js is a hashed file.
		if (!isHashedAsset(key.slice(under.length))) {
			doomed.push(key);
			return;
		}
		const head = await store.head(key);
		if (head === null) return;
		if (head.staleSince === null) {
			if (!options.dryRun) {
				// Rewritten unchanged, with the time it left the build.
				const bytes = await store.get(key);
				await store.put(key, bytes, {
					contentType: head.contentType ?? contentTypeOf(key),
					cacheControl: head.cacheControl ?? cacheControlOf(key.slice(under.length), prefix !== ""),
					sha256: head.sha256 ?? sha256Hex(bytes),
					staleSince: now,
				});
			}
			marked.push(key);
		} else if (now.getTime() - head.staleSince.getTime() >= retainMs) {
			doomed.push(key);
		} else {
			retained.push(key);
		}
	});
	if (!options.dryRun) await inParallel(doomed, concurrency, async (key) => store.delete(key));
	deleted.push(...doomed);
	for (const list of [deleted, marked, retained]) list.sort();

	const invalidationPaths = [prefix === "" ? "/*" : `/${prefix}/*`];
	let invalidation: string | null = null;
	// Every time, changed or not: an upload that wrote everything and then
	// failed to invalidate is finished by the next, which writes nothing.
	if (!options.dryRun && options.invalidator) invalidation = await options.invalidator.invalidate(invalidationPaths);
	return { phases, deleted, marked, retained, invalidation, invalidationPaths, reasons };
}

/** RFC 3986's encoding of a query's name or value, as SigV4 canonicalizes it. */
function encodeQuery(text: string): string {
	return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function xmlText(text: string): string {
	return text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code))).replace(/&amp;/g, "&");
}

function tag(xml: string, name: string): string | null {
	const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
	return match === null ? null : xmlText(match[1] as string);
}

const EMPTY_SHA256 = sha256Hex("");

export interface S3SiteStoreOptions {
	endpoint?: string;
	credentials?: () => S3Credentials;
	fetcher?: Fetch;
	now?: () => Date;
	/** Attempts per request, against S3's 5xx and dropped connections. */
	attempts?: number;
}

/** The bucket through S3's REST API, path-style, each request signed with SigV4. */
export class S3SiteStore implements SiteStore {
	readonly name: string;
	private readonly endpoint: string;

	constructor(
		private readonly bucket: string,
		private readonly region: string,
		private readonly options: S3SiteStoreOptions = {},
	) {
		this.name = `s3://${bucket}`;
		this.endpoint = (options.endpoint ?? `https://s3.${region}.amazonaws.com`).replace(/\/+$/, "");
	}

	private async send(method: "GET" | "HEAD" | "PUT" | "DELETE", key: string, query: Array<[string, string]>, extra: Array<[string, string]>, body?: Uint8Array): Promise<Response> {
		if (hasDotSegment(key)) throw new Error(`${key}: a key with a "." or ".." segment cannot be sent by name`);
		const canonicalUri = key === "" ? `/${encodeUriPath(this.bucket)}` : `/${encodeUriPath(this.bucket)}/${encodeUriPath(key)}`;
		const canonicalQuery = query
			.map(([name, value]) => [encodeQuery(name), encodeQuery(value)] as const)
			.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
			.map(([name, value]) => `${name}=${value}`)
			.join("&");
		const url = new URL(`${this.endpoint}${canonicalUri}${canonicalQuery === "" ? "" : `?${canonicalQuery}`}`);
		const payloadSha256 = body === undefined ? EMPTY_SHA256 : sha256Hex(body);
		const attempts = this.options.attempts ?? 3;
		for (let attempt = 1; ; attempt++) {
			const date = amzDate((this.options.now ?? (() => new Date()))());
			const credentials = this.options.credentials?.() ?? credentialsFromEnvironment();
			const headers: Array<[string, string]> = [["host", url.host], ...extra, ["x-amz-content-sha256", payloadSha256], ["x-amz-date", date]];
			if (credentials.sessionToken) headers.push(["x-amz-security-token", credentials.sessionToken]);
			const signed = signV4({ method, canonicalUri, canonicalQuery, headers, payloadSha256, amzDate: date, region: this.region, service: "s3", accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey });
			const sent: Record<string, string> = Object.fromEntries(headers.filter(([name]) => name !== "host"));
			sent.authorization = signed.authorization;
			try {
				const response = await (this.options.fetcher ?? fetch)(url, { method, headers: sent, ...(body === undefined ? {} : { body: body as BodyInit }) });
				if (response.status >= 500 && attempt < attempts) {
					await response.arrayBuffer().catch(() => undefined);
					await Bun.sleep(200 * attempt);
					continue;
				}
				return response;
			} catch (error) {
				if (attempt >= attempts) throw error;
				await Bun.sleep(200 * attempt);
			}
		}
	}

	private async refused(what: string, response: Response): Promise<Error> {
		const text = await response.text().catch(() => "");
		const code = tag(text, "Code");
		return new Error(`${what} answered ${response.status}${code === null ? "" : ` ${code}`}${tag(text, "Message") === null ? "" : `: ${tag(text, "Message")}`}`);
	}

	async list(prefix: string): Promise<ListedObject[]> {
		const all: ListedObject[] = [];
		let token: string | null = null;
		for (let page = 0; page < 10_000; page++) {
			const query: Array<[string, string]> = [["list-type", "2"], ["prefix", prefix], ...(token === null ? [] : [["continuation-token", token] as [string, string]])];
			const response = await this.send("GET", "", query, []);
			if (response.status !== 200) throw await this.refused(`ListObjectsV2 ${this.name} (prefix ${JSON.stringify(prefix)})`, response);
			const xml = await response.text();
			for (const [, contents] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
				const key = tag(contents as string, "Key");
				const modified = tag(contents as string, "LastModified");
				if (key === null || modified === null) throw new Error(`ListObjectsV2 ${this.name}: an object without Key or LastModified`);
				all.push({ key, lastModified: new Date(modified) });
			}
			const truncated = tag(xml, "IsTruncated") === "true";
			if (!truncated) return all;
			token = tag(xml, "NextContinuationToken");
			if (token === null) throw new Error(`ListObjectsV2 ${this.name}: truncated, with no NextContinuationToken`);
		}
		throw new Error(`ListObjectsV2 ${this.name}: more than 10,000 pages`);
	}

	async head(key: string): Promise<HeadObject | null> {
		const response = await this.send("HEAD", key, [], []);
		await response.arrayBuffer().catch(() => undefined);
		if (response.status === 404) return null;
		if (response.status !== 200) throw new Error(`HEAD ${this.name}/${key} answered ${response.status}`);
		const date = (value: string | null): Date | null => {
			if (value === null) return null;
			const parsed = new Date(value);
			return Number.isNaN(parsed.getTime()) ? null : parsed;
		};
		return {
			sha256: response.headers.get(SHA256_METADATA),
			contentType: response.headers.get("content-type"),
			cacheControl: response.headers.get("cache-control"),
			lastModified: date(response.headers.get("last-modified")),
			staleSince: date(response.headers.get(STALE_SINCE_METADATA)),
		};
	}

	async get(key: string): Promise<Uint8Array> {
		const response = await this.send("GET", key, [], []);
		if (response.status !== 200) throw await this.refused(`GET ${this.name}/${key}`, response);
		return new Uint8Array(await response.arrayBuffer());
	}

	async put(key: string, bytes: Uint8Array, headers: PutHeaders): Promise<void> {
		const extra: Array<[string, string]> = [
			["content-type", headers.contentType],
			["cache-control", headers.cacheControl],
			[SHA256_METADATA, headers.sha256],
			["x-amz-checksum-sha256", Buffer.from(headers.sha256, "hex").toString("base64")],
			...(headers.staleSince === undefined ? [] : [[STALE_SINCE_METADATA, headers.staleSince.toISOString()] as [string, string]]),
		];
		const response = await this.send("PUT", key, [], extra, bytes);
		if (response.status !== 200) throw await this.refused(`PUT ${this.name}/${key}`, response);
		await response.arrayBuffer().catch(() => undefined);
	}

	async delete(key: string): Promise<void> {
		const response = await this.send("DELETE", key, [], []);
		if (response.status !== 204 && response.status !== 200) throw await this.refused(`DELETE ${this.name}/${key}`, response);
		await response.arrayBuffer().catch(() => undefined);
	}
}

export interface CloudFrontInvalidatorOptions {
	endpoint?: string;
	credentials?: () => S3Credentials;
	fetcher?: Fetch;
	now?: () => Date;
}

/** CreateInvalidation through CloudFront's REST API (version 2020-05-31), signed with SigV4 for us-east-1. */
export class CloudFrontInvalidator implements Invalidator {
	constructor(
		private readonly distributionId: string,
		private readonly options: CloudFrontInvalidatorOptions = {},
	) {
		if (!/^[A-Z0-9]{8,20}$/.test(distributionId)) throw new Error(`--distribution ${JSON.stringify(distributionId)} is not a CloudFront distribution ID`);
	}

	async invalidate(paths: string[]): Promise<string> {
		const now = (this.options.now ?? (() => new Date()))();
		const reference = `ledgermath-upload-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;
		const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
		const body = new TextEncoder().encode(
			`<?xml version="1.0" encoding="UTF-8"?>\n<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/"><Paths><Quantity>${paths.length}</Quantity><Items>${paths
				.map((path) => `<Path>${xml(path)}</Path>`)
				.join("")}</Items></Paths><CallerReference>${reference}</CallerReference></InvalidationBatch>`,
		);
		const endpoint = (this.options.endpoint ?? "https://cloudfront.amazonaws.com").replace(/\/+$/, "");
		const canonicalUri = `/2020-05-31/distribution/${this.distributionId}/invalidation`;
		const url = new URL(`${endpoint}${canonicalUri}`);
		const date = amzDate(now);
		const credentials = this.options.credentials?.() ?? credentialsFromEnvironment();
		const payloadSha256 = sha256Hex(body);
		const headers: Array<[string, string]> = [["host", url.host], ["content-type", "application/xml"], ["x-amz-content-sha256", payloadSha256], ["x-amz-date", date]];
		if (credentials.sessionToken) headers.push(["x-amz-security-token", credentials.sessionToken]);
		const signed = signV4({ method: "POST", canonicalUri, canonicalQuery: "", headers, payloadSha256, amzDate: date, region: "us-east-1", service: "cloudfront", accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey });
		const sent: Record<string, string> = Object.fromEntries(headers.filter(([name]) => name !== "host"));
		sent.authorization = signed.authorization;
		const response = await (this.options.fetcher ?? fetch)(url, { method: "POST", headers: sent, body });
		const text = await response.text();
		if (response.status !== 201) throw new Error(`CreateInvalidation ${this.distributionId} answered ${response.status}${tag(text, "Code") === null ? "" : ` ${tag(text, "Code")}`}${tag(text, "Message") === null ? "" : `: ${tag(text, "Message")}`}`);
		const id = tag(text, "Id");
		if (id === null) throw new Error(`CreateInvalidation ${this.distributionId}: no Id in its answer`);
		return id;
	}
}

const USAGE =
	"usage: bun site/deploy/upload-aws.ts --dir SITE_DIR --bucket BUCKET [--distribution ID] [--prefix pr-<n>] [--region R] [--retain-assets-days N] [--dry-run] [--endpoint URL]";

function toSummary(text: string): void {
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### The site to ${text}\n`);
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			dir: { type: "string" },
			bucket: { type: "string" },
			distribution: { type: "string" },
			prefix: { type: "string" },
			region: { type: "string" },
			"retain-assets-days": { type: "string" },
			"dry-run": { type: "boolean" },
			endpoint: { type: "string" },
			"cloudfront-endpoint": { type: "string" },
		},
	});
	const retain = values["retain-assets-days"] === undefined ? DEFAULT_RETAIN_ASSETS_DAYS : Number(values["retain-assets-days"]);
	if (!values.dir || !values.bucket || !Number.isFinite(retain) || retain < 0 || (values.prefix !== undefined && !PREVIEW_PREFIX.test(values.prefix))) {
		console.error(USAGE);
		process.exit(2);
	}
	const started = performance.now();
	const files = stageSite(values.dir);
	const store = new S3SiteStore(values.bucket, values.region ?? SITE_REGION, values.endpoint === undefined ? {} : { endpoint: values.endpoint });
	const invalidator =
		values.distribution === undefined ? null : new CloudFrontInvalidator(values.distribution, values["cloudfront-endpoint"] === undefined ? {} : { endpoint: values["cloudfront-endpoint"] });
	const dryRun = values["dry-run"] === true;
	const where = `${store.name}${values.prefix === undefined ? "" : `/${values.prefix}/`}`;
	let report: UploadReport;
	try {
		report = await uploadSite(store, files, { ...(values.prefix === undefined ? {} : { prefix: values.prefix }), retainAssetsDays: retain, dryRun, invalidator });
	} catch (error) {
		if (error instanceof UploadStopped) toSummary(`${where}: **stopped** in phase ${error.phase + 1}, ${PHASES[error.phase]}; nothing deleted, nothing invalidated.\n\n${error.failed.map((f) => `- \`${f.key}\`: ${f.error}`).join("\n")}\n`);
		throw error;
	}
	const verb = dryRun ? "to write" : "written";
	const lines = [
		...report.phases.map((phase, index) => `phase ${index + 1}, ${phase.phase}: ${phase.written.length} ${verb}, ${phase.unchanged} unchanged`),
		`phase 4, what the build no longer has: ${report.deleted.length} ${dryRun ? "to delete" : "deleted"}, ${report.marked.length} hashed file${report.marked.length === 1 ? "" : "s"} ${dryRun ? "to mark" : "marked"} as out of the build, ${report.retained.length} kept until ${retain} days out of it`,
		`phase 5, the invalidation: ${report.invalidation !== null ? `${report.invalidation} (${report.invalidationPaths.join(" ")})` : dryRun ? `${report.invalidationPaths.join(" ")}, made by every upload with --distribution` : "none (no --distribution)"}`,
	];
	const summary = `${files.length} files from ${values.dir} to ${where}${dryRun ? " (dry run: nothing changed)" : ""}, in ${Math.round(performance.now() - started)} ms`;
	for (const line of lines) console.log(line);
	console.log(summary);
	toSummary(`${where}\n\n${summary}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(message(error));
		process.exit(1);
	});
}
