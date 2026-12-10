/**
 * A bucket laid out like a -runs stage's (runs/, boots/, blobs/sha256/). Two
 * implementations: the S3 bucket itself, through Bun's own S3 client, and a
 * directory with the same layout, read only, for tests and local copies.
 *
 * The S3 client takes its credentials from the environment
 * (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN), as
 * aws-actions/configure-aws-credentials sets them in a workflow, unless it is
 * given them (scripts/copy-bucket.ts reads one bucket and writes another, in
 * two accounts). Locally, with the profile of the stage whose bucket it is
 * (infra/runs/stages.ts: tabot-production for production-runs, tabot-dev for
 * any other), in a subshell, so that the shell keeps no keys that would reach
 * a deploy (infra/runs/deploy-account.ts):
 *
 *     (eval "$(aws configure export-credentials --profile tabot-production --format env)" && bun scripts/...)
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { type CreateAnswer, createObject, credentialsFromEnvironment, type S3Credentials } from "./s3-create";

export type { CreateAnswer, S3Credentials };

export interface BucketObject {
	key: string;
	size: number;
	/**
	 * The ETag's 32 hex digits, when it has that shape. For a single-part upload
	 * with SSE-S3 or no encryption it is the MD5 of the bytes; under SSE-KMS or
	 * SSE-C it has the same shape and is not. So a match with the MD5 of some
	 * bytes shows they are the object's, and a mismatch shows nothing.
	 */
	etag: string | null;
}

export interface BucketPage {
	objects: BucketObject[];
	/** The token for the next page, or undefined when this was the last page. */
	nextContinuationToken: string | undefined;
}

export interface Bucket {
	/** Every object whose key starts with prefix, in key order. */
	list(prefix: string): Promise<BucketObject[]>;
	/** An object's bytes, or null when there is no such key. */
	get(key: string): Promise<Uint8Array | null>;
	/** What this bucket is, for messages. */
	readonly name: string;
	/** One page of objects whose key starts with prefix, when the bucket paginates. */
	listPage?(prefix: string, continuationToken?: string): Promise<BucketPage>;
	/** Drops any cached underlying client so the next request starts fresh. */
	reset?(): void;
}

const ETAG_HEX = /^"?([0-9a-f]{32})"?$/;

export function md5Of(bytes: Uint8Array): string {
	return createHash("md5").update(bytes).digest("hex");
}

/** An ETag's 32 hex digits, or null when it does not have that shape (a multipart upload's has a -<parts> suffix). */
export function etagHex(etag: string | undefined): string | null {
	return ETAG_HEX.exec(etag ?? "")?.[1] ?? null;
}

export interface S3BucketOptions {
	/**
	 * The keys to use, asked for before every request, so a provider can
	 * renew them before they expire. Without it, the environment's.
	 */
	credentials?: () => S3Credentials;
	/** Another endpoint than AWS's, path-style: a stand-in for S3 in the tests. */
	endpoint?: string;
}

/** What a HEAD of an object says. */
export interface ObjectHead {
	size: number;
	/** As BucketObject.etag. */
	etag: string | null;
	contentType: string;
}

/** A bucket that can also say what an object is, and add one. */
export interface WritableBucket extends Bucket {
	/** An object's size, ETag and Content-Type, or null when there is no such key. */
	head(key: string): Promise<ObjectHead | null>;
	/**
	 * Creates the object in one request, with exactly this Content-Type, only
	 * if the key does not exist: "created"; "exists" or "conflict" when the
	 * key exists or a conflicting write of it is in progress, and nothing was
	 * written. It never replaces an object.
	 */
	create(key: string, bytes: Uint8Array, contentType: string): Promise<CreateAnswer>;
}

/**
 * What an error from S3 says, without anything that could carry a key: its
 * code and message, never a URL, a request or a response body.
 */
export function describeS3Error(error: unknown): string {
	if (typeof error !== "object" || error === null) return String(error).replace(/https?:\/\/\S+/g, "<url>");
	const { code, name, message, cause } = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
	const label = typeof code === "string" && code !== "" ? code : typeof name === "string" && name !== "Error" ? name : "";
	const text = typeof message === "string" ? message.replace(/https?:\/\/\S+/g, "<url>") : "";
	const base = label === "" ? (text === "" ? "Error" : text) : text === "" ? label : `${label}: ${text}`;
	if (typeof code !== "string" && typeof cause === "object" && cause !== null && typeof (cause as { code?: unknown }).code === "string") {
		return `${base} (${describeS3Error(cause)})`;
	}
	return base;
}

