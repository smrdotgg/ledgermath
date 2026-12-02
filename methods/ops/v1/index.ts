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
		"The Series, as LedgerMath defines it (not this Method), any of whose Runs' streams holds an op_histogram event " +
		"carrying a string metric; every Run of such a Series is then shown, counted or not. No benchmark is named: a " +
		"stream holds operations when it holds an op_histogram, whatever wrote it.",
	op_histogram:
		"One event of a stream: a benchmark's tally of the times of one kind of operation (its metric, such as a read, a " +
		"round trip or a request), in nanoseconds of the Run's clock. Its members: metric, a word of a-z, 0-9 and _ " +
		"starting with a letter; unit \"ns\"; sub_bins 64; interval (optional), what the times cover, in the benchmark's " +
		"words; count, every time tallied; min_ns, max_ns and sum_ns, the least, greatest and sum of them, exactly; " +
		"overflow, the times past the last bin; overflow_from_ns (optional), the least time counted in overflow; and " +
		"bins, each [lower_ns, upper_ns, count] for a bin of the histogram (see histogram) that holds a time, " +
		"upper_ns exclusive, in rising order. Other members are not read.",
	metric:
		"A Run's figures are given per metric. A Run may give several (one op_histogram each); two op_histograms of one " +
		"Run naming one metric break the contract.",
	per_run:
		"For each metric of a counted Run, read from its own op_histogram: count, the times tallied, overflow included; " +
		"overflow; min_ns, max_ns and mean_ns (sum_ns / count), exactly, or null when the count is 0; and each " +
		"percentile the count supports (see support) by linear interpolation between closest ranks (R type 7): with n " +
		"times ranked and h = (n − 1) × q / 1000 for the q-th per mille, x[⌊h⌋] + (h − ⌊h⌋) × (x[⌊h⌋+1] − x[⌊h⌋]), " +
		"each ranked time but the least and greatest read as the middle of its bin (the time itself in a bin of width 1), " +
		"held between the least and greatest, so each percentile is within " +
		`${(TALLY_PRECISION * 100).toFixed(2)}% of the exact percentile of the same times. The times past the bins ` +
		"(overflow) rank above every binned time: the greatest of them is max_ns, and a percentile that needs another of " +
		"them is null. No figure is read from anything but the op_histogram.",
	support:
		"The q-th per-mille percentile of n times is reported only when n × (1000 − q) ≥ 1000: at least one time is " +
		`expected above it. So the ${PERCENTILES.map(({ perMille }) => `${pct(perMille)} needs ${leastCount(perMille)}`).join(", ")} ` +
		"times; null otherwise. n − ⌈h⌉ times are ranked at or above a percentile reported (ties counted by rank).",
	histogram:
		`The bins of every op_histogram, the same for every Run, so histograms add: below ${2 * SUB_BINS} ns every ` +
		`nanosecond is a bin of its own; from ${2 * SUB_BINS} ns each doubling [2^e, 2^(e+1)) is cut into ${SUB_BINS} bins of ` +
		`width 2^(e−6): bin = ${SUB_BINS} × (e − 5) + ⌊ns / 2^(e−6)⌋ − ${SUB_BINS}, with e = ⌊log2 ns⌋. A bin is at most 1/${SUB_BINS} ` +
		"as wide as the least time in it. A pooled histogram is written as [bin, count] pairs in bin order, no empty bin.",
	pooled:
		"Across the counted Runs of a Series, and of each group, per metric: the Runs' histograms summed, bin by bin, " +
		"their overflows and sums added. When the Runs' overflows start at different times, the sum is coarsened at the " +
		"lowest start among the Runs that overflowed (overflow_from_ns, else the end of the last bin, never below min_ns): " +
		"every time in a bin reaching past it is counted in overflow instead, so that no binned time ranks above an " +
		"overflowed time it may be below. count, overflow, min_ns, max_ns and mean_ns are exact; each percentile is read " +
		"from the sum by the same rule as per Run. runs is how many counted Runs gave the metric. Only a pool carries a " +
		"histogram; a Run's own figures do not.",
	bytes_per_second:
		"Per counted Run whose stream holds a throughput_sample event: the median, over its counted samples (warmup false), " +
		"of each one's throughput_sample.throughput_bps (the mean of the two middle values when there is an even number), " +
		"0 for a sample in which nothing completed; null when a counted sample holds no throughput_sample, more than one, " +
		"or one whose throughput_bps is not a finite number of at least 0. Per other counted Run whose stream observed " +
		"bytes_per_repetition: bytes_per_repetition × 10^9 / the median, over its counted samples, of (sample_ended.t − " +
		"sample_started.t) / repetitions, as Method runs v1 gives it; null otherwise, or when that is not a finite number " +
		"above 0. Per pool: the least, the median (as per Run) and the greatest of its Runs' figures, with how many Runs " +
		"gave one; null when none did. Context beside the times, not a time.",
	groups:
		"Method runs v1's groups: within a Series, the Runs whose split facts are all equal, lettered in the order each " +
		"first appears; the same letters runs v1 gives the same Runs.",
	counted:
		"A Run counts when its binary exited 0 or 4, every stdout line is an event that matches the events schema (which " +
		"the data API serves at v1/schemas/events.schema.json), the stream obeys every order rule Method runs v1's " +
		"definition counted lists (among them that its started does not say quick: true), the stream has as many counted samples as the Run asked " +
		"for (fewer: the Run was cut short), every timestamp is a whole number a JavaScript number holds exactly (at most " +
		"2^53 − 1), the stream holds an op_histogram carrying a string metric, and every op_histogram in it reads as the " +
		"definition op_histogram says, its figures whole numbers a JavaScript number holds exactly, each bin's lower_ns " +
		"the least time of a bin and upper_ns that plus the bin's width, its bins' counts (each at least 1, in strictly " +
		"rising order, none reaching past overflow_from_ns) plus overflow equal to count, an empty one all zeros, " +
		"otherwise min_ns ≤ max_ns, min_ns in the first bin when any time is binned, max_ns in the last bin when none " +
		"overflowed and at or past the overflow's start when some did, and sum_ns between count × min_ns and count × " +
		"max_ns; no two naming one metric. An exit 4 (the binary saw an operation fail, or ended early) counts only " +
		"when at least one of its op_histograms has a count above 0. The Method counts no failed operation: it reads " +
		"only what was timed, each metric's count beside the Run's counted samples. Any other Run is failed: shown, " +
		"with its reasons (the first 10, each cut to its first 500 characters, then how many more there are), and in no " +
		"figure.",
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
		left_out: LEFT_OUT,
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
