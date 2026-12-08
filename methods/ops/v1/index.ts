/**
 * Method ops, version 1: Runs whose streams tally their operations' times in
 * op_histogram events in, per-operation latency distributions out.
 *
 *     const gathered = await gather(files, fetchBlob, { records });   // the only I/O
 *     const derivations = derive(files, gathered);                     // pure
 *     writeFileSync(out, serialize(derivations));
 *
 * Which Runs: a Series (LedgerMath's own, methods/series.ts) is this
 * Method's when any of its Runs' streams holds an op_histogram carrying a
 * metric (ops.ts). Then every Run of the Series is in it, counted or not. No
 * list of benchmark names is kept: the disk latency and io_uring benchmarks,
 * s3_throughput, net_rtt, net_region_mesh and ec2_launch_probe are its
 * because their streams hold op_histograms, and so is any benchmark, in any
 * language, whose stream does.
 *
 * Per Run, for each metric (a Run may give several, as net_region_mesh gives
 * tcp_rtt and tls_rtt): the count, overflow, least, greatest and mean time,
 * and each percentile the count supports, read from the Run's own histogram.
 * Pooled across the counted Runs of the Series and of each group (runs v1's
 * split facts): the same figures read from the sum of the Runs' histograms,
 * and that sum's bins, on the pools only, never on a Run's point. Where the
 * benchmark observed bytes_per_repetition, each Run's bytes per second as
 * runs v1 gives it, and their least, median and greatest across a pool.
 *
 * Memory: each stream is read once, reduced to its record (record.ts), and
 * let go; with a store of records it is not read again.
 *
 * Same Run files and blobs in, same bytes out, records kept or not.
 */

import { eachAtMost, type RecordStore, type ReduceCounts, reduceStreams, type StreamReducer } from "../../records";
import { compareText, type FetchBlob, parseDumpIndex, type Run, type RunExit, type RunFile } from "../../run";
import { leastCount, PERCENTILES, SUB_BINS, TALLY_PRECISION, percentileOfSorted } from "../../requests/v1/numbers";
import { type BlobMap, type Facts, failureText, LEFT_OUT, type LeftOut, SPLIT_FACTS, type SplitFact, splitFacts } from "../../runs/v1/facts";
import { PUBLISHED_LEFT_OUT } from "../../runs/v1/words";
import { groupLetter } from "../../runs/v1/index";
import { countProblem } from "../../runs/v1/stream";
import { type CitedRun, compareSeries, readRuns, type SeriesIdentity, seriesIdentity, seriesKey, seriesKeyText, type UnreadableRun } from "../../series";
import { histogramOf, histogramSummary, type MetricSummary, MetricSum, PERCENTILE_FIGURES, type PercentileFigure } from "./ops";
import { OPS_RECORD, type OpsRecord } from "./record";

export type { MetricSummary };

export interface MethodName {
	name: "ops";
	version: 1;
}

export const METHOD: MethodName = { name: "ops", version: 1 };

const pct = (perMille: number): string => `${perMille / 10}th`;

