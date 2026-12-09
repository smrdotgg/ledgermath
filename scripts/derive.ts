/**
 * Runs the Methods over a directory of Runs and writes their Derivations:
 * Method runs v1 (every Series, one number per Run), Method requests v1 (the
 * Series whose requests end in response_ended, a latency distribution per
 * phase), Method ops v1 (the Series whose streams tally op_histograms, a
 * latency distribution per metric), Method requests v2 (the Series whose
 * requests end in http_op_ended), and the two Methods made from those files:
 * Method economics v1 (unit economics from runs v1 and the price files) and
 * Method findings v1 (ranked findings from runs v1 and economics v1). Which
 * Runs make a Series is LedgerMath's own, the same for every Method
 * (methods/series.ts).
 *
 *     bun scripts/derive.ts --runs DIR [--out FILE] [--requests-out FILE] [--ops-out FILE] [--requests-v2-out FILE]
 *                           [--probes-out FILE] [--economics-out FILE [--prices-dir DIR]] [--findings-out FILE]
 *                           [--blobs DIR]... [--bucket NAME | --blobs-url URL [--blobs-per-second N]]
 *                           [--cache DIR] [--records DIR] [--region R]
 *
 *   --runs DIR          holds runs/<yyyy>/<mm>/<dd>/<id>.json: a checkout of the Runs
 *                       repository, or a copy of the bucket
 *   --out FILE          Method runs v1's Derivations
 *   --requests-out FILE Method requests v1's Derivations
 *   --ops-out FILE      Method ops v1's Derivations
 *   --requests-v2-out FILE  Method requests v2's Derivations
 *   --probes-out FILE   Method probes v1's Derivations (ec2_probe events: Spot prices and launch latencies)
 *   --economics-out FILE  Method economics v1's: made from runs v1's (so --out is needed),
 *                       the price files and the EBS volume each disk Series' newest Runs
 *                       recorded in their dumps (the dump blobs, read as the other blobs
 *                       are); it names the other Methods asked for that derived each Series
 *   --prices-dir DIR    where the price files are, as prices/<yyyy>/<mm>/<dd>/aws.json are in
 *                       the Runs repository (DIR holds <yyyy>/<mm>/<dd>/aws.json); default
 *                       DIR/prices of --runs when there is one, else no price file
 *   --findings-out FILE Method findings v1's: made from runs v1's (so --out is needed) and,
 *                       when --economics-out is given, economics v1's
 *   --blobs DIR         a directory of sha256/<hex> blobs, such as tests/samples/scheduled/blobs;
 *                       may be given more than once, and is looked in before the bucket
 *   --bucket NAME       fetch other blobs from the -runs stage's bucket (credentials from the
 *                       environment: see scripts/lib/bucket.ts), at most 16 at once; a read
 *                       that fails for a reason that may pass (no answer, a throttling or
 *                       5xx answer, one the client cannot read) is made again, up to 8
 *                       tries with a growing pause, each logged with why (scripts/lib/blobs.ts,
 *                       retryingStore); a blob that is not there is not tried again
 *   --blobs-url URL     or from the public address serving the bucket's blobs/sha256/
 *                       (https://<distribution>.cloudfront.net; no credentials); a redirect
 *                       is refused, never followed
 *   --blobs-per-second N  start at most N requests a second there (default 4, under the
 *                       distribution's per-address rate limit)
 *   --cache DIR         keep the dump blobs fetched from the bucket here, as sha256/<hex>.
 *                       Stdout blobs are read from it if there, but never kept in it. A file
 *                       whose bytes do not have its hash is fetched again and replaced
 *   --records DIR       keep each stream's reduced record here, per Method
 *                       (methods/records.ts): a stream with a record for every Method
 *                       asked for is not fetched again. Records made by other code
 *                       for a Method asked for (DIR/<method>-v<version>-<another
 *                       digest>), which are never read, are removed, and so are
 *                       those of the name Method runs v1 had before it was
 *                       renamed (DIR/series-v1-<digest>, RETIRED_RECORDS)
 *   --region R          the bucket's region (default us-east-2)
 *
 * At least one of the outputs. With --records, a stream that lacks a record
 * for any Method asked for that reads streams (runs, requests v1, ops,
 * requests v2) is fetched once and reduced for each, and one with a record for
 * each is not fetched; without, each Method reads every stream. Economics v1
 * and findings v1 read no stream: they are made from the Derivations of runs
 * v1 (and findings v1 from economics v1's) as a reader of those files has
 * them, parsed from their bytes, after those Methods ran; economics v1 reads
 * the dump sections that record each disk Series' EBS volume too. Only a Run file that validates against the Run schema
 * is asked for its stream; any other is listed as unreadable by each Method.
 * The same Runs and blobs give the same bytes, records kept or not, so a
 * Derivation can be recomputed and compared with cmp.
 *
 * Each Method runs on its own: when one fails, the others' Derivations are
 * still written, and in place of the failed one's goes a note saying why
 * (scripts/lib/method-failure.ts: page/requests-derivations.failed.json for
 * page/requests-derivations.json), which the page shows. A Method made from
 * another's Derivations fails when that one failed (economics v1 and findings
 * v1 when runs v1 did; findings v1 when economics v1, asked for, did), so
 * that none is written from less than it is made from. The exit code is then
 * 1, so the failure is seen; 0 when every Method asked for succeeded.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";

import * as economics from "../methods/economics/v1";
import * as findings from "../methods/findings/v1";
import * as findingsV2 from "../methods/findings/v2";
import * as ops from "../methods/ops/v1";
import { OPS_RECORD } from "../methods/ops/v1/record";
import * as probes from "../methods/probes/v1";
import { PROBES_RECORD } from "../methods/probes/v1/record";
import { directoryRecords, keepRecords, type RecordStore, type ReduceCounts, type StreamReducer } from "../methods/records";
import * as requests from "../methods/requests/v1";
import { REQUESTS_RECORD } from "../methods/requests/v1/record";
import * as requestsV2 from "../methods/requests/v2";
import { REQUESTS_V2_RECORD } from "../methods/requests/v2/record";
import { compareText, type FetchBlob } from "../methods/run";
import * as runsMethod from "../methods/runs/v1";
import type { DerivationsFile as RunsFile } from "../methods/runs/v1/output";
import { RUNS_RECORD } from "../methods/runs/v1/record";
import { readRuns } from "../methods/series";
import { S3Bucket } from "./lib/bucket";
import { type BlobStore, blobsFromBucket, blobsFromDirectories, firstOf, publicBlobStore, retryingStore } from "./lib/blobs";
import { failurePath, methodFailure } from "./lib/method-failure";
import { PRICE_FILE_PATH } from "./lib/prices";
import { readRunFiles } from "./lib/run-files";
import { RUNS_BUCKET_REGION } from "./lib/runs-repository";

const USAGE =
	"usage: bun scripts/derive.ts --runs DIR [--out FILE] [--requests-out FILE] [--ops-out FILE] [--requests-v2-out FILE] " +
	"[--probes-out FILE] [--economics-out FILE [--prices-dir DIR]] [--findings-out FILE] [--findings-v2-out FILE] [--blobs DIR]... " +
	"[--bucket NAME | --blobs-url URL [--blobs-per-second N]] [--cache DIR] [--records DIR] [--region R]";

/** Streams read at once by the first pass, and reads from the bucket in flight at once, at most. */
const READS_IN_FLIGHT = 16;

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/**
 * Runs one Method and writes its Derivations, or, when it throws, the note
 * saying why in their place. Returns whether it succeeded.
 */
