/**
 * Empties the data API's bucket of the tree it holds, once, for the change to
 * layout 3 (ADR-0038), so that the runs workflow can publish layout 3 into it:
 *
 *     bun scripts/migrate-core-series.ts --bucket NAME [--apply] [--region us-east-2] [--endpoint URL]
 *                                        [--cloudfront-distribution ID]
 *
 *   --bucket NAME   the stage's API bucket (its apiBucket output, the runs workflow's variable
 *                   API_BUCKET); never the Runs bucket, which this refuses (below)
 *   --apply         delete; without it, a dry run: lists what it would delete and deletes nothing
 *   --region R      the bucket's Region (default us-east-2, every -runs stage's)
 *   --endpoint URL  a stand-in for S3, path-style; the tests use it
 *   --cloudfront-distribution ID
 *                   with --apply, once v1/ is empty, ask the distribution to drop what its edges
 *                   hold of /v1/* (one invalidation; the edges hold a file 300 seconds at most
 *                   anyway, its Cache-Control)
 *
 * Why. Layout 3 keys every Series on benchmark, params, build, target and
 * service, so every Series' id changed, and target and service replaced
 * instance_type and availability_zone_id in every file. The upload
 * (scripts/upload-api.ts) deletes nothing and refuses a bucket that holds a
 * key its tree does not, so it cannot replace a tree of layout 2 with one of
 * layout 3: every Series file and month file of layout 2 is under an id
 * layout 3 does not have. The API had no reader yet (2026-11-30), so v1/ is
 * emptied and layout 3 published whole, as a new baseline, rather than
 * carried beside layout 2. The Runs, the Runs repository
 * (smrdotgg/ledgermath-runs) and the Runs bucket's runs/, boots/ and blobs/
 * are never touched (ADR-0029, rule 2: only the Run record is forever): a
 * Series is derived from them anew.
 *
 * What it does, in order, and what it refuses:
 *
 * 1. Lists every key of the bucket. If any key is outside v1/ (runs/,
 *    boots/, blobs/, or anything else), it deletes nothing and exits 1: the
 *    API bucket holds v1/ and nothing else, so such a bucket is not it (the
 *    Runs bucket holds runs/, boots/ and blobs/, and the public blobs'
 *    bucket blobs/).
 * 2. Reads v1/index.json, when there is one. If it gives layout 3 or later,
 *    the bucket already holds the new tree: it deletes nothing and exits 1.
 *    A table of contents it cannot read does not stop it.
 * 3. Without --apply, says how many objects it would delete, and the first
 *    of them, and exits 0.
 * 4. With --apply, deletes every key under v1/, at most 16 at a time, one
 *    signed DELETE each, then lists the bucket again: exits 0 when v1/ is
 *    empty, 1 (naming the keys) when a delete failed or a key remains. Run
 *    again, it deletes what is left.
 * 5. With --cloudfront-distribution as well, invalidates /v1/* on it.
 *
 * Credentials come from the environment (AWS_ACCESS_KEY_ID,
 * AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN), as for the other scripts that
 * write to a bucket: for instance in a subshell,
 *     ( eval "$(aws configure export-credentials --profile PROFILE --format env)" && bun scripts/migrate-core-series.ts --bucket NAME )
 *
 * The migration, start to end (also in ADR-0038 and the pull request that
 * made layout 3):
 *
 * 0. Merge the change to main while no runs workflow is in progress; let no
 *    scheduled run publish meanwhile (its gate fails anyway: its tree is of
 *    layout 3, the one before of layout 2, and no human declared a new
 *    baseline, so it publishes nothing).
 * 1. Confirm the Runs need nothing: the Runs repository
 *    (smrdotgg/ledgermath-runs) and the Runs bucket (runs/, boots/, blobs/)
 *    are not changed by this migration, and no Run file is rewritten.
 * 2. Dry run, then apply, on the API bucket (API_BUCKET):
 *        bun scripts/migrate-core-series.ts --bucket <API_BUCKET>
 *        bun scripts/migrate-core-series.ts --bucket <API_BUCKET> --apply
 * 3. Rebuild and publish layout 3, declaring the new baseline, which also
 *    redeploys ledgermath.com from the bucket when the publish succeeds:
 *        gh workflow run runs.yml --ref main -f new_baseline=true
 *    Its gate holds the new tree against the last tree of layout 2 kept as
 *    the artifact api: every Run that tree published must be in the new
 *    one, whatever its Series' new id (scripts/lib/api-check.ts,
 *    checkStability).
 * 4. Optionally, invalidate the edge's copies, so readers get layout 3 at
 *    once rather than within 300 seconds:
 *        aws cloudfront create-invalidation --distribution-id <ID> --paths '/v1/*'
 *    and confirm:
 *        curl -s https://api.ledgermath.com/v1/index.json | jq .layout     # 3
 *
 * Writes what it did, or why it stopped, to the step's summary
 * ($GITHUB_STEP_SUMMARY) when there is one. Exit 0 when done (or, without
 * --apply, when it would do it), 1 when refused or when a delete failed, 2
 * on a bad command line.
 */

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { TREE_PREFIX } from "../infra/runs/api-bucket";
import { RUNS_REGION } from "../infra/runs/stages";
import { CORE_SERIES_SINCE_LAYOUT } from "./lib/api";
import { inParallel } from "./lib/api-upload";
import { S3Bucket } from "./lib/bucket";
import { credentialsFromEnvironment, type Fetch, hasDotSegment, type S3Credentials } from "./lib/s3-create";
import { amzDate, encodeUriPath, sha256Hex, signV4 } from "./lib/sigv4";

