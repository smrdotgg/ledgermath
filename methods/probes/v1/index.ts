/**
 * Method probes, version 1: Runs whose streams emit ec2_probe events in,
 * per-Run and pooled probe counts, Spot prices and launch-to-running latencies
 * out.
 *
 *     const gathered = await gather(files, fetchBlob, { records });   // the only I/O
 *     const derivations = derive(files, gathered);                     // pure
 *     writeFileSync(out, serialize(derivations));
 *
 * Which Runs: a Series (LedgerMath's own, methods/series.ts) is this Method's
 * when any of its Runs' streams holds an ec2_probe event carrying a string
 * status (probes.ts). Then every Run of the Series is in it, counted or not.
 * Covers both spot_price and launch_ready modes (and any future benchmark that
 * emits ec2_probe events) with one Method.
 *
 * Memory: each stream is read once, reduced to its record (record.ts), and
 * let go; with a store of records it is not read again.
 *
 * Same Run files and blobs in, same bytes out, records kept or not.
 */

import { eachAtMost, type RecordStore, type ReduceCounts, reduceStreams, type StreamReducer } from "../../records";
import { compareText, type FetchBlob, parseDumpIndex, type Run, type RunExit, type RunFile } from "../../run";
import { type BlobMap, type Facts, failureText, LEFT_OUT, type LeftOut, SPLIT_FACTS, type SplitFact, splitFacts } from "../../runs/v1/facts";
import { PUBLISHED_LEFT_OUT } from "../../runs/v1/words";
import { groupLetter } from "../../runs/v1/index";
import { countProblem } from "../../runs/v1/stream";
import { type CitedRun, compareSeries, readRuns, type SeriesIdentity, seriesIdentity, seriesKey, seriesKeyText, type UnreadableRun } from "../../series";
import {
	addCounts,
	emptyCounts,
	type PooledLaunchLatency,
	type PooledSpotPrice,
	type ProbeCounts,
	type RunLaunchLatency,
	type RunSpotPrice,
	summarizePooledLaunchLatency,
	summarizePooledSpotPrice,
	summarizeRunLaunchLatency,
	summarizeRunSpotPrice,
} from "./probes";
import { PROBES_RECORD, type ProbesRecord } from "./record";

export type { PooledLaunchLatency, PooledSpotPrice, ProbeCounts, RunLaunchLatency, RunSpotPrice };

export interface MethodName {
	name: "probes";
	version: 1;
}

export const METHOD: MethodName = { name: "probes", version: 1 };

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series (as LedgerMath defines it, not this Method) where any Run stream holds an ec2_probe event with a string status. " +
		"Every Run of such a Series appears here, counted or not. " +
		"No benchmark is named explicitly: any stream holding an ec2_probe event is included.",
	ec2_probe:
		"One stream event per sample recording one EC2 control-plane probe, either a Spot price and offering check or a launch-to-running probe. " +
		"Warmup samples (sample_started with warmup true) are excluded. " +
		"Counted fields: sample (integer matching a counted sample_started) and status (ok, capacity_error, timeout, error, ended_before_running, or interrupted). " +
		"The last two statuses count under error, and capacity_error is a boolean matching whether status is capacity_error. " +
		"Other fields are offering_available (boolean or null), spot_price_usd (null or non-negative decimal USD per hour on ok events), and launch_to_running_ns (null or non-negative integer nanoseconds on ok events). " +
		"Other members are ignored.",
	counts:
		"Counts counted ec2_probe events per Run or pooled across a Series or group. " +
		"Reports total probes, counts by status (ok, capacity_error, timeout, error, summing to total), and offering_available true and false counts.",
	spot_price:
		"Summarizes spot_price_usd values collected from counted ok ec2_probe events, or null when none exists. " +
		"Reports count, min_usd, p50_usd (R type 7 linear interpolation), max_usd, and latest_usd. " +
		"Within a Run, latest_usd is the last observation in stream order. " +
		"In a pool, latest_usd comes from the newest counted Run with a Spot price, alongside latest_at (that Run's start time) and runs.",
	launch_latency:
		"Summarizes launch_to_running_ns values collected from counted ok ec2_probe events in nanoseconds, or null when none exists. " +
		"Reports count (plus runs in pools), min_ns, p50_ns, p95_ns (R type 7 linear interpolation), and max_ns.",
	groups:
		"Uses Method runs v1's groups: Runs within a Series whose split facts are all equal, lettered in order of first appearance. " +
		"Every Run gets the same group letter as in runs v1.",
	counted:
		"A Run counts when its binary exited 0 or 4, every stdout line matches the events schema (v1/schemas/events.schema.json), and the stream obeys runs v1 order rules. " +
		"The stream must exclude quick: true, include every requested counted sample, and use exact JavaScript integer timestamps (at most 2^53 − 1). " +
		"It must hold an ec2_probe event with a string status, and every counted sample must have one valid ec2_probe event matching the ec2_probe definition. " +
		"An exit-4 Run (such as a capacity refusal) counts as long as every counted sample records a valid ec2_probe event. " +
		"Any other Run is failed: shown with its first 10 reasons (truncated to 500 characters each, plus the remaining count) and excluded from every figure.",
};