export const DEFINITIONS: Record<string, string> = {
	applies_to:
		"Every Series (as LedgerMath defines it, not this Method) where any Run stream holds an op_histogram event with a string metric. " +
		"Every Run of such a Series appears here, counted or not. " +
		"No benchmark is named explicitly: any stream holding an op_histogram is included.",
	op_histogram:
		"One stream event tallying operation times for a metric (such as a read, round trip, or request) in nanoseconds of the Run's clock. " +
		"Fields: metric (a-z, 0-9, and _ starting with a letter), unit \"ns\", sub_bins 64, and optional interval text. " +
		"It also reports exact count, min_ns, max_ns, sum_ns, overflow count, optional overflow_from_ns, and non-empty bins. " +
		"Each bin is [lower_ns, upper_ns, count] with exclusive upper_ns in rising order (see histogram). " +
		"Other members are ignored.",
	metric:
		"A Run's figures are given per metric. " +
		"A Run may report several metrics (one op_histogram each), while duplicate metric names in one Run break the contract.",
	per_run:
		"For each metric of a counted Run, reports exact count (including overflow), overflow, min_ns, max_ns, and mean_ns (sum_ns / count, or null if count is 0). " +
		"Each supported percentile (see support) uses R type 7 linear interpolation: with n ranked times and h = (n − 1) × q / 1000, x[⌊h⌋] + (h − ⌊h⌋) × (x[⌊h⌋+1] − x[⌊h⌋]). " +
		"Each ranked time except the minimum and maximum uses its bin midpoint (or exact value for width-1 bins), clamped between min_ns and max_ns. " +
		`Each percentile stays within ${(TALLY_PRECISION * 100).toFixed(2)}% of the exact percentile of the same times. ` +
		"Overflow times rank above every binned time: the largest is max_ns, and any percentile needing another overflow time is null. " +
		"No figure comes from anything except the op_histogram.",
	support:
		"The q-th per-mille percentile of n times is reported only when n × (1000 − q) ≥ 1000, so at least one time is expected above it. " +
		`Thus the ${PERCENTILES.map(({ perMille }) => `${pct(perMille)} needs ${leastCount(perMille)}`).join(", ")} times, and is null otherwise. ` +
		"Exactly n − ⌈h⌉ times rank at or above a reported percentile (ties counted by rank).",
	histogram:
		`Every op_histogram shares the same fixed bins across all Runs so histograms add cleanly. ` +
		`Below ${2 * SUB_BINS} ns, every nanosecond has a separate bin. ` +
		`From ${2 * SUB_BINS} ns, each doubling [2^e, 2^(e+1)) splits into ${SUB_BINS} bins of width 2^(e−6), where e = ⌊log2 ns⌋. ` +
		`The bin index is ${SUB_BINS} × (e − 5) + ⌊ns / 2^(e−6)⌋ − ${SUB_BINS}, and each bin is at most 1/${SUB_BINS} as wide as its minimum time. ` +
		"A pooled histogram stores [bin, count] pairs in bin order with no empty bins.",
	pooled:
		"Across the counted Runs of a Series and each group, per metric, the Runs' histograms, overflows, and sums are added bin by bin. " +
		"If Runs start overflowing at different times, the sum coarsens at the lowest overflow start among overflowing Runs (overflow_from_ns or last bin end, at least min_ns). " +
		"Any bin extending past that threshold moves into overflow so no binned time ranks above an overflowed time. " +
		"count, overflow, min_ns, max_ns, and mean_ns are exact, and percentiles use the per-Run rule on the summed histogram. " +
		"runs counts how many counted Runs reported the metric. " +
		"Only pools carry a histogram, not individual Runs.",
	bytes_per_second:
		"For a counted Run with throughput_sample events, takes the median throughput_bps across counted samples (warmup false), averaging the two middle values when even. " +
		"Uses 0 for a sample where nothing completed, or null if a counted sample has zero or multiple throughput_sample events or an invalid throughput_bps. " +
		"For any other counted Run with observed bytes_per_repetition, computes bytes_per_repetition × 10^9 divided by the median sample duration per repetition, matching Method runs v1. " +
		"Returns null otherwise or when the result is not finite and positive. " +
		"For each pool, reports runs, min, p50, and max across Run figures, or null when none exists. " +
		"This metric provides context beside latency figures.",
	groups:
		"Uses Method runs v1's groups: Runs within a Series whose split facts are all equal, lettered in order of first appearance. " +
		"Every Run gets the same group letter as in runs v1.",
	counted:
		"A Run counts when its binary exited 0 or 4, every stdout line matches the events schema (v1/schemas/events.schema.json), and the stream obeys runs v1 order rules. " +
		"The stream must exclude quick: true, include every requested counted sample, and use exact JavaScript integer timestamps (at most 2^53 − 1). " +
		"It must hold at least one op_histogram with a string metric, with no duplicate metric names. " +
		"Every op_histogram must match the op_histogram definition with exact JavaScript integer fields and valid bin boundaries matching bin width. " +
		"Bins must be in strictly rising order with positive counts staying below overflow_from_ns, and binned counts plus overflow must equal count. " +
		"An empty histogram must be all zeros. " +
		"Otherwise min_ns ≤ max_ns, min_ns lies in the first bin if any time is binned, and sum_ns lies between count × min_ns and count × max_ns. " +
		"Also max_ns lies in the last bin when overflow is 0, or at or above the overflow start when overflow is positive. " +
		"An exit-4 Run (an operation failed or stopped early) counts only when at least one op_histogram has count above 0. " +
		"This Method does not count failed operations: it reads timed operations alongside counted samples. " +
		"Any other Run is failed: shown with its first 10 reasons (truncated to 500 characters each, plus the remaining count) and excluded from every figure.",
};