const USAGE = "usage: bun scripts/migrate-core-series.ts --bucket NAME [--apply] [--region R] [--endpoint URL] [--cloudfront-distribution ID]";

/** The table of contents' key, whose layout says which tree the bucket holds. */
export const INDEX_KEY = `${TREE_PREFIX}index.json`;
/** Deletes in flight at once, at most. */
export const DELETES_AT_ONCE = 16;
/** How many keys a refusal or a dry run names; the rest are counted. */
export const KEYS_NAMED = 20;
/** The paths the invalidation names: every file of the tree. */
export const INVALIDATED_PATHS = ["/v1/*"] as const;

/** The bucket, as the migration sees it. */
export interface MigrationStore {
	readonly name: string;
	/** Every key, in byte order. */
	list(): Promise<string[]>;
	/** The bytes of a key, or null when there is none. */
	read(key: string): Promise<Uint8Array | null>;
	/** Deletes a key; throws, saying why, when S3 does not. */
	remove(key: string): Promise<void>;
}

export interface S3MigrationStoreOptions {
	/** The keys to use, asked for before every request; without it, the environment's. */
	credentials?: () => S3Credentials;
	/** Another endpoint than AWS's: a stand-in for S3 in the tests. */
	endpoint?: string;
	fetcher?: Fetch;
}

/** The SHA-256 of nothing, for a DELETE, which has no body. */
const EMPTY_SHA256 = sha256Hex(new Uint8Array());

/** The API bucket in S3: listed and read with the client the other scripts use, each key deleted with one signed DELETE. */
export class S3MigrationStore implements MigrationStore {
	readonly name: string;
	private readonly endpoint: string;
	private readonly reader: S3Bucket;

	constructor(
		private readonly bucket: string,
		private readonly region: string,
		private readonly options: S3MigrationStoreOptions = {},
	) {
		this.name = `s3://${bucket}`;
		this.endpoint = (options.endpoint ?? `https://s3.${region}.amazonaws.com`).replace(/\/+$/, "");
		this.reader = new S3Bucket(bucket, region, { credentials: () => this.credentials(), ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }) });
	}

	private credentials(): S3Credentials {
		return this.options.credentials?.() ?? credentialsFromEnvironment();
	}

	async list(): Promise<string[]> {
		return (await this.reader.list("")).map((object) => object.key);
	}

	read(key: string): Promise<Uint8Array | null> {
		return this.reader.get(key);
	}

	async remove(key: string): Promise<void> {
		if (hasDotSegment(key)) throw new Error(`${key}: a key with a "." or ".." segment cannot be sent by name`);
		const canonicalUri = `/${encodeUriPath(this.bucket)}/${encodeUriPath(key)}`;
		const url = new URL(`${this.endpoint}${canonicalUri}`);
		const date = amzDate(new Date());
		const credentials = this.credentials();
		const headers: Array<[string, string]> = [["host", url.host], ["x-amz-content-sha256", EMPTY_SHA256], ["x-amz-date", date]];
		if (credentials.sessionToken) headers.push(["x-amz-security-token", credentials.sessionToken]);
		const signed = signV4({
			method: "DELETE",
			canonicalUri,
			canonicalQuery: "",
			headers,
			payloadSha256: EMPTY_SHA256,
			amzDate: date,
			region: this.region,
			service: "s3",
			accessKeyId: credentials.accessKeyId,
			secretAccessKey: credentials.secretAccessKey,
		});
		const sent: Record<string, string> = Object.fromEntries(headers.filter(([name]) => name !== "host"));
		sent.authorization = signed.authorization;
		const response = await (this.options.fetcher ?? fetch)(url, { method: "DELETE", headers: sent });
		const text = await response.text().catch(() => "");
		// S3 answers 204 to a DELETE, whether or not the key was there.
		if (response.status === 204 || response.status === 200) return;
		const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? "no error code";
		throw new Error(`DELETE ${this.name}/${key} answered ${response.status}, ${code}`);
	}
}