// ---------------------------------------------------------------- what it writes

export interface Pool {
	/** Counted Runs. */
	runs: number;
	counts: ProbeCounts;
	spot_price: PooledSpotPrice | null;
	launch_latency: PooledLaunchLatency | null;
}

export interface Point {
	run: string;
	path: string;
	started_at: string;
	boot: string;
	/** The group its split facts put it in: runs v1's, with the same letters. */
	group: string;
	counted: boolean;
	failure: string | null;
	/** The binary's exit code, or null when a signal ended it. */
	exit_code: number | null;
	/** Counted samples in its stream; null when there was none to count. */
	counted_samples: number | null;
	/** Counts of its counted ec2_probe events; all zeros for a failed Run. */
	counts: ProbeCounts;
	/** Spot price summary of its counted ok ec2_probe events; null when none or for a failed Run. */
	spot_price: RunSpotPrice | null;
	/** Launch latency summary of its counted ok ec2_probe events; null when none or for a failed Run. */
	launch_latency: RunLaunchLatency | null;
}

export interface Group {
	id: string;
	facts: Facts;
	runs: string[];
	pool: Pool;
}

export interface SeriesDerivation {
	method: MethodName;
	series: SeriesIdentity;
	runs: CitedRun[];
	points: Point[];
	pool: Pool;
	groups: Group[];
}

export interface DerivationsFile {
	schema: "ledgermath.derivations/1";
	method: MethodName;
	definitions: Record<string, string>;
	split_on: readonly SplitFact[];
	left_out: readonly LeftOut[];
	runs_read: number;
	unreadable: UnreadableRun[];
	derivations: SeriesDerivation[];
}

// ---------------------------------------------------------------- gather

export interface Gathered {
	blobs: BlobMap;
	records: ReadonlyMap<string, ProbesRecord>;
	counts: ReduceCounts;
}

export interface GatherOptions {
	/** Where each stream's record is kept between runs (methods/records.ts), keyed by PROBES_RECORD_KEY. */
	records?: RecordStore | null;
	fetchStream?: FetchBlob;
	concurrency?: number;
}

/** The before-dump sections a split fact is read from, beyond the hash: those LEFT_OUT names. */
const READ_SECTIONS: ReadonlySet<string> = new Set(LEFT_OUT.map(({ section }) => section));

/** The Series keys (seriesKeyText) any of whose Runs' streams hold ec2_probe events. */
function probesSeriesKeys(runs: readonly Run[], records: ReadonlyMap<string, ProbesRecord>): Set<string> {
	const keys = new Set<string>();
	for (const run of runs) if (records.get(run.stdout)?.holds_probes === true) keys.add(seriesKeyText(seriesKey(run)));
	return keys;
}

/**
 * Reads every Run's stream into its record (or reads the kept record), then
 * fetches, for the Runs of this Method's Series only, the before-dump index
 * and the sections whose contents a split fact reads. Throws if a Run names
 * a blob that cannot be fetched.
 */