/**
 * Bun's S3 client's words for a request it got no readable answer to: the
 * connection was refused, closed, reset or timed out (the error's code is then
 * the client's own name for it: ConnectionClosed, ConnectionRefused…), or S3,
 * or something in front of it, answered an error with an empty body (code
 * UnknownError). An error answer S3 writes itself has S3's code and words.
 */
export const NO_READABLE_ANSWER = "an unexpected error has occurred";

/**
 * S3's codes for an answer that may pass, which S3 asks to be tried again
 * (500 InternalError, 503 ServiceUnavailable and SlowDown, 400
 * RequestTimeout), and the client's code for an error answer it could not read
 * as S3's (an empty body, or a page from something in front of S3: a 502).
 */
const MAY_PASS_CODES: ReadonlySet<string> = new Set(["InternalError", "ServiceUnavailable", "SlowDown", "RequestTimeout", "UnknownError"]);
/** A connection that failed, as Node and Bun name it in an error's code. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
	"ConnectionClosed",
	"ConnectionRefused",
	"ConnectionReset",
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"EPIPE",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"Timeout",
]);

/**
 * S3's codes for an answer about the request itself, which a read or listing
 * can meet (S3's "Error responses"): the keys, the signature, the clock, the
 * bucket, the address, the object's state, a condition. Each is the same
 * answer however often the request is made. A code of this list decides
 * whatever words come with it: Bun's client keeps its generic words when S3's
 * body names a code but no message.
 */
const WILL_NOT_PASS_CODES: ReadonlySet<string> = new Set([
	"AccessDenied",
	"AccountProblem",
	"AllAccessDisabled",
	"AuthorizationHeaderMalformed",
	"AuthorizationQueryParametersError",
	"CredentialsNotSupported",
	"ExpiredToken",
	"IllegalLocationConstraintException",
	"IncorrectEndpoint",
	"InvalidAccessKeyId",
	"InvalidAccessPoint",
	"InvalidArgument",
	"InvalidBucketName",
	"InvalidBucketState",
	"InvalidObjectState",
	"InvalidPayer",
	"InvalidRange",
	"InvalidRequest",
	"InvalidSecurity",
	"InvalidToken",
	"InvalidURI",
	"KeyTooLongError",
	"MethodNotAllowed",
	"MissingSecurityHeader",
	"NoSuchBucket",
	"NoSuchKey",
	"NoSuchVersion",
	"NotImplemented",
	"NotModified",
	"NotSignedUp",
	"PermanentRedirect",
	"PreconditionFailed",
	"Redirect",
	"RequestHeaderSectionTooLarge",
	"RequestTimeTooSkewed",
	"SignatureDoesNotMatch",
	"TemporaryRedirect",
	"TokenRefreshRequired",
]);

/**
 * Whether a failed read may succeed if it is made again. The error's code
 * decides when it says: one of S3's codes for a load or a fault of its own,
 * the client's code for an error answer it could not read as S3's, or a
 * connection's failure, may pass; one of S3's codes for an answer about the
 * request itself (AccessDenied, InvalidAccessKeyId, ExpiredToken…) will not,
 * whatever words come with it. Only when the code says neither (none at all,
 * or a name the client gives a failure of its own that is not listed here) do
 * the words decide: the client's generic words for a request that got no
 * readable answer may pass, and anything else will not. A missing key is no
 * failure at all: the store answers null.
 */
export function mayPass(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	if (typeof code === "string") {
		if (MAY_PASS_CODES.has(code) || CONNECTION_CODES.has(code)) return true;
		if (WILL_NOT_PASS_CODES.has(code)) return false;
	}
	return message === NO_READABLE_ANSWER;
}

/** Whether `error`, or its `cause` when `error` does not itself carry a permanent S3 code, may pass. */
function mayPassOrCause(error: unknown): boolean {
	if (mayPass(error)) return true;
	if (typeof error !== "object" || error === null) return false;
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	if (typeof code === "string" && WILL_NOT_PASS_CODES.has(code)) return false;
	return cause !== undefined && mayPass(cause);
}

/**
 * What the tries of one request met, in words true of all of them: the one
 * answer, when every try met it, or each answer met with how many times, in
 * the order first met.
 */
