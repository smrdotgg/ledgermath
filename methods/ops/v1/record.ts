/**
 * Method ops, version 1: the reduced record of one stream
 * (methods/records.ts). Everything the Method takes from a stream, and
 * nothing proportional to the number of operations beyond a histogram's
 * bins: whether the stream holds operations, the problems that keep its Run
 * out of every figure, its number of counted samples, each op_histogram in
 * its kept form (ops.ts), and, where the benchmark observed
 * bytes_per_repetition, the bytes per second Method runs v1 would give it.
 * Pooled figures are made from these records alone.
 */

import { reducerKey, type StreamReducer } from "../../records";
import { readStream } from "../../run";
import { summarizeStream } from "../../runs/v1/facts";
import { median } from "../../runs/v1/numbers";
import { histogramProblem, holdsOps, type OpHistogram, readOpHistograms } from "./ops";

/** ops-v1-<digest of this module's code and what it imports> (methods/records.ts). */
export const OPS_RECORD_KEY = reducerKey("ops", 1, import.meta.path);

export interface OpsRecord {
	/** Whether the stream holds an op_histogram carrying a string metric (ops.ts, holdsOps). */
	holds_ops: boolean;
	/** Why the Run is in no figure, as far as its stream alone says; empty when nothing does. */
	problems: string[];
	/** Counted samples in the stream; null when it had no event to count. */
	counted: number | null;
	/** Each op_histogram, sorted by metric; none when the stream has a problem or holds no operation. */
	metrics: OpHistogram[];
	/** What the benchmark observed as bytes_per_repetition; null when it did not, or when nothing is kept. */
	bytes_per_repetition: number | null;
	/**
	 * bytes_per_repetition × 10^9 / the median over the counted samples of
	 * (sample_ended.t − sample_started.t) / repetitions, Method runs v1's
	 * figure; null without bytes_per_repetition, or when that median is 0.
	 */
	bytes_per_second: number | null;
}

/** The record of one stdout blob. */
export function reduceOps(stdout: Uint8Array): OpsRecord {
	const stream = readStream(stdout);
	const summary = summarizeStream(stream);
	const record: OpsRecord = {
		holds_ops: holdsOps(stream.events),
		problems: [...summary.problems],
		counted: summary.counted,
		metrics: [],
		bytes_per_repetition: null,
		bytes_per_second: null,
	};
	// A t past 2^53 − 1 has been rounded by the parser already.
	const unsafe = stream.events.findIndex((event) => typeof event.t === "number" && !Number.isSafeInteger(event.t));
	if (unsafe >= 0) {
		record.problems.push(
			`line ${unsafe + 1}: t is ${String((stream.events[unsafe] as { t: number }).t)} ns, past 2^53 − 1 (about 104 days on the clock), which a JavaScript number does not hold exactly: no time is read from this stream`,
		);
	}
	if (!record.holds_ops || record.problems.length > 0) return record;
	const read = readOpHistograms(stream.events);
	if (read.problems.length > 0) {
		// One by one: a stream may have more problems than a call takes arguments.
		for (const problem of read.problems) record.problems.push(problem);
		return record;
	}
	if (summary.samples instanceof Error) {
		record.problems.push(`its counted samples cannot be paired: ${summary.samples.message}`);
		return record;
	}
	record.metrics = read.histograms;
	const bytes = summary.bytesPerRepetition;
	if (bytes !== null) {
		record.bytes_per_repetition = bytes;
		const time = median(summary.samples.map((sample) => sample.ns_per_repetition));
		if (time > 0) record.bytes_per_second = (bytes * 1e9) / time;
	}
	return record;
}

// ---------------------------------------------------------------- the kept form

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isPositive = (value: unknown): value is number => isNumber(value) && value > 0;

const HISTOGRAM_KEYS = ["metric", "interval", "count", "overflow", "overflow_from_ns", "min_ns", "max_ns", "sum_ns", "bins"];

function isHistogram(value: unknown): value is OpHistogram {
	if (!isObject(value)) return false;
	const keys = Object.keys(value);
	if (keys.length !== HISTOGRAM_KEYS.length || !HISTOGRAM_KEYS.every((key) => Object.hasOwn(value, key))) return false;
	if (typeof value.metric !== "string" || (value.interval !== null && typeof value.interval !== "string")) return false;
	if (value.overflow_from_ns !== null && !isNumber(value.overflow_from_ns)) return false;
	if (!["count", "overflow", "min_ns", "max_ns", "sum_ns"].every((key) => isNumber(value[key]))) return false;
	return Array.isArray(value.bins) && value.bins.every((bin) => Array.isArray(bin) && bin.length === 2 && isNumber(bin[0]) && isNumber(bin[1]));
}

/** Whether a record that has the form also holds together, as only a record made by reduceOps can. */
function holds(record: OpsRecord): boolean {
	const { counted, metrics, bytes_per_repetition: bytes, bytes_per_second: rate } = record;
	if (counted !== null && (!Number.isSafeInteger(counted) || counted < 0)) return false;
	if (record.problems.length > 0 || !record.holds_ops) return metrics.length === 0 && bytes === null && rate === null;
	// A stream with no problem has a counted sample, and holds an op_histogram that reads.
	if (counted === null || counted < 1 || metrics.length === 0) return false;
	for (const [i, h] of metrics.entries()) {
		if (histogramProblem(h) !== null) return false;
		if (i > 0 && !(h.metric > (metrics[i - 1] as OpHistogram).metric)) return false;
	}
	if (bytes !== null && !isPositive(bytes)) return false;
	return rate === null || (bytes !== null && isPositive(rate));
}

function fromJson(value: unknown): OpsRecord | null {
	if (!isObject(value)) return null;
	const v = value;
	if (typeof v.holds_ops !== "boolean") return null;
	if (!Array.isArray(v.problems) || !v.problems.every((problem) => typeof problem === "string")) return null;
	if (v.counted !== null && !isNumber(v.counted)) return null;
	if (!Array.isArray(v.metrics) || !v.metrics.every(isHistogram)) return null;
	if (v.bytes_per_repetition !== null && !isNumber(v.bytes_per_repetition)) return null;
	if (v.bytes_per_second !== null && !isNumber(v.bytes_per_second)) return null;
	const record: OpsRecord = {
		holds_ops: v.holds_ops,
		problems: v.problems as string[],
		counted: v.counted as number | null,
		metrics: v.metrics as OpHistogram[],
		bytes_per_repetition: v.bytes_per_repetition as number | null,
		bytes_per_second: v.bytes_per_second as number | null,
	};
	return holds(record) ? record : null;
}

export const OPS_RECORD: StreamReducer<OpsRecord> = {
	key: OPS_RECORD_KEY,
	reduce: reduceOps,
	toJson: (record) => record,
	fromJson,
};