/** The migration would touch something it must not, or has nothing to do: nothing was deleted. */
export class Refused extends Error {
	constructor(
		message: string,
		readonly keys: readonly string[] = [],
	) {
		super(message);
		this.name = "Refused";
	}
}

export interface MigrationResult {
	/** Whether it deleted (--apply), or only said what it would. */
	applied: boolean;
	/** The keys under v1/ it found, in byte order. */
	found: string[];
	/** The layout the table of contents gave; null when it gave none or could not be read; undefined when there was none. */
	layout: number | null | undefined;
	/** How many it deleted. */
	deleted: number;
}

/** Names at most KEYS_NAMED keys, and counts the rest. */
export function named(keys: readonly string[]): string {
	const shown = keys.slice(0, KEYS_NAMED).join(", ");
	return keys.length > KEYS_NAMED ? `${shown}, and ${keys.length - KEYS_NAMED} more` : shown;
}

/** The layout a table of contents' bytes give; null when they give none, or are not JSON. */
export function layoutOf(bytes: Uint8Array): number | null {
	try {
		const index = JSON.parse(new TextDecoder().decode(bytes)) as { layout?: unknown } | null;
		const layout = index?.layout;
		return typeof layout === "number" && Number.isInteger(layout) && layout >= 1 ? layout : null;
	} catch {
		return null;
	}
}

/**
 * Empties v1/ of the bucket, with apply; without, says what it would delete.
 * Throws Refused, having deleted nothing, when the bucket holds a key outside
 * v1/ or its table of contents gives layout 3 or later, and an Error, once
 * every delete started has ended, when a delete failed or a key under v1/
 * remains.
 */
export async function migrate(store: MigrationStore, options: { apply: boolean; log?: (line: string) => void }): Promise<MigrationResult> {
	const log = options.log ?? (() => {});
	const keys = await store.list();
	const outside = keys.filter((key) => !key.startsWith(TREE_PREFIX));
	if (outside.length > 0) {
		throw new Refused(
			`${store.name} holds ${outside.length} key${outside.length === 1 ? "" : "s"} outside ${TREE_PREFIX} (${named(outside)}): it is not the API bucket, which holds ${TREE_PREFIX} and nothing else, and nothing was deleted`,
			outside,
		);
	}
	const found = keys.filter((key) => key.startsWith(TREE_PREFIX));
	let layout: number | null | undefined;
	if (found.includes(INDEX_KEY)) {
		const bytes = await store.read(INDEX_KEY);
		layout = bytes === null ? undefined : layoutOf(bytes);
		if (typeof layout === "number" && layout >= CORE_SERIES_SINCE_LAYOUT) {
			throw new Refused(`${store.name}'s ${INDEX_KEY} gives layout ${layout}: the bucket already holds a tree of layout ${CORE_SERIES_SINCE_LAYOUT} or later, and there is nothing to migrate; nothing was deleted`);
		}
	}
	log(`${store.name}: ${keys.length} keys, every one under ${TREE_PREFIX}; its table of contents gives ${layout === undefined ? "nothing (there is none)" : layout === null ? "no layout it could read" : `layout ${layout}`}`);
	if (!options.apply) {
		log(`dry run: would delete ${found.length} object${found.length === 1 ? "" : "s"} under ${TREE_PREFIX}${found.length === 0 ? "" : ` (${named(found)})`}; nothing was deleted. Add --apply to delete them.`);
		return { applied: false, found, layout, deleted: 0 };
	}
	const failed: Array<{ key: string; error: string }> = [];
	let deleted = 0;
	await inParallel(found, DELETES_AT_ONCE, async (key) => {
		try {
			await store.remove(key);
			deleted++;
		} catch (error) {
			failed.push({ key, error: error instanceof Error ? error.message : String(error) });
		}
	});
	const left = (await store.list()).filter((key) => key.startsWith(TREE_PREFIX));
	log(`deleted ${deleted} of ${found.length} object${found.length === 1 ? "" : "s"} under ${TREE_PREFIX}; ${left.length} remain`);
	if (failed.length > 0 || left.length > 0) {
		const failures = failed.sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, KEYS_NAMED).map((one) => `${one.key}: ${one.error}`);
		throw new Error(
			`${failed.length} delete${failed.length === 1 ? "" : "s"} failed and ${left.length} key${left.length === 1 ? "" : "s"} remain under ${TREE_PREFIX}${left.length === 0 ? "" : ` (${named(left)})`}` +
				`${failures.length === 0 ? "" : `:\n${failures.join("\n")}`}\nRun again to delete what is left.`,
		);
	}
	return { applied: true, found, layout, deleted };
}

