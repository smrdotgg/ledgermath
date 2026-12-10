/**
 * The copy job: copies Run files and boot summaries from the bucket into a
 * checkout of the Runs repository, byte for byte, under the same paths
 * (runs/<yyyy>/<mm>/<dd>/<id>.json, boots/<yyyy>/<mm>/<dd>/<boot>.json).
 *
 *     bun scripts/copy-runs.ts --bucket NAME [--region R] REPOSITORY
 *     bun scripts/copy-runs.ts --from-directory DIR REPOSITORY
 *
 * It only ever adds files, and stops loudly rather than change one:
 *
 *   - A file the repository already holds must be the bucket's, byte for byte.
 *     An ETag that matches the file's MD5 shows it is; an ETag that does not
 *     shows nothing (under SSE-KMS it is not an MD5), so then the object is
 *     downloaded and the bytes compared. A file whose bytes differ stops the job.
 *   - A key under runs/ or boots/ not shaped like a Run file or boot summary
 *     stops the job.
 *   - No path from the repository directory down to a file may pass through a
 *     symbolic link: one stops the job.
 *   Each of these is checked for every key before anything is written.
 *   - Each new file is written under an unpredictable temporary name, created
 *     exclusively, written whole, flushed and read back (a write that comes
 *     up short stops the job and adds no part of the file), then linked to its
 *     name, which fails rather than replace a file that appeared there
 *     meanwhile; that stops the job too (addFile, scripts/lib/runs-repository.ts).
 *
 * Run twice, the second run adds nothing. It does not commit: the workflow does.
 * Credentials for --bucket come from the environment (scripts/lib/bucket.ts),
 * and --bucket wraps S3Bucket in retryingBucket so transient S3/connection
 * failures are retried cleanly per listing page and per GET.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { type Bucket, type BucketObject, DirectoryBucket, md5Of, retryingBucket, S3Bucket } from "./lib/bucket";
import { addFile, lstatOrNull, RUNS_BUCKET_REGION, symlinkOnPath } from "./lib/runs-repository";

/** What is copied, and the only shape a key under those prefixes may have. */
export const COPIED_PREFIXES = ["runs/", "boots/"] as const;
/** Bucket GETs in flight at once, by default. */
export const READS_IN_FLIGHT = 16;
const KEY = /^(runs|boots)\/[0-9]{4}\/[0-9]{2}\/[0-9]{2}\/[0-9A-Za-z][0-9A-Za-z_.-]*\.json$/;

export interface CopyRunsOptions {
	/** Bucket GETs in flight at once, at most (default READS_IN_FLIGHT). */
	concurrency?: number;
}

export interface CopyResult {
	/** Keys written, in key order. */
	added: string[];
	/** Keys the repository already held, the same as the bucket's. */
	same: number;
}

export class CopyRefused extends Error {
	constructor(
		readonly problems: string[],
		/** Files added before the job stopped; none unless a file appeared while it wrote. */
		readonly added: string[] = [],
	) {
		const what =
			added.length === 0
				? "wrote nothing"
				: `had added ${added.length} file${added.length === 1 ? "" : "s"} (${added.join(", ")}) and overwrote nothing`;
		super(
			[
				`the copy job stopped and ${what}: ${problems.length} problem${problems.length === 1 ? "" : "s"}`,
				...problems.map((problem) => `  ${problem}`),
			].join("\n"),
		);
		this.name = "CopyRefused";
	}
}

/**
 * Runs `each` for every index in [0, count), at most `concurrency` at a time.
 * On the first thrown error no further item is started, those already in flight
 * finish cleanly, and that first failure is thrown.
 */