export async function gather(files: readonly RunFile[], fetchBlob: FetchBlob, options: GatherOptions = {}): Promise<Gathered> {
	const concurrency = options.concurrency ?? 16;
	const { runs } = readRuns(files);
	const counts: ReduceCounts = { fetched: 0, kept: 0 };
	const [found] = await reduceStreams(
		runs.map(({ run }) => run.stdout),
		[PROBES_RECORD as StreamReducer<unknown>],
		options.fetchStream ?? fetchBlob,
		options.records ?? null,
		concurrency,
		counts,
	);
	const records = found as Map<string, ProbesRecord>;
	const ours = probesSeriesKeys(
		runs.map(({ run }) => run),
		records,
	);
	const mine = runs.filter(({ run }) => ours.has(seriesKeyText(seriesKey(run))));
	const blobs = new Map<string, Uint8Array>();
	const fetchAll = async (hashes: Iterable<string>): Promise<void> => {
		const wanted = [...new Set(hashes)].filter((hash) => !blobs.has(hash)).sort(compareText);
		await eachAtMost(wanted, concurrency, async (hash) => {
			const bytes = await fetchBlob(hash);
			if (bytes === null) throw new Error(`blob ${hash} cannot be fetched`);
			blobs.set(hash, bytes);
		});
	};
	await fetchAll(mine.map(({ run }) => run.environment.before));
	const sections: string[] = [];
	for (const { run } of mine) {
		const index = parseDumpIndex(run.environment.before, blobs.get(run.environment.before) as Uint8Array);
		for (const [name, hash] of Object.entries(index.sections)) if (READ_SECTIONS.has(name)) sections.push(hash);
	}
	await fetchAll(sections);
	return { blobs, records, counts };
}

// ---------------------------------------------------------------- derive

function describeExit(exit: RunExit): string | null {
	if ("code" in exit) return exit.code === 0 || exit.code === 4 ? null : `exit code ${exit.code}`;
	const timeout = exit.timeout_seconds === undefined ? "" : ` (the runner's ${exit.timeout_seconds} s timeout)`;
	return `killed by signal ${exit.signal}${timeout}`;
}

/** Why a Run is in no figure; empty when it counts. */
export function failures(run: Run, record: ProbesRecord): string[] {
	const reasons: string[] = [];
	const exit = describeExit(run.exit);
	if (exit !== null) reasons.push(exit);
	if (run.exit.runner_signal !== undefined && exit !== null) reasons.push(`the runner was told to stop by signal ${run.exit.runner_signal}`);
	for (const problem of record.problems) reasons.push(problem);
	if (record.problems.length === 0 && !record.holds_probes) reasons.push("its stream holds no ec2_probe event (an ec2_probe event carrying a string status)");
	const count = countProblem(record.counted, run.samples);
	if (count.length > 0) reasons.push(record.counted !== null && record.counted < run.samples ? `${count[0]}: the Run was cut short` : (count[0] as string));
	return reasons;
}

interface Analysed {
	file: RunFile;
	run: Run;
	record: ProbesRecord;
	facts: Facts;
	factsText: string;
	reasons: string[];
}

function pool(members: readonly Analysed[]): Pool {
	const counted = members.filter((one) => one.reasons.length === 0);
	const counts = emptyCounts();
	for (const one of counted) addCounts(counts, one.record.counts);
	return {
		runs: counted.length,
		counts,
		spot_price: summarizePooledSpotPrice(counted.map((one) => ({ started_at: one.run.started_at, prices: one.record.spot_prices_usd }))),
		launch_latency: summarizePooledLaunchLatency(counted.map((one) => ({ times: one.record.launch_to_running_ns }))),
	};
}