export function metOnTries(whys: readonly string[]): string {
	const counted = new Map<string, number>();
	for (const why of whys) counted.set(why, (counted.get(why) ?? 0) + 1);
	if (counted.size === 1) return whys.length === 1 ? `${whys[0]}` : `${whys[0]}, on each of ${whys.length} tries`;
	return `${whys.length} tries met: ${[...counted].map(([why, times]) => `${why} (${times === 1 ? "once" : `${times} times`})`).join(", ")}; the last: ${whys.at(-1)}`;
}

export interface RetryOptions {
	/** Tries in all, the first among them (default 8). */
	tries?: number;
	/** The pause before the second try, in ms (default 500), doubled before each later one up to maxPause (default 8,000). */
	firstPause?: number;
	maxPause?: number;
	/** Reads in flight at once, at most, however many are asked for (default 16); one waiting out its pause is not in flight. */
	inFlight?: number;
	/** For tests: the wait, and a number in [0, 1) that sets each pause between half and all of its length. */
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	/** Told of each failed try that will be made again. */
	log?: (line: string) => void;
}

export interface RetryRunner {
	readonly retried: () => number;
	run<T>(label: string, request: () => Promise<T>, options?: { checkCause?: boolean; onRetry?: () => void }): Promise<T>;
}

/**
 * Shared bounded-concurrency retry loop for S3 reads and listings (used by
 * retryingStore in scripts/lib/blobs.ts and retryingBucket here).
 */
export function createRetrier(options: RetryOptions = {}): RetryRunner {
	const tries = options.tries ?? 8;
	const firstPause = options.firstPause ?? 500;
	const maxPause = options.maxPause ?? 8_000;
	const limit = options.inFlight ?? 16;
	const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
	const random = options.random ?? Math.random;
	const log = options.log ?? ((line: string) => console.error(line));
	if (!(tries >= 1) || !(limit >= 1)) throw new Error(`tries and inFlight must be at least 1, not ${tries} and ${limit}`);
	let inFlight = 0;
	const waiting: Array<() => void> = [];
	let retried = 0;
	const slot = async (): Promise<void> => {
		if (inFlight < limit) {
			inFlight++;
			return;
		}
		await new Promise<void>((resolve) => waiting.push(resolve));
	};
	const release = (): void => {
		const next = waiting.shift();
		if (next === undefined) inFlight--;
		else next(); // the slot passes to the next request waiting
	};
	return {
		retried: () => retried,
		async run(label, request, runOptions) {
			// What each try met, for the error that ends the request: true of every try, not only the last.
			const whys: string[] = [];
			const retryable = runOptions?.checkCause ? mayPassOrCause : mayPass;
			for (let attempt = 1; ; attempt++) {
				await slot();
				let failure: unknown;
				try {
					return await request();
				} catch (error) {
					failure = error;
				} finally {
					release();
				}
				// The error's code and words, never a URL: the client's code is the only
				// place it says why a request got no readable answer.
				const why = describeS3Error(failure);
				whys.push(why);
				if (!retryable(failure)) {
					throw new Error(`${label}: ${metOnTries(whys)} (not tried again: an answer about the request itself)`, { cause: failure });
				}
				if (attempt >= tries) throw new Error(`${label}: ${metOnTries(whys)}`, { cause: failure });
				runOptions?.onRetry?.();
				const pause = Math.min(maxPause, firstPause * 2 ** (attempt - 1));
				const wait = Math.round(pause / 2 + (random() * pause) / 2);
				retried++;
				log(`${label}: ${why}; try ${attempt + 1} of ${tries} in ${wait} ms`);
				await sleep(wait);
			}
		},
	};
}

/**
 * A bucket whose reads and listings survive a failure that may pass (mayPass):
 * each GET and each listing page (via listPage when the bucket provides it, so
 * a dropped connection on page 45 retries page 45 rather than discarding pages
 * 1-44) is made again up to `tries` times in all, resetting the underlying
 * client before retrying so a poisoned pooled connection is not reused.
 */
export function retryingBucket(bucket: Bucket, options: RetryOptions = {}): Bucket & { readonly retried: () => number } {
	const retrier = createRetrier(options);
	const retryOptions = { checkCause: true, onRetry: () => bucket.reset?.() };
	return {
		name: bucket.name,
		retried: retrier.retried,
		async list(prefix) {
			if (typeof bucket.listPage !== "function") {
				return retrier.run(`LIST ${bucket.name}/${prefix}`, () => bucket.list(prefix), retryOptions);
			}
			const listPage = bucket.listPage.bind(bucket);
			const objects: BucketObject[] = [];
			let continuationToken: string | undefined;
			for (let pageNumber = 1; ; pageNumber++) {
				const token = continuationToken;
				const page = await retrier.run(`LIST ${bucket.name}/${prefix} (page ${pageNumber})`, () => listPage(prefix, token), retryOptions);
				objects.push(...page.objects);
				continuationToken = page.nextContinuationToken;
				if (continuationToken === undefined) break;
			}
			return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		},
		get(key) {
			return retrier.run(`GET ${bucket.name}/${key}`, () => bucket.get(key), retryOptions);
		},
	};
}