// ---------------------------------------------------------------- what it writes

/** One metric of a Run: its figures, read from its own histogram, and what its times cover in the benchmark's words. */
export interface RunMetric extends MetricSummary {
	interval: string | null;
}

/** One metric pooled: its figures read from the summed histogram, how many counted Runs gave it, and the sum's bins. */
export interface PooledMetric extends MetricSummary {
	runs: number;
	/** [bin, count] in bin order, no empty bin. */
	histogram: Array<[number, number]>;
}

/** The least, median and greatest of the bytes per second of a pool's Runs, with how many Runs gave one. */
export interface BytesPerSecond {
	runs: number;
	min: number;
	p50: number;
	max: number;
}

export interface Pool {
	/** Counted Runs. */
	runs: number;
	/** Each metric any of them gave, by name, in byte order. */
	metrics: Record<string, PooledMetric>;
	bytes_per_second: BytesPerSecond | null;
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
	/** Its own figures per metric, by name; empty for a failed Run. No histogram. */
	metrics: Record<string, RunMetric>;
	bytes_per_repetition: number | null;
	bytes_per_second: number | null;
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
	/** The percentiles reported, and the fewest times that support each. */
	percentiles: Array<{ name: PercentileFigure; per_mille: number; least_count: number }>;
	histogram: { bins_per_doubling: number; exact_below_ns: number; precision: number; definition: string };
	split_on: readonly SplitFact[];
	left_out: readonly LeftOut[];
	runs_read: number;
	unreadable: UnreadableRun[];
	derivations: SeriesDerivation[];
}

// ---------------------------------------------------------------- gather

export interface Gathered {
	blobs: BlobMap;
	records: ReadonlyMap<string, OpsRecord>;
	counts: ReduceCounts;
}

export interface GatherOptions {
	/** Where each stream's record is kept between runs (methods/records.ts), keyed by OPS_RECORD_KEY. */
	records?: RecordStore | null;
	fetchStream?: FetchBlob;
	concurrency?: number;
}

/** The before-dump sections a split fact is read from, beyond the hash: those LEFT_OUT names. */
const READ_SECTIONS: ReadonlySet<string> = new Set(LEFT_OUT.map(({ section }) => section));