function deriveSeries(list: Analysed[]): SeriesDerivation {
	list.sort((a, b) => compareText(a.run.started_at, b.run.started_at) || compareText(a.run.id, b.run.id));
	const letters = new Map<string, string>();
	for (const one of list) if (!letters.has(one.factsText)) letters.set(one.factsText, groupLetter(letters.size));
	const points: Point[] = list.map(({ file, run, record, factsText, reasons }) => {
		const counted = reasons.length === 0;
		return {
			run: run.id,
			path: file.path,
			started_at: run.started_at,
			boot: run.boot,
			group: letters.get(factsText) as string,
			counted,
			failure: counted ? null : failureText(reasons),
			exit_code: "code" in run.exit ? run.exit.code : null,
			counted_samples: record.counted,
			counts: counted ? { ...record.counts } : emptyCounts(),
			spot_price: counted ? summarizeRunSpotPrice(record.spot_prices_usd) : null,
			launch_latency: counted ? summarizeRunLaunchLatency(record.launch_to_running_ns) : null,
		};
	});
	const groups: Group[] = [...letters].map(([factsText, id]) => {
		const members = list.filter((one) => one.factsText === factsText);
		return { id, facts: (members[0] as Analysed).facts, runs: members.map((one) => one.run.id), pool: pool(members) };
	});
	return {
		method: METHOD,
		series: seriesIdentity(seriesKey((list[0] as Analysed).run)),
		runs: list.map(({ run, file }) => ({ id: run.id, path: file.path, sha256: file.sha256 })),
		points,
		pool: pool(list),
		groups,
	};
}

/**
 * The Derivations of Method probes v1 for these Run files, reading only what
 * gather() gathered for them. Pure: the same files and records give the same
 * result, whatever order the files come in.
 */
export function derive(files: readonly RunFile[], gathered: Gathered): DerivationsFile {
	const { runs, unreadable } = readRuns(files);
	const recordOf = (run: Run): ProbesRecord => {
		const record = gathered.records.get(run.stdout);
		if (record === undefined) throw new Error(`stdout ${run.stdout} of run ${run.id} was not gathered`);
		return record;
	};
	const ours = probesSeriesKeys(
		runs.map(({ run }) => run),
		new Map(runs.map(({ run }) => [run.stdout, recordOf(run)])),
	);
	const bySeries = new Map<string, Analysed[]>();
	for (const { file, run } of runs) {
		const keyText = seriesKeyText(seriesKey(run));
		if (!ours.has(keyText)) continue;
		const index = gathered.blobs.get(run.environment.before);
		if (index === undefined) throw new Error(`dump index ${run.environment.before} was not fetched`);
		const facts = splitFacts(run, parseDumpIndex(run.environment.before, index).sections, gathered.blobs);
		const record = recordOf(run);
		const list = bySeries.get(keyText) ?? [];
		list.push({ file, run, record, facts, factsText: JSON.stringify(SPLIT_FACTS.map(({ fact }) => facts[fact] ?? null)), reasons: failures(run, record) });
		bySeries.set(keyText, list);
	}
	return {
		schema: "ledgermath.derivations/1",
		method: METHOD,
		definitions: DEFINITIONS,
		split_on: SPLIT_FACTS,
		left_out: PUBLISHED_LEFT_OUT,
		runs_read: files.length,
		unreadable,
		derivations: [...bySeries.values()].map(deriveSeries).sort((a, b) => compareSeries(a.series, b.series)),
	};
}

// ---------------------------------------------------------------- the file's bytes

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const LONG = 120;
const isPrimitive = (value: unknown): boolean => value === null || (typeof value !== "object" && !(typeof value === "string" && value.length > LONG));
function isFlat(value: unknown, depth = 0): boolean {
	if (typeof value === "string") return value.length <= LONG;
	if (isPrimitive(value)) return true;
	if (depth >= 2) return false;
	if (Array.isArray(value)) return value.every((item) => isPrimitive(item) || (Array.isArray(item) && item.every(isPrimitive)));
	return Object.values(value as Record<string, unknown>).every((item) => isFlat(item, depth + 1));
}

function write(value: JsonValue, indent: string): string {
	if (isFlat(value) || typeof value === "string") return JSON.stringify(value);
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		return `[\n${value.map((item) => `${inner}${write(item, inner)}`).join(",\n")}\n${indent}]`;
	}
	const entries = Object.entries(value as { [key: string]: JsonValue });
	if (entries.length === 0) return "{}";
	return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${write(item, inner)}`).join(",\n")}\n${indent}}`;
}

/**
 * The file's bytes: JSON with a final newline, two-space indented, with compact
 * flat objects on one line, matching Method ops v1's layout.
 */
export function serialize(file: DerivationsFile): string {
	return `${write(JSON.parse(JSON.stringify(file)) as JsonValue, "")}\n`;
}