async function runMethod(method: { name: string; version: number }, out: string, make: () => Promise<{ text: string; summary: string }>): Promise<boolean> {
	try {
		const { text, summary } = await make();
		write(out, text);
		rmSync(failurePath(out), { force: true });
		console.log(summary);
		return true;
	} catch (error) {
		if (existsSync(out)) rmSync(out);
		const failure = methodFailure(method, error);
		write(failurePath(out), `${JSON.stringify(failure, null, 2)}\n`);
		console.error(`method ${method.name} v${method.version} failed, and wrote no Derivations: ${failure.error} -> ${failurePath(out)}`);
		return false;
	}
}

/**
 * The prefixes of records no Method's code makes any more, whatever Methods
 * are asked for: Method runs v1 was Method series v1 until 2026-11-30
 * (ADR-0038), and its records were kept as series-v1-<digest>. No key of
 * this code begins so, so nothing ever reads them again.
 */
export const RETIRED_RECORDS: readonly string[] = ["series-v1-"];

/**
 * Removes, from a directory of records, every directory of a Method asked for
 * that is not its current key: records made by other code, which no key of
 * this code names, so the cache that keeps the directory does not grow with
 * every change to the code; and every directory of a retired Method's name
 * (RETIRED_RECORDS). Returns their names.
 */