/** The Series keys (seriesKeyText) any of whose Runs' streams hold operations. */
function opsSeriesKeys(runs: readonly Run[], records: ReadonlyMap<string, OpsRecord>): Set<string> {
	const keys = new Set<string>();
	for (const run of runs) if (records.get(run.stdout)?.holds_ops === true) keys.add(seriesKeyText(seriesKey(run)));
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
		[OPS_RECORD as StreamReducer<unknown>],
		options.fetchStream ?? fetchBlob,
		options.records ?? null,
		concurrency,
		counts,
	);
	const records = found as Map<string, OpsRecord>;
	const ours = opsSeriesKeys(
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
export function failures(run: Run, record: OpsRecord): string[] {
	const reasons: string[] = [];
	const exit = describeExit(run.exit);
	if (exit !== null) reasons.push(exit);
	if (run.exit.runner_signal !== undefined && exit !== null) reasons.push(`the runner was told to stop by signal ${run.exit.runner_signal}`);
	// One by one: a stream may have more problems than a call takes arguments.
	for (const problem of record.problems) reasons.push(problem);
	if (record.problems.length === 0 && !record.holds_ops) reasons.push("its stream holds no op_histogram (an op_histogram event carrying a string metric)");
	const count = countProblem(record.counted, run.samples);
	if (count.length > 0) reasons.push(record.counted !== null && record.counted < run.samples ? `${count[0]}: the Run was cut short` : (count[0] as string));
	if ("code" in run.exit && run.exit.code === 4 && record.problems.length === 0 && record.holds_ops && record.metrics.every((metric) => metric.count === 0)) {
		reasons.push("exit code 4, and no operation was timed: every op_histogram's count is 0");
	}
	return reasons;
}

interface Analysed {
	file: RunFile;
	run: Run;
	record: OpsRecord;
	facts: Facts;
	factsText: string;
	reasons: string[];
}

const byName = <T>(entries: Iterable<[string, T]>): Record<string, T> => Object.fromEntries([...entries].sort(([a], [b]) => compareText(a, b)));

function pool(records: readonly OpsRecord[]): Pool {
	const sums = new Map<string, MetricSum>();
	const rates: number[] = [];
	for (const record of records) {
		for (const h of record.metrics) {
			let sum = sums.get(h.metric);
			if (sum === undefined) {
				sum = new MetricSum();
				sums.set(h.metric, sum);
			}
			sum.add(h);
		}
		if (record.bytes_per_second !== null) rates.push(record.bytes_per_second);
	}
	rates.sort((a, b) => a - b);
	return {
		runs: records.length,
		metrics: byName(
			[...sums].map(([metric, sum]) => [metric, { runs: sum.runs, ...sum.summary(), histogram: sum.histogram()?.bins ?? [] }] as [string, PooledMetric]),
		),
		bytes_per_second: rates.length === 0 ? null : { runs: rates.length, min: rates[0] as number, p50: percentileOfSorted(rates, 500), max: rates[rates.length - 1] as number },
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
			metrics: counted ? byName(record.metrics.map((h) => [h.metric, { interval: h.interval, ...histogramSummary(histogramOf(h)) }] as [string, RunMetric])) : {},
			bytes_per_repetition: counted ? record.bytes_per_repetition : null,
			bytes_per_second: counted ? record.bytes_per_second : null,
		};
	});
	const countedRecords = (members: readonly Analysed[]): OpsRecord[] => members.filter((one) => one.reasons.length === 0).map((one) => one.record);
	const groups: Group[] = [...letters].map(([factsText, id]) => {
		const members = list.filter((one) => one.factsText === factsText);
		return { id, facts: (members[0] as Analysed).facts, runs: members.map((one) => one.run.id), pool: pool(countedRecords(members)) };
	});
	return {
		method: METHOD,
		series: seriesIdentity(seriesKey((list[0] as Analysed).run)),
		runs: list.map(({ run, file }) => ({ id: run.id, path: file.path, sha256: file.sha256 })),
		points,
		pool: pool(countedRecords(list)),
		groups,
	};
}

/**
 * The Derivations of Method ops v1 for these Run files, reading only what
 * gather() gathered for them. Pure: the same files and records give the same
 * result, whatever order the files come in.
 */
export function derive(files: readonly RunFile[], gathered: Gathered): DerivationsFile {
	const { runs, unreadable } = readRuns(files);
	const recordOf = (run: Run): OpsRecord => {
		const record = gathered.records.get(run.stdout);
		if (record === undefined) throw new Error(`stdout ${run.stdout} of run ${run.id} was not gathered`);
		return record;
	};
	const ours = opsSeriesKeys(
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
		percentiles: PERCENTILE_FIGURES.map(({ name, perMille }) => ({ name, per_mille: perMille, least_count: leastCount(perMille) })),
		histogram: { bins_per_doubling: SUB_BINS, exact_below_ns: 2 * SUB_BINS, precision: TALLY_PRECISION, definition: DEFINITIONS.histogram as string },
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
 * The file's bytes: JSON with a final newline, two-space indented, except
 * that a value whose members are all primitives, arrays of primitives (a
 * histogram's [bin, count] pairs) or objects of those (one metric's figures),
 * with no string longer than 120 characters, is written on one line, as
 * JSON.stringify writes it: Method requests v1's layout.
 */
export function serialize(file: DerivationsFile): string {
	return `${write(JSON.parse(JSON.stringify(file)) as JsonValue, "")}\n`;
}