export class S3Bucket implements WritableBucket {
	readonly name: string;
	private current: { credentials: S3Credentials | undefined; client: Bun.S3Client } | undefined;

	constructor(
		private readonly bucket: string,
		private readonly region: string,
		private readonly options: S3BucketOptions = {},
	) {
		this.name = `s3://${bucket}`;
	}

	/** The client for the keys of the moment: a new one when the provider hands out new keys. */
	private client(): Bun.S3Client {
		const credentials = this.options.credentials?.();
		if (this.current === undefined || this.current.credentials !== credentials) {
			this.current = {
				credentials,
				client: new Bun.S3Client({
					bucket: this.bucket,
					region: this.region,
					...(this.options.endpoint === undefined ? {} : { endpoint: this.options.endpoint }),
					...(credentials ?? {}),
				}),
			};
		}
		return this.current.client;
	}

	/** Discards the cached Bun S3Client so the next request opens a fresh connection. */
	reset(): void {
		this.current = undefined;
	}

	async listPage(prefix: string, continuationToken?: string): Promise<BucketPage> {
		const page = await this.client().list({ prefix, continuationToken });
		const objects: BucketObject[] = [];
		for (const object of page.contents ?? []) {
			if (object.size === undefined) throw new Error(`${this.name}: listing gave no size for ${object.key}`);
			objects.push({ key: object.key, size: object.size, etag: etagHex(object.eTag) });
		}
		return { objects, nextContinuationToken: page.isTruncated ? page.nextContinuationToken : undefined };
	}

	async list(prefix: string): Promise<BucketObject[]> {
		const objects: BucketObject[] = [];
		let continuationToken: string | undefined;
		do {
			const page = await this.listPage(prefix, continuationToken);
			objects.push(...page.objects);
			continuationToken = page.nextContinuationToken;
		} while (continuationToken !== undefined);
		return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	}

	async get(key: string): Promise<Uint8Array | null> {
		try {
			return await this.client().file(key).bytes();
		} catch (error) {
			if ((error as { code?: unknown }).code === "NoSuchKey") return null;
			throw error;
		}
	}

	async head(key: string): Promise<ObjectHead | null> {
		try {
			const stat = await this.client().file(key).stat();
			return { size: stat.size, etag: etagHex(stat.etag), contentType: stat.type };
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			if (code === "NoSuchKey" || code === "NotFound") return null;
			throw error;
		}
	}

	/**
	 * One PutObject with If-None-Match: * (scripts/lib/s3-create.ts), not the
	 * client's write: S3 writes it only if the key does not exist, so nothing
	 * is ever replaced, and the client could neither send that header nor keep
	 * a type exact (it adds ";charset=utf-8" to application/json and
	 * text/plain). The body's SHA-256 is signed, so S3 refuses bytes other
	 * than these.
	 */
	async create(key: string, bytes: Uint8Array, contentType: string): Promise<CreateAnswer> {
		return createObject({
			endpoint: this.options.endpoint ?? `https://s3.${this.region}.amazonaws.com`,
			bucket: this.bucket,
			key,
			region: this.region,
			credentials: this.options.credentials?.() ?? credentialsFromEnvironment(),
			contentType,
			body: bytes,
			payloadSha256: createHash("sha256").update(bytes).digest("hex"),
		});
	}
}

/** A directory laid out like the bucket. Keys are paths from its root, with forward slashes. */
export class DirectoryBucket implements Bucket {
	readonly name: string;

	constructor(private readonly root: string) {
		this.name = root;
	}

	async list(prefix: string): Promise<BucketObject[]> {
		if (!existsSync(this.root)) return [];
		return readdirSync(this.root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => relative(this.root, join(entry.parentPath, entry.name)).split(sep).join("/"))
			.filter((key) => key.startsWith(prefix))
			.sort()
			.map((key) => {
				const path = join(this.root, key);
				return { key, size: statSync(path).size, etag: md5Of(readFileSync(path)) };
			});
	}

	async get(key: string): Promise<Uint8Array | null> {
		const path = join(this.root, key);
		return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
	}
}