export function removeOtherCode(directory: string, keys: ReadonlyArray<string | null>): string[] {
	if (!existsSync(directory)) return [];
	const removed = new Set<string>();
	const remove = (name: string): void => {
		if (removed.has(name)) return;
		rmSync(join(directory, name), { recursive: true, force: true });
		removed.add(name);
	};
	for (const key of keys) {
		if (key === null) continue;
		const prefix = key.replace(/[0-9a-f]{16}$/, "");
		for (const name of readdirSync(directory)) if (name.startsWith(prefix) && name !== key) remove(name);
	}
	for (const prefix of RETIRED_RECORDS) for (const name of readdirSync(directory)) if (name.startsWith(prefix) && /^[a-z][a-z0-9_]*-v[0-9]+-[0-9a-f]{16}$/.test(name)) remove(name);
	return [...removed].sort();
}

/** Which Series a Method's Derivations derive, as the Methods made from other Methods' files read them. */
const seriesOf = (file: { method: { name: string; version: number }; derivations: ReadonlyArray<{ series: { id: string } }> }): economics.OtherDerivations => ({
	method: { name: file.method.name, version: file.method.version },
	derivations: file.derivations.map((derivation) => ({ series: { id: derivation.series.id } })),
});

/**
 * The price files under `directory`, laid out as prices/ of the Runs
 * repository is (<yyyy>/<mm>/<dd>/aws.json), each with its path in the Runs
 * repository (prices/<yyyy>/<mm>/<dd>/aws.json) and the SHA-256 of the bytes
 * read, in path order: what Method economics v1 reads. Any other file is not
 * one. None when the directory does not exist.
 */