/** Asks a CloudFront distribution to drop what its edges hold of the tree: one invalidation of INVALIDATED_PATHS. Returns its id. */
export type Invalidate = (distribution: string, paths: readonly string[]) => Promise<string>;

export const invalidateWithCloudFront: Invalidate = async (distribution, paths) => {
	const { CloudFrontClient, CreateInvalidationCommand } = await import("@aws-sdk/client-cloudfront");
	const client = new CloudFrontClient({ region: "us-east-1" });
	const answer = await client.send(
		new CreateInvalidationCommand({
			DistributionId: distribution,
			InvalidationBatch: { CallerReference: `migrate-core-series-${Date.now()}`, Paths: { Quantity: paths.length, Items: [...paths] } },
		}),
	);
	return answer.Invalidation?.Id ?? "(no id given)";
};

/** The steps that follow the deletion, in words, with their commands. */
export function nextSteps(bucket: string, distribution: string | undefined): string[] {
	return [
		"next:",
		"  1. the Runs repository (smrdotgg/ledgermath-runs) and the Runs bucket (runs/, boots/, blobs/) need nothing: no Run is changed",
		`  2. ${bucket === "" ? "" : `v1/ of ${bucket} is empty; `}publish layout 3 as a new baseline, which redeploys ledgermath.com when it succeeds:`,
		"       gh workflow run runs.yml --ref main -f new_baseline=true",
		"  3. once it has published, optionally drop the edge's copies, and confirm the layout:",
		`       aws cloudfront create-invalidation --distribution-id ${distribution ?? "<DISTRIBUTION_ID>"} --paths '/v1/*'`,
		"       curl -s https://api.ledgermath.com/v1/index.json | jq .layout     # 3",
	];
}

function toSummary(text: string): void {
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### The API bucket's migration to layout ${CORE_SERIES_SINCE_LAYOUT}\n\n${text}\n`);
}

/** The command line: its exit code. */
export async function main(argv: readonly string[], dependencies: { store?: (bucket: string, region: string, endpoint: string | undefined) => MigrationStore; invalidate?: Invalidate } = {}): Promise<number> {
	let values: { bucket?: string; apply?: boolean; region?: string; endpoint?: string; "cloudfront-distribution"?: string };
	try {
		values = parseArgs({
			args: [...argv],
			options: { bucket: { type: "string" }, apply: { type: "boolean" }, region: { type: "string" }, endpoint: { type: "string" }, "cloudfront-distribution": { type: "string" } },
			strict: true,
			allowPositionals: false,
		}).values;
	} catch (error) {
		console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
		return 2;
	}
	if (!values.bucket) {
		console.error(USAGE);
		return 2;
	}
	const distribution = values["cloudfront-distribution"];
	if (distribution !== undefined && !/^[A-Z0-9]{1,64}$/.test(distribution)) {
		console.error(`${distribution} is not a CloudFront distribution's id: upper-case letters and digits\n${USAGE}`);
		return 2;
	}
	const region = values.region ?? RUNS_REGION;
	const store = (dependencies.store ?? ((bucket, r, endpoint) => new S3MigrationStore(bucket, r, endpoint === undefined ? {} : { endpoint })))(values.bucket, region, values.endpoint);
	const lines: string[] = [];
	const log = (line: string): void => {
		lines.push(line);
		console.log(line);
	};
	try {
		const result = await migrate(store, { apply: values.apply === true, log });
		let code = 0;
		if (result.applied && distribution !== undefined) {
			// The bucket is already empty: a failed invalidation, which is optional, must not hide the step that publishes the tree again.
			try {
				const id = await (dependencies.invalidate ?? invalidateWithCloudFront)(distribution, INVALIDATED_PATHS);
				log(`asked CloudFront distribution ${distribution} to drop its copies of ${INVALIDATED_PATHS.join(", ")} (invalidation ${id})`);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(
					`the invalidation of CloudFront distribution ${distribution} failed: ${message}. v1/ of ${values.bucket} is already empty, so publish layout ${CORE_SERIES_SINCE_LAYOUT} now (step 2 below); step 3 invalidates the edge's copies by hand`,
				);
				lines.push(`**The invalidation failed:** ${message}. v1/ of ${values.bucket} is already empty: publish layout ${CORE_SERIES_SINCE_LAYOUT} now (step 2 below).`);
				code = 1;
			}
		}
		if (result.applied) for (const line of nextSteps(values.bucket, distribution)) log(line);
		toSummary(lines.join("\n"));
		return code;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(error instanceof Refused ? `refused: ${message}` : message);
		toSummary(`${lines.join("\n")}\n\n**${error instanceof Refused ? "Refused" : "Stopped"}:** ${message}`);
		return 1;
	}
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