async function eachAtMost(count: number, concurrency: number, each: (index: number) => Promise<void>): Promise<void> {
	let next = 0;
	const failures: unknown[] = [];
	const worker = async (): Promise<void> => {
		while (failures.length === 0 && next < count) {
			const index = next++;
			try {
				await each(index);
			} catch (error) {
				failures.push(error);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
	if (failures.length > 0) throw failures[0];
}

export async function copyRuns(bucket: Bucket, repository: string, options: CopyRunsOptions = {}): Promise<CopyResult> {
	const concurrency = options.concurrency ?? READS_IN_FLIGHT;
	if (!(Number.isInteger(concurrency) && concurrency >= 1)) {
		throw new Error(`concurrency must be a whole number of at least 1, not ${concurrency}`);
	}

	const objects: BucketObject[] = [];
	for (const prefix of COPIED_PREFIXES) objects.push(...(await bucket.list(prefix)));
	objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

	const problems: string[] = [];
	const shaped = objects.filter((object) => {
		if (KEY.test(object.key)) return true;
		problems.push(`${object.key}: not shaped like a Run file or boot summary, so not copied`);
		return false;
	});
	for (const object of shaped) {
		const link = symlinkOnPath(repository, object.key);
		if (link !== null) problems.push(`${object.key}: ${link} is a symbolic link; the copy job reads and writes through none`);
	}
	if (problems.length > 0) throw new CopyRefused(problems);

	const toAdd: BucketObject[] = [];
	const toCompare: Array<{ index: number; object: BucketObject; local: Buffer }> = [];
	const existingProblems = new Array<string | undefined>(shaped.length);
	let same = 0;
	for (let i = 0; i < shaped.length; i++) {
		const object = shaped[i] as BucketObject;
		const path = join(repository, object.key);
		if (lstatOrNull(path) === null) {
			toAdd.push(object);
			continue;
		}
		const local = readFileSync(path);
		if (local.length !== object.size) {
			existingProblems[i] = `${object.key}: the repository's file differs from the bucket's`;
			continue;
		}
		// A matching ETag shows the bytes are the object's; a different one shows nothing.
		if (object.etag !== null && md5Of(local) === object.etag) {
			same++;
			continue;
		}
		toCompare.push({ index: i, object, local });
	}
	await eachAtMost(toCompare.length, concurrency, async (pos) => {
		const { index, object, local } = toCompare[pos] as { index: number; object: BucketObject; local: Buffer };
		const remote = await bucket.get(object.key);
		if (remote === null) existingProblems[index] = `${object.key}: listed, but gone when fetched to compare`;
		else if (Buffer.from(remote).equals(local)) same++;
		else existingProblems[index] = `${object.key}: the repository's file differs from the bucket's`;
	});
	for (const problem of existingProblems) {
		if (problem !== undefined) problems.push(problem);
	}
	if (problems.length > 0) throw new CopyRefused(problems);

	// Everything is fetched and checked before anything is written.
	const fetchedBytes = new Array<Uint8Array | undefined>(toAdd.length);
	const fetchProblems = new Array<string | undefined>(toAdd.length);
	await eachAtMost(toAdd.length, concurrency, async (i) => {
		const object = toAdd[i] as BucketObject;
		const bytes = await bucket.get(object.key);
		if (bytes === null) fetchProblems[i] = `${object.key}: listed, but gone when fetched`;
		else if (bytes.length !== object.size) fetchProblems[i] = `${object.key}: fetched ${bytes.length} bytes, but the listing says ${object.size}`;
		else fetchedBytes[i] = bytes;
	});
	for (const problem of fetchProblems) {
		if (problem !== undefined) problems.push(problem);
	}
	if (problems.length > 0) throw new CopyRefused(problems);

	const added: string[] = [];
	for (let i = 0; i < toAdd.length; i++) {
		const { key } = toAdd[i] as BucketObject;
		const bytes = fetchedBytes[i] as Uint8Array;
		let outcome: "added" | "appeared";
		try {
			outcome = addFile(repository, key, bytes);
		} catch (error) {
			throw new CopyRefused([error instanceof Error ? error.message : String(error)], added);
		}
		if (outcome === "appeared") {
			throw new CopyRefused([`${key}: a file of that name appeared in the repository while the copy ran; it was left as it is`], added);
		}
		added.push(key);
	}
	return { added, same };
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		options: { bucket: { type: "string" }, region: { type: "string" }, "from-directory": { type: "string" } },
		allowPositionals: true,
	});
	const [repository] = positionals;
	if (!repository || positionals.length !== 1 || Boolean(values.bucket) === Boolean(values["from-directory"])) {
		console.error("usage: bun scripts/copy-runs.ts (--bucket NAME [--region R] | --from-directory DIR) REPOSITORY");
		process.exit(2);
	}
	const retrying = values.bucket ? retryingBucket(new S3Bucket(values.bucket, values.region ?? RUNS_BUCKET_REGION), { inFlight: READS_IN_FLIGHT }) : null;
	const bucket: Bucket = retrying ?? new DirectoryBucket(values["from-directory"] as string);
	const result = await copyRuns(bucket, repository, { concurrency: READS_IN_FLIGHT });
	for (const key of result.added) console.log(`added ${key}`);
	if (retrying !== null && retrying.retried() > 0) {
		console.log(`requests to ${bucket.name} made again after a failure that may pass: ${retrying.retried()} (each is logged above, with why)`);
	}
	console.log(`${result.added.length} added, ${result.same} already held and the same, from ${bucket.name}`);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