export function readPriceDirectory(directory: string): economics.LoadedPriceFile[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => ({ full: join(entry.parentPath, entry.name), path: `prices/${relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/")}` }))
		.filter(({ path }) => PRICE_FILE_PATH.test(path))
		.sort((a, b) => compareText(a.path, b.path))
		.map(({ full, path }) => economics.loadPriceFile(path, new Uint8Array(readFileSync(full))));
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			runs: { type: "string" },
			out: { type: "string" },
			"requests-out": { type: "string" },
			"ops-out": { type: "string" },
			"requests-v2-out": { type: "string" },
			"probes-out": { type: "string" },
			"economics-out": { type: "string" },
			"findings-out": { type: "string" },
			"findings-v2-out": { type: "string" },
			"prices-dir": { type: "string" },
			blobs: { type: "string", multiple: true },
			bucket: { type: "string" },
			"blobs-url": { type: "string" },
			"blobs-per-second": { type: "string" },
			cache: { type: "string" },
			records: { type: "string" },
			region: { type: "string" },
		},
	});
	const outputs = [values.out, values["requests-out"], values["ops-out"], values["requests-v2-out"], values["probes-out"], values["economics-out"], values["findings-out"], values["findings-v2-out"]];
	if (
		!values.runs ||
		outputs.every((out) => !out) ||
		((values["economics-out"] || values["findings-out"] || values["findings-v2-out"]) && !values.out) ||
		(values["prices-dir"] !== undefined && !values["economics-out"]) ||
		(!values.blobs?.length && !values.bucket && !values["blobs-url"]) ||
		(values.bucket && values["blobs-url"]) ||
		(values["blobs-per-second"] !== undefined && (!values["blobs-url"] || !(Number(values["blobs-per-second"]) > 0)))
	) {
		console.error(USAGE);
		process.exit(2);
	}
	const blobSources: FetchBlob[] = [];
	const streamSources: FetchBlob[] = [];
	if (values.blobs?.length) {
		blobSources.push(blobsFromDirectories(values.blobs));
		streamSources.push(blobsFromDirectories(values.blobs));
	}
	// A read from the bucket that fails for a reason that may pass is made again
	// (scripts/lib/blobs.ts, retryingStore), each try logged with the client's
	// code, and no more than READS_IN_FLIGHT are made at once.
	const bucket = values.bucket ? retryingStore(new S3Bucket(values.bucket, values.region ?? RUNS_BUCKET_REGION), { inFlight: READS_IN_FLIGHT }) : null;
	const store: BlobStore | null =
		bucket ??
		(values["blobs-url"] ? publicBlobStore(values["blobs-url"], values["blobs-per-second"] === undefined ? {} : { perSecond: Number(values["blobs-per-second"]) }) : null);
	if (store !== null) {
		const cache = values.cache ?? null;
		blobSources.push(blobsFromBucket(store, cache));
		streamSources.push(blobsFromBucket(store, cache, { keep: false }));
	}
	const fetchBlob = firstOf(blobSources);
	const fetchStream = firstOf(streamSources);
	const records: RecordStore | null = values.records ? directoryRecords(values.records) : null;

	const files = readRunFiles(values.runs);
	const counts: ReduceCounts = { fetched: 0, kept: 0 };
	if (records !== null) {
		// One pass over the streams for every Method asked for, so that a stream
		// lacking a record is fetched once, not once per Method. Only Run files
		// that validate are asked for their streams. Should the pass fail, each
		// Method below reads what it still lacks itself, and fails on its own.
		const reducers: Array<StreamReducer<unknown>> = [];
		if (values.out) reducers.push(RUNS_RECORD as StreamReducer<unknown>);
		if (values["requests-out"]) reducers.push(REQUESTS_RECORD as StreamReducer<unknown>);
		if (values["ops-out"]) reducers.push(OPS_RECORD as StreamReducer<unknown>);
		if (values["requests-v2-out"]) reducers.push(REQUESTS_V2_RECORD as StreamReducer<unknown>);
		if (values["probes-out"]) reducers.push(PROBES_RECORD as StreamReducer<unknown>);
		const stdouts = readRuns(files).runs.map(({ run }) => run.stdout);
		try {
			await keepRecords(stdouts, reducers, fetchStream, records, READS_IN_FLIGHT, counts);
		} catch (error) {
			console.error(`reading every stream once for every Method stopped (${error instanceof Error ? error.message : String(error)}); each Method reads what it lacks itself`);
		}
	}
	const gatherOptions = { records, fetchStream };

	let ok = true;
	/** Each Method's Derivations as a reader of its file has them, parsed from the bytes written: what the Methods made from them read. */
	let runsFile: RunsFile | null = null;
	let opsFile: ops.DerivationsFile | null = null;
	const others: Array<economics.OtherDerivations> = [];
	if (values.out) {
		const out = values.out;
		ok =
			(await runMethod(runsMethod.METHOD, out, async () => {
				const gathered = await runsMethod.gather(files, fetchBlob, gatherOptions);
				const derivations = runsMethod.derive(files, gathered);
				const counted = derivations.derivations.reduce((sum, d) => sum + d.points.filter((point) => point.counted).length, 0);
				const text = runsMethod.serialize(derivations);
				runsFile = JSON.parse(text) as RunsFile;
				return {
					text,
					summary:
						`method ${derivations.method.name} v${derivations.method.version}: ${files.length} Run files, ` +
						`${derivations.derivations.length} Series, ${counted} counted Runs, ${files.length - derivations.unreadable.length - counted} failed, ` +
						`${derivations.unreadable.length} unreadable; ${gathered.blobs.size} dump blobs read -> ${out}`,
				};
			})) && ok;
	}
	if (values["requests-out"]) {
		const out = values["requests-out"];
		ok =
			(await runMethod(requests.METHOD, out, async () => {
				const gathered = await requests.gather(files, fetchBlob, gatherOptions);
				const derivations = requests.derive(files, gathered);
				const points = derivations.derivations.flatMap((d) => d.points);
				const counted = points.filter((point) => point.counted);
				const succeeded = counted.reduce((sum, point) => sum + point.succeeded, 0);
				const failed = counted.reduce((sum, point) => sum + point.failed, 0);
				const text = requests.serialize(derivations);
				others.push(seriesOf(derivations));
				return {
					text,
					summary:
						`method ${derivations.method.name} v${derivations.method.version}: ${files.length} Run files, ` +
						`${derivations.derivations.length} Series of requests, ${counted.length} counted Runs, ${points.length - counted.length} failed; ` +
						`${succeeded} requests succeeded, ${failed} failed; ${derivations.unreadable.length} unreadable; ${gathered.blobs.size} dump blobs read -> ${out}`,
				};
			})) && ok;
	}
	if (values["ops-out"]) {
		const out = values["ops-out"];
		ok =
			(await runMethod(ops.METHOD, out, async () => {
				const gathered = await ops.gather(files, fetchBlob, gatherOptions);
				const derivations = ops.derive(files, gathered);
				const points = derivations.derivations.flatMap((d) => d.points);
				const counted = points.filter((point) => point.counted).length;
				const metrics = new Set(derivations.derivations.flatMap((d) => Object.keys(d.pool.metrics)));
				const text = ops.serialize(derivations);
				opsFile = JSON.parse(text) as ops.DerivationsFile;
				others.push(seriesOf(derivations));
				return {
					text,
					summary:
						`method ${derivations.method.name} v${derivations.method.version}: ${files.length} Run files, ` +
						`${derivations.derivations.length} Series of operations, ${counted} counted Runs, ${points.length - counted} failed, ${metrics.size} metrics; ` +
						`${derivations.unreadable.length} unreadable; ${gathered.blobs.size} dump blobs read -> ${out}`,
				};
			})) && ok;
	}
	if (values["requests-v2-out"]) {
		const out = values["requests-v2-out"];
		ok =
			(await runMethod(requestsV2.METHOD, out, async () => {
				const gathered = await requestsV2.gather(files, fetchBlob, gatherOptions);
				const derivations = requestsV2.derive(files, gathered);
				const points = derivations.derivations.flatMap((d) => d.points);
				const counted = points.filter((point) => point.counted);
				const succeeded = counted.reduce((sum, point) => sum + point.succeeded, 0);
				const failed = counted.reduce((sum, point) => sum + point.failed, 0);
				const text = requestsV2.serialize(derivations);
				others.push(seriesOf(derivations));
				return {
					text,
					summary:
						`method ${derivations.method.name} v${derivations.method.version}: ${files.length} Run files, ` +
						`${derivations.derivations.length} Series of requests, ${counted.length} counted Runs, ${points.length - counted.length} failed; ` +
						`${succeeded} requests succeeded, ${failed} failed; ${derivations.unreadable.length} unreadable; ${gathered.blobs.size} dump blobs read -> ${out}`,
				};
			})) && ok;
	}
	if (values["probes-out"]) {
		const out = values["probes-out"];
		ok =
			(await runMethod(probes.METHOD, out, async () => {
				const gathered = await probes.gather(files, fetchBlob, gatherOptions);
				const derivations = probes.derive(files, gathered);
				const points = derivations.derivations.flatMap((d) => d.points);
				const counted = points.filter((point) => point.counted).length;
				const total = derivations.derivations.reduce((sum, d) => sum + d.pool.counts.total, 0);
				const okProbes = derivations.derivations.reduce((sum, d) => sum + d.pool.counts.ok, 0);
				const text = probes.serialize(derivations);
				others.push(seriesOf(derivations));
				return {
					text,
					summary:
						`method ${derivations.method.name} v${derivations.method.version}: ${files.length} Run files, ` +
						`${derivations.derivations.length} Series of probes, ${counted} counted Runs, ${points.length - counted} failed; ` +
						`${okProbes}/${total} probes ok; ${derivations.unreadable.length} unreadable; ${gathered.blobs.size} dump blobs read -> ${out}`,
				};
			})) && ok;
	}
	/** Economics v1's Derivations as read back, when it was asked for and succeeded: what findings v1 reads. */
	let economicsFile: economics.EconomicsFile | null = null;
	if (values["economics-out"]) {
		const out = values["economics-out"];
		const pricesDir = values["prices-dir"] ?? join(values.runs, "prices");
		ok =
			(await runMethod(economics.METHOD, out, async () => {
				const runs = runsFile as RunsFile | null;
				if (runs === null) throw new Error(`it is made from Method runs v1's Derivations, which failed (${failurePath(values.out as string)})`);
				const prices = readPriceDirectory(pricesDir);
				const evidence = await economics.gather(files, runs, fetchBlob, { concurrency: READS_IN_FLIGHT, ops: opsFile });
				const file = economics.derive({ runs, prices, evidence, ops: opsFile, others });
				const text = economics.serialize(file);
				economicsFile = JSON.parse(text) as economics.EconomicsFile;
				const covered = file.derivations.filter((d) => d.covered).length;
				return {
					text,
					summary:
						`method ${file.method.name} v${file.method.version}: ${file.derivations.length} Series, ${covered} priced, ${file.derivations.length - covered} not covered; ` +
						`${prices.length} price files read from ${pricesDir}; ${evidence.blobs_read} dump blobs read for ${Object.keys(evidence.runs).length} Runs' EBS volumes -> ${out}`,
				};
			})) && ok;
	}
	if (values["findings-out"]) {
		const out = values["findings-out"];
		ok =
			(await runMethod(findings.METHOD, out, async () => {
				const runs = runsFile as RunsFile | null;
				if (runs === null) throw new Error(`it is made from Method runs v1's Derivations, which failed (${failurePath(values.out as string)})`);
				const priced = economicsFile as economics.EconomicsFile | null;
				if (values["economics-out"] && priced === null) throw new Error(`it is made from Method economics v1's Derivations too, which failed (${failurePath(values["economics-out"])})`);
				const file = findings.derive({ runs, economics: priced, others });
				const severities = (["high", "medium", "info"] as const).map((severity) => `${file.findings.filter((finding) => finding.severity === severity).length} ${severity}`).join(", ");
				return {
					text: findings.serialize(file),
					summary: `method ${file.method.name} v${file.method.version}: ${file.findings.length} findings (${severities}) across ${Object.keys(file.by_series).length} Series -> ${out}`,
				};
			})) && ok;
	}
	if (values["findings-v2-out"]) {
		const out = values["findings-v2-out"];
		ok =
			(await runMethod(findingsV2.METHOD, out, async () => {
				const runs = runsFile as RunsFile | null;
				if (runs === null) throw new Error(`it is made from Method runs v1's Derivations, which failed (${failurePath(values.out as string)})`);
				const priced = economicsFile as economics.EconomicsFile | null;
				if (values["economics-out"] && priced === null) throw new Error(`it is made from Method economics v1's Derivations too, which failed (${failurePath(values["economics-out"])})`);
				const file = findingsV2.derive({ runs, ops: opsFile, economics: priced, others });
				const severities = (["high", "medium", "info"] as const).map((severity) => `${file.findings.filter((finding) => finding.severity === severity).length} ${severity}`).join(", ");
				return {
					text: findingsV2.serialize(file),
					summary: `method ${file.method.name} v${file.method.version}: ${file.findings.length} findings (${severities}) across ${Object.keys(file.by_series).length} Series -> ${out}`,
				};
			})) && ok;
	}
	if (bucket !== null && bucket.retried() > 0) console.log(`reads from ${bucket.name} made again after a failure that may pass: ${bucket.retried()} (each is logged above, with why)`);
	if (records !== null) {
		console.log(`streams: ${counts.fetched} fetched and reduced, ${counts.kept} records read back from ${values.records}`);
		const removed = removeOtherCode(values.records as string, [
			values.out ? RUNS_RECORD.key : null,
			values["requests-out"] ? REQUESTS_RECORD.key : null,
			values["ops-out"] ? OPS_RECORD.key : null,
			values["requests-v2-out"] ? REQUESTS_V2_RECORD.key : null,
			values["probes-out"] ? PROBES_RECORD.key : null,
		]);
		if (removed.length > 0) console.log(`removed the records of other code, never read: ${removed.join(", ")}`);
	}
	if (!ok) process.exit(1);
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
